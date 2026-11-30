const express=require("express");
const router=express.Router();
const db=require("../../config/database");
const { requireRole }=require("../../middleware/auth");
const bcrypt=require("bcryptjs");
const { User, Address, Order, Review, Seller, WalletTransaction } = require("../../models");
const { Iyzipay, getIyzipay } = require("../../lib/iyzicoClient");
const { strictLimiter } = require("../../middleware/security");

const { Op } = require('sequelize');
const iyzicoCards = require("../../lib/iyzicoCards");
const { recalculateSellerRatings } = require("../../lib/sellerRatingHelper");
const { validatePassword } = require("../../lib/passwordPolicy");

router.get("/profile", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        if (!userId) {
            return res.status(400).json({
                success: false,
                message: "Kullanıcı ID bulunamadı."
            });
        }
        const user = await User.findByPk(userId, {
            attributes: ['id', 'email', 'fullname', 'phone', 'role', 'created_at']
        });
        if (!user) {
            return res.status(404).json({
                success: false,
                message: "Kullanıcı bulunamadı."
            });
        }
        res.json({
            success: true,
            user: {
                id: user.id,
                email: user.email,
                fullname: user.fullname,
                phone: user.phone,
                role: user.role,
                createdAt: user.created_at
            }
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

router.put("/profile", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const { fullname, phone } = req.body;
        if (!fullname || !fullname.trim()) {
            return res.status(400).json({
                success: false,
                message: "Ad soyad gereklidir."
            });
        }
        const updateData = { fullname: fullname.trim() };
        if (phone) {
            updateData.phone = phone.trim();
        }
        await User.update(updateData, { where: { id: userId } });

        // db.query yerine ORM kullan — güvenli ve tip garantili
        const updatedUser = await User.findByPk(userId, {
            attributes: ['id', 'email', 'fullname', 'phone', 'role']
        });
        if (updatedUser) {
            req.session.user.fullname = updatedUser.fullname;
            req.session.user.phone   = updatedUser.phone;
        }
        res.json({
            success: true,
            message: "Profil bilgileri başarıyla güncellendi.",
            user: updatedUser ? { id: updatedUser.id, email: updatedUser.email, fullname: updatedUser.fullname, phone: updatedUser.phone, role: updatedUser.role } : {}
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

router.get("/addresses", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const query = `
            SELECT 
                id,
                title,
                district,
                city,
                full_address,
                is_default,
                created_at
            FROM addresses
            WHERE user_id = ?
            ORDER BY is_default DESC, created_at DESC
        `;
        const addresses = await db.query(query, [userId]);
        const formattedAddresses = addresses.map(addr => {
            const fullDetail = addr.full_address || `${addr.district || ''}, ${addr.city || ''}`.replace(/^,\s*|,\s*$/g, '');
            let shortDetail;
            if (fullDetail.length > 50) {
                shortDetail = fullDetail.substring(0, 50) + '...';
            } else {
                shortDetail = fullDetail;
            }
            return {
                id: addr.id,
                title: addr.title || "Adres",
                detail: shortDetail,
                isDefault: addr.is_default === 1 || addr.is_default === true,
                district: addr.district,
                city: addr.city,
                fullDetail: fullDetail
            };
        });
        res.json({
            success: true,
            data: formattedAddresses
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

router.post("/addresses", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const { title, district, city, detail, isDefault, latitude, longitude } = req.body;
        if (!title || !district || !city || !detail) {
            return res.status(400).json({
                success: false,
                message: "Tüm adres alanları gereklidir."
            });
        }
        if (isDefault) {
            await db.execute(
                "UPDATE addresses SET is_default = 0 WHERE user_id = ?",
                [userId]
            );
        }
        const fullAddress = `${detail.trim()}, ${district.trim()}, ${city.trim()}`;
        let defaultFlag = isDefault ? 1 : 0;
        const latValue = latitude !== undefined && latitude !== null && latitude !== '' ? parseFloat(latitude) : null;
        const lngValue = longitude !== undefined && longitude !== null && longitude !== '' ? parseFloat(longitude) : null;

        if (latValue !== null && Number.isNaN(latValue)) {
            return res.status(400).json({ success: false, message: "Geçersiz enlem bilgisi." });
        }

        if (lngValue !== null && Number.isNaN(lngValue)) {
            return res.status(400).json({ success: false, message: "Geçersiz boylam bilgisi." });
        }

        const now = new Date();
        const result = await db.execute(
            `INSERT INTO addresses (user_id, title, district, city, full_address, latitude, longitude, is_default, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [userId, title.trim(), district.trim(), city.trim(), fullAddress, latValue, lngValue, defaultFlag, now, now]
        );
        res.json({
            success: true,
            message: "Yeni adres başarıyla kaydedildi.",
            addressId: result.insertId
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

router.put("/addresses/:id", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const addressId = parseInt(req.params.id);
        const { title, district, city, detail, isDefault, latitude, longitude } = req.body;
        const addressCheck = await db.query(
            "SELECT id FROM addresses WHERE id = ? AND user_id = ?",
            [addressId, userId]
        );
        if (addressCheck.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Adres bulunamadı veya size ait değil."
            });
        }
        if (isDefault) {
            await db.execute(
                "UPDATE addresses SET is_default = 0 WHERE user_id = ? AND id != ?",
                [userId, addressId]
            );
        }
        let updateFields = [];
        let updateValues = [];
        if (title) {
            updateFields.push("title = ?");
            updateValues.push(title.trim());
        }
        if (district) {
            updateFields.push("district = ?");
            updateValues.push(district.trim());
        }
        if (city) {
            updateFields.push("city = ?");
            updateValues.push(city.trim());
        }
        if (detail) {
            const fullAddress = `${detail.trim()}, ${district || ''}, ${city || ''}`.replace(/^,\s*|,\s*$/g, '');
            updateFields.push("full_address = ?");
            updateValues.push(fullAddress);
        }
        if (isDefault !== undefined) {
            updateFields.push("is_default = ?");
            updateValues.push(isDefault ? 1 : 0);
        }
        // Koordinat güncelleme (harita konum seçiminde)
        if (latitude !== undefined && latitude !== null && latitude !== '') {
            const latVal = parseFloat(latitude);
            if (!isNaN(latVal) && latVal >= -90 && latVal <= 90) {
                updateFields.push("latitude = ?");
                updateValues.push(latVal);
            }
        }
        if (longitude !== undefined && longitude !== null && longitude !== '') {
            const lngVal = parseFloat(longitude);
            if (!isNaN(lngVal) && lngVal >= -180 && lngVal <= 180) {
                updateFields.push("longitude = ?");
                updateValues.push(lngVal);
            }
        }
        if (updateFields.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Güncellenecek alan bulunamadı."
            });
        }
        updateValues.push(addressId);
        await db.execute(
            `UPDATE addresses SET ${updateFields.join(', ')} WHERE id = ?`,
            updateValues
        );
        res.json({
            success: true,
            message: "Adres başarıyla güncellendi."
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

router.delete("/addresses/:id", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const addressId = parseInt(req.params.id);
        const addressCheck = await db.query(
            "SELECT id FROM addresses WHERE id = ? AND user_id = ?",
            [addressId, userId]
        );
        if (addressCheck.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Adres bulunamadı veya size ait değil."
            });
        }
        await db.execute(
            "DELETE FROM addresses WHERE id = ? AND user_id = ?",
            [addressId, userId]
        );
        res.json({
            success: true,
            message: "Adres başarıyla silindi."
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

router.get("/wallet", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;

        // Gerçek bakiyeyi veritabanından oku
        const user = await User.findByPk(userId, { attributes: ['wallet_balance'] });
        const balance = user ? parseFloat(user.wallet_balance) || 0 : 0;

        // Son 20 işlem geçmişi
        let transactions = [];
        try {
            transactions = await WalletTransaction.findAll({
                where: { user_id: userId },
                order: [['created_at', 'DESC']],
                limit: 20,
                attributes: ['id', 'transaction_type', 'amount', 'balance_after', 'description', 'created_at']
            });
        } catch (txErr) {
            // Tablo henüz oluşmamışsa sessiz geç
        }
        
        const couponsSql = `
            SELECT 
                id,
                code,
                description,
                discount_type,
                discount_value,
                min_order_amount,
                max_discount_amount,
                applicable_seller_ids,
                valid_from,
                valid_until
            FROM coupons
            WHERE is_active = TRUE
            AND NOW() >= valid_from
            AND NOW() <= valid_until
            AND (usage_limit = -1 OR used_count < usage_limit)
            ORDER BY created_at DESC
        `;
        const coupons = await db.query(couponsSql);
        
        const formattedCoupons = await Promise.all(coupons.map(async (c) => {
            let applicableSellers = null;
            let sellerNames = [];
            try {
                if (c.applicable_seller_ids) {
                    applicableSellers = JSON.parse(c.applicable_seller_ids);
                    if (applicableSellers && applicableSellers.length > 0) {
                        const placeholders = applicableSellers.map(() => '?').join(',');
                        const sellersQuery = `SELECT id, shop_name FROM sellers WHERE id IN (${placeholders}) AND is_active = 1`;
                        const sellers = await db.query(sellersQuery, applicableSellers);
                        sellerNames = sellers.map(s => ({ id: s.id, name: s.shop_name }));
                    }
                } else {
                    sellerNames = null;
                }
            } catch (e) {
                applicableSellers = null;
                sellerNames = null;
            }
            let maxDiscountAmount = c.max_discount_amount ? parseFloat(c.max_discount_amount) : null;
            return {
                id: c.id,
                code: c.code,
                description: c.description || '',
                discountType: c.discount_type,
                discountValue: parseFloat(c.discount_value) || 0,
                minOrderAmount: parseFloat(c.min_order_amount) || 0,
                maxDiscountAmount: maxDiscountAmount,
                applicableSellerIds: applicableSellers,
                applicableSellers: sellerNames,
                validFrom: c.valid_from,
                validUntil: c.valid_until
            };
        }));
        res.json({
            success: true,
            data: {
                balance: balance,
                transactions: transactions.map(t => ({
                    id: t.id,
                    type: t.transaction_type,
                    amount: parseFloat(t.amount),
                    balanceAfter: parseFloat(t.balance_after),
                    description: t.description,
                    createdAt: t.created_at
                })),
                coupons: formattedCoupons
            }
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

// --- CÜZDAN PARA YÜKLEME (iyzico ile) ---
router.post("/wallet/topup", requireRole('buyer'), strictLimiter, async (req, res) => {
    try {
        const userId = req.session.user.id;
        const { amount, cardData, savedCardId, savedCardCvc } = req.body;

        // Tutar validasyonu
        const topupAmount = parseFloat(amount);
        if (!topupAmount || topupAmount < 10 || topupAmount > 5000) {
            return res.status(400).json({
                success: false,
                message: "Yükleme tutarı 10₺ ile 5.000₺ arasında olmalıdır."
            });
        }
        const roundedAmount = Math.round(topupAmount * 100) / 100;

        // iyzico API anahtarları kontrolü
        if (!process.env.IYZICO_API_KEY || !process.env.IYZICO_SECRET_KEY) {
            return res.status(500).json({
                success: false,
                message: "Ödeme sistemi yapılandırması eksik."
            });
        }

        // Kart bilgilerini hazırla (yeni kart veya kayıtlı kart)
        let paymentCard = null;
        if (savedCardId) {
            const built = await iyzicoCards.buildPaymentCardFromSaved({ db, savedCardId, userId, cvc: savedCardCvc });
            if (built.error) {
                return res.status(400).json({ success: false, message: built.error });
            }
            paymentCard = built.paymentCard;
        } else if (cardData) {
            if (!cardData.cardHolderName || !cardData.cardNumber || !cardData.expireMonth || !cardData.expireYear || !cardData.cvc) {
                return res.status(400).json({ success: false, message: "Kart bilgileri eksik." });
            }
            paymentCard = {
                cardHolderName: String(cardData.cardHolderName),
                cardNumber: String(cardData.cardNumber).replace(/\s/g, ""),
                expireMonth: String(cardData.expireMonth).padStart(2, '0'),
                expireYear: String(cardData.expireYear).slice(-2),
                cvc: String(cardData.cvc),
                registerCard: '0'
            };
        } else {
            return res.status(400).json({ success: false, message: "Ödeme için kart bilgisi gerekli." });
        }

        // Kullanıcı bilgilerini al
        const buyerUser = await User.findByPk(userId, {
            attributes: ['fullname', 'phone', 'email', 'created_at', 'wallet_balance']
        });
        if (!buyerUser) {
            return res.status(404).json({ success: false, message: "Kullanıcı bulunamadı." });
        }

        const fullname = (buyerUser.fullname || "Musteri").trim();
        const [firstName, ...surnameParts] = fullname.split(" ");
        const surname = surnameParts.length ? surnameParts.join(" ") : "Musteri";
        const gsmNumber = (buyerUser.phone || "+905555555555").startsWith("+")
            ? buyerUser.phone
            : `+9${(buyerUser.phone || "05555555555").replace(/\D/g, "")}`;

        // iyzico ödeme isteği
        const conversationId = `TOPUP-${userId}-${Date.now()}`;
        const paymentRequest = {
            locale: Iyzipay.LOCALE.TR,
            conversationId,
            price: roundedAmount.toFixed(2),
            paidPrice: roundedAmount.toFixed(2),
            currency: Iyzipay.CURRENCY.TRY,
            installment: "1",
            basketId: `WALLET-${userId}-${Date.now()}`,
            paymentChannel: Iyzipay.PAYMENT_CHANNEL.WEB,
            paymentGroup: Iyzipay.PAYMENT_GROUP.PRODUCT,
            paymentCard,
            buyer: {
                id: String(userId),
                name: firstName || "Musteri",
                surname,
                gsmNumber,
                email: buyerUser.email || "test@example.com",
                identityNumber: "11111111111",
                lastLoginDate: new Date().toISOString().replace("T", " ").slice(0, 19),
                registrationDate: new Date(buyerUser.created_at || Date.now()).toISOString().replace("T", " ").slice(0, 19),
                registrationAddress: "Turkiye",
                ip: req.ip || "85.34.78.112",
                city: "Istanbul",
                country: "Turkey",
                zipCode: "34000"
            },
            shippingAddress: {
                contactName: fullname,
                city: "Istanbul",
                country: "Turkey",
                address: "Turkiye",
                zipCode: "34000"
            },
            billingAddress: {
                contactName: fullname,
                city: "Istanbul",
                country: "Turkey",
                address: "Turkiye",
                zipCode: "34000"
            },
            basketItems: [
                {
                    id: `TOPUP-${Date.now()}`,
                    name: "Cüzdan Para Yükleme",
                    category1: "Cüzdan",
                    itemType: Iyzipay.BASKET_ITEM_TYPE.VIRTUAL,
                    price: roundedAmount.toFixed(2)
                }
            ]
        };

        const paymentResult = await new Promise((resolve, reject) => {
            getIyzipay().payment.create(paymentRequest, (err, result) => {
                if (err) return reject(err);
                return resolve(result);
            });
        });

        if (!paymentResult || paymentResult.status !== "success") {
            return res.status(400).json({
                success: false,
                message: paymentResult?.errorMessage || "Ödeme başarısız oldu. Lütfen kart bilgilerinizi kontrol edin."
            });
        }

        // Ödeme başarılı — bakiyeyi atomik olarak güncelle
        const { sequelize } = require("../../models");
        const t = await sequelize.transaction();
        try {
            // Bakiyeyi güncelle
            await sequelize.query(
                `UPDATE users SET wallet_balance = wallet_balance + ? WHERE id = ?`,
                { replacements: [roundedAmount, userId], transaction: t }
            );

            // Güncel bakiyeyi oku
            const [[updatedUser]] = await sequelize.query(
                `SELECT wallet_balance FROM users WHERE id = ?`,
                { replacements: [userId], transaction: t }
            );
            const newBalance = parseFloat(updatedUser.wallet_balance);

            // İşlem kaydı oluştur
            await WalletTransaction.create({
                user_id: userId,
                transaction_type: 'deposit',
                amount: roundedAmount,
                balance_after: newBalance,
                description: `Cüzdana ${roundedAmount.toFixed(2)} TL yüklendi (iyzico)`
            }, { transaction: t });

            await t.commit();

            res.json({
                success: true,
                message: `${roundedAmount.toFixed(2)} TL başarıyla cüzdanınıza yüklendi.`,
                data: {
                    newBalance,
                    amount: roundedAmount
                }
            });
        } catch (dbErr) {
            await t.rollback();
            console.error('[Wallet Topup] DB transaction hatası:', dbErr);
            res.status(500).json({
                success: false,
                message: "Ödeme alındı ancak bakiye güncellenirken hata oluştu. Lütfen destek ile iletişime geçin."
            });
        }
    } catch (error) {
        console.error('[Wallet Topup] Hata:', error);
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

router.put("/password", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const { currentPassword, newPassword } = req.body;
        if (!currentPassword || !newPassword) {
            return res.status(400).json({
                success: false,
                message: "Mevcut şifre ve yeni şifre gereklidir."
            });
        }
        const pwCheck = validatePassword(newPassword);
        if (!pwCheck.ok) {
            return res.status(400).json({
                success: false,
                message: pwCheck.message
            });
        }
        if (currentPassword === newPassword) {
            return res.status(400).json({
                success: false,
                message: "Yeni şifre mevcut şifreden farklı olmalıdır."
            });
        }
        // User modelinde password defaultScope ile dışlanır; burada şifre karşılaştırması
        // gerektiği için withPassword scope'u açıkça kullanılır.
        const user = await User.scope('withPassword').findByPk(userId, {
            attributes: ['id', 'password']
        });
        if (!user) {
            return res.status(404).json({
                success: false,
                message: "Kullanıcı bulunamadı."
            });
        }
        const isPasswordValid = await bcrypt.compare(currentPassword, user.password);
        if (!isPasswordValid) {
            return res.status(401).json({
                success: false,
                message: "Mevcut şifre yanlış."
            });
        }
        const hashedPassword = await bcrypt.hash(newPassword, 10);
        await user.update({ password: hashedPassword });

        // Şifre değişti — mevcut oturumu güvenlik için geçersiz kıl, yeniden giriş zorunlu
        req.session.destroy(() => {});

        res.json({
            success: true,
            message: "Şifre başarıyla değiştirildi. Güvenliğiniz için tekrar giriş yapmanız gerekiyor."
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

router.get("/payment-cards", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        try {
            const query = `
                SELECT
                    id,
                    card_name,
                    card_number,
                    iyzico_card_token,
                    card_expiry_month,
                    card_expiry_year,
                    is_default,
                    created_at
                FROM payment_cards
                WHERE user_id = ?
                ORDER BY is_default DESC, created_at DESC
            `;
            
            const cards = await db.query(query, [userId]);
            
            const formattedCards = cards.map(card => {
                // Tam kart numarası okunmaz/çözülmez — yalnızca son 4 hane (card_number kolonu) kullanılır
                const lastFour = card.card_number ? String(card.card_number).slice(-4) : "****";
                const maskedNumber = "**** **** **** " + lastFour;
                return {
                    id: card.id,
                    cardName: card.card_name || "Kart",
                    cardNumber: maskedNumber,
                    cardLastFour: lastFour,
                    expiryMonth: card.card_expiry_month,
                    expiryYear: card.card_expiry_year,
                    isDefault: card.is_default === 1 || card.is_default === true,
                    // Token'lı (iyzico kasasında) kartlarda ödeme için CVC gerekmez
                    isTokenized: !!card.iyzico_card_token
                };
            });
            res.json({
                success: true,
                data: formattedCards
            });
        } catch (tableError) {
            if (tableError.message.includes("doesn't exist") || tableError.message.includes("Unknown column")) {
                res.json({
                    success: true,
                    data: []
                });
            } else {
                throw tableError;
            }
        }
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

router.post("/payment-cards", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const { cardName, cardNumber, expiryMonth, expiryYear, cvc, isDefault } = req.body;
        if (!cardName || !cardNumber || !expiryMonth || !expiryYear) {
            return res.status(400).json({
                success: false,
                message: "Tüm kart bilgileri gereklidir."
            });
        }
        const cleanCardNumber = String(cardNumber).replace(/\s/g, '');
        if (!/^\d{13,19}$/.test(cleanCardNumber)) {
            return res.status(400).json({
                success: false,
                message: "Geçersiz kart numarası."
            });
        }
        const em = parseInt(expiryMonth, 10);
        const ey = parseInt(expiryYear, 10);
        if (!(em >= 1 && em <= 12) || !(ey >= 0 && ey <= 2100)) {
            return res.status(400).json({ success: false, message: "Geçersiz son kullanma tarihi." });
        }
        if (!iyzicoCards.isConfigured()) {
            return res.status(503).json({ success: false, message: "Kart kaydetme şu an kullanılamıyor (ödeme sistemi yapılandırması eksik)." });
        }

        // GÜVENLİK (PCI-DSS): Kart numarası bizim DB'mizde saklanmaz (şifreli de olsa).
        // Kart iyzico kasasına kaydedilir; biz yalnızca token + son 4 hane tutarız. CVC hiçbir zaman saklanmaz.
        const buyerUser = await User.findByPk(userId, { attributes: ['email'] });
        const [keyRows] = await db.pool.query(
            "SELECT iyzico_card_user_key FROM payment_cards WHERE user_id = ? AND iyzico_card_user_key IS NOT NULL LIMIT 1",
            [userId]
        );
        let stored;
        try {
            stored = await iyzicoCards.storeCard({
                userId,
                email: buyerUser ? buyerUser.email : null,
                cardUserKey: keyRows && keyRows[0] ? keyRows[0].iyzico_card_user_key : null,
                card: {
                    cardAlias: String(cardName).trim(),
                    cardHolderName: String(cardName).trim(),
                    cardNumber: cleanCardNumber,
                    expireMonth: em,
                    expireYear: ey
                }
            });
        } catch (iyzErr) {
            return res.status(400).json({ success: false, message: iyzErr.message || "Kart kaydedilemedi. Bilgileri kontrol edin." });
        }

        if (isDefault) {
            await db.execute("UPDATE payment_cards SET is_default = 0 WHERE user_id = ?", [userId]);
        }
        const result = await db.execute(
            `INSERT INTO payment_cards (user_id, card_name, card_number, iyzico_card_user_key, iyzico_card_token, card_expiry_month, card_expiry_year, is_default)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [userId, String(cardName).trim(), stored.lastFourDigits, stored.cardUserKey, stored.cardToken, em, ey, isDefault ? 1 : 0]
        );
        res.json({
            success: true,
            message: "Ödeme kartı başarıyla kaydedildi.",
            cardId: result.insertId
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

router.put("/payment-cards/:id", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const cardId = parseInt(req.params.id, 10);
        if (!cardId || Number.isNaN(cardId)) {
            return res.status(400).json({ success: false, message: "Geçersiz kart ID." });
        }
        const { cardName, expiryMonth, expiryYear, isDefault } = req.body;
        if (!cardName || !expiryMonth || !expiryYear) {
            return res.status(400).json({
                success: false,
                message: "Kart adı ve son kullanma tarihi gereklidir."
            });
        }
        const em = parseInt(expiryMonth, 10);
        const ey = parseInt(expiryYear, 10);
        if (em < 1 || em > 12 || ey < 2000 || ey > 2100) {
            return res.status(400).json({ success: false, message: "Geçersiz son kullanma tarihi." });
        }
        const def = isDefault ? 1 : 0;
        if (def) {
            await db.execute(
                "UPDATE payment_cards SET is_default = 0 WHERE user_id = ?",
                [userId]
            );
        }
        const upd = await db.execute(
            `UPDATE payment_cards SET card_name = ?, card_expiry_month = ?, card_expiry_year = ?, is_default = ?
             WHERE id = ? AND user_id = ?`,
            [cardName.trim(), em, ey, def, cardId, userId]
        );
        if (!upd || upd.affectedRows === 0) {
            return res.status(404).json({
                success: false,
                message: "Kart bulunamadı veya size ait değil."
            });
        }
        res.json({ success: true, message: "Kart güncellendi." });
    } catch (error) {
        if (error.message && (error.message.includes("doesn't exist") || error.message.includes("Unknown column"))) {
            return res.status(404).json({ success: false, message: "Kart kaydı bulunamadı." });
        }
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

router.delete("/payment-cards/:id", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const cardId = parseInt(req.params.id, 10);
        if (!cardId || Number.isNaN(cardId)) {
            return res.status(400).json({ success: false, message: "Geçersiz kart ID." });
        }
        const [cardRows] = await db.pool.query(
            "SELECT iyzico_card_user_key, iyzico_card_token FROM payment_cards WHERE id = ? AND user_id = ? LIMIT 1",
            [cardId, userId]
        );
        const del = await db.execute(
            "DELETE FROM payment_cards WHERE id = ? AND user_id = ?",
            [cardId, userId]
        );
        if (del && del.affectedRows > 0 && cardRows && cardRows[0] && cardRows[0].iyzico_card_token) {
            iyzicoCards.deleteCard({
                cardUserKey: cardRows[0].iyzico_card_user_key,
                cardToken: cardRows[0].iyzico_card_token
            }).catch((e) => console.error('[payment-cards] iyzico kart silme hatası:', e.message));
        }
        if (!del || del.affectedRows === 0) {
            return res.status(404).json({
                success: false,
                message: "Kart bulunamadı veya size ait değil."
            });
        }
        res.json({ success: true, message: "Kart silindi." });
    } catch (error) {
        if (error.message && (error.message.includes("doesn't exist") || error.message.includes("Unknown column"))) {
            return res.status(404).json({ success: false, message: "Kart kaydı bulunamadı." });
        }
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

router.get("/coupons/active", requireRole('buyer'), async (req, res) => {
    try {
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
                valid_from,
                valid_until
            FROM coupons
            WHERE is_active = TRUE
            AND NOW() >= valid_from
            AND NOW() <= valid_until
            AND (usage_limit = -1 OR used_count < usage_limit)
            ORDER BY created_at DESC
            LIMIT 10
        `;
        const coupons = await db.query(sql);
        
        const formattedCoupons = coupons.map(c => {
            let applicableSellers = null;
            try {
                if (c.applicable_seller_ids) {
                    applicableSellers = typeof c.applicable_seller_ids === 'string'
                        ? JSON.parse(c.applicable_seller_ids)
                        : c.applicable_seller_ids;
                }
            } catch (e) {
                applicableSellers = null;
            }
            let maxDiscountAmount = c.max_discount_amount ? parseFloat(c.max_discount_amount) : null;
            return {
                id: c.id,
                code: c.code,
                description: c.description || '',
                discountType: c.discount_type,
                discountValue: parseFloat(c.discount_value) || 0,
                minOrderAmount: parseFloat(c.min_order_amount) || 0,
                maxDiscountAmount: maxDiscountAmount,
                applicableSellerIds: applicableSellers,
                validFrom: c.valid_from,
                validUntil: c.valid_until
            };
        });
        res.json({ success: true, coupons: formattedCoupons });
    } catch (error) {
        res.status(500).json({ success: false, message: "Kuponlar yüklenemedi." });
    }
});

router.get("/orders/:orderId/review", requireRole('buyer'), async (req, res) => {
    try {
        const orderId = parseInt(req.params.orderId);
        const userId = req.session.user.id;
        const order = await db.query(
            "SELECT id, user_id, seller_id, status FROM orders WHERE id = ? AND user_id = ?",
            [orderId, userId]
        );
        if (order.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Sipariş bulunamadı."
            });
        }
        if (order[0].status !== 'delivered') {
            return res.status(400).json({
                success: false,
                message: "Sadece teslim edilmiş siparişler için yorum yapılabilir.",
                canReview: false
            });
        }
        const review = await db.query(
            "SELECT id, rating, comment, created_at FROM reviews WHERE order_id = ?",
            [orderId]
        );
        let reviewObj = null;
        if (review.length > 0) {
            reviewObj = {
                id: review[0].id,
                rating: review[0].rating,
                comment: review[0].comment,
                createdAt: review[0].created_at
            };
        }
        res.json({
            success: true,
            canReview: review.length === 0,
            review: reviewObj,
            order: {
                id: order[0].id,
                sellerId: order[0].seller_id
            }
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası."
        });
    }
});

router.post("/orders/:orderId/review", requireRole('buyer'), async (req, res) => {
    try {
        const orderId = parseInt(req.params.orderId);
        const userId = req.session.user.id;
        const { rating, comment } = req.body;

        const parsedRating = parseInt(rating, 10);
        if (!parsedRating || parsedRating < 1 || parsedRating > 5) {
            return res.status(400).json({
                success: false,
                message: "Yıldız değeri 1-5 arası olmalıdır."
            });
        }

        const order = await Order.findOne({
            where: { id: orderId, user_id: userId, status: 'delivered' }
        });
        if (!order) {
            return res.status(404).json({
                success: false,
                message: "Sipariş bulunamadı veya henüz teslim edilmedi."
            });
        }

        const existingReview = await Review.findOne({ where: { order_id: orderId } });
        if (existingReview) {
            return res.status(400).json({
                success: false,
                message: "Bu sipariş için zaten yorum yapılmış."
            });
        }

        const review = await Review.create({
            order_id: orderId,
            user_id: userId,
            seller_id: order.seller_id,
            rating: parsedRating,
            comment: (comment || '').trim() || null,
            is_visible: true
        });

        const seller = await Seller.findByPk(order.seller_id);
        if (seller) {
            // Puanlama hesaplaması artık tek bir merkezi yerden yapılıyor (routes/api/reviews.js ile aynı
            // mantık) — burada elle SQL ortalama hesaplamak, ikisinin zamanla birbirinden sapması riskini
            // taşıyordu (örn. lib/sellerRatingHelper.js pasif kullanıcıların yorumlarını hariç tutuyor, bu
            // eski kod tutmuyordu).
            await recalculateSellerRatings([seller.id]);
        }

        res.json({
            success: true,
            message: "Yorum başarıyla eklendi.",
            review: { id: review.id, rating: review.rating, comment: review.comment }
        });
    } catch (error) {
        console.error('Buyer review create error:', error);
        res.status(500).json({
            success: false,
            message: "Yorum eklenemedi."
        });
    }
});

router.get("/reviews/delivered-orders", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const sql = `
            SELECT 
                o.id,
                o.order_number,
                o.total_amount,
                o.delivered_at,
                s.shop_name as sellerName,
                s.id as sellerId,
                CASE WHEN r.id IS NOT NULL THEN 1 ELSE 0 END as hasReview
            FROM orders o
            INNER JOIN sellers s ON o.seller_id = s.id
            LEFT JOIN reviews r ON o.id = r.order_id
            WHERE o.user_id = ?
            AND o.status = 'delivered'
            ORDER BY o.delivered_at DESC
            LIMIT 20
        `;
        const orders = await db.query(sql, [userId]);
        res.json({
            success: true,
            orders: orders.map(o => ({
                id: o.id,
                orderNumber: o.order_number,
                totalAmount: parseFloat(o.total_amount),
                deliveredAt: o.delivered_at,
                sellerName: o.sellerName,
                sellerId: o.sellerId,
                hasReview: o.hasReview === 1
            }))
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Siparişler yüklenemedi."
        });
    }
});

module.exports = router;