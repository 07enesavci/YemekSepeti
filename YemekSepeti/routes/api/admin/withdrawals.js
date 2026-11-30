/**
 * Admin — cüzdandan para çekme talepleri.
 * Para hareketi ve tam IBAN içerdiği için yalnızca admin/super_admin (support göremez).
 */
const express = require("express");
const { requireRole } = require("../../../middleware/auth");
const { sequelize } = require("../../../models");
const { ADMIN_ROLES } = require("./roles");
const { closeWithdrawal } = require("../../../lib/walletWithdrawal");
const { createNotification } = require("../../../lib/notificationHelper");
const { writeLog } = require("../../../config/logger");
const router = express.Router();

const STATUSES = ['pending', 'paid', 'rejected', 'cancelled'];

router.get("/withdrawals", requireRole(ADMIN_ROLES), async (req, res) => {
    try {
        const status = STATUSES.includes(req.query.status) ? req.query.status : 'pending';
        const [rows] = await sequelize.query(
            `SELECT w.id, w.amount, w.iban, w.account_holder, w.status, w.admin_note, w.bank_reference, w.created_at, w.processed_at,
                    w.user_id, u.fullname, u.email
             FROM wallet_withdrawals w JOIN users u ON u.id = w.user_id
             WHERE w.status = ? ORDER BY w.id ${status === 'pending' ? 'ASC' : 'DESC'} LIMIT 200`, { replacements: [status] });
        res.set('Cache-Control', 'no-store');
        res.json({
            success: true,
            withdrawals: rows.map((w) => ({
                id: w.id, amount: Number(w.amount), iban: w.iban, accountHolder: w.account_holder, status: w.status, note: w.admin_note,
                reference: w.bank_reference, createdAt: w.created_at, processedAt: w.processed_at,
                user: { id: w.user_id, fullname: w.fullname, email: w.email }
            }))
        });
    } catch (err) {
        writeLog('ERROR', 'Para çekme listesi hatası', { error: err.message });
        res.status(500).json({ success: false, message: "Talepler yüklenemedi." });
    }
});

function close(status, field, label, messageFor) {
    return async (req, res) => {
        const id = Number(req.params.id);
        const text = typeof (req.body && req.body[field]) === 'string' ? req.body[field].trim().slice(0, 100) : '';
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, message: "Geçersiz talep." });
        if (!text) return res.status(400).json({ success: false, message: `${label} zorunludur.` });
        try {
            const adminId = req.session.user.id;
            const w = await closeWithdrawal(id, status, { adminId, [field]: text });
            writeLog('INFO', 'Para çekme talebi sonuçlandı', { id, status, adminId, amount: w.amount });
            createNotification(w.userId, 'wallet', 'Para çekme talebi', messageFor(w, text), w.id).catch(() => {});
            res.json({ success: true, withdrawal: w });
        } catch (err) {
            if (err.status) return res.status(err.status).json({ success: false, message: err.message });
            writeLog('ERROR', 'Para çekme sonuçlandırma hatası', { id, error: err.message });
            res.status(500).json({ success: false, message: "İşlem tamamlanamadı." });
        }
    };
}

router.post("/withdrawals/:id/pay", requireRole(ADMIN_ROLES),
    close('paid', 'reference', 'Banka işlem referansı', (w) => `${w.amount.toFixed(2)} TL banka hesabınıza gönderildi.`));
router.post("/withdrawals/:id/reject", requireRole(ADMIN_ROLES),
    close('rejected', 'note', 'Red gerekçesi', (w, note) => `Talebiniz reddedildi: ${note}. Tutar cüzdanınıza geri yüklendi.`));

module.exports = router;
