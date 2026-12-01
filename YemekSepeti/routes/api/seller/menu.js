/**
 * Satıcı — menü ve toplu fiyat
 */
const express = require("express");
const db = require("../../../config/database");
const { Seller, Meal, UserFavoriteSeller } = require("../../../models");
const Sequelize = require("sequelize");
const { createNotification } = require("../../../lib/notificationHelper");
const router = express.Router();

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

module.exports = router;
