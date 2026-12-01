/**
 * Siparişler — admin kısmi iade
 * (orders.js dosyasından bölündü — erişim kontrolü üst router'da)
 */
const express = require("express");
const { requireAuth } = require("../../../middleware/auth");
const { sequelize } = require("../../../config/sequelize");
const { Order } = require("../../../models");
const { refundOrder, RefundError } = require("../../../lib/orderRefund");
const router = express.Router();


// Admin: Kısmi iade
router.post("/:id/partial-refund", requireAuth, async (req, res) => {
    try {
        const userRole = req.session?.user?.role;
        if (!['admin', 'super_admin'].includes(userRole)) {
            return res.status(403).json({ success: false, message: "Bu işlem için admin yetkisi gereklidir." });
        }

        const orderId = parseInt(req.params.id);
        if (isNaN(orderId) || orderId <= 0) {
            return res.status(400).json({ success: false, message: "Geçersiz sipariş ID'si." });
        }

        const { refundAmount, reason } = req.body;
        const amount = parseFloat(refundAmount);
        if (!amount || amount <= 0) {
            return res.status(400).json({ success: false, message: "Geçerli bir iade tutarı girin." });
        }

        // Nakit ödeme için sadece not kaydı alınır (fiziksel iade admin tarafından yapılır) — para
        // hareketi yok, kilitsiz hızlı yol yeterli.
        const cashCheck = await Order.findByPk(orderId, { attributes: ['id', 'payment_method'] });
        if (!cashCheck) {
            return res.status(404).json({ success: false, message: "Sipariş bulunamadı." });
        }
        if (cashCheck.payment_method === 'cash') {
            if (!reason || !reason.trim()) {
                return res.status(400).json({ success: false, message: "Nakit iade için açıklama notu zorunludur." });
            }
            const refAmount = parseFloat(refundAmount);
            if (!refAmount || refAmount <= 0) {
                return res.status(400).json({ success: false, message: "Geçerli bir iade tutarı girin." });
            }
            await Order.update(
                { cash_refund_note: `${reason} — Tutar: ${refAmount.toFixed(2)} TL — Admin: ${req.session?.user?.id} — ${new Date().toISOString()}` },
                { where: { id: orderId } }
            );
            const { writeLog } = require('../../../config/logger');
            writeLog('INFO', 'Nakit iade notu kaydedildi', { orderId, amount: refAmount, reason, adminId: req.session?.user?.id });
            return res.json({ success: true, message: `Nakit iade notu kaydedildi: ${refAmount.toFixed(2)} TL` });
        }

        // Satır kilitli: eşzamanlı iki kısmi iade toplam tutarı aşamaz. Tutar kalemlere dağıtılır (lib/orderRefund.js).
        let refund;
        try {
            refund = await sequelize.transaction(async (t) => {
                const order = await Order.findByPk(orderId, { transaction: t, lock: t.LOCK.UPDATE });
                if (!order || ['awaiting_payment', 'payment_failed'].includes(order.status)) {
                    throw new RefundError(400, "Bu sipariş için iade yapılamaz.");
                }
                const r = await refundOrder({
                    order, transaction: t, amount, to: req.body.refundTo === 'wallet' ? 'wallet' : 'card', ip: req.ip,
                    reason: (typeof reason === 'string' && reason.trim().slice(0, 150)) || 'Admin kısmi iade'
                });
                if (!r.to) throw new RefundError(400, "Bu sipariş için iade yapılamaz (ödeme yöntemi uyumsuz).");
                return r;
            });
        } catch (err) {
            if (err.status) return res.status(err.status).json({ success: false, message: err.message });
            console.error('Kısmi iade hatası:', err?.message);
            return res.status(500).json({ success: false, message: "İade işlemi sırasında hata oluştu. Lütfen tekrar deneyin." });
        }

        const { writeLog } = require('../../../config/logger');
        writeLog('INFO', 'Kısmi iade yapıldı', {
            orderId, amount, reason, adminId: req.session?.user?.id
        });

        res.json({
            success: true,
            message: `${amount.toFixed(2)} TL iade başarıyla yapıldı.`,
            refundedAmount: refund.refunded,
            refundedTo: refund.to,
            totalRefunded: refund.total
        });
    } catch (error) {
        console.error('Kısmi iade hatası:', error?.message);
        res.status(500).json({ success: false, message: "İade işlemi sırasında hata oluştu. Lütfen tekrar deneyin." });
    }
});

module.exports = router;
