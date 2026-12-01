/**
 * Kurye — kazanç ve raporlar
 */
const express = require("express");
const { User, Order, CourierTask, Courier } = require("../../../models");
const { Op, QueryTypes } = require("sequelize");
const { sequelize } = require("../../../config/sequelize");
const { exportLimiter } = require("../../../middleware/security");
const { parseExportDateRange, writeReport } = require("../../../lib/excelExport");
const { buildCourierReport } = require("../../../lib/reportBuilders");
const router = express.Router();

router.get("/earnings", async (req, res) => {
    try {
        const courierId = req.session.user.id;
        if (!courierId) return res.status(400).json({ success: false, message: "Kurye oturumu bulunamadı." });
        const { period = 'month' } = req.query;

        const whereBase = { courier_id: courierId, status: 'delivered' };
        let whereDeliveredAt = {};
        if (period === 'day') {
            // Türkiye saat diliminde (UTC+3) günün başlangıcını hesapla
            const nowUtc = new Date();
            const turkeyOffset = 3 * 60; // UTC+3 dakika cinsinden
            const turkeyTime = new Date(nowUtc.getTime() + turkeyOffset * 60 * 1000);
            const startOfDayTurkey = new Date(Date.UTC(turkeyTime.getUTCFullYear(), turkeyTime.getUTCMonth(), turkeyTime.getUTCDate()) - turkeyOffset * 60 * 1000);
            whereDeliveredAt = { [Op.gte]: startOfDayTurkey };
        } else if (period === 'week') {
            whereDeliveredAt = { [Op.gte]: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) };
        } else if (period === 'month') {
            whereDeliveredAt = { [Op.gte]: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) };
        }
        const hasDateFilter = whereDeliveredAt && (Object.keys(whereDeliveredAt).length > 0 || Object.getOwnPropertySymbols(whereDeliveredAt).length > 0);
        // CourierTask.delivered_at yerine Order.delivered_at kullan (daha güvenilir)
        // CourierTask join ile Order.delivered_at filtrelenir
        const whereClause = { ...whereBase };
        // Tarih filtresi CourierTask'ta değil, Order'da uygula (include where)
        const orderDateWhere = hasDateFilter ? { delivered_at: whereDeliveredAt } : {};

        const statsRaw = await CourierTask.findAll({
            attributes: [
                [sequelize.fn('COUNT', sequelize.col('CourierTask.id')), 'total_deliveries'],
                [sequelize.fn('COALESCE', sequelize.fn('SUM', sequelize.col('actual_payout')), 0), 'total_earnings'],
                [sequelize.fn('COALESCE', sequelize.fn('AVG', sequelize.col('actual_payout')), 0), 'avg_earnings_per_delivery']
            ],
            where: whereClause,
            include: hasDateFilter ? [{
                model: Order,
                as: 'order',
                attributes: [],
                where: orderDateWhere,
                required: true
            }] : [],
            raw: true
        });

        const stats = statsRaw[0] || {};
        const totalDeliveries = parseInt(stats.total_deliveries, 10) || 0;
        const totalEarnings = parseFloat(stats.total_earnings) || 0;
        const avgEarningsPerDelivery = totalDeliveries > 0 ? (totalEarnings / totalDeliveries) : 0;

        res.json({
            success: true,
            period: period,
            stats: {
                totalDeliveries,
                totalEarnings,
                avgEarningsPerDelivery
            }
        });
    } catch (error) {
        console.error('EARNINGS HATA:', error);
        res.json({
            success: true,
            period: req.query.period || 'month',
            stats: { totalDeliveries: 0, totalEarnings: 0, avgEarningsPerDelivery: 0 }
        });
    }
});

router.get("/reports/shops", async (req, res) => {
    try {
        const userId = req.session.user.id;
        const courier = await Courier.findOne({ where: { user_id: userId }, attributes: ['id'] });
        if (!courier) return res.status(404).json({ success: false, message: "Kurye bulunamadı" });

        let dateFilter = "";
        // courier_tasks.courier_id, couriers.id değil users.id'yi referans alır (bkz. models/index.js:
        // User.hasMany(CourierTask, {foreignKey: 'courier_id'})) — bu yüzden courier.id yerine userId kullanılmalı.
        const replacements = { courierId: userId };

        if (req.query.startDate && req.query.endDate) {
            dateFilter = "AND t.created_at BETWEEN :startDate AND :endDate";
            replacements.startDate = req.query.startDate + " 00:00:00";
            replacements.endDate = req.query.endDate + " 23:59:59";
        }

        const query = `
            SELECT 
                s.shop_name,
                COUNT(CASE WHEN t.status = 'delivered' THEN 1 END) as delivered_count,
                COUNT(CASE WHEN t.status = 'cancelled' THEN 1 END) as cancelled_count,
                COUNT(t.id) as total_tasks
            FROM courier_tasks t
            JOIN orders o ON t.order_id = o.id
            JOIN sellers s ON o.seller_id = s.id
            WHERE t.courier_id = :courierId
            ${dateFilter}
            GROUP BY s.id, s.shop_name
            ORDER BY delivered_count DESC
        `;

        const results = await sequelize.query(query, {
            replacements,
            type: sequelize.QueryTypes.SELECT
        });

        res.json({ success: true, data: results });
    } catch (error) {
        console.error("Rapor hatası:", error);
        res.status(500).json({ success: false, message: "Rapor alınamadı." });
    }
});

// Kuryenin kendi teslimat raporunu Excel olarak indir.
// İçerik admin'in gördüğü kurye raporuyla aynı yapıcıdan (buildCourierReport) üretilir;
// böylece iki panelde de aynı sayılar görünür. Tüm sorgular tarih aralığı + LIMIT ile sınırlı.
router.get("/reports/export", exportLimiter, async (req, res) => {
    try {
        const userId = req.session.user.id;
        const courier = await Courier.findOne({ where: { user_id: userId }, attributes: ['id'] });
        if (!courier) return res.status(404).json({ success: false, message: "Kurye bulunamadı" });

        const range = parseExportDateRange(req.query);
        if (range.error) return res.status(400).json({ success: false, message: range.error });
        const { start, end } = range;

        const report = await buildCourierReport(sequelize, {
            userId, courierName: req.session.user.fullname || 'Kurye', start, end
        });
        await writeReport(res, report);
    } catch (error) {
        console.error("Rapor export hatası:", error);
        if (!res.headersSent) res.status(500).json({ success: false, message: "Rapor indirilemedi." });
    }
});

module.exports = router;
