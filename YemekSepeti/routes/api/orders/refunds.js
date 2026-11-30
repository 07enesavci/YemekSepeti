/**
 * Siparişler — admin kısmi iade
 * (orders.js dosyasından bölündü — erişim kontrolü üst router'da)
 */
const express = require("express");
const { requireAuth } = require("../../../middleware/auth");
const { sequelize } = require("../../../config/database");
const { Order } = require("../../../models");
const { refundIyzicoPaymentPartial } = require("../../../lib/iyzicoRefund");
const { refundWalletForOrder } = require("../../../lib/walletHelper");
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

        // Satırı kilitle ve kalan iade edilebilir tutarı TEKRAR kontrol et — eşzamanlı iki kısmi
        // iade isteğinin toplam iade tutarını sınırın üzerine çıkarmasını önler.
        const refundTx = await sequelize.transaction();
        let order, alreadyRefunded, totalPaid, newRefundTotal;
        try {
            order = await Order.findByPk(orderId, {
                attributes: ['id', 'status', 'payment_method', 'iyzico_payment_data', 'iyzico_refunded_at',
                            'order_number', 'total_amount', 'partial_refund_amount'],
                transaction: refundTx,
                lock: refundTx.LOCK.UPDATE
            });

            if (order && order.payment_method === 'wallet') {
                alreadyRefunded = parseFloat(order.partial_refund_amount || 0);
                totalPaid = parseFloat(order.total_amount || 0);
                try {
                    await refundWalletForOrder(orderId, { transaction: refundTx, amount, reason: reason || 'Admin kısmi iade' });
                } catch (wErr) {
                    await refundTx.rollback();
                    if (wErr.code === 'REFUND_EXCEEDS') {
                        return res.status(400).json({ success: false, message: wErr.message });
                    }
                    throw wErr;
                }
                newRefundTotal = alreadyRefunded + amount;
                await Order.update({ partial_refund_amount: newRefundTotal.toFixed(2) }, { where: { id: orderId }, transaction: refundTx });
                await refundTx.commit();
                const { writeLog } = require('../../../config/logger');
                writeLog('INFO', 'Cüzdana kısmi iade yapıldı', { orderId, amount, reason, adminId: req.session?.user?.id });
                return res.json({
                    success: true,
                    message: `${amount.toFixed(2)} TL cüzdana iade edildi.`,
                    refundedAmount: amount,
                    totalRefunded: newRefundTotal
                });
            }

            if (!order || order.payment_method !== 'iyzico' || !order.iyzico_payment_data) {
                await refundTx.rollback();
                return res.status(400).json({ success: false, message: "Bu sipariş için iade yapılamaz (ödeme yöntemi uyumsuz)." });
            }

            alreadyRefunded = parseFloat(order.partial_refund_amount || 0);
            totalPaid = parseFloat(order.total_amount || 0);
            const maxRefundable = totalPaid - alreadyRefunded;

            if (amount > maxRefundable) {
                await refundTx.rollback();
                return res.status(400).json({
                    success: false,
                    message: `İade edilebilir maksimum tutar: ${maxRefundable.toFixed(2)} TL`
                });
            }

            await refundIyzicoPaymentPartial(order, amount, req.ip, reason || 'Admin kısmi iade');

            newRefundTotal = alreadyRefunded + amount;
            const updateData = { partial_refund_amount: newRefundTotal.toFixed(2) };
            if (newRefundTotal >= totalPaid) {
                updateData.iyzico_refunded_at = new Date();
            }
            await Order.update(updateData, { where: { id: orderId }, transaction: refundTx });

            await refundTx.commit();
        } catch (err) {
            try { await refundTx.rollback(); } catch (_) {}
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
            refundedAmount: amount,
            totalRefunded: newRefundTotal
        });
    } catch (error) {
        console.error('Kısmi iade hatası:', error?.message);
        res.status(500).json({ success: false, message: "İade işlemi sırasında hata oluştu. Lütfen tekrar deneyin." });
    }
});

module.exports = router;
