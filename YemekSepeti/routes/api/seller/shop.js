/**
 * Satıcı — dükkan durumu ve profil
 */
const express = require("express");
const db = require("../../../config/database");
const { Seller, Order, EmailVerificationCode } = require("../../../models");
const { Op } = require("sequelize");
const { getCityCoordinates } = require("../../../data/turkey-coordinates");
const crypto = require("crypto");
const { sendVerificationCode } = require("../../../config/email");
const { removeSellerImage, isAllowedSellerImage } = require("../../../lib/uploadFiles");
const router = express.Router();

router.put("/toggle-shop-status", async (req, res) => {
    try {
        const userId = req.session.user.id;
        const { is_open } = req.body;

        if (typeof is_open !== 'boolean') {
            return res.status(400).json({ success: false, message: "Geçerli bir durum belirtin." });
        }

        const [updatedCount] = await Seller.update(
            { is_open: is_open ? 1 : 0 },
            { where: { user_id: userId } }
        );

        if (updatedCount === 0) {
            return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });
        }

        // Ana sayfa restoran listesi anlık güncellensin
        if (global.io) {
            global.io.emit('seller_status_updated', { userId, isOpen: is_open });
        }

        // Dükkan kapandığında bekleyen siparişler için uyarı bildirimi oluştur
        if (!is_open) {
            try {
                const sellerRecord = await Seller.findOne({ where: { user_id: userId }, attributes: ['id'] });
                if (sellerRecord) {
                    const pendingOrders = await Order.findAll({
                        where: {
                            seller_id: sellerRecord.id,
                            status: { [Op.in]: ['pending', 'confirmed'] }
                        },
                        attributes: ['id', 'user_id', 'order_number']
                    });
                    for (const pendingOrder of pendingOrders) {
                        if (global.io) {
                            global.io.to(`buyer-${pendingOrder.user_id}`).emit('order_status_updated', {
                                orderId: pendingOrder.id,
                                status: pendingOrder.status,
                                message: 'Dikkat: Sipariş verdiğiniz dükkan kapandı. Siparişiniz hakkında bilgi almak için destek ile iletişime geçin.'
                            });
                        }
                    }
                }
            } catch (notifErr) {
                console.error('Dükkan kapanma bildirimi hatası:', notifErr);
            }
        }

        res.json({ success: true, message: "Dükkan durumu güncellendi." });
    } catch (error) {
        res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
});

