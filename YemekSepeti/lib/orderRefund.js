/**
 * Sipariş iadesi — tek giriş noktası (tam/kısmi, karta/cüzdana).
 * Sipariş satırı çağıran tarafından KİLİTLENMİŞ olmalıdır (SELECT ... FOR UPDATE, aynı transaction).
 *
 * iyzico iadeleri iyzico_refunds defterine transaction dışında yazılır: önce 'pending', sonra sonuç. Böylece iade
 * başarılı olup sipariş transaction'ı geri alınırsa tekrar denemede aynı kalem ikinci kez iade edilmez.
 * Sonucu belirsiz (ağ hatası) iade varsa otomatik iade durur; iyzico panelinden elle kontrol gerekir.
 */
const { Iyzipay, iyzicoCall } = require('./iyzicoClient');
const { writeLog } = require('../config/logger');

const toCents = (n) => Math.round(Number(n || 0) * 100);
const fromCents = (c) => Math.round(c) / 100;

class RefundError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function parsePayment(order) {
    let data;
    try { data = JSON.parse(order.iyzico_payment_data); } catch (_) { data = null; }
    if (!data || !Array.isArray(data.itemTransactions) || !data.itemTransactions.length) {
        throw new RefundError(502, 'iyzico ödeme verisi okunamadı; iade elle yapılmalı.');
    }
    return data;
}

// Defter sorguları bilerek transaction'sız: kilitli transaction geri alınsa da kayıt kalır
async function ledger(orderId) {
    const { sequelize } = require('../models');
    const [rows] = await sequelize.query(
        'SELECT payment_transaction_id AS txn, amount, status FROM iyzico_refunds WHERE order_id = ?', { replacements: [orderId] }
    );
    return rows;
}

const isUnsettled = (r) => r.status === 'unknown' || r.status === 'pending';

async function refundToCard(order, cents, rows, walletCents, ip) {
    const { sequelize } = require('../models');
    if (rows.some(isUnsettled)) {
        throw new RefundError(502, 'Bu siparişte sonucu belirsiz bir iade var. iyzico panelinden kontrol edilmeli.');
    }
    const done = {};
    rows.filter((r) => r.status === 'succeeded').forEach((r) => { done[r.txn] = (done[r.txn] || 0) + toCents(r.amount); });
    const ledgerTotal = Object.values(done).reduce((a, b) => a + b, 0);
    // Defter öncesi (eski) kısmi iadeler hep ilk kaleme yapılıyordu
    const legacy = Math.max(0, toCents(order.partial_refund_amount) - ledgerTotal - walletCents);
    const items = parsePayment(order).itemTransactions.map((it, i) => {
        const txn = String(it.paymentTransactionId);
        const price = toCents(it.paidPrice != null ? it.paidPrice : it.price);
        return { txn, left: Math.max(0, price - (done[txn] || 0) - (i === 0 ? legacy : 0)) };
    });
    if (items.reduce((a, i) => a + i.left, 0) < cents) throw new RefundError(400, 'Karta iade edilebilecek tutar yetersiz.');

    let remaining = cents;
    for (const item of items) {
        const part = Math.min(item.left, remaining);
        if (part <= 0) continue;
        const price = fromCents(part).toFixed(2);
        const [id] = await sequelize.query(
            `INSERT INTO iyzico_refunds (order_id, payment_transaction_id, amount, status) VALUES (?, ?, ?, 'pending')`,
            { replacements: [order.id, item.txn, price] }
        );
        const mark = (status, error = null) => sequelize.query('UPDATE iyzico_refunds SET status = ?, error = ? WHERE id = ?',
            { replacements: [status, error && String(error).slice(0, 255), id] });
        try {
            await iyzicoCall('refund', 'create', {
                locale: Iyzipay.LOCALE.TR,
                conversationId: `REFUND-${order.id}-${id}`,
                paymentTransactionId: item.txn,
                price,
                currency: Iyzipay.CURRENCY.TRY,
                ip: ip || '127.0.0.1',
                reason: Iyzipay.REFUND_REASON.BUYER_REQUEST,
                description: `Siparis iadesi ${order.order_number || order.id}`
            });
        } catch (err) {
            const definite = !!(err.iyzico && err.iyzico.status === 'failure') || err.code === 'IYZICO_NOT_CONFIGURED';
            await mark(definite ? 'failed' : 'unknown', err.message);
            writeLog('ERROR', definite ? 'iyzico iade reddedildi' : 'iyzico iade sonucu BELİRSİZ — elle kontrol edin',
                { orderId: order.id, refundId: id, error: err.message });
            throw new RefundError(502, definite
                ? `Ödeme iadesi tamamlanamadı: ${err.message}`
                : 'Ödeme iadesinin sonucu alınamadı. Destek ekibi kontrol edecek.');
        }
        await mark('succeeded');
        remaining -= part;
    }
}

/**
 * @param {object} o
 * @param {object} o.order         kilitli Order
 * @param {object} o.transaction
 * @param {number} [o.amount]      verilmezse kalan tutarın tamamı
 * @param {'card'|'wallet'} [o.to] iyzico ödemesinde iade hedefi (cüzdan ödemesi daima cüzdana döner)
 * @returns {Promise<{ refunded: number, to: 'card'|'wallet'|null, total: number }>}
 */
async function refundOrder({ order, transaction, amount, to = 'card', ip, reason }) {
    const { refundWalletForOrder, getRefundedTotal } = require('./walletHelper');
    const none = { refunded: 0, to: null, total: 0 };
    if (!['iyzico', 'wallet'].includes(order.payment_method)) return none;
    if (order.payment_method === 'iyzico' && !order.iyzico_payment_data) return none;

    const rows = order.payment_method === 'iyzico' ? await ledger(order.id) : [];
    const walletCents = toCents(await getRefundedTotal(order.id, transaction));
    const cardCents = rows.filter((r) => r.status === 'succeeded').reduce((a, r) => a + toCents(r.amount), 0);
    const paid = toCents(order.total_amount);
    // Sipariş kaydı geri alınmış olabilir; defter + cüzdan hareketleri gerçeği söyler → büyük olan esas
    const already = order.iyzico_refunded_at ? paid : Math.max(toCents(order.partial_refund_amount), cardCents + walletCents);
    const remaining = paid - already;
    const cents = amount != null ? toCents(amount) : remaining;
    if (amount != null && !(cents > 0)) throw new RefundError(400, 'Geçerli bir iade tutarı girin.');
    if (cents > remaining) throw new RefundError(400, `İade edilebilir maksimum tutar: ${fromCents(remaining).toFixed(2)} TL`);

    const target = order.payment_method === 'wallet' ? 'wallet' : to;
    if (cents > 0 && target === 'wallet') {
        if (rows.some(isUnsettled)) {
            throw new RefundError(502, 'Bu siparişte sonucu belirsiz bir kart iadesi var. Önce iyzico panelinden kontrol edilmeli.');
        }
        await refundWalletForOrder(order.id, { transaction, amount: fromCents(cents), reason, allowAnyMethod: true });
    } else if (cents > 0) {
        await refundToCard(order, cents, rows, walletCents, ip);
    }
    const total = already + Math.max(0, cents);
    await order.update({
        partial_refund_amount: fromCents(total).toFixed(2),
        ...(total >= paid && !order.iyzico_refunded_at ? { iyzico_refunded_at: new Date() } : {})
    }, { transaction });
    return { refunded: fromCents(Math.max(0, cents)), to: cents > 0 ? target : null, total: fromCents(total) };
}

module.exports = { refundOrder, RefundError };
