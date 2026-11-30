const express = require("express");
const router = express.Router();
const db = require("../../config/database");
const { requireRole, requireSellerApproved } = require("../../middleware/auth");
const { Seller, Meal, UserFavoriteSeller, Order, Courier, User, Coupon, CouponUsage, EmailVerificationCode, sequelize } = require("../../models");
const { Op } = require("sequelize");
const Sequelize = require("sequelize");
const { createNotification } = require("../../lib/notificationHelper");
const { getCityCoordinates } = require("../../data/turkey-coordinates");
const { sendVerificationCode } = require("../../config/email");
const { exportLimiter } = require("../../middleware/security");
const { parseExportDateRange, writeReport } = require("../../lib/excelExport");
const { buildSellerReport } = require("../../lib/reportBuilders");

router.use(requireRole('seller'), requireSellerApproved);

router.get("/menu", async (req, res) => {
    try {
        const userId = req.session.user.id;
        const seller = await Seller.findOne({
            where: { user_id: userId },
            attributes: ['id']
        });
        if (!seller) {
            return res.status(404).json({
                success: false,
                message: "Satıcı kaydı bulunamadı."
            });
        }
        const meals = await Meal.findAll({
            where: { seller_id: seller.id },
            attributes: ['id', 'category', 'name', 'description', 'price', 'image_url', 'is_available', 'is_approved', 'is_uzak_mesafe', 'cargo_weight_desi', 'stock_quantity'],
            order: [['category', 'ASC'], ['name', 'ASC']]
        });

        const menu = meals.map(meal => {
            let mealImageUrl = meal.image_url;
            if (!mealImageUrl || mealImageUrl.trim() === '' ||
                mealImageUrl.includes('placeholder')) {
                mealImageUrl = null;
            }

            return {
                id: meal.id,
                category: meal.category,
                name: meal.name,
                description: meal.description || "",
                price: parseFloat(meal.price) || 0,
                imageUrl: mealImageUrl,
                isAvailable: meal.is_available,
                isApproved: meal.is_approved,
                isUzakMesafe: !!meal.is_uzak_mesafe,
                cargoWeightDesi: parseFloat(meal.cargo_weight_desi) || 0,
                stockQuantity: (meal.stock_quantity != null ? parseInt(meal.stock_quantity) : -1)
            };
        });
        
        res.json({ success: true, menu });
    } catch (error) {
        res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
});

router.post("/menu", async (req, res) => {
    try {
        const userId = req.session?.user?.id;
        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Oturum bulunamadı. Lütfen tekrar giriş yapın."
            });
        }

        const { category, name, description, price, imageUrl, isAvailable = true, isUzakMesafe = false, cargoWeightDesi, stockQuantity } = req.body;
        if (!category || !name || price === undefined || price === null || price === '') {
            return res.status(400).json({
                success: false,
                message: "Kategori, isim ve fiyat gereklidir."
            });
        }

        const priceNum = parseFloat(price);
        if (isNaN(priceNum) || priceNum <= 0) {
            return res.status(400).json({
                success: false,
                message: "Geçerli bir fiyat giriniz (0'dan büyük olmalıdır)."
            });
        }

        let finalImageUrl = null;
        if (imageUrl && typeof imageUrl === 'string' && imageUrl.trim() !== '') {
            finalImageUrl = imageUrl.trim();
            if (/^(javascript|data):/i.test(finalImageUrl) || /["']/.test(finalImageUrl)) {
                return res.status(400).json({ success: false, message: "Geçersiz resim URL'si." });
            }
            if (finalImageUrl.length > 1000) {
                return res.status(400).json({
                    success: false,
                    message: "Resim URL'si çok uzun. Maksimum 1000 karakter."
                });
            }
        }

        const isAvailableBool = isAvailable === true || isAvailable === 'true' || String(isAvailable).toLowerCase() === 'true';
        const isUzakMesafeBool = isUzakMesafe === true || isUzakMesafe === 'true' || isUzakMesafe === 1;
        let cargoWeightNum = parseFloat(cargoWeightDesi);
        if (isNaN(cargoWeightNum) || cargoWeightNum < 0) cargoWeightNum = 0;
        cargoWeightNum = Math.round(cargoWeightNum * 100) / 100;
        // Stok: -1 = sınırsız (varsayılan). Geçersiz/boş → -1
        let stockNum = -1;
        if (stockQuantity !== undefined && stockQuantity !== null && stockQuantity !== '') {
            stockNum = parseInt(stockQuantity);
            if (isNaN(stockNum) || stockNum < 0) stockNum = -1;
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
        const result = await db.execute(
            `INSERT INTO meals (seller_id, category, name, description, price, image_url, is_available, is_approved, is_uzak_mesafe, cargo_weight_desi, stock_quantity, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, false, ?, ?, ?, NOW(), NOW())`,
            [shopId, String(category).trim(), String(name).trim(), description ? String(description).trim() : null, priceNum, finalImageUrl, isAvailableBool, isUzakMesafeBool, cargoWeightNum, stockNum]
        );

        const insertId = (result && result.insertId != null) ? Number(result.insertId) : 0;

        // Favori restoran bildirimi: Bu satıcıyı favorileyen kullanıcılara "yeni ürün" bildirimi gönder
        try {
            const favs = await UserFavoriteSeller.findAll({ where: { seller_id: shopId }, attributes: ['user_id'] });
            const shop = await Seller.findByPk(shopId, { attributes: ['shop_name'] });
            const shopName = (shop && shop.shop_name) ? shop.shop_name : 'Restoran';
            const mealName = String(name).trim() || 'Yeni ürün';
            for (const fav of favs) {
                if (fav.user_id) {
                    await createNotification(
                        fav.user_id,
                        'info',
                        'Favori restoranınız yeni ürün ekledi',
                        shopName + ' "' + mealName + '" ürününü menüsüne ekledi. Menüyü inceleyebilirsiniz.',
                        shopId
                    );
                }
            }
        } catch (notifErr) {
            console.error('Favori bildirimi hatası:', notifErr);
        }

        if (global.io) {
            global.io.emit('menu_updated', { sellerId: shopId });
        }

        res.status(201).json({
            success: true,
            message: "Yemek başarıyla eklendi.",
            meal: {
                id: insertId,
                category, name, description, price: priceNum,
                imageUrl: finalImageUrl,
                isAvailable: isAvailableBool,
                isUzakMesafe: isUzakMesafeBool,
                cargoWeightDesi: cargoWeightNum,
                stockQuantity: stockNum,
                isApproved: false
            }
        });
    } catch (error) {
        console.error("POST /api/seller/menu hatası:", error);
        res.status(500).json({
            success: false,
            message: process.env.NODE_ENV === 'development' ? error.message : "Sunucu hatası."
        });
    }
});

