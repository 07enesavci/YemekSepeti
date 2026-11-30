/**
 * 3D Secure ödemesini kesinleştirme — callback (routes/api/payments.js) ve zamanlanmış mutabakat
 * (lib/scheduledTasks.js) AYNI kodu kullanır.
 *
 * Para güvenliği kuralları:
 *  - "Belirsiz" sonuç (ağ hatası, 5xx, bozuk yanıt) BAŞARISIZ SAYILMAZ: para çekilmiş olabilir. Kayıt beklemede
 *    kalır ve mutabakat görevi iyzico'ya sorarak sonuçlandırır.
 *  - Kayıt, iyzico çağrısından ÖNCE atomik olarak sahiplenilir (claim); eşzamanlı iki callback'ten yalnızca biri işler.
 *  - Ödeme basketId ile kayda bağlanır. conversationId bağlayıcı değildir (iyzico bizim gönderdiğimizi yankılar).
 *    basketId başka kayda aitse İADE EDİLMEZ — o ödeme başka bir siparişin geçerli ödemesi olabilir.
 */
const { writeLog } = require('../config/logger');
const { completeThreeDS, retrievePayment, paymentDataFrom, round2 } = require('./iyzicoPayments');
const { cancelUnpaidOrder, notifyOrderPlaced } = require('./orderService');

const orderBasketId = (id) => `ORDER-${id}`;
const topupBasketId = (id) => `WALLET-${id}`;

/** iyzico açıkça "failure" dediyse true; ağ hatası / bozuk yanıt ise false (belirsiz). */
function isDefiniteFailure(err) {
    return !!(err && err.iyzico && typeof err.iyzico === 'object' && err.iyzico.status === 'failure');
}

/** Ödemenin iyzico'daki gerçek durumunu sorar → { state: 'paid' | 'failed' | 'unknown', result? } */
async function queryPayment({ paymentId, conversationId }) {
    try {
        const result = await retrievePayment({ paymentId, conversationId });
        return { state: result.paymentStatus === 'SUCCESS' ? 'paid' : 'failed', result };
    } catch (err) {
        return { state: isDefiniteFailure(err) ? 'failed' : 'unknown', error: err };
    }
}

/** 3DS ödemesini tamamlar; yanıt belirsizse iyzico'ya durumu sorar. */
async function settleThreeDS({ paymentId, conversationData, conversationId }) {
    try {
        return { state: 'paid', result: await completeThreeDS({ paymentId, conversationData, conversationId }) };
    } catch (err) {
        if (isDefiniteFailure(err)) return { state: 'failed', error: err };
        writeLog('WARN', '3DS tamamlama yanıtı belirsiz, durum sorgulanıyor', { conversationId, error: err.message });
        const q = await queryPayment({ paymentId, conversationId });
        // Tamamlama isteği hâlâ işleniyor olabilir: sorgu "ödenmedi" dese de kesin sayma, mutabakata bırak
        return q.state === 'paid' ? q : { state: 'unknown', error: err };
    }
}

async function refundPayment(ref, result) {
    const { refundIyzicoPaymentForOrder } = require('./iyzicoRefund');
    try {
        await refundIyzicoPaymentForOrder({ id: ref, order_number: String(ref), iyzico_payment_data: paymentDataFrom(result) }, '127.0.0.1');
        return true;
    } catch (err) {
        writeLog('ERROR', 'KRİTİK: ödeme alındı ama otomatik iade başarısız — elle iade edin', { ref, paymentId: result.paymentId, error: err.message });
        return false;
    }
}

/** @returns {null | 'basket' | 'amount' | 'fraud'} sorun türü */
function checkPayment(result, { basketId, amount }) {
    if (String(result.basketId || '') !== basketId) return 'basket';
    if (round2(result.paidPrice != null ? result.paidPrice : result.price) !== round2(amount)) return 'amount';
    if (result.fraudStatus != null && Number(result.fraudStatus) !== 1) return 'fraud';
    return null;
}

// ---------------------------------------------------------------- sipariş

async function applyOrderResult(order, settled) {
    const { Order } = require('../models');
    if (settled.state === 'unknown') {
        writeLog('ERROR', '3DS sonucu belirsiz — mutabakat bekliyor', { orderId: order.id });
        return 'unknown';
    }
    if (settled.state === 'failed') {
        await cancelUnpaidOrder(order.id, 'payment_failed');
        return 'failed';
    }
    const problem = checkPayment(settled.result, { basketId: orderBasketId(order.id), amount: order.total_amount });
    if (problem) {
        writeLog('ERROR', '3DS ödeme doğrulaması başarısız', { orderId: order.id, problem, paymentId: settled.result.paymentId });
        if (problem !== 'basket') await refundPayment(orderBasketId(order.id), settled.result);
        await cancelUnpaidOrder(order.id, `verify_${problem}`);
        return 'failed';
    }
    const [updated] = await Order.update(
        { status: 'pending', iyzico_payment_data: paymentDataFrom(settled.result) },
        { where: { id: order.id, status: 'awaiting_payment' } }
    );
    if (!updated) {
        const now = await Order.findByPk(order.id, { attributes: ['status'] });
        if (now && now.status !== 'payment_failed' && now.status !== 'cancelled') return 'paid';
        await refundPayment(orderBasketId(order.id), settled.result);
        return 'failed';
    }
    notifyOrderPlaced(order.id).catch(() => {});
    return 'paid';
}

