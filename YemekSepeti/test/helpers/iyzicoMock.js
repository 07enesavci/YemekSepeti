/**
 * Sahte iyzico API sunucusu (testler için).
 * iyzipay SDK'sı IYZICO_BASE_URL'e gerçek HTTP istekleri atar; testlerde bu sunucuya yönlendirilir.
 *
 * Kontrol uçları (testlerden):
 *   POST /__mock/fail-next   { path }  → o yola gelen bir sonraki isteği başarısız yanıtla
 *   GET  /__mock/calls                  → gelen istek kayıtları
 *   POST /__mock/reset
 */
const http = require('http');
const crypto = require('crypto');

function createIyzicoMock() {
    let calls = [];
    let failNext = new Set();
    let seq = 1000;
    const payments = new Map(); // paymentId -> { paidPrice, itemTransactions }

    const ok = (extra) => ({ status: 'success', locale: 'tr', systemTime: Date.now(), ...extra });
    const fail = (msg) => ({ status: 'failure', errorCode: '10051', errorMessage: msg || 'Kart limiti yetersiz', locale: 'tr' });

    function buildPayment(body) {
        const paymentId = String(++seq);
        const itemTransactions = (body.basketItems || []).map((b) => ({
            itemId: b.id,
            paymentTransactionId: String(++seq),
            price: b.price,
            paidPrice: b.price
        }));
        payments.set(paymentId, { paidPrice: body.paidPrice, itemTransactions, conversationId: body.conversationId });
        return ok({
            paymentId,
            price: body.price,
            paidPrice: body.paidPrice,
            conversationId: body.conversationId,
            itemTransactions,
            fraudStatus: 1
        });
    }

    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            let body = {};
            try { body = raw ? JSON.parse(raw) : {}; } catch (_) {}
            const path = req.url.split('?')[0];
            const send = (obj, code = 200) => {
                res.writeHead(code, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(obj));
            };

            if (path === '/__mock/reset') { calls = []; failNext = new Set(); return send({ ok: true }); }
            if (path === '/__mock/calls') return send(calls);
            if (path === '/__mock/fail-next') { failNext.add(body.path); return send({ ok: true }); }

            calls.push({ method: req.method, path, body });
            if (failNext.has(path)) { failNext.delete(path); return send(fail()); }

            switch (`${req.method} ${path}`) {
                case 'POST /payment/auth':
                    return send(buildPayment(body));
                case 'POST /payment/3dsecure/initialize': {
                    const paymentId = String(++seq);
                    payments.set(paymentId, { pending: body });
                    const html = `<html><body><form id="f" method="post" action="${body.callbackUrl}">` +
                        `<input name="status" value="success"><input name="paymentId" value="${paymentId}">` +
                        `<input name="conversationId" value="${body.conversationId}"><input name="mdStatus" value="1">` +
                        `</form></body></html>`;
                    return send(ok({
                        conversationId: body.conversationId,
                        paymentId,
                        threeDSHtmlContent: Buffer.from(html).toString('base64')
                    }));
                }
                case 'POST /payment/3dsecure/auth': {
                    const p = payments.get(String(body.paymentId));
                    if (!p || !p.pending) return send(fail('Ödeme bulunamadı'));
                    const done = buildPayment(p.pending);
                    // Gerçek iyzico 3DS'de paymentId aynı kalır
                    payments.set(String(body.paymentId), payments.get(done.paymentId));
                    return send({ ...done, paymentId: String(body.paymentId) });
                }
                case 'POST /payment/refund':
                    return send(ok({ paymentTransactionId: body.paymentTransactionId, price: body.price }));
                case 'POST /payment/cancel':
                    return send(ok({ paymentId: body.paymentId }));
                case 'POST /cardstorage/card': {
                    const number = String((body.card && body.card.cardNumber) || '');
                    return send(ok({
                        cardUserKey: body.cardUserKey || 'cuk_' + crypto.randomBytes(6).toString('hex'),
                        cardToken: 'ctk_' + crypto.randomBytes(6).toString('hex'),
                        lastFourDigits: number.slice(-4),
                        binNumber: number.slice(0, 6),
                        cardAssociation: 'MASTER_CARD'
                    }));
                }
                case 'DELETE /cardstorage/card':
                    return send(ok({}));
                default:
                    return send(fail('mock: bilinmeyen uç ' + path), 404);
            }
        });
    });

    return {
        start(port = 0) {
            return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server.address().port)));
        },
        stop() {
            return new Promise((resolve) => server.close(() => resolve()));
        }
    };
}

module.exports = { createIyzicoMock };
