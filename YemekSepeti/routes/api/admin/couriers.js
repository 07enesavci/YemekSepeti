/**
 * Admin — kurye başvuruları, kurye listesi ve istatistikleri
 * (admin.js dosyasından bölündü — erişim kontrolü üst router'da)
 */
const express = require("express");
const { requireRole } = require("../../../middleware/auth");
const { User, Courier } = require("../../../models");
const { sequelize } = require("../../../models");
const { sendCourierApprovalEmail, sendCourierRejectionEmail } = require("../../../config/email");
const { exportLimiter } = require("../../../middleware/security");
const { parseExportDateRange, writeReport } = require("../../../lib/excelExport");
const { buildCourierReport } = require("../../../lib/reportBuilders");
const { rejectApplication } = require("../../../lib/merchantApplication");
const { adminCourierStats } = require("../../../lib/sellerStats");
const router = express.Router();

const { ADMIN_ROLES } = require('./roles');

// --- TÜM SATICILAR BİTİŞ ---

// --- KURYE ONAY SİSTEMİ ---
router.get("/pending-couriers", requireRole(['admin','super_admin','support']), async (req, res) => {
    try {
        const pending = await Courier.findAll({
            where: { is_active: false },
            include: [{ model: User, as: 'user', attributes: ['email', 'fullname'] }]
        });
        res.json({ success: true, data: pending });
    } catch (error) {
        console.error("Kurye listesi hatası:", error);
        res.status(500).json({ success: false, message: "Liste çekilemedi." });
    }
});

// :courierId = couriers.id (kullanıcı kimliği DEĞİL)
router.post("/approve-courier/:courierId", requireRole(ADMIN_ROLES), async (req, res) => {
    try {
        const courier = await Courier.findByPk(req.params.courierId, { include: [{ model: User, as: 'user', attributes: ['email'] }] });
        if (!courier) return res.status(404).json({ success: false, message: "Kurye bulunamadı." });
        await courier.update({ is_active: true });
        const user = courier.user || await User.findByPk(courier.user_id);
        if (user && user.email) await sendCourierApprovalEmail(user.email).catch(err => console.error('Onay e-postası gönderilemedi:', err));
        if (global.io) {
            global.io.to('admin').emit('admin_couriers_updated', {});
            global.io.to(`user-${courier.user_id}`).emit('account_approved', {
                message: 'Hesabınız onaylandı! Artık teslimat görevleri alabilirsiniz.'
            });
        }
        res.json({ success: true, message: "Kurye onaylandı!" });
    } catch (error) {
        res.status(500).json({ success: false, message: "Onaylama işlemi sırasında hata oluştu." });
    }
});

// Kalıcı silme işlemi — support rolü için kapsam dışı (yalnızca admin/super_admin).
// :courierId = couriers.id (kullanıcı kimliği DEĞİL)
router.post("/reject-courier/:courierId", requireRole(['admin','super_admin']), async (req, res) => {
    try {
        const courier = await Courier.findByPk(req.params.courierId);
        if (!courier) return res.status(404).json({ success: false, message: "Kurye bulunamadı." });
        const userId = courier.user_id;
        const user = await User.findByPk(userId);
        const blocked = await rejectApplication({ record: courier, userId, role: 'courier', orderWhere: { courier_id: userId }, documents: [courier.id_card, courier.driver_license] });
        if (blocked) return res.status(409).json({ success: false, message: blocked });
        if (user && user.email) await sendCourierRejectionEmail(user.email).catch(err => console.error('Red e-postası gönderilemedi:', err));
        if (global.io) {
            global.io.to(`user-${userId}`).emit('account_rejected', {
                message: 'Kurye başvurunuz reddedildi. Destek ile iletişime geçebilirsiniz.'
            });
        }
        if (global.io) global.io.to('admin').emit('admin_couriers_updated', {});
        res.json({ success: true, message: "Kurye başvurusu reddedildi ve sistemden silindi." });
    } catch (error) {
        res.status(500).json({ success: false, message: "Reddetme işlemi sırasında hata oluştu." });
    }
});

// --- KURYE ONAY SİSTEMİ BİTİŞ ---