/** @returns {Promise<'paid'|'failed'|'unknown'|'in_progress'>} */
async function finalizeOrder(order, { paymentId, conversationData }) {
    const { Order } = require('../models');
    const [claimed] = await Order.update(
        { iyzico_payment_data: JSON.stringify({ pendingPaymentId: String(paymentId) }) },
        { where: { id: order.id, status: 'awaiting_payment', iyzico_payment_data: null } }
    );
    if (!claimed) return 'in_progress';
    return applyOrderResult(order, await settleThreeDS({ paymentId, conversationData, conversationId: order.payment_conversation_id }));
}

/** Süresi dolmuş 'awaiting_payment' sipariş: ödeme denenmişse önce iyzico'ya sor, sonra karar ver. */
async function reconcileOrder(order) {
    let pendingPaymentId = null;
    try { pendingPaymentId = JSON.parse(order.iyzico_payment_data || '{}').pendingPaymentId || null; } catch (_) {}
    if (!pendingPaymentId) {
        // Tahsilat yalnızca bizim tamamlama çağrımızla olur; çağrı hiç yapılmadıysa para çekilmemiştir
        return (await cancelUnpaidOrder(order.id, 'payment_timeout', { onlyUnclaimed: true })) ? 'failed' : 'in_progress';
    }
    return applyOrderResult(order, await queryPayment({ paymentId: pendingPaymentId, conversationId: order.payment_conversation_id }));
}

// ---------------------------------------------------------------- cüzdan yükleme

async function failTopup(id, reason, status = 'failed', { onlyUnclaimed = false } = {}) {
    const { sequelize } = require('../models');
    const [r] = await sequelize.query(
        `UPDATE wallet_topups SET status = ?, failure_reason = ?, completed_at = NOW()
         WHERE id = ? AND status = 'pending' ${onlyUnclaimed ? 'AND payment_id IS NULL' : ''}`,
        { replacements: [status, reason, id] }
    );
    return !!(r && r.affectedRows);
}

async function applyTopupResult(topup, settled) {
    const { sequelize, WalletTransaction } = require('../models');
    if (settled.state === 'unknown') {
        writeLog('ERROR', 'Cüzdan yükleme 3DS sonucu belirsiz — mutabakat bekliyor', { topupId: topup.id });
        return 'unknown';
    }
    if (settled.state === 'failed') {
        await failTopup(topup.id, 'payment_failed');
        return 'failed';
    }
    const amount = round2(topup.amount);
    const problem = checkPayment(settled.result, { basketId: topupBasketId(topup.id), amount });
    if (problem) {
        writeLog('ERROR', 'Cüzdan yükleme doğrulaması başarısız', { topupId: topup.id, problem });
        if (problem !== 'basket') await refundPayment(topupBasketId(topup.id), settled.result);
        await failTopup(topup.id, `verify_${problem}`);
        return 'failed';
    }
    // Durum geçişi + bakiye aynı transaction'da: bakiye tam olarak bir kez eklenir
    const credited = await sequelize.transaction(async (t) => {
        const [r] = await sequelize.query(
            `UPDATE wallet_topups SET status = 'succeeded', payment_id = ?, completed_at = NOW() WHERE id = ? AND status = 'pending'`,
            { replacements: [String(settled.result.paymentId), topup.id], transaction: t }
        );
        if (!r || !r.affectedRows) return false;
        await sequelize.query('UPDATE users SET wallet_balance = wallet_balance + ? WHERE id = ?', { replacements: [amount, topup.user_id], transaction: t });
        const [[u]] = await sequelize.query('SELECT wallet_balance FROM users WHERE id = ?', { replacements: [topup.user_id], transaction: t });
        await WalletTransaction.create({
            user_id: topup.user_id,
            transaction_type: 'deposit',
            amount,
            balance_after: parseFloat(u.wallet_balance),
            description: `Cüzdana ${amount.toFixed(2)} TL yüklendi (iyzico 3D Secure)`
        }, { transaction: t });
        return true;
    });
    if (credited) return 'paid';
    const [[now]] = await sequelize.query('SELECT status FROM wallet_topups WHERE id = ?', { replacements: [topup.id] });
    if (now && now.status === 'succeeded') return 'paid';
    await refundPayment(topupBasketId(topup.id), settled.result);
    return 'failed';
}

async function finalizeTopup(topup, { paymentId, conversationData }) {
    const { sequelize } = require('../models');
    const [r] = await sequelize.query(
        `UPDATE wallet_topups SET payment_id = ? WHERE id = ? AND status = 'pending' AND payment_id IS NULL`,
        { replacements: [String(paymentId), topup.id] }
    );
    if (!r || !r.affectedRows) return 'in_progress';
    return applyTopupResult(topup, await settleThreeDS({ paymentId, conversationData, conversationId: topup.conversation_id }));
}

async function reconcileTopup(topup) {
    if (!topup.payment_id) {
        return (await failTopup(topup.id, 'payment_timeout', 'expired', { onlyUnclaimed: true })) ? 'failed' : 'in_progress';
    }
    return applyTopupResult(topup, await queryPayment({ paymentId: topup.payment_id, conversationId: topup.conversation_id }));
}

module.exports = {
    orderBasketId, topupBasketId, isDefiniteFailure, checkPayment,
    finalizeOrder, reconcileOrder, finalizeTopup, reconcileTopup, failTopup
};