router.put("/menu/:id", async (req, res) => {
    try {
        const mealId = parseInt(req.params.id);
        const userId = req.session.user.id;
        const { category, name, description, price, imageUrl, isAvailable, isUzakMesafe, cargoWeightDesi, stockQuantity } = req.body;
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
        const mealCheck = await db.query(
            "SELECT id FROM meals WHERE id = ? AND seller_id = ?",
            [mealId, shopId]
        );
        
        if (mealCheck.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Yemek bulunamadı veya size ait değil."
            });
        }
        
        const updateFields = [];
        const updateValues = [];
        
        if (category !== undefined) {
            updateFields.push("category = ?");
            updateValues.push(category);
        }
        if (name !== undefined) {
            updateFields.push("name = ?");
            updateValues.push(name);
        }
        if (description !== undefined) {
            updateFields.push("description = ?");
            updateValues.push(description);
        }
        if (price !== undefined) {
            const priceNum = parseFloat(price);
            if (isNaN(priceNum) || priceNum <= 0) {
                return res.status(400).json({ success: false, message: "Geçersiz fiyat. Fiyat 0'dan büyük bir sayı olmalıdır." });
            }
            updateFields.push("price = ?");
            updateValues.push(priceNum);
        }
        if (imageUrl !== undefined) {
            let finalImageUrl = null;
            if (imageUrl && typeof imageUrl === 'string' && imageUrl.trim() !== '') {
                finalImageUrl = imageUrl.trim();
                if (/^(javascript|data):/i.test(finalImageUrl) || /["']/.test(finalImageUrl)) {
                    return res.status(400).json({ success: false, message: "Geçersiz resim URL'si." });
                }
                if (finalImageUrl.length > 1000) {
                    return res.status(400).json({
                        success: false,
                        message: "Resim URL'si çok uzun. Maksimum 1000 karakter."
                    });
                }
            }
            updateFields.push("image_url = ?");
            updateValues.push(finalImageUrl);
        }
        if (isAvailable !== undefined) {
            updateFields.push("is_available = ?");
            updateValues.push(isAvailable);
        }
        if (isUzakMesafe !== undefined) {
            updateFields.push("is_uzak_mesafe = ?");
            updateValues.push(isUzakMesafe === true || isUzakMesafe === 'true' || isUzakMesafe === 1 ? 1 : 0);
        }
        if (cargoWeightDesi !== undefined) {
            let w = parseFloat(cargoWeightDesi);
            if (isNaN(w) || w < 0) w = 0;
            w = Math.round(w * 100) / 100;
            updateFields.push("cargo_weight_desi = ?");
            updateValues.push(w);
        }
        if (stockQuantity !== undefined) {
            // Boş → sınırsız (-1); geçersiz/negatif → -1
            let st = -1;
            if (stockQuantity !== null && stockQuantity !== '') {
                st = parseInt(stockQuantity);
                if (isNaN(st) || st < 0) st = -1;
            }
            updateFields.push("stock_quantity = ?");
            updateValues.push(st);
        }

        if (updateFields.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Güncellenecek alan belirtilmedi."
            });
        }
        
        updateValues.push(mealId, shopId);
        const updateQuery = `UPDATE meals SET ${updateFields.join(", ")}, updated_at = NOW() WHERE id = ? AND seller_id = ?`;
        await db.execute(updateQuery, updateValues);
        
        if (global.io) {
            global.io.emit('menu_updated', { sellerId: shopId });
        }

        res.json({ success: true, message: "Yemek başarıyla güncellendi." });
    } catch (error) {
        res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
});

