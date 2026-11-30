/**
 * Admin — satıcı başvuruları, satıcı listesi ve istatistikleri
 * (admin.js dosyasından bölündü — erişim kontrolü üst router'da)
 */
const express = require("express");
const db = require("../../../config/database");
const { requireRole } = require("../../../middleware/auth");
const { User, Seller, Address } = require("../../../models");
const { Op } = require("sequelize");
const { sequelize } = require("../../../models");
const { sendSellerApprovalEmail, sendSellerRejectionEmail } = require("../../../config/email");
const { exportLimiter } = require("../../../middleware/security");
const { MAX_EXPORT_ROWS, parseExportDateRange, writeReport } = require("../../../lib/excelExport");
const { buildSellerReport } = require("../../../lib/reportBuilders");
const router = express.Router();

const { ADMIN_ROLES } = require('./roles');


router.get("/sellers", async (req, res) => {
    try
    {
        const { status, search, page = 1, limit = 100 } = req.query;
        const safeLimit = Math.max(1, Math.min(500, parseInt(limit) || 100));
        const offset = (Math.max(1, parseInt(page)) - 1) * safeLimit;
        const sellerWhere = {};
        if (status === 'active') sellerWhere.is_active = true;
        else if (status === 'inactive') sellerWhere.is_active = false;

        const sellers = await Seller.findAll({
            where: sellerWhere,
            include: [{
                model: User,
                as: 'user',
                attributes: ['fullname', 'email', 'phone'],
                ...(search && search.trim() ? {
                    where: {
                        [Op.or]: [
                            { fullname: { [Op.like]: `%${search.trim()}%` } },
                            { email: { [Op.like]: `%${search.trim()}%` } }
                        ]
                    },
                    required: true
                } : {})
            }],
            order: [['created_at', 'DESC']],
            limit: safeLimit,
            offset: offset || 0
        });
        const formatted = sellers.map(s => ({
            id: s.id,
            shop_name: s.shop_name,
            location: s.location,
            is_active: s.is_active,
            is_open: s.is_open,
            has_own_couriers: !!s.has_own_couriers,
            logo_url: s.logo_url || null,
            created_at: s.created_at,
            user_id: s.user_id,
            owner_name: s.user ? s.user.fullname : null,
            email: s.user ? s.user.email : null,
            phone: s.user ? s.user.phone : null
        }));
        res.json(formatted);
    }
    catch (error)
    {
        res.status(500).json({ success: false, message: "Veritabanı hatası." });
    }
});

/// --- SATICI ONAY SİSTEMİ BAŞLANGIÇ ---

// 1. Onay Bekleyen Satıcıları Listele (GET)
router.get("/pending-sellers", requireRole(['admin','super_admin','support']), async (req, res) => {
    try {
        const pending = await Seller.findAll({ 
            where: { is_active: false }, 
            include: [{
                model: User,
                as: 'user', // BURASI: 'User' yerine 'user' (küçük harf) olmalı
                attributes: ['email', 'fullname'] 
            }]
        });

        const enrichedPending = await Promise.all((pending || []).map(async (seller) => {
            const businessAddress = await Address.findOne({
                where: {
                    user_id: seller.user_id,
                    title: 'İşyeri Adresi'
                },
                attributes: ['id', 'title', 'full_address', 'district', 'city', 'is_default', 'created_at'],
                order: [['is_default', 'DESC'], ['id', 'DESC']]
            });

            const sellerJson = seller.toJSON();
            sellerJson.business_address = businessAddress ? {
                id: businessAddress.id,
                title: businessAddress.title,
                full_address: businessAddress.full_address,
                district: businessAddress.district,
                city: businessAddress.city,
                is_default: businessAddress.is_default,
                created_at: businessAddress.created_at
            } : null;

            return sellerJson;
        }));

        
        res.json({ success: true, data: enrichedPending });
    } catch (error) {
        console.error("Liste Hatası Detayı:", error);
        res.status(500).json({ success: false, message: "Liste çekilemedi." });
    }
});


