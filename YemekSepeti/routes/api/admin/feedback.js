/**
 * Admin — öneri/şikayet yönetimi
 * (admin.js dosyasından bölündü — erişim kontrolü üst router'da)
 */
const express = require("express");
const { positiveId } = require('../../../lib/numbers');
const { requireRole } = require("../../../middleware/auth");
const { User, Feedback } = require("../../../models");
const { Op } = require("sequelize");
const router = express.Router();

// --- ADMİN SİPARİŞ YÖNETİMİ BİTİŞ ---

// --- ADMİN ÖNERİ / ŞİKAYET YÖNETİMİ ---
const FEEDBACK_VALID_STATUS = ['open', 'in_review', 'resolved'];

// Tüm öneri/şikayetleri listele (rol/tür/durum filtreleri + arama)
router.get("/feedback", requireRole(['admin','super_admin','support']), async (req, res) => {
    try {
        const { role, type, status, search, page = 1, limit = 100 } = req.query;
        const offset = (parseInt(page) - 1) * parseInt(limit);

        const where = {};
        if (role && role !== 'all') where.role = role;
        if (type && type !== 'all') where.type = type;
        if (status && status !== 'all') where.status = status;
        if (search && search.trim()) {
            where[Op.or] = [
                { subject: { [Op.like]: `%${search.trim()}%` } },
                { message: { [Op.like]: `%${search.trim()}%` } }
            ];
        }

        const result = await Feedback.findAndCountAll({
            where,
            include: [{ model: User, as: 'user', attributes: ['fullname', 'email'], required: false }],
            order: [['created_at', 'DESC']],
            limit: parseInt(limit) || 100,
            offset: offset || 0
        });

        // Özet sayaçlar (üstte rozet göstermek için)
        const openCount = await Feedback.count({ where: { status: 'open' } });

        res.json({
            success: true,
            openCount,
            data: result.rows.map(f => ({
                id: f.id,
                role: f.role,
                type: f.type,
                subject: f.subject,
                message: f.message,
                status: f.status,
                adminNote: f.admin_note,
                createdAt: f.created_at,
                user: f.user ? { fullname: f.user.fullname, email: f.user.email } : null
            })),
            total: result.count,
            page: parseInt(page),
            totalPages: Math.ceil(result.count / (parseInt(limit) || 100))
        });
    } catch (err) {
        console.error("Admin feedback list error:", err);
        res.status(500).json({ success: false, message: "Talepler yüklenemedi." });
    }
});


// Talebi güncelle: durum değiştir ve/veya yanıt ekle
router.put("/feedback/:id", requireRole(['admin','super_admin','support']), async (req, res) => {
    try {
        const id = positiveId(req.params.id);
        if (!id) return res.status(400).json({ success: false, message: 'Geçersiz kimlik.' });
        const { status, adminNote } = req.body;

        const feedback = await Feedback.findByPk(id);
        if (!feedback) return res.status(404).json({ success: false, message: "Talep bulunamadı." });

        const updateData = {};
        if (status !== undefined) {
            if (!FEEDBACK_VALID_STATUS.includes(status)) {
                return res.status(400).json({ success: false, message: "Geçersiz durum." });
            }
            updateData.status = status;
        }
        if (adminNote !== undefined) {
            updateData.admin_note = typeof adminNote === 'string' ? adminNote.trim().slice(0, 3000) : null;
        }
        if (Object.keys(updateData).length === 0) {
            return res.status(400).json({ success: false, message: "Güncellenecek veri yok." });
        }

        await feedback.update(updateData);

        // Kullanıcıya bildirim gönder (yanıt eklendiğinde veya çözüldüğünde)
        try {
            const { createNotification } = require('../../../lib/notificationHelper');
            const typeLabel = feedback.type === 'complaint' ? 'Şikayetiniz' : 'Öneriniz';
            if (updateData.admin_note) {
                await createNotification(feedback.user_id, 'feedback',
                    `${typeLabel} yanıtlandı`,
                    `"${feedback.subject}" başlıklı talebinize yanıt verildi.`, feedback.id);
            } else if (updateData.status === 'resolved') {
                await createNotification(feedback.user_id, 'feedback',
                    `${typeLabel} çözüldü`,
                    `"${feedback.subject}" başlıklı talebiniz çözüldü olarak işaretlendi.`, feedback.id);
            }
        } catch (notifyErr) {
            console.error('Feedback bildirim hatası:', notifyErr.message);
        }

        const { writeLog } = require('../../../config/logger');
        writeLog('INFO', 'Admin öneri/şikayet güncelledi', { feedbackId: id, status: updateData.status, adminId: req.session?.user?.id });

        // Canlı güncelleme: kullanıcının "Taleplerim" sayfası + diğer adminlerin listesi otomatik yenilensin
        if (global.io) {
            global.io.to(`user-${feedback.user_id}`).emit('feedback_updated', { id: feedback.id, status: feedback.status });
            global.io.to('admin').emit('feedback_updated', { id: feedback.id, status: feedback.status });
        }

        res.json({ success: true, message: "Talep güncellendi." });
    } catch (err) {
        console.error("Admin feedback update error:", err);
        res.status(500).json({ success: false, message: "Talep güncellenemedi." });
    }
});

module.exports = router;
