/**
 * Ödeme geri dönüşleri — /api/payments
 *
 * GET  /iyzico/3ds/start/:kind/:id   Bankanın 3DS doğrulama sayfasını (iyzico'dan alınan HTML) gösterir.
 *                                     HTML oturumda saklanır; yalnızca sahibi açabilir ve bir kez gösterilir.
 * POST /iyzico/3ds/callback          iyzico'nun banka doğrulaması sonrası tarayıcıyı gönderdiği adres.
 *                                     Gövdedeki veriye GÜVENİLMEZ: sonuç sunucudan iyzico'ya sorularak kesinleşir
 *                                     (lib/paymentFinalizer.js). Çapraz site POST olduğu için CSRF muafiyeti vardır,
 *                                     oturum çerezi gelmez.
 */
const express = require('express');
const router = express.Router();
const { writeLog } = require('../../config/logger');
const { cancelUnpaidOrder } = require('../../lib/orderService');
const { finalizeOrder, finalizeTopup, failTopup } = require('../../lib/paymentFinalizer');

const THREEDS_PAGE_CSP = [
    "default-src 'self' https: data:",
    "script-src 'self' 'unsafe-inline' https:",
    "style-src 'self' 'unsafe-inline' https:",
    "img-src 'self' https: data:",
    `form-action https: 'self'${process.env.NODE_ENV === 'production' ? '' : ' http:'}`,
    "frame-ancestors 'none'"
].join('; ');

router.get('/iyzico/3ds/start/:kind/:id', (req, res) => {
    const key = `${req.params.kind}:${parseInt(req.params.id, 10)}`;
    const store = req.session && req.session.threeDS;
    const html = store && Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null;
    if (!html) {
        return res.status(404).send('<h1>Ödeme oturumu bulunamadı</h1><p>Lütfen ödemeyi yeniden başlatın.</p>');
    }
    delete store[key];
    // iyzico/banka sayfası: dış formlara ve banka script'lerine izin veren, yalnızca bu yanıta özel CSP
    res.set('Content-Security-Policy', THREEDS_PAGE_CSP);
    res.set('Cache-Control', 'no-store');
    return res.type('html').send(Buffer.from(html, 'base64').toString('utf8'));
});

const TARGETS = {
    order: { fail: '/buyer/checkout', pending: '/buyer/orders' },
    topup: { fail: '/buyer/wallet', pending: '/buyer/wallet' }
};

function redirectTo(res, kind, outcome, successUrl) {
    if (outcome === 'paid') return res.redirect(303, successUrl);
    // in_progress / unknown: sonuç henüz belli değil → kullanıcıyı tekrar ödemeye YÖNLENDİRME
    if (outcome === 'unknown' || outcome === 'in_progress') return res.redirect(303, `${TARGETS[kind].pending}?payment=pending`);
    return res.redirect(303, `${TARGETS[kind].fail}?payment=failed`);
}

const bankApproved = (body) => body.status === 'success' && String(body.mdStatus) === '1' && /^[\w-]{1,64}$/.test(String(body.paymentId || ''));

async function handleOrder(res, conversationId, body) {
    const { Order } = require('../../models');
    const order = await Order.findOne({ where: { payment_conversation_id: conversationId } });
    if (!order) return redirectTo(res, 'order', 'failed');
    const successUrl = `/buyer/order-confirmation/${order.id}`;

    if (order.status !== 'awaiting_payment') {
        // Tekrarlanan geri dönüş (sayfa yenileme vb.)
        return redirectTo(res, 'order', ['payment_failed', 'cancelled'].includes(order.status) ? 'failed' : 'paid', successUrl);
    }
    if (!bankApproved(body)) {
        const cancelled = await cancelUnpaidOrder(order.id, `3ds_md_${String(body.mdStatus || 'yok').slice(0, 10)}`, { onlyUnclaimed: true });
        return redirectTo(res, 'order', cancelled ? 'failed' : 'in_progress');
    }
    return redirectTo(res, 'order', await finalizeOrder(order, { paymentId: body.paymentId, conversationData: body.conversationData }), successUrl);
}

async function handleTopup(res, conversationId, body) {
    const { sequelize } = require('../../models');
    const successUrl = '/buyer/wallet?topup=success';
    const [[topup]] = await sequelize.query('SELECT * FROM wallet_topups WHERE conversation_id = ?', { replacements: [conversationId] });
    if (!topup) return redirectTo(res, 'topup', 'failed');
    if (topup.status !== 'pending') return redirectTo(res, 'topup', topup.status === 'succeeded' ? 'paid' : 'failed', successUrl);
    if (!bankApproved(body)) {
        const failed = await failTopup(topup.id, '3ds_rejected', 'failed', { onlyUnclaimed: true });
        return redirectTo(res, 'topup', failed ? 'failed' : 'in_progress');
    }
    return redirectTo(res, 'topup', await finalizeTopup(topup, { paymentId: body.paymentId, conversationData: body.conversationData }), successUrl);
}

router.post('/iyzico/3ds/callback', async (req, res) => {
    const body = req.body || {};
    const conversationId = typeof body.conversationId === 'string' ? body.conversationId : '';
    const kind = conversationId.startsWith('TOPUP-') ? 'topup' : 'order';
    try {
        if (/^ORDER-\d+-[a-f0-9]+$/.test(conversationId)) return await handleOrder(res, conversationId, body);
        if (/^TOPUP-\d+-[a-f0-9]+$/.test(conversationId)) return await handleTopup(res, conversationId, body);
        writeLog('WARN', 'Bilinmeyen 3DS geri dönüşü', { conversationId: conversationId.slice(0, 80) });
        return redirectTo(res, kind, 'failed');
    } catch (err) {
        // Beklenmeyen hata: ödeme alınmış olabilir, "başarısız" DEME — mutabakat görevi sonuçlandırır
        writeLog('ERROR', '3DS geri dönüş hatası', { conversationId: conversationId.slice(0, 80), error: err.message, stack: err.stack });
        return redirectTo(res, kind, 'unknown');
    }
});

module.exports = router;