// 2. Satıcıyı Onayla (POST)
router.post("/approve-seller/:id", requireRole(ADMIN_ROLES), async (req, res) => {
    try {
        const seller = await Seller.findByPk(req.params.id, { include: [{ model: User, as: 'user', attributes: ['email'] }] });
        if (!seller) return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });

        await seller.update({ is_active: true });
        const user = seller.user || await User.findByPk(seller.user_id);
        if (user && user.email) {
            await sendSellerApprovalEmail(user.email, seller.shop_name).catch(err => console.error('Onay e-postası gönderilemedi:', err));
        }
        if (global.io) {
            global.io.to('admin').emit('admin_sellers_updated', {});
            global.io.to(`user-${seller.user_id}`).emit('account_approved', {
                message: 'Hesabınız onaylandı! Mağazanızı yönetmeye başlayabilirsiniz.'
            });
        }
        res.json({ success: true, message: "Satıcı onaylandı ve mağaza aktif edildi!" });
    } catch (error) {
        res.status(500).json({ success: false, message: "Onaylama işlemi sırasında hata oluştu." });
    }
});


// 3. Satıcıyı Reddet ve Sil (POST) — Red e-postası gönderilir, sonra satıcı + kullanıcı silinir
// Kalıcı silme işlemi — support rolü için kapsam dışı (yalnızca admin/super_admin).
router.post("/reject-seller/:id", requireRole(['admin','super_admin']), async (req, res) => {
    try {
        const seller = await Seller.findByPk(req.params.id);
        if (!seller) return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });

        const user = await User.findByPk(seller.user_id);
        if (user && user.email) {
            await sendSellerRejectionEmail(user.email).catch(err => console.error('Red e-postası gönderilemedi:', err));
        }
        const userId = seller.user_id;
        // Kullanıcıya bildir, sonra sil
        if (global.io) {
            global.io.to(`user-${userId}`).emit('account_rejected', {
                message: 'Başvurunuz reddedildi. Detaylar için destek ile iletişime geçin.'
            });
        }
        await seller.destroy();
        // Kullanıcıyı yalnızca seller rolündeyse sil
        const userToDelete = await User.findByPk(userId, { attributes: ['id', 'role'] });
        if (userToDelete && userToDelete.role === 'seller') {
            await User.destroy({ where: { id: userId } });
        }
        if (global.io) global.io.to('admin').emit('admin_sellers_updated', {});
        res.json({ success: true, message: "Başvuru reddedildi ve sistemden silindi." });
    } catch (error) {
        res.status(500).json({ success: false, message: "Reddetme işlemi sırasında hata oluştu." });
    }
});


// --- SATICI ONAY SİSTEMİ BİTİŞ ---