router.delete("/menu/:id", async (req, res) => {
    try {
        const mealId = parseInt(req.params.id);
        const sellerId = req.session.user.id;
        
        const sellerQuery = await db.query(
            "SELECT id FROM sellers WHERE user_id = ?",
            [sellerId]
        );
        
        if (sellerQuery.length === 0) {
            return res.status(404).json({ success: false, message: "Satıcı kaydı bulunamadı." });
        }
        
        const shopId = sellerQuery[0].id;
        const mealCheck = await db.query(
            "SELECT id FROM meals WHERE id = ? AND seller_id = ?",
            [mealId, shopId]
        );
        
        if (mealCheck.length === 0) {
            return res.status(404).json({ success: false, message: "Yemek bulunamadı veya size ait değil." });
        }
        
        await db.execute("DELETE FROM meals WHERE id = ? AND seller_id = ?", [mealId, shopId]);
        
        if (global.io) {
            global.io.emit('menu_updated', { sellerId: shopId });
        }
        
        res.json({ success: true, message: "Yemek başarıyla silindi." });
    } catch (error) {
        res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
});

router.get("/earnings", async (req, res) => {
    try {
        const sellerId = req.session.user.id;
        const { period = 'month' } = req.query;
        
        const sellerQuery = await db.query(
            "SELECT id FROM sellers WHERE user_id = ?",
            [sellerId]
        );
        
        if (sellerQuery.length === 0) {
            return res.status(404).json({ success: false, message: "Satıcı kaydı bulunamadı." });
        }
        
        const shopId = sellerQuery[0].id;
        let dateFilter = '';
        if (period === 'day') {
            dateFilter = "DATE(o.created_at) = CURDATE()";
        } else if (period === 'week') {
            dateFilter = "o.created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)";
        } else if (period === 'month') {
            dateFilter = "o.created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)";
        }
        
        const query = `
            SELECT 
                COUNT(*) as total_orders,
                COALESCE(SUM(CASE WHEN o.status = 'delivered' THEN o.subtotal ELSE 0 END), 0) as total_revenue,
                COALESCE(SUM(CASE WHEN o.status = 'delivered' THEN o.delivery_fee ELSE 0 END), 0) as total_delivery_fees,
                COALESCE(SUM(CASE WHEN o.status = 'delivered' THEN o.discount_amount ELSE 0 END), 0) as total_discounts,
                -- Satıcının net kazancı: ürün toplamı - indirim (teslimat ücreti kuryenin/platformun payıdır, dahil edilmez)
                COALESCE(SUM(CASE WHEN o.status = 'delivered' THEN (o.subtotal - o.discount_amount) ELSE 0 END), 0) as total_earnings,
                COUNT(CASE WHEN o.status = 'delivered' THEN 1 END) as completed_orders,
                COUNT(CASE WHEN o.status = 'cancelled' THEN 1 END) as cancelled_orders
            FROM orders o
            WHERE o.seller_id = ?
            ${dateFilter ? `AND ${dateFilter}` : ''}
        `;
        
        const stats = await db.query(query, [shopId]);
        
        res.json({
            success: true,
            period: period,
            stats: {
                totalOrders: parseInt(stats[0].total_orders) || 0,
                totalRevenue: parseFloat(stats[0].total_revenue) || 0,
                totalDeliveryFees: parseFloat(stats[0].total_delivery_fees) || 0,
                totalDiscounts: parseFloat(stats[0].total_discounts) || 0,
                totalEarnings: parseFloat(stats[0].total_earnings) || 0,
                completedOrders: parseInt(stats[0].completed_orders) || 0,
                cancelledOrders: parseInt(stats[0].cancelled_orders) || 0
            }
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası."
        });
    }
});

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

router.get("/dashboard", async (req, res) => {
    try {
        const userId = req.session.user.id;
        const sellerQuery = await db.query(
            "SELECT id, shop_name, is_open FROM sellers WHERE user_id = ?",
            [userId]
        );
        
        if (sellerQuery.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Satıcı kaydı bulunamadı."
            });
        }
        
        const shopId = sellerQuery[0].id;
        const shopName = sellerQuery[0].shop_name;
        const userInfo = await db.query(
            "SELECT fullname FROM users WHERE id = ?",
            [userId]
        );
        const fullname = (userInfo && userInfo.length > 0) ? userInfo[0].fullname : '';
        const todayStats = await db.query(`
            SELECT 
                COUNT(CASE WHEN o.status IN ('pending', 'confirmed') THEN 1 END) as new_orders,
                COUNT(CASE WHEN o.status = 'delivered' THEN 1 END) as completed_orders,
                -- Net kazanç: ürün toplamı - indirim (teslimat ücreti hariç)
                COALESCE(SUM(CASE WHEN o.status = 'delivered' THEN (o.subtotal - o.discount_amount) ELSE 0 END), 0) as today_earnings,
                COALESCE(AVG(s.rating), 0) as shop_rating
            FROM orders o
            LEFT JOIN sellers s ON s.id = o.seller_id
            WHERE o.seller_id = ?
            AND DATE(o.created_at) = CURDATE()
        `, [shopId]);
        const recentOrders = await db.query(`
            SELECT 
                o.id,
                o.order_number,
                o.status,
                o.total_amount as total,
                o.discount_amount as discount,
                o.coupon_code,
                o.created_at as date,
                CONCAT(SUBSTRING(u.fullname, 1, 1), '*** ', SUBSTRING(u.fullname, -1)) as customer_name,
                GROUP_CONCAT(CONCAT(oi.quantity, ' x ', oi.meal_name) SEPARATOR ', ') as items
            FROM orders o
            INNER JOIN users u ON o.user_id = u.id
            LEFT JOIN order_items oi ON o.id = oi.order_id
            WHERE o.seller_id = ?
            GROUP BY o.id
            ORDER BY o.created_at DESC
            LIMIT 5
        `, [shopId]);
        
        const stats = todayStats[0] || {};
        
        res.json({
            success: true,
            shopName: shopName,
            isOpen: !!sellerQuery[0].is_open,
            fullname: fullname,
            stats: {
                newOrders: parseInt(stats.new_orders) || 0,
                completedOrders: parseInt(stats.completed_orders) || 0,
                todayEarnings: parseFloat(stats.today_earnings) || 0,
                shopRating: parseFloat(stats.shop_rating) || 0
            },
            recentOrders: recentOrders.map(order => ({
                id: order.id,
                orderNumber: order.order_number,
                customer: order.customer_name,
                items: order.items || 'Belirtilmemiş',
                total: parseFloat(order.total) || 0,
                discount: parseFloat(order.discount) || 0,
                couponCode: order.coupon_code || null,
                status: order.status,
                date: new Date(order.date).toLocaleString('tr-TR')
            }))
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası."
        });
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
            if (!emailRegex.test(email)) {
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
                    const verificationCode = Math.floor(100000 + Math.random() * 900000).toString();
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
            const { normalizeRegions } = require("../../lib/cargoGeo");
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
        if (logoUrl !== undefined) {
            if (logoUrl === null) {
                const currentSeller = await db.query(
                    "SELECT logo_url FROM sellers WHERE id = ?",
                    [shopId]
                );
                if (currentSeller && currentSeller.length > 0 && currentSeller[0].logo_url) {
                    const oldLogoUrl = currentSeller[0].logo_url;
                    try {
                        const fs = require('fs');
                        const path = require('path');
                        const oldFilePath = path.join(__dirname, '../../public', oldLogoUrl);
                        if (fs.existsSync(oldFilePath)) {
                            fs.unlinkSync(oldFilePath);
                        }
                    } catch (deleteError) {}
                }
            } else if (typeof logoUrl !== 'string' || /^(javascript|data):/i.test(logoUrl.trim()) || /["']/.test(logoUrl)) {
                return res.status(400).json({ success: false, message: "Geçersiz logo URL'si." });
            }
            updateFields.push("logo_url = ?");
            updateValues.push(logoUrl);
        }
        if (bannerUrl !== undefined) {
            if (bannerUrl === null) {
                const currentSeller = await db.query(
                    "SELECT banner_url FROM sellers WHERE id = ?",
                    [shopId]
                );
                if (currentSeller && currentSeller.length > 0 && currentSeller[0].banner_url) {
                    const oldBannerUrl = currentSeller[0].banner_url;
                    try {
                        const fs = require('fs');
                        const path = require('path');
                        const oldFilePath = path.join(__dirname, '../../public', oldBannerUrl);
                        if (fs.existsSync(oldFilePath)) {
                            fs.unlinkSync(oldFilePath);
                        }
                    } catch (deleteError) {}
                }
            } else if (typeof bannerUrl !== 'string' || /^(javascript|data):/i.test(bannerUrl.trim()) || /["']/.test(bannerUrl)) {
                return res.status(400).json({ success: false, message: "Geçersiz banner URL'si." });
            }
            updateFields.push("banner_url = ?");
            updateValues.push(bannerUrl);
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

router.get("/coupons", async (req, res) => {
    try {
        const userId = req.session.user.id;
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
        
        const sellerId = sellerQuery[0].id;
        const sql = `
            SELECT 
                id,
                code,
                description,
                discount_type,
                discount_value,
                min_order_amount,
                max_discount_amount,
                applicable_seller_ids,
                usage_limit,
                used_count,
                valid_from,
                valid_until,
                is_active,
                created_by,
                created_at
            FROM coupons
            WHERE (applicable_seller_ids IS NULL OR JSON_CONTAINS(applicable_seller_ids, ?))
            ORDER BY is_active DESC, created_at DESC
        `;
        
        const coupons = await db.query(sql, [JSON.stringify([sellerId])]);
        
        const formattedCoupons = coupons.map(c => {
            let applicableSellers = null;
            try {
                if (c.applicable_seller_ids) {
                    applicableSellers = JSON.parse(c.applicable_seller_ids);
                }
            } catch (e) {
                applicableSellers = null;
            }
            
            return {
                id: c.id,
                code: c.code,
                description: c.description || '',
                discountType: c.discount_type,
                discountValue: parseFloat(c.discount_value) || 0,
                minOrderAmount: parseFloat(c.min_order_amount) || 0,
                maxDiscountAmount: c.max_discount_amount ? parseFloat(c.max_discount_amount) : null,
                applicableSellerIds: applicableSellers,
                usageLimit: c.usage_limit,
                usedCount: c.used_count,
                validFrom: c.valid_from,
                validUntil: c.valid_until,
                isActive: c.is_active,
                createdAt: c.created_at,
                canEdit: c.created_by === userId
            };
        });
        
        res.json({ success: true, coupons: formattedCoupons });
    } catch (error) {
        res.status(500).json({ success: false, message: "Kuponlar yüklenemedi." });
    }
});

router.post("/coupons", async (req, res) => {
    try {
        const userId = req.session.user.id;
        const { code, description, discountType, discountValue, minOrderAmount, maxDiscountAmount, validDays } = req.body;
        
        if (!code || !discountValue) {
            return res.status(400).json({ success: false, message: "Kupon kodu ve indirim değeri gereklidir." });
        }
        const discountNum = parseFloat(discountValue);
        if (isNaN(discountNum) || discountNum <= 0) {
            return res.status(400).json({ success: false, message: "İndirim değeri 0'dan büyük olmalıdır." });
        }
        if (discountType === 'percentage' && discountNum > 100) {
            return res.status(400).json({ success: false, message: "Yüzde indirim 100'ü aşamaz." });
        }
        if (maxDiscountAmount !== undefined && maxDiscountAmount !== null && maxDiscountAmount !== '') {
            const maxDiscountNum = parseFloat(maxDiscountAmount);
            if (isNaN(maxDiscountNum) || maxDiscountNum < 0) {
                return res.status(400).json({ success: false, message: "Maksimum indirim tutarı negatif olamaz." });
            }
        }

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
        
        const sellerId = sellerQuery[0].id;
        const applicableSellerIds = JSON.stringify([sellerId]);
        // SQL injection önlemi: validDays parseInt ile sayıya dönüştürülüyor, sonra parametre olarak geçiliyor
        const safeValidDays = Math.max(1, Math.min(3650, parseInt(validDays) || 30));
        const sql = `
            INSERT INTO coupons
            (code, description, discount_type, discount_value, min_order_amount, max_discount_amount,
             applicable_seller_ids, valid_from, valid_until, created_by, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, NOW(), DATE_ADD(NOW(), INTERVAL ? DAY), ?, NOW(), NOW())
        `;
        
        await db.execute(sql, [
            code,
            description || null,
            discountType || 'fixed',
            discountValue,
            minOrderAmount || 0,
            maxDiscountAmount || null,
            applicableSellerIds,
            safeValidDays,
            userId
        ]);
        
        res.json({
            success: true,
            message: "Kupon başarıyla oluşturuldu."
        });
    } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({
                success: false,
                message: "Bu kupon kodu zaten kullanılıyor."
            });
        }
        res.status(500).json({
            success: false,
            message: "Kupon oluşturulamadı."
        });
    }
});

router.delete("/coupons/:id", async (req, res) => {
    try {
        const couponId = parseInt(req.params.id);
        const userId = req.session.user.id;

        const coupon = await Coupon.findOne({
            where: { id: couponId, created_by: userId }
        });

        if (!coupon) {
            return res.status(404).json({
                success: false,
                message: "Kupon bulunamadı veya bu kuponu silme yetkiniz yok."
            });
        }

        // Kullanılmış kuponlar silinemez — pasifleştir
        const usageCount = await CouponUsage.count({ where: { coupon_id: couponId } });
        if (usageCount > 0) {
            await coupon.update({ is_active: false });
            return res.json({
                success: true,
                message: `Bu kupon ${usageCount} kez kullanıldığı için muhasebe kaydı korunarak pasifleştirildi.`
            });
        }

        await coupon.destroy();

        res.json({
            success: true,
            message: "Kupon başarıyla silindi."
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Kupon silinirken bir hata oluştu."
        });
    }
});


router.put("/coupons/:id", async (req, res) => {
    try {
        const couponId = parseInt(req.params.id);
        const userId = req.session.user.id;
        const { code, description, discountType, discountValue, minOrderAmount, maxDiscountAmount, validDays, isActive } = req.body;

        if (!code || !discountValue) {
            return res.status(400).json({ success: false, message: "Kupon kodu ve indirim değeri gereklidir." });
        }
        const discountNumUpd = parseFloat(discountValue);
        if (isNaN(discountNumUpd) || discountNumUpd <= 0) {
            return res.status(400).json({ success: false, message: "İndirim değeri 0'dan büyük olmalıdır." });
        }
        if (discountType === 'percentage' && discountNumUpd > 100) {
            return res.status(400).json({ success: false, message: "Yüzde indirim 100'ü aşamaz." });
        }
        if (maxDiscountAmount !== undefined && maxDiscountAmount !== null && maxDiscountAmount !== '') {
            const maxDiscountNumUpd = parseFloat(maxDiscountAmount);
            if (isNaN(maxDiscountNumUpd) || maxDiscountNumUpd < 0) {
                return res.status(400).json({ success: false, message: "Maksimum indirim tutarı negatif olamaz." });
            }
        }

        const checkCouponQuery = await db.query(
            "SELECT id, valid_from FROM coupons WHERE id = ? AND created_by = ?",
            [couponId, userId]
        );

        if (checkCouponQuery.length === 0) {
            return res.status(404).json({ success: false, message: "Kupon bulunamadı veya bu kuponu düzenleme yetkiniz yok." });
        }

        // SQL injection önlemi: validDays parametre olarak geçiliyor
        const safeValidDays2 = validDays ? Math.max(1, Math.min(3650, parseInt(validDays) || 30)) : null;
        const sql = safeValidDays2
            ? `UPDATE coupons SET code=?, description=?, discount_type=?, discount_value=?, min_order_amount=?, max_discount_amount=?, is_active=?, valid_until=DATE_ADD(valid_from, INTERVAL ? DAY), updated_at=NOW() WHERE id=? AND created_by=?`
            : `UPDATE coupons SET code=?, description=?, discount_type=?, discount_value=?, min_order_amount=?, max_discount_amount=?, is_active=?, updated_at=NOW() WHERE id=? AND created_by=?`;

        const execParams = [
            code,
            description || null,
            discountType || 'fixed',
            discountValue,
            minOrderAmount || 0,
            maxDiscountAmount || null,
            isActive !== undefined ? (isActive ? 1 : 0) : 1
        ];
        if (safeValidDays2) execParams.push(safeValidDays2);
        execParams.push(couponId, userId);
        await db.execute(sql, execParams);

        res.json({ success: true, message: "Kupon başarıyla güncellendi." });
    } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({ success: false, message: "Bu kupon kodu zaten kullanılıyor." });
        }
        res.status(500).json({ success: false, message: "Kupon güncellenemedi." });
    }
});

router.options("/profile", (req, res) => {
    res.header("Access-Control-Allow-Methods", "GET, PUT, OPTIONS");
    res.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.sendStatus(200);
});

// --- Raporlar: Günlük/haftalık satış özeti ---
router.get("/reports/summary", async (req, res) => {
    try {
        const userId = req.session.user.id;
        const seller = await Seller.findOne({ where: { user_id: userId }, attributes: ['id'] });
        if (!seller) return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });
        const period = (req.query.period || '7').toLowerCase();
        const days = period === '30' ? 30 : 7;
        const since = new Date();
        since.setDate(since.getDate() - days);
        since.setHours(0, 0, 0, 0); // Günün başlangıcından itibaren say
        const orders = await Order.findAll({
            where: { seller_id: seller.id, created_at: { [Op.gte]: since }, status: { [Op.notIn]: ['cancelled', 'awaiting_payment', 'payment_failed'] } },
            attributes: ['id', 'total_amount', 'created_at']
        });
        const totalAmount = orders.reduce((sum, o) => sum + parseFloat(o.total_amount || 0), 0);
        res.json({
            success: true,
            summary: { orderCount: orders.length, totalAmount: Math.round(totalAmount * 100) / 100, days }
        });
    } catch (e) {
        console.error('Reports summary error:', e);
        res.status(500).json({ success: false, message: "Rapor yüklenemedi." });
    }
});