router.put("/profile", async (req, res) => {
    try {
        const userId = req.session.user.id;
        let emailChangeRequiresVerification = false;
        let usersTableFieldSpecified = false;
        const { email, fullname, shopName, description, location, workingHours, logoUrl, bannerUrl, deliveryRadiusKm, pickupEnabled, uzakMesafeEnabled, cargoPricingMode, cargoFee, cargoFreeThreshold, cargoFeePer100km, cargoRegions, cargoMaxDistanceKm } = req.body;
        const sellerQuery = await db.query(
            "SELECT id FROM sellers WHERE user_id = ?",
            [userId]
        );

        if (sellerQuery.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Satıcı kaydı bulunamadı."
            });
        }

        const shopId = sellerQuery[0].id;
        if (email !== undefined) {
            usersTableFieldSpecified = true;
            const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
            if (typeof email !== 'string' || !emailRegex.test(email)) {
                return res.status(400).json({
                    success: false,
                    message: "Geçerli bir e-posta adresi giriniz."
                });
            }
            const currentUserRow = await db.query("SELECT email FROM users WHERE id = ?", [userId]);
            const currentEmail = (currentUserRow && currentUserRow[0]) ? currentUserRow[0].email : null;
            const isEmailChanging = !currentEmail || currentEmail.toLowerCase() !== String(email).toLowerCase();
            if (isEmailChanging) {
                const existingEmail = await db.query(
                    "SELECT id FROM users WHERE email = ? AND id != ?",
                    [email, userId]
                );

                if (existingEmail && existingEmail.length > 0) {
                    return res.status(400).json({
                        success: false,
                        message: "Bu e-posta adresi zaten kullanılıyor."
                    });
                }
                // Email değişikliği yeniden doğrulama gerektirir — eski email ile aynı güven seviyesinde kabul edilemez.
                await db.execute(
                    "UPDATE users SET email = ?, email_verified = ? WHERE id = ?",
                    [email, false, userId]
                );
                emailChangeRequiresVerification = true;
                try {
                    const verificationCode = crypto.randomInt(100000, 1000000).toString();
                    const expiresAt = new Date();
                    expiresAt.setMinutes(expiresAt.getMinutes() + 5);
                    await EmailVerificationCode.destroy({ where: { email, type: 'email_change' } });
                    await EmailVerificationCode.create({
                        email,
                        code: verificationCode,
                        type: 'email_change',
                        expires_at: expiresAt,
                        used: false
                    });
                    await sendVerificationCode(email, verificationCode, 'email_change');
                } catch (mailError) {}
                if (req.session && req.session.user) {
                    req.session.user.email = email;
                }
            }
        }
        if (fullname !== undefined) {
            usersTableFieldSpecified = true;
            if (!fullname || typeof fullname !== 'string' || fullname.trim() === '') {
                return res.status(400).json({
                    success: false,
                    message: "Ad soyad boş olamaz."
                });
            }
            await db.execute(
                "UPDATE users SET fullname = ? WHERE id = ?",
                [fullname.trim(), userId]
            );
            if (req.session && req.session.user) {
                req.session.user.fullname = fullname.trim();
            }
        }
        const updateFields = [];
        const updateValues = [];

        if (shopName !== undefined) {
            // Not: SQL parametreli (injection'a kapalı), çıktı da HTML-escape ediliyor.
            // Kesme işareti/tırnak (örn. "Ahmet'in Yeri") meşru olduğundan izin verilir;
            // yalnızca etiket enjeksiyonuna yol açabilecek < > engellenir.
            if (typeof shopName !== 'string' || /[<>]/.test(shopName)) {
                return res.status(400).json({
                    success: false,
                    message: "İşletme adında < ve > karakterleri kullanılamaz."
                });
            }
            updateFields.push("shop_name = ?");
            updateValues.push(shopName);
        }
        if (description !== undefined) {
            updateFields.push("description = ?");
            updateValues.push(description);
        }
        if (location !== undefined) {
            updateFields.push("location = ?");
            updateValues.push(location);
            // Konumdan otomatik koordinat hesapla
            const coords = getCityCoordinates(location);
            if (coords) {
                updateFields.push("latitude = ?");
                updateValues.push(coords.lat);
                updateFields.push("longitude = ?");
                updateValues.push(coords.lng);
            }
        }
        if (deliveryRadiusKm !== undefined) {
            const radius = parseInt(deliveryRadiusKm);
            updateFields.push("delivery_radius_km = ?");
            updateValues.push(isNaN(radius) || radius < 0 ? 0 : radius);
        }
        if (pickupEnabled !== undefined) {
            updateFields.push("pickup_enabled = ?");
            updateValues.push(pickupEnabled === true || pickupEnabled === 1 || pickupEnabled === '1' ? 1 : 0);
        }
        if (uzakMesafeEnabled !== undefined) {
            updateFields.push("uzak_mesafe_enabled = ?");
            updateValues.push(uzakMesafeEnabled === true || uzakMesafeEnabled === 1 || uzakMesafeEnabled === '1' ? 1 : 0);
        }
        if (cargoPricingMode !== undefined) {
            const validModes = ['free', 'flat', 'by_region', 'by_weight'];
            const mode = validModes.includes(cargoPricingMode) ? cargoPricingMode : 'free';
            updateFields.push("cargo_pricing_mode = ?");
            updateValues.push(mode);
        }
        if (cargoFee !== undefined) {
            let fee = parseFloat(cargoFee);
            if (isNaN(fee) || fee < 0) fee = 0;
            fee = Math.round(fee * 100) / 100;
            updateFields.push("cargo_fee = ?");
            updateValues.push(fee);
        }
        if (cargoFreeThreshold !== undefined) {
            let th = parseFloat(cargoFreeThreshold);
            if (isNaN(th) || th < 0) th = 0;
            th = Math.round(th * 100) / 100;
            updateFields.push("cargo_free_threshold = ?");
            updateValues.push(th);
        }
        if (cargoFeePer100km !== undefined) {
            let pk = parseFloat(cargoFeePer100km);
            if (isNaN(pk) || pk < 0) pk = 0;
            pk = Math.round(pk * 100) / 100;
            updateFields.push("cargo_fee_per_100km = ?");
            updateValues.push(pk);
        }
        if (cargoMaxDistanceKm !== undefined) {
            let md = parseInt(cargoMaxDistanceKm);
            if (isNaN(md) || md < 0) md = 0;
            updateFields.push("cargo_max_distance_km = ?");
            updateValues.push(md);
        }
        if (cargoRegions !== undefined) {
            // Geçerli il adlarına normalize et; boş dizi = tüm Türkiye
            const { normalizeRegions } = require("../../../lib/cargoGeo");
            const normalized = normalizeRegions(cargoRegions);
            updateFields.push("cargo_regions = ?");
            updateValues.push(normalized.length > 0 ? JSON.stringify(normalized) : null);
        }
        if (req.body.hasOwnCouriers !== undefined) {
            updateFields.push("has_own_couriers = ?");
            updateValues.push(req.body.hasOwnCouriers === true || req.body.hasOwnCouriers === 1 || req.body.hasOwnCouriers === '1' ? 1 : 0);
        }
        if (workingHours !== undefined) {
            let hoursValue = null;
            if (workingHours === '' || workingHours === null || workingHours === undefined) {
                hoursValue = null;
            } else {
                const trimmed = typeof workingHours === 'string' ? workingHours.trim() : String(workingHours).trim();
                if (trimmed !== '' && trimmed !== 'null' && trimmed !== 'undefined') {
                    if (typeof workingHours === 'string') {
                        try {
                            const parsed = JSON.parse(workingHours);
                            hoursValue = JSON.stringify(parsed);
                        } catch (e) {
                            hoursValue = JSON.stringify({ hours: workingHours });
                        }
                    } else if (typeof workingHours === 'object') {
                        hoursValue = JSON.stringify(workingHours);
                    } else {
                        hoursValue = JSON.stringify({ hours: String(workingHours) });
                    }
                } else {
                    hoursValue = null;
                }
            }
            updateFields.push("opening_hours = ?");
            updateValues.push(hoursValue);
        }
        for (const [value, column, label] of [[logoUrl, 'logo_url', 'logo'], [bannerUrl, 'banner_url', 'banner']]) {
            if (value === undefined) continue;
            const [current] = await db.query(`SELECT ${column} AS url FROM sellers WHERE id = ?`, [shopId]);
            if (value === null) {
                removeSellerImage(current && current.url, shopId);
            } else if (value !== (current && current.url) && !isAllowedSellerImage(value, shopId)) {
                return res.status(400).json({ success: false, message: `Geçersiz ${label} URL'si.` });
            }
            updateFields.push(`${column} = ?`);
            updateValues.push(value);
        }

        if (updateFields.length === 0 && !usersTableFieldSpecified) {
            return res.status(400).json({
                success: false,
                message: "Güncellenecek alan belirtilmedi."
            });
        }

        if (updateFields.length > 0) {
            updateValues.push(shopId);
            await db.execute(
                `UPDATE sellers SET ${updateFields.join(", ")} WHERE id = ?`,
                updateValues
            );
        }

        if (global.io && uzakMesafeEnabled !== undefined) {
            const enabled = uzakMesafeEnabled === true || uzakMesafeEnabled === 1 || uzakMesafeEnabled === '1';
            global.io.emit('uzak_mesafe_toggle', { sellerId: shopId, enabled });
        }

        res.json({
            success: true,
            message: emailChangeRequiresVerification
                ? "Profil güncellendi. Yeni e-posta adresinizi doğrulamak için gönderilen kodu kontrol edin."
                : "Profil başarıyla güncellendi.",
            emailChangeRequiresVerification
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası."
        });
    }
});