// --- TÜM SATICILAR (ADMİN) BAŞLANGIÇ ---
router.get("/all-sellers", requireRole(['admin','super_admin','support']), async (req, res) => {
    try {
        const { is_open, search } = req.query;

        const sellerWhere = {};
        if (is_open === 'open') {
            sellerWhere.is_open = true;
            sellerWhere.is_active = true;
        } else if (is_open === 'closed') {
            sellerWhere[Op.or] = [{ is_open: false }, { is_active: false }];
        }

        const sellers = await Seller.findAll({
            where: Reflect.ownKeys(sellerWhere).length ? sellerWhere : undefined,
            attributes: [
                'id', 'shop_name', 'location', 'is_open', 'is_active',
                'rating', 'total_reviews', 'logo_url', 'banner_url', 'created_at'
            ],
            include: [{
                model: User,
                as: 'user',
                required: true,
                attributes: ['id', 'fullname', 'email', 'phone', 'role', 'created_at']
            }],
            order: [['created_at', 'DESC']],
            subQuery: false
        });

        let list = sellers;
        if (search && String(search).trim() !== '') {
            const t = String(search).trim().toLowerCase();
            list = sellers.filter((s) => {
                const u = s.user;
                if (!u) return false;
                
                if (t.length === 1) {
                    return (
                        (u.fullname && u.fullname.toLowerCase().startsWith(t)) ||
                        (s.shop_name && s.shop_name.toLowerCase().startsWith(t))
                    );
                }

                return (
                    (u.fullname && u.fullname.toLowerCase().includes(t)) ||
                    (u.email && u.email.toLowerCase().includes(t)) ||
                    (u.phone && String(u.phone).toLowerCase().includes(t)) ||
                    (s.shop_name && s.shop_name.toLowerCase().includes(t)) ||
                    (s.location && s.location.toLowerCase().includes(t))
                );
            });
        }

        const formattedData = list.map((s) => ({
            id: s.user.id,
            fullname: s.user.fullname,
            email: s.user.email,
            phone: s.user.phone,
            created_at: s.created_at || s.user.created_at,
            Seller: {
                id: s.id,
                shop_name: s.shop_name,
                location: s.location,
                is_open: s.is_open,
                is_active: s.is_active,
                rating: parseFloat(s.rating) || 0,
                total_reviews: s.total_reviews,
                logo_url: s.logo_url || null,
                banner_url: s.banner_url || null
            }
        }));

        res.json({ success: true, data: formattedData });
    } catch (error) {
        console.error("All sellers list error:", error);
        res.status(500).json({
            success: false,
            message: "Satıcılar getirilemedi.",
            detail: process.env.NODE_ENV !== 'production' ? error.message : undefined
        });
    }
});


router.get("/seller-stats/:id", requireRole(['admin','super_admin','support']), async (req, res) => {
    try {
        const userId = parseInt(req.params.id); // Note: frontend sends user_id
        if (!userId) return res.status(400).json({ success: false, message: "Geçersiz satıcı ID." });

        const user = await User.findByPk(userId, {
            attributes: ['id', 'fullname', 'email', 'phone', 'role', 'created_at'],
            include: [{ model: Seller, as: 'seller' }]
        });

        if (!user || user.role !== 'seller' || !user.seller) {
            return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });
        }
        
        const sellerId = user.seller.id;

        // Tarih filtresi
        const { startDate, endDate } = req.query;
        let dateFilter = "";
        let dateReplacements = [sellerId];
        if (startDate && endDate) {
            dateFilter = " AND created_at >= ? AND created_at <= ?";
            dateReplacements.push(`${startDate} 00:00:00`, `${endDate} 23:59:59`);
        }

        // Toplam işler ve kâr
        const statsQuery = `
            SELECT 
                COUNT(CASE WHEN status = 'delivered' THEN 1 END) as total_delivered,
                COUNT(CASE WHEN status = 'cancelled' THEN 1 END) as total_cancelled,
                COUNT(CASE WHEN status NOT IN ('delivered', 'cancelled') THEN 1 END) as total_active,
                COALESCE(SUM(CASE WHEN status = 'delivered' THEN total_amount ELSE 0 END), 0) as total_revenue
            FROM orders
            WHERE seller_id = ?${dateFilter}
        `;
        const metricsRaw = await db.query(statsQuery, dateReplacements);
        const metrics = Array.isArray(metricsRaw) && metricsRaw.length > 0 ? metricsRaw[0] : { total_delivered: 0, total_cancelled: 0, total_active: 0, total_revenue: 0 };

        // Sipariş Geçmişi (seçilen tarih aralığındaki tüm siparişler)
        let ordersReplacements = [sellerId];
        let ordersDateFilter = "";
        if (startDate && endDate) {
            ordersDateFilter = " AND o.created_at >= ? AND o.created_at <= ?";
            ordersReplacements.push(`${startDate} 00:00:00`, `${endDate} 23:59:59`);
        }
        const recentOrdersQuery = `
            SELECT o.id, o.order_number, o.total_amount, o.status, o.created_at, o.payment_method, o.delivery_type, u.fullname as customer_name, c.fullname as courier_name 
            FROM orders o
            LEFT JOIN users u ON o.user_id = u.id
            LEFT JOIN users c ON o.courier_id = c.id
            WHERE o.seller_id = ?${ordersDateFilter}
            ORDER BY o.created_at DESC 
        `;
        const recentOrdersRaw = await db.query(recentOrdersQuery, ordersReplacements);
        const recentOrders = Array.isArray(recentOrdersRaw) ? recentOrdersRaw : [];

        res.json({
            success: true,
            data: {
                user: {
                    fullname: user.fullname,
                    shop_name: user.seller.shop_name,
                    rating: parseFloat(user.seller.rating) || 0
                },
                stats: {
                    totalDelivered: parseInt(metrics.total_delivered) || 0,
                    totalCancelled: parseInt(metrics.total_cancelled) || 0,
                    totalActive: parseInt(metrics.total_active) || 0,
                    totalRevenue: parseFloat(metrics.total_revenue) || 0
                },
                recentOrders: recentOrders
            }
        });
    } catch (error) {
        console.error("Seller stats error:", error);
        res.status(500).json({ success: false, message: "Satıcı detayı getirilemedi." });
    }
});