// --- Raporlar: Excel indirme (kendi siparişleri) ---
// Tarih aralığı sınırlı (parseExportDateRange) + satır sayısı MAX_EXPORT_ROWS ile sınırlı;
// içerik admin'in gördüğü satıcı raporuyla aynı yapıcıdan (buildSellerReport) üretilir.
router.get("/reports/export", exportLimiter, async (req, res) => {
    try {
        const userId = req.session.user.id;
        const seller = await Seller.findOne({ where: { user_id: userId }, attributes: ['id', 'shop_name'] });
        if (!seller) return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });

        const range = parseExportDateRange(req.query);
        if (range.error) return res.status(400).json({ success: false, message: range.error });
        const { start, end } = range;

        const report = await buildSellerReport(sequelize, {
            sellerId: seller.id, shopName: seller.shop_name, start, end
        });
        await writeReport(res, report);
    } catch (e) {
        console.error('Reports export error:', e);
        if (!res.headersSent) res.status(500).json({ success: false, message: "Rapor indirilemedi." });
    }
});

// --- Stok uyarısı: Düşük stoklu ürünler (stock_quantity >= 0 ve < eşik) ---
router.get("/reports/low-stock", async (req, res) => {
    try {
        const userId = req.session.user.id;
        const seller = await Seller.findOne({ where: { user_id: userId }, attributes: ['id'] });
        if (!seller) return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });
        const threshold = Math.max(0, parseInt(req.query.threshold, 10) || 5);
        const meals = await Meal.findAll({
            where: {
                seller_id: seller.id,
                stock_quantity: { [Op.gte]: 0, [Op.lt]: threshold }
            },
            attributes: ['id', 'name', 'stock_quantity', 'price']
        });
        res.json({ success: true, meals: meals.map(m => ({ id: m.id, name: m.name, stockQuantity: m.stock_quantity, price: m.price })) });
    } catch (e) {
        res.status(500).json({ success: false, message: "Stok listesi alınamadı." });
    }
});

