/**
 * Admin — menü kontrol ve moderasyon
 * (admin.js dosyasından bölündü — erişim kontrolü üst router'da)
 */
const express = require("express");
const { positiveId } = require('../../../lib/numbers');
const { requireRole } = require("../../../middleware/auth");
const { Seller, Meal } = require("../../../models");
const { Op } = require("sequelize");
const router = express.Router();

const { ADMIN_ROLES } = require('./roles');

// --- ADMİN MENÜ KONTROL ---

// Tüm satıcıların menülerini listele (filtre: sellerId, search, isAvailable, isApproved)
router.get("/menu-items", requireRole(['admin','super_admin','support']), async (req, res) => {
    try {
        const { sellerId, search, isAvailable, isApproved, province, district, isUzakMesafe } = req.query;

        let whereClause = {};
        if (sellerId) whereClause.seller_id = parseInt(sellerId);
        if (isAvailable === 'true') whereClause.is_available = true;
        else if (isAvailable === 'false') whereClause.is_available = false;
        if (isApproved === 'true') whereClause.is_approved = true;
        else if (isApproved === 'false') whereClause.is_approved = false;
        
        // Uzak mesafe filtresi — sadece açıkça belirtilirse uygula, varsayılan olarak tümünü göster
        if (isUzakMesafe === 'true') {
            whereClause.is_uzak_mesafe = true;
        } else if (isUzakMesafe === 'false') {
            whereClause.is_uzak_mesafe = false;
        }
        // isUzakMesafe parametresi yoksa filtre uygulanmaz — admin tüm ürünleri görür
        
        if (search && search.trim()) {
            whereClause[Op.or] = [
                { name: { [Op.like]: `%${search}%` } },
                { category: { [Op.like]: `%${search}%` } }
            ];
        }

        let sellerWhereClause = {};
        if (province) {
            if (district) {
                // Hem il hem ilçe varsa, arama "ilçe, il" veya herhangi birindeki stringi içerebilir.
                sellerWhereClause.location = {
                    [Op.and]: [
                        { [Op.like]: `%${province}%` },
                        { [Op.like]: `%${district}%` }
                    ]
                };
            } else {
                sellerWhereClause.location = { [Op.like]: `%${province}%` };
            }
        } else if (district) {
            sellerWhereClause.location = { [Op.like]: `%${district}%` };
        }

        const meals = await Meal.findAll({
            where: whereClause,
            include: [{ 
                model: Seller, 
                as: 'seller', 
                attributes: ['id', 'shop_name', 'is_active', 'is_open', 'location'],
                ...(Object.keys(sellerWhereClause).length > 0 ? { where: sellerWhereClause } : {})
            }],
            order: [['seller_id', 'ASC'], ['category', 'ASC'], ['name', 'ASC']]
        });

        const formatted = meals.map(m => ({
            id: m.id,
            name: m.name,
            category: m.category,
            description: m.description,
            price: parseFloat(m.price) || 0,
            image_url: m.image_url,
            is_available: m.is_available,
            is_approved: m.is_approved,
            stock_quantity: m.stock_quantity,
            created_at: m.created_at,
            updated_at: m.updated_at,
            seller: m.seller ? {
                id: m.seller.id,
                shop_name: m.seller.shop_name,
                is_active: m.seller.is_active,
                is_open: m.seller.is_open,
                location: m.seller.location
            } : null
        }));

        // Satıcı listesi (filtre dropdown için)
        const sellersRaw = await Seller.findAll({ attributes: ['id', 'shop_name', 'location'], order: [['shop_name', 'ASC']] });
        const sellersList = sellersRaw.map(s => ({ id: s.id, shop_name: s.shop_name, location: s.location }));

        res.json({ success: true, data: formatted, sellers: sellersList });
    } catch (error) {
        console.error("Admin menu-items error:", error);
        res.status(500).json({ success: false, message: "Menü öğeleri getirilemedi." });
    }
});