router.get("/profile", async (req, res) => {
    try {
        if (!req.session || !req.session.user) {
            return res.status(401).json({
                success: false,
                message: "Oturum bulunamadı."
            });
        }

        const userId = req.session.user.id;
        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Oturum bulunamadı."
            });
        }

        const sellerQuery = await db.query(
            "SELECT id FROM sellers WHERE user_id = ?",
            [userId]
        );
        if (!sellerQuery || sellerQuery.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Satıcı kaydı bulunamadı."
            });
        }

        const shopId = sellerQuery[0].id;
        const userInfo = await db.query(
            "SELECT email, fullname FROM users WHERE id = ?",
            [userId]
        );

        const profile = await db.query(
            `SELECT 
                shop_name as shopName,
                description,
                location,
                opening_hours as workingHours,
                logo_url as logoUrl,
                banner_url as bannerUrl,
                delivery_radius_km as deliveryRadiusKm,
                pickup_enabled as pickupEnabled,
                uzak_mesafe_enabled as uzakMesafeEnabled,
                cargo_pricing_mode as cargoPricingMode,
                cargo_fee as cargoFee,
                cargo_free_threshold as cargoFreeThreshold,
                cargo_fee_per_100km as cargoFeePer100km,
                cargo_regions as cargoRegions,
                cargo_max_distance_km as cargoMaxDistanceKm,
                has_own_couriers as hasOwnCouriers,
                latitude,
                longitude
            FROM sellers
            WHERE id = ?`,
            [shopId]
        );
        if (!profile || profile.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Profil bulunamadı."
            });
        }
        const profileData = { ...profile[0] };
        profileData.email = (userInfo && userInfo.length > 0) ? userInfo[0].email : '';
        profileData.fullname = (userInfo && userInfo.length > 0) ? userInfo[0].fullname : '';
        profileData.shopName = profileData.shopName || '';
        profileData.description = profileData.description || '';
        profileData.location = profileData.location || '';
        profileData.logoUrl = profileData.logoUrl || null;
        profileData.bannerUrl = profileData.bannerUrl || null;
        profileData.deliveryRadiusKm = parseInt(profileData.deliveryRadiusKm) || 0;
        profileData.pickupEnabled = profileData.pickupEnabled === 1 || profileData.pickupEnabled === true;
        profileData.hasOwnCouriers = profileData.hasOwnCouriers === 1 || profileData.hasOwnCouriers === true;
        profileData.cargoPricingMode = profileData.cargoPricingMode || 'free';
        profileData.cargoFee = parseFloat(profileData.cargoFee) || 0;
        profileData.cargoFreeThreshold = parseFloat(profileData.cargoFreeThreshold) || 0;
        profileData.cargoFeePer100km = parseFloat(profileData.cargoFeePer100km) || 0;
        profileData.cargoMaxDistanceKm = parseInt(profileData.cargoMaxDistanceKm) || 0;
        if (typeof profileData.cargoRegions === 'string') {
            try { profileData.cargoRegions = JSON.parse(profileData.cargoRegions); } catch (e) { profileData.cargoRegions = []; }
        }
        if (!Array.isArray(profileData.cargoRegions)) profileData.cargoRegions = [];
        if (profileData.workingHours === null || profileData.workingHours === undefined) {
            profileData.workingHours = '';
        } else if (typeof profileData.workingHours === 'string') {
            if (profileData.workingHours.trim() === '') {
                profileData.workingHours = '';
            } else {
                try {
                    const parsed = JSON.parse(profileData.workingHours);
                    profileData.workingHours = parsed;
                } catch (e) {}
            }
        } else if (typeof profileData.workingHours === 'object') {}
        res.json({
            success: true,
            profile: profileData
        });
    } catch (error) {
        const errorMessage = process.env.NODE_ENV === 'development' ? error.message : "Sunucu hatası.";
        res.status(500).json({
            success: false,
            message: "Sunucu hatası.",
            error: errorMessage
        });
    }
});

router.options("/profile", (req, res) => {
    res.header("Access-Control-Allow-Methods", "GET, PUT, OPTIONS");
    res.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.sendStatus(200);
});

module.exports = router;