// --- Toplu fiyat güncelleme: Tüm menüye yüzde artış/indirim ---
router.post("/menu/bulk-price", async (req, res) => {
    try {
        const userId = req.session.user.id;
        const seller = await Seller.findOne({ where: { user_id: userId }, attributes: ['id'] });
        if (!seller) return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });
        const percent = parseFloat(req.body.percent);
        if (typeof percent !== 'number' || isNaN(percent) || percent < -50 || percent > 100) {
            return res.status(400).json({ success: false, message: "Yüzde -50 ile 100 arasında olmalı (örn: 10 = %%10 artış)." });
        }
        const multiplier = 1 + percent / 100;
        if (!Number.isFinite(multiplier)) {
            return res.status(400).json({ success: false, message: "Geçersiz çarpan." });
        }
        // multiplier yukarıda doğrulanan sayısal `percent`ten türetildiği için güvenli (ham kullanıcı girdisi SQL'e gömülmüyor).
        const [updatedCount] = await Meal.update(
            { price: Sequelize.literal('price * ' + Number(multiplier)) },
            { where: { seller_id: seller.id, is_approved: true } }
        );
        res.json({ success: true, message: "Fiyatlar güncellendi.", percent, updatedCount });
    } catch (e) {
        console.error('Bulk price error:', e);
        res.status(500).json({ success: false, message: "Toplu fiyat güncellenemedi." });
    }
});