// Ürün düzenle (admin)
router.put("/menu-items/:id", requireRole(ADMIN_ROLES), async (req, res) => {
    try {
        const mealId = positiveId(req.params.id);
        if (!mealId) return res.status(400).json({ success: false, message: 'Geçersiz kimlik.' });
        const { name, category, description, price, image_url, is_available, is_approved, stock_quantity } = req.body;

        const meal = await Meal.findByPk(mealId);
        if (!meal) return res.status(404).json({ success: false, message: "Ürün bulunamadı." });

        const updates = {};
        if (name !== undefined) updates.name = String(name).trim();
        if (category !== undefined) updates.category = String(category).trim();
        if (description !== undefined) updates.description = description;
        if (price !== undefined) {
            const priceNum = parseFloat(price);
            if (isNaN(priceNum) || priceNum < 0) return res.status(400).json({ success: false, message: "Geçersiz fiyat." });
            updates.price = priceNum;
        }
        if (image_url !== undefined) updates.image_url = image_url;
        if (is_available !== undefined) updates.is_available = !!is_available;
        if (is_approved !== undefined) updates.is_approved = !!is_approved;  // Admin onay durumunu değiştirebilir
        if (stock_quantity !== undefined) updates.stock_quantity = parseInt(stock_quantity);

        await meal.update(updates);
        if (global.io) {
            global.io.emit('menu_updated', { sellerId: meal.seller_id });
        }
        res.json({ success: true, message: "Ürün güncellendi." });
    } catch (error) {
        console.error("Admin menu-item update error:", error);
        res.status(500).json({ success: false, message: "Ürün güncellenemedi." });
    }
});


// Ürün durumunu değiştir (toggle is_available)
router.patch("/menu-items/:id/toggle", requireRole(['admin','super_admin','support']), async (req, res) => {
    try {
        const mealId = positiveId(req.params.id);
        if (!mealId) return res.status(400).json({ success: false, message: 'Geçersiz kimlik.' });
        const meal = await Meal.findByPk(mealId);
        if (!meal) return res.status(404).json({ success: false, message: "Ürün bulunamadı." });

        await meal.update({ is_available: !meal.is_available });
        if (global.io) {
            global.io.emit('menu_updated', { sellerId: meal.seller_id });
        }
        res.json({ success: true, message: meal.is_available ? "Ürün aktif edildi." : "Ürün pasif edildi.", is_available: meal.is_available });
    } catch (error) {
        console.error("Admin menu-item toggle error:", error);
        res.status(500).json({ success: false, message: "Durum değiştirilemedi." });
    }
});


// Ürün onayla
router.patch("/menu-items/:id/approve", requireRole(['admin','super_admin','support']), async (req, res) => {
    try {
        const mealId = positiveId(req.params.id);
        if (!mealId) return res.status(400).json({ success: false, message: 'Geçersiz kimlik.' });
        const meal = await Meal.findByPk(mealId);
        if (!meal) return res.status(404).json({ success: false, message: "Ürün bulunamadı." });

        await meal.update({ is_approved: true });
        if (global.io) {
            global.io.emit('menu_updated', { sellerId: meal.seller_id });
        }
        res.json({ success: true, message: "Ürün onaylandı." });
    } catch (error) {
        console.error("Admin menu-item approve error:", error);
        res.status(500).json({ success: false, message: "Ürün onaylanamadı." });
    }
});


// Ürün sil (admin)
router.delete("/menu-items/:id", requireRole(ADMIN_ROLES), async (req, res) => {
    try {
        const mealId = positiveId(req.params.id);
        if (!mealId) return res.status(400).json({ success: false, message: 'Geçersiz kimlik.' });
        const meal = await Meal.findByPk(mealId);
        if (!meal) return res.status(404).json({ success: false, message: "Ürün bulunamadı." });
        const sellerIdForEvent = meal.seller_id;
        await meal.destroy();
        if (global.io) {
            global.io.emit('menu_updated', { sellerId: sellerIdForEvent });
        }
        res.json({ success: true, message: "Ürün silindi." });
    } catch (error) {
        console.error("Admin menu-item delete error:", error);
        res.status(500).json({ success: false, message: "Ürün silinemedi." });
    }
});

module.exports = router;