// Belirli bir satıcının rapor/sipariş geçmişini Excel olarak indir.
// Tarih aralığı sınırlı (parseExportDateRange) + satır sayısı MAX_EXPORT_ROWS ile sınırlı.
router.get("/seller-stats/:id/export", requireRole(['admin','super_admin','support']), exportLimiter, async (req, res) => {
    try {
        const userId = parseInt(req.params.id);
        if (!userId) return res.status(400).json({ success: false, message: "Geçersiz satıcı ID." });

        const range = parseExportDateRange(req.query);
        if (range.error) return res.status(400).json({ success: false, message: range.error });
        const { start, end } = range;

        const user = await User.findByPk(userId, {
            attributes: ['id', 'fullname', 'role'],
            include: [{ model: Seller, as: 'seller' }]
        });
        if (!user || user.role !== 'seller' || !user.seller) {
            return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });
        }

        const report = await buildSellerReport(sequelize, {
            sellerId: user.seller.id,
            shopName: user.seller.shop_name || user.fullname,
            start, end
        });
        await writeReport(res, report);
    } catch (error) {
        console.error("Seller stats export error:", error);
        if (!res.headersSent) res.status(500).json({ success: false, message: "Rapor indirilemedi." });
    }
});

// Admin: Satıcı logo/banner sil
const path = require('path');
const fs = require('fs');

router.delete("/seller/:sellerId/remove-logo", requireRole(['admin','super_admin']), async (req, res) => {
    try {
        const sellerId = parseInt(req.params.sellerId);
        if (!sellerId) return res.status(400).json({ success: false, message: "Geçersiz satıcı ID." });
        const seller = await Seller.findByPk(sellerId, { attributes: ['id', 'logo_url'] });
        if (!seller) return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });
        if (seller.logo_url) {
            try {
                const filePath = path.join(__dirname, '../../public', seller.logo_url);
                if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
            } catch (e) {}
        }
        await seller.update({ logo_url: null });
        res.json({ success: true, message: "Logo başarıyla kaldırıldı." });
    } catch (error) {
        res.status(500).json({ success: false, message: "Logo kaldırılırken hata oluştu." });
    }
});


router.delete("/seller/:sellerId/remove-banner", requireRole(['admin','super_admin']), async (req, res) => {
    try {
        const sellerId = parseInt(req.params.sellerId);
        if (!sellerId) return res.status(400).json({ success: false, message: "Geçersiz satıcı ID." });
        const seller = await Seller.findByPk(sellerId, { attributes: ['id', 'banner_url'] });
        if (!seller) return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });
        if (seller.banner_url) {
            try {
                const filePath = path.join(__dirname, '../../public', seller.banner_url);
                if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
            } catch (e) {}
        }
        await seller.update({ banner_url: null });
        res.json({ success: true, message: "Banner başarıyla kaldırıldı." });
    } catch (error) {
        res.status(500).json({ success: false, message: "Banner kaldırılırken hata oluştu." });
    }
});

module.exports = router;
