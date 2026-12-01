/**
 * Satıcı — kazanç, dashboard, raporlar
 */
const express = require("express");
const db = require("../../../config/database");
const { Seller, Meal, Order, sequelize } = require("../../../models");
const { Op } = require("sequelize");
const { exportLimiter } = require("../../../middleware/security");
const { parseExportDateRange, writeReport } = require("../../../lib/excelExport");
const { buildSellerReport } = require("../../../lib/reportBuilders");
const router = express.Router();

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
            AND o.status NOT IN ('awaiting_payment', 'payment_failed')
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
            AND o.status NOT IN ('awaiting_payment', 'payment_failed')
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

module.exports = router;