// --- TÜM KURYELER (ADMİN) BAŞLANGIÇ ---
router.get("/all-couriers", requireRole(['admin','super_admin','support']), async (req, res) => {
    try {
        const { status, vehicleType, search } = req.query;

        // Raw SQL ile güvenli kurye listesi — sütun bağımlılığını minimize et
        let sql = `
            SELECT
                u.id, u.fullname, u.email, u.phone, u.is_active, u.created_at,
                COALESCE(u.courier_status, 'offline') as courier_status,
                u.last_latitude, u.last_longitude,
                c.id as courier_id, c.is_active as courier_is_active,
                u.vehicle_type, c.seller_id
            FROM users u
            LEFT JOIN couriers c ON c.user_id = u.id
            WHERE u.role = 'courier'
              AND u.fullname != 'Silinmiş Kullanıcı'
        `;
        const replacements = [];

        if (status === 'online' || status === 'offline') {
            sql += ` AND COALESCE(u.courier_status, 'offline') = ?`;
            replacements.push(status);
        } else if (status === 'pending') {
            sql += ` AND (c.is_active = 0 OR c.id IS NULL)`;
        } else if (status === 'active') {
            sql += ` AND u.is_active = 1 AND c.is_active = 1`;
        }

        if (vehicleType && vehicleType !== 'all') {
            sql += ` AND u.vehicle_type = ?`;
            replacements.push(vehicleType);
        }

        if (search && search.trim()) {
            sql += ` AND (u.fullname LIKE ? OR u.email LIKE ? OR u.phone LIKE ?)`;
            const s = `%${search.trim()}%`;
            replacements.push(s, s, s);
        }

        sql += ` ORDER BY u.created_at DESC LIMIT 200`;

        const rows = await sequelize.query(sql, {
            replacements,
            type: require('sequelize').QueryTypes.SELECT
        });

        const formatted = (rows || []).map(u => ({
            id: u.id,
            fullname: u.fullname,
            email: u.email,
            phone: u.phone,
            courier_status: u.courier_status || 'offline',
            is_active: !!u.is_active,
            last_latitude: u.last_latitude,
            last_longitude: u.last_longitude,
            created_at: u.created_at,
            courier: u.courier_id ? {
                id: u.courier_id,
                is_active: !!u.courier_is_active,
                vehicle_type: u.vehicle_type,
                seller_id: u.seller_id
            } : null
        }));

        res.json({ success: true, data: formatted });
    } catch (error) {
        console.error("All couriers list error:", error);
        res.status(500).json({ success: false, message: "Kuryeler getirilemedi." });
    }
});


// :userId = users.id (couriers.id DEĞİL)
router.get("/courier-stats/:userId", requireRole(['admin','super_admin','support']), async (req, res) => {
    try {
        const userId = parseInt(req.params.userId);
        if (!userId) return res.status(400).json({ success: false, message: "Kurye ID geçersiz." });

        const user = await User.findByPk(userId, {
            attributes: ['id', 'role', 'fullname', 'email', 'phone', 'courier_status', 'vehicle_type', 'last_latitude', 'last_longitude', 'created_at'],
            include: [{ model: Courier, as: 'courier' }]
        });

        if (!user || user.role !== 'courier') {
            return res.status(404).json({ success: false, message: "Kurye bulunamadı." });
        }

        const { stats, recentOrders } = await adminCourierStats(userId);
        res.json({ success: true, data: { user, stats, recentOrders } });
    } catch (error) {
        console.error("Courier stats error:", error);
        res.status(500).json({ success: false, message: "Kurye detayı getirilemedi." });
    }
});


// Belirli bir kuryenin rapor/teslimat geçmişini Excel olarak indir.
// Tarih aralığı sınırlı (parseExportDateRange) + satır sayısı MAX_EXPORT_ROWS ile sınırlı.
// :userId = users.id (couriers.id DEĞİL)
router.get("/courier-stats/:userId/export", requireRole(['admin','super_admin','support']), exportLimiter, async (req, res) => {
    try {
        const userId = parseInt(req.params.userId);
        if (!userId) return res.status(400).json({ success: false, message: "Kurye ID geçersiz." });

        const range = parseExportDateRange(req.query);
        if (range.error) return res.status(400).json({ success: false, message: range.error });
        const { start, end } = range;

        const user = await User.findByPk(userId, { attributes: ['id', 'role', 'fullname'] });
        if (!user || user.role !== 'courier') {
            return res.status(404).json({ success: false, message: "Kurye bulunamadı." });
        }

        const report = await buildCourierReport(sequelize, {
            userId, courierName: user.fullname, start, end
        });
        await writeReport(res, report);
    } catch (error) {
        console.error("Courier stats export error:", error);
        if (!res.headersSent) res.status(500).json({ success: false, message: "Rapor indirilemedi." });
    }
});

module.exports = router;
