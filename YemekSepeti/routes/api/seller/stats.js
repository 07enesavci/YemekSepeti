/**
 * Satıcı — kazanç, dashboard, raporlar
 */
const express = require("express");
const { User, Seller, Meal, Order, sequelize } = require("../../../models");
const { Op } = require("sequelize");
const { exportLimiter } = require("../../../middleware/security");
const { parseExportDateRange, writeReport } = require("../../../lib/excelExport");
const { buildSellerReport } = require("../../../lib/reportBuilders");
const { asyncRoute } = require("../../../lib/httpError");
const { requireSeller } = require("../../../lib/menuService");
const { sellerEarnings, sellerDashboard } = require("../../../lib/sellerStats");
const { startOfDay } = require("../../../lib/trTime");
const router = express.Router();

router.get("/earnings", asyncRoute(async (req, res) => {
    const { period = 'month' } = req.query;
    const seller = await requireSeller(req.session.user.id);
    res.json({ success: true, period, stats: await sellerEarnings(seller.id, period) });
}, "Sunucu hatası."));

router.get("/dashboard", asyncRoute(async (req, res) => {
    const userId = req.session.user.id;
    const seller = await requireSeller(userId, ['id', 'shop_name', 'is_open', 'rating']);
    const user = await User.findByPk(userId, { attributes: ['fullname'] });
    const { stats, recentOrders } = await sellerDashboard(seller);
    res.json({ success: true, shopName: seller.shop_name, isOpen: !!seller.is_open, fullname: user ? user.fullname : '', stats, recentOrders });
}, "Sunucu hatası."));

// --- Raporlar: Günlük/haftalık satış özeti ---
router.get("/reports/summary", async (req, res) => {
    try {
        const userId = req.session.user.id;
        const seller = await Seller.findOne({ where: { user_id: userId }, attributes: ['id'] });
        if (!seller) return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });
        const period = (req.query.period || '7').toLowerCase();
        const days = period === '30' ? 30 : 7;
        const since = startOfDay(days); // Günün (Türkiye saati) başlangıcından itibaren say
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

module.exports = router;
