/**
 * Alıcı — cüzdan, para yükleme/çekme, kuponlar
 */
const express = require("express");
const { requireRole }=require("../../../middleware/auth");
const { User, WalletTransaction } = require("../../../models");
const { Iyzipay, isIyzicoConfigured } = require("../../../lib/iyzicoClient");
const { isThreeDSEnabled, newConversationId, buildParties, initThreeDS, chargeDirect } = require("../../../lib/iyzicoPayments");
const { topupBasketId } = require("../../../lib/paymentFinalizer");
const { getWithdrawable, requestWithdrawal, closeWithdrawal, listForUser } = require("../../../lib/walletWithdrawal");
const { writeLog } = require("../../../config/logger");
const { strictLimiter } = require("../../../middleware/security");
const iyzicoCards = require("../../../lib/iyzicoCards");
const { activeCoupons, activeCouponsWithSellers } = require("../../../lib/couponService");
const { asyncRoute } = require("../../../lib/httpError");
const router = express.Router();

router.get("/wallet", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;

        // Gerçek bakiyeyi veritabanından oku
        const user = await User.findByPk(userId, { attributes: ['wallet_balance'] });
        const balance = user ? parseFloat(user.wallet_balance) || 0 : 0;

        // Son 20 işlem geçmişi
        let transactions = [];
        try {
            transactions = await WalletTransaction.findAll({
                where: { user_id: userId },
                order: [['created_at', 'DESC']],
                limit: 20,
                attributes: ['id', 'transaction_type', 'amount', 'balance_after', 'description', 'created_at']
            });
        } catch (txErr) {
            // Tablo henüz oluşmamışsa sessiz geç
        }

        const formattedCoupons = await activeCouponsWithSellers();
        res.json({
            success: true,
            data: {
                balance: balance,
                transactions: transactions.map(t => ({
                    id: t.id,
                    type: t.transaction_type,
                    amount: parseFloat(t.amount),
                    balanceAfter: parseFloat(t.balance_after),
                    description: t.description,
                    createdAt: t.created_at
                })),
                coupons: formattedCoupons
            }
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

// --- CÜZDAN PARA YÜKLEME (iyzico; varsayılan 3D Secure) ---
router.post("/wallet/topup", requireRole('buyer'), strictLimiter, async (req, res) => {
    try {
        const userId = req.session.user.id;
        const { amount, cardData, savedCardId, savedCardCvc } = req.body || {};

        const topupAmount = parseFloat(amount);
        if (!Number.isFinite(topupAmount) || topupAmount < 10 || topupAmount > 5000) {
            return res.status(400).json({ success: false, message: "Yükleme tutarı 10₺ ile 5.000₺ arasında olmalıdır." });
        }
        const roundedAmount = Math.round(topupAmount * 100) / 100;

        if (!isIyzicoConfigured()) {
            return res.status(503).json({ success: false, message: "Online ödeme şu an kullanılamıyor." });
        }

        let paymentCard = null;
        if (savedCardId) {
            const built = await iyzicoCards.buildPaymentCardFromSaved({ savedCardId, userId, cvc: savedCardCvc });
            if (built.error) return res.status(400).json({ success: false, message: built.error });
            paymentCard = built.paymentCard;
        } else if (cardData) {
            if (!cardData.cardHolderName || !cardData.cardNumber || !cardData.expireMonth || !cardData.expireYear || !cardData.cvc) {
                return res.status(400).json({ success: false, message: "Kart bilgileri eksik." });
            }
            paymentCard = {
                cardHolderName: String(cardData.cardHolderName),
                cardNumber: String(cardData.cardNumber).replace(/\s/g, ""),
                expireMonth: String(cardData.expireMonth).padStart(2, '0'),
                expireYear: String(cardData.expireYear).slice(-2),
                cvc: String(cardData.cvc),
                registerCard: '0'
            };
        } else {
            return res.status(400).json({ success: false, message: "Ödeme için kart bilgisi gerekli." });
        }

        const parties = await buildParties(userId, null, req.ip);
        const basketItems = [{ id: 'WALLET-TOPUP', name: 'Cüzdan Para Yükleme', category1: 'Cüzdan', itemType: Iyzipay.BASKET_ITEM_TYPE.VIRTUAL, price: roundedAmount.toFixed(2) }];
        const { sequelize } = require("../../../models");

        if (isThreeDSEnabled()) {
            const conversationId = newConversationId('TOPUP', userId);
            const [ins] = await sequelize.query(
                `INSERT INTO wallet_topups (user_id, amount, conversation_id, status) VALUES (?, ?, ?, 'pending')`,
                { replacements: [userId, roundedAmount, conversationId] }
            );
            const topupId = ins && (ins.insertId || ins);
            try {
                const init = await initThreeDS({ conversationId, price: roundedAmount, basketId: topupBasketId(topupId), basketItems, paymentCard, parties });
                req.session.threeDS = { ...(req.session.threeDS || {}), [`topup:${topupId}`]: init.html };
                return req.session.save(() => res.json({
                    success: true,
                    requires3ds: true,
                    redirectUrl: `/api/payments/iyzico/3ds/start/topup/${topupId}`
                }));
            } catch (initErr) {
                await sequelize.query(`UPDATE wallet_topups SET status = 'failed', failure_reason = '3ds_init', completed_at = NOW() WHERE id = ?`, { replacements: [topupId] });
                return res.status(400).json({ success: false, message: initErr.message || "3D Secure başlatılamadı." });
            }
        }

        // 3DS kapalı (IYZICO_3DS=false): doğrudan ödeme
        let result;
        try {
            result = await chargeDirect({
                conversationId: newConversationId('TOPUP', userId), price: roundedAmount,
                basketId: `WALLET-${userId}-${Date.now()}`, basketItems, paymentCard, parties
            });
        } catch (payErr) {
            return res.status(400).json({ success: false, message: payErr.message || "Ödeme başarısız oldu. Lütfen kart bilgilerinizi kontrol edin." });
        }

        const t = await sequelize.transaction();
        try {
            await sequelize.query(`UPDATE users SET wallet_balance = wallet_balance + ? WHERE id = ?`, { replacements: [roundedAmount, userId], transaction: t });
            const [[updatedUser]] = await sequelize.query(`SELECT wallet_balance FROM users WHERE id = ?`, { replacements: [userId], transaction: t });
            const newBalance = parseFloat(updatedUser.wallet_balance);
            await WalletTransaction.create({
                user_id: userId,
                transaction_type: 'deposit',
                amount: roundedAmount,
                balance_after: newBalance,
                description: `Cüzdana ${roundedAmount.toFixed(2)} TL yüklendi (iyzico)`
            }, { transaction: t });
            await t.commit();
            return res.json({ success: true, message: `${roundedAmount.toFixed(2)} TL başarıyla cüzdanınıza yüklendi.`, data: { newBalance, amount: roundedAmount, paymentId: result.paymentId } });
        } catch (dbErr) {
            await t.rollback();
            return res.status(500).json({ success: false, message: "Ödeme alındı ancak bakiye güncellenirken hata oluştu. Lütfen destek ile iletişime geçin." });
        }
    } catch (error) {
        return res.status(500).json({ success: false, message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin." });
    }
});

// --- CÜZDANDAN PARA ÇEKME ---
function withdrawalHandler(fn) {
    return async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store');
            res.json({ success: true, ...(await fn(req)) });
        } catch (err) {
            if (err.status) return res.status(err.status).json({ success: false, message: err.message });
            writeLog('ERROR', 'Para çekme hatası', { userId: req.session.user.id, error: err.message });
            res.status(500).json({ success: false, message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin." });
        }
    };
}

router.get("/wallet/withdrawals", requireRole('buyer'), withdrawalHandler(async (req) => ({
    ...(await getWithdrawable(req.session.user.id)),
    withdrawals: await listForUser(req.session.user.id)
})));

router.post("/wallet/withdraw", requireRole('buyer'), strictLimiter, withdrawalHandler(async (req) => ({
    withdrawal: await requestWithdrawal(req.session.user.id, req.body || {})
})));

router.delete("/wallet/withdrawals/:id", requireRole('buyer'), withdrawalHandler(async (req) => ({
    withdrawal: await closeWithdrawal(parseInt(req.params.id, 10) || 0, 'cancelled', { userId: req.session.user.id })
})));

router.get("/coupons/active", requireRole('buyer'), asyncRoute(async (req, res) => {
    res.json({ success: true, coupons: await activeCoupons({ limit: 10 }) });
}, "Kuponlar yüklenemedi."));

module.exports = router;