// ═══════════════════════════════════════════════════════════
// KENDİ KURYE YÖNETİMİ (Zincir Restoran)
// ═══════════════════════════════════════════════════════════

// Satıcının kendi kuryelerini listele
router.get("/own-couriers", async (req, res) => {
    try {
        const userId = req.session.user.id;
        const seller = await Seller.findOne({ where: { user_id: userId }, attributes: ['id', 'has_own_couriers'] });
        if (!seller) return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });
        if (!seller.has_own_couriers) {
            return res.json({ success: true, couriers: [], hasOwnCouriers: false, message: "Kendi kurye özelliği aktif değil." });
        }

        const couriers = await Courier.findAll({
            where: {
                [Op.or]: [
                    { seller_id: seller.id },
                    { invited_by_seller_id: seller.id, invite_status: 'pending' }
                ]
            },
            include: [{ model: User, as: 'user', attributes: ['id', 'fullname', 'email', 'phone', 'courier_status'] }],
            attributes: ['id', 'is_active', 'created_at', 'invite_status', 'seller_id']
        });

        const formatted = couriers.map(c => ({
            id: c.id,
            userId: c.user?.id || null,
            fullname: c.user?.fullname || 'İsimsiz',
            email: c.user?.email || '',
            phone: c.user?.phone || '',
            status: c.user?.courier_status || 'offline',
            isActive: !!c.is_active,
            inviteStatus: c.seller_id === seller.id ? 'accepted' : (c.invite_status || 'pending'),
            addedAt: c.created_at
        }));

        res.json({ success: true, couriers: formatted, hasOwnCouriers: true });
    } catch (error) {
        console.error('GET /own-couriers error:', error);
        res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
});

// E-posta ile kurye ekle (mevcut kurye hesabını satıcıya bağla)
router.post("/own-couriers", async (req, res) => {
    try {
        const userId = req.session.user.id;
        const { email } = req.body;
        if (!email || !email.trim()) {
            return res.status(400).json({ success: false, message: "E-posta adresi gereklidir." });
        }

        const seller = await Seller.findOne({ where: { user_id: userId }, attributes: ['id', 'has_own_couriers', 'shop_name'] });
        if (!seller) return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });
        if (!seller.has_own_couriers) {
            return res.status(400).json({ success: false, message: "Önce profil sayfasından 'Kendi Kuryem Var' seçeneğini aktifleştirin." });
        }

        // Kurye kullanıcısını bul
        const courierUser = await User.findOne({
            where: { email: email.trim().toLowerCase(), role: 'courier' },
            attributes: ['id', 'fullname', 'email']
        });
        if (!courierUser) {
            return res.status(404).json({
                success: false,
                message: "Bu e-posta ile kayıtlı bir kurye hesabı bulunamadı. Kuryenin önce platforma kayıt olması gerekir."
            });
        }

        // Kurye kaydını bul
        // GÜVENLİK: seller_id artık burada DİREKT set EDİLMİYOR — satıcı bir kuryeyi rızası
        // olmadan kadrosuna kilitleyebiliyordu. Bunun yerine bir davet (invite_status='pending')
        // oluşturulur; kurye onaylamadan seller_id set edilmez.
        let courier = await Courier.findOne({ where: { user_id: courierUser.id }, attributes: ['id', 'seller_id', 'is_active', 'invite_status', 'invited_by_seller_id'] });
        if (!courier) {
            // Kurye kaydı yoksa davet olarak oluştur
            courier = await Courier.create({
                user_id: courierUser.id,
                seller_id: null,
                is_active: true,
                invite_status: 'pending',
                invited_by_seller_id: seller.id
            });
        } else {
            if (courier.seller_id && courier.seller_id !== seller.id) {
                return res.status(400).json({
                    success: false,
                    message: "Bu kurye zaten başka bir restorana bağlı. Bir kurye sadece bir restorana bağlı olabilir."
                });
            }
            if (courier.seller_id === seller.id) {
                // Zaten kabul edilmiş — idempotent başarı döndür (çifte submit koruması)
                return res.json({
                    success: true,
                    message: `${courierUser.fullname || courierUser.email} zaten kurye kadronuzda kayıtlı.`,
                    courier: { id: courier.id, userId: courierUser.id, fullname: courierUser.fullname, email: courierUser.email },
                    alreadyExists: true
                });
            }
            if (courier.invite_status === 'pending' && courier.invited_by_seller_id && courier.invited_by_seller_id !== seller.id) {
                return res.status(400).json({
                    success: false,
                    message: "Bu kurye başka bir restorandan bekleyen bir davete sahip."
                });
            }
            if (courier.invite_status === 'pending' && courier.invited_by_seller_id === seller.id) {
                return res.json({
                    success: true,
                    message: `${courierUser.fullname || courierUser.email}'e davet zaten gönderildi, kuryenin onayı bekleniyor.`,
                    courier: { id: courier.id, userId: courierUser.id, fullname: courierUser.fullname, email: courierUser.email },
                    inviteStatus: 'pending'
                });
            }
            await Courier.update(
                { invite_status: 'pending', invited_by_seller_id: seller.id },
                { where: { id: courier.id } }
            );
        }

        // Kuryeye davet bildirimi gönder — seller_id, kurye kabul edene kadar set edilmiyor
        // (kurye tarafı kabul/red endpoint'i routes/api/courier.js kapsamında, ayrı eklenmelidir).
        const { createNotification } = require("../../lib/notificationHelper");
        createNotification(
            courierUser.id,
            'info',
            'Restoran Daveti',
            `${seller.shop_name} sizi kurye kadrosuna eklemek istiyor. Kabul etmek için kurye panelinizi kontrol edin.`,
            seller.id
        ).catch(() => {});

        res.json({
            success: true,
            message: `${courierUser.fullname || courierUser.email}'e davet gönderildi. Kuryenin onayı bekleniyor.`,
            inviteStatus: 'pending',
            courier: {
                id: courier.id,
                userId: courierUser.id,
                fullname: courierUser.fullname,
                email: courierUser.email
            }
        });
    } catch (error) {
        console.error('POST /own-couriers error:', error);
        res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
});

// Kuryeyi kadrodan çıkar (seller_id'yi null yapar, kurye platform kuryesi olur)
router.delete("/own-couriers/:id", async (req, res) => {
    try {
        const userId = req.session.user.id;
        const courierId = parseInt(req.params.id);

        const seller = await Seller.findOne({ where: { user_id: userId }, attributes: ['id', 'shop_name'] });
        if (!seller) return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });

        const courier = await Courier.findOne({
            where: {
                id: courierId,
                [Op.or]: [
                    { seller_id: seller.id },
                    { invited_by_seller_id: seller.id, invite_status: 'pending' }
                ]
            },
            include: [{ model: User, as: 'user', attributes: ['id', 'fullname'] }]
        });
        if (!courier) {
            return res.status(404).json({ success: false, message: "Bu kurye kadronuzda veya bekleyen davetlerinizde bulunamadı." });
        }

        await Courier.update(
            { seller_id: null, invite_status: 'none', invited_by_seller_id: null },
            { where: { id: courierId } }
        );

        // Kuryeye bildirim gönder
        if (courier.user) {
            const { createNotification } = require("../../lib/notificationHelper");
            createNotification(
                courier.user.id,
                'info',
                'Restoran Bağlantısı Kaldırıldı',
                `${seller.shop_name} restoranının kurye kadrosundan çıkarıldınız. Artık platform kuryesi olarak çalışabilirsiniz.`,
                seller.id
            ).catch(() => {});
        }

        res.json({
            success: true,
            message: `${courier.user?.fullname || 'Kurye'} kadronuzdan çıkarıldı.`
        });
    } catch (error) {
        console.error('DELETE /own-couriers error:', error);
        res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
});

module.exports = router;

