/**
 * İade / iptal (dört yol) ve cüzdandan para çekme.
 */
const { test, describe, after, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { Client } = require('../helpers/client');
const { completeThreeDS } = require('../helpers/threeds');
const F = require('../helpers/fixtures');

let admin, support;
before(async () => {
    admin = new Client('admin'); await admin.login((await F.createUser({ role: 'admin' })).email);
    support = new Client('admin'); await support.login((await F.createUser({ role: 'support' })).email);
});
after(async () => { await F.close(); await require('../../models').sequelize.close(); });
beforeEach(() => mock('/__mock/reset', {}));

function mock(path, body) {
    return new Promise((resolve, reject) => {
        const req = http.request(new URL(path, process.env.TEST_IYZICO_MOCK_URL), { method: body ? 'POST' : 'GET' }, (res) => {
            let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve(JSON.parse(d)));
        });
        req.on('error', reject);
        req.end(body ? JSON.stringify(body) : '');
    });
}
const CARD = { cardHolderName: 'T K', cardNumber: '5528790000000008', expireMonth: '12', expireYear: '2030', cvc: '123' };
const refunds = async () => (await mock('/__mock/calls')).filter((c) => c.path === '/payment/refund');
const refundSum = async () => (await refunds()).reduce((a, c) => a + Number(c.body.price), 0);
const row = (id) => F.one('SELECT status, partial_refund_amount, iyzico_refunded_at FROM orders WHERE id = ?', [id]);
const stockOf = async (m) => (await F.one('SELECT stock_quantity FROM meals WHERE id = ?', [m.id])).stock_quantity;

/** Ödenmiş sipariş: iki kalem (60 + 40 = 100 TL) */
async function paidOrder(method = 'iyzico', { coupon } = {}) {
    const s = await F.createSeller();
    const m1 = await F.createMeal(s.sellerId, { price: 60, stock: 5 });
    const m2 = await F.createMeal(s.sellerId, { price: 40, stock: 5 });
    const u = await F.createUser({ walletBalance: method === 'wallet' ? 100 : 0 });
    const c = new Client(); await c.login(u.email);
    const r = await c.post('/api/orders', { cart: F.cartOf([m1], [m2]), deliveryType: 'pickup', paymentMethod: method, iyzicoCard: method === 'iyzico' ? CARD : undefined, couponCode: coupon });
    assert.equal(r.status, 200, r.text);
    if (method === 'iyzico') await completeThreeDS(c, r);
    const sc = new Client('partner'); await sc.login(s.email);
    return { s, sc, u, c, m1, m2, id: r.body.orderId };
}
const partial = (id, body) => admin.post(`/api/orders/${id}/partial-refund`, body);

describe('iptal iadesi', () => {
    test('kart: kalem kalem tam iade; stok geri gelir', async () => {
        const o = await paidOrder();
        const r = await o.c.put(`/api/orders/${o.id}/cancel`, {});
        assert.equal(r.status, 200, r.text);
        assert.deepEqual(r.body.refund, { refunded: 100, to: 'card', total: 100 });
        assert.equal((await refunds()).length, 2);
        assert.equal(await refundSum(), 100);
        assert.ok((await row(o.id)).iyzico_refunded_at);
        assert.equal(await stockOf(o.m1), 5);
        assert.equal(await F.walletBalance(o.u.id), 0);
    });

    test('kartla ödenen siparişte cüzdana iade: anında, iyzico çağrılmaz, sonra karta da iade edilemez', async () => {
        const o = await paidOrder();
        const r = await o.c.put(`/api/orders/${o.id}/cancel`, { refundTo: 'wallet' });
        assert.equal(r.body.refund.to, 'wallet');
        assert.equal(await F.walletBalance(o.u.id), 100);
        assert.equal((await partial(o.id, { refundAmount: 10, reason: 'x' })).status, 400);
        assert.equal((await refunds()).length, 0);
    });

    test('kapıda ödeme: iade yok; cüzdana iade istense de para oluşmaz', async () => {
        const o = await paidOrder('cash');
        const r = await o.c.put(`/api/orders/${o.id}/cancel`, { refundTo: 'wallet' });
        assert.equal(r.status, 200);
        assert.equal(await F.walletBalance(o.u.id), 0);
        assert.equal((await partial(o.id, { refundAmount: 50, reason: 'nakit', refundTo: 'wallet' })).status, 200);
        assert.equal(await F.walletBalance(o.u.id), 0, 'nakit iade yalnızca not düşer');
    });

    test('eşzamanlı 4 iptal (alıcı + satıcı + admin): tek iade, tek stok iadesi', async () => {
        const o = await paidOrder();
        const rs = await Promise.all([
            o.c.put(`/api/orders/${o.id}/cancel`, {}), o.c.put(`/api/orders/${o.id}/cancel`, { refundTo: 'wallet' }),
            o.sc.put(`/api/orders/seller/orders/${o.id}/status`, { status: 'cancelled' }),
            admin.put(`/api/admin/orders/${o.id}/status`, { status: 'cancelled' })
        ]);
        assert.equal(rs.filter((r) => r.status === 200).length, 1, rs.map((r) => r.status).join(','));
        assert.equal(await refundSum() + await F.walletBalance(o.u.id), 100);
        assert.equal(await stockOf(o.m1), 5);
    });

    test('alıcı iptali ile satıcı onayı yarışı: iade edilmiş sipariş onaylı kalamaz', async () => {
        for (let i = 0; i < 4; i++) {
            const o = await paidOrder('wallet');
            await Promise.all([o.c.put(`/api/orders/${o.id}/cancel`, {}), o.sc.put(`/api/orders/seller/orders/${o.id}/status`, { status: 'confirmed' })]);
            const refunded = await F.walletBalance(o.u.id) === 100;
            assert.equal((await row(o.id)).status === 'cancelled', refunded);
        }
    });

    test('iptal edilmiş sipariş admin/satıcı tarafından yeniden açılamaz', async () => {
        const o = await paidOrder('wallet');
        await o.c.put(`/api/orders/${o.id}/cancel`, {});
        for (const status of ['pending', 'confirmed', 'delivered', 'cancelled']) {
            assert.equal((await admin.put(`/api/admin/orders/${o.id}/status`, { status })).status, 400, status);
            assert.equal((await o.sc.put(`/api/orders/seller/orders/${o.id}/status`, { status })).status, 400, status);
        }
        assert.equal(await F.walletBalance(o.u.id), 100);
    });

    test('iyzico iadeyi reddederse sipariş iptal edilmez, stok/kupon değişmez', async () => {
        const coupon = await F.createCoupon({ value: 10 });
        const o = await paidOrder('iyzico', { coupon: coupon.code });
        await mock('/__mock/fail-next', { path: '/payment/refund' });
        assert.equal((await o.c.put(`/api/orders/${o.id}/cancel`, {})).status, 502);
        assert.equal((await row(o.id)).status, 'pending');
        assert.equal(await stockOf(o.m1), 4);
        assert.equal(Number((await F.one('SELECT COUNT(*) n FROM coupon_usages WHERE order_id = ?', [o.id])).n), 1);
        assert.equal((await o.c.put(`/api/orders/${o.id}/cancel`, {})).status, 200);
        assert.equal(Number((await F.one('SELECT COUNT(*) n FROM coupon_usages WHERE order_id = ?', [o.id])).n), 0);
    });

    test('ilk kalem iade olup ikincisi reddedilirse tekrar denemede ilk kalem İKİNCİ KEZ iade edilmez', async () => {
        const o = await paidOrder();
        await mock('/__mock/fail-after', { path: '/payment/refund', skip: 1 });
        assert.equal((await o.c.put(`/api/orders/${o.id}/cancel`, {})).status, 502);
        assert.equal((await o.c.put(`/api/orders/${o.id}/cancel`, {})).status, 200);
        const ok = await F.q(`SELECT payment_transaction_id t, SUM(amount) a FROM iyzico_refunds WHERE order_id = ? AND status = 'succeeded' GROUP BY t`, [o.id]);
        assert.deepEqual(ok.map((x) => Number(x.a)).sort((a, b) => a - b), [40, 60]);
    });

    test('ilk kalem karta iade olduysa kalan cüzdana: toplam ödeneni aşmaz', async () => {
        const o = await paidOrder();
        await mock('/__mock/fail-after', { path: '/payment/refund', skip: 1 });
        await o.c.put(`/api/orders/${o.id}/cancel`, {});
        assert.equal((await o.c.put(`/api/orders/${o.id}/cancel`, { refundTo: 'wallet' })).status, 200);
        const card = await F.one(`SELECT COALESCE(SUM(amount),0) a FROM iyzico_refunds WHERE order_id = ? AND status = 'succeeded'`, [o.id]);
        assert.equal(Number(card.a) + await F.walletBalance(o.u.id), 100);
    });

    test('iade yanıtı koparsa (belirsiz) otomatik ikinci iade yapılmaz — ne karta ne cüzdana', async () => {
        const o = await paidOrder();
        await mock('/__mock/drop-next', { path: '/payment/refund' });
        assert.equal((await o.c.put(`/api/orders/${o.id}/cancel`, {})).status, 502);
        assert.equal((await o.c.put(`/api/orders/${o.id}/cancel`, {})).status, 502);
        assert.equal((await o.c.put(`/api/orders/${o.id}/cancel`, { refundTo: 'wallet' })).status, 502);
        assert.equal((await refunds()).length, 1);
        assert.equal(await F.walletBalance(o.u.id), 0);
        assert.equal((await F.one('SELECT status FROM iyzico_refunds WHERE order_id = ?', [o.id])).status, 'unknown');
    });
});

describe('otomatik zaman aşımı iptali', () => {
    const run = async () => {
        process.env.ORDER_TIMEOUT_MINUTES = '15';
        await require('../../lib/scheduledTasks').applyOrderTimeout();
    };
    const expire = (id) => F.q('UPDATE orders SET created_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 HOUR) WHERE id = ?', [id]);

    test('süresi dolan pending: iade + stok + kupon; onaylanan ve yeni sipariş dokunulmaz', async () => {
        const coupon = await F.createCoupon({ value: 10 });
        const stale = await paidOrder('iyzico', { coupon: coupon.code });
        const confirmed = await paidOrder('wallet');
        const fresh = await paidOrder('wallet');
        await confirmed.sc.put(`/api/orders/seller/orders/${confirmed.id}/status`, { status: 'confirmed' });
        await expire(stale.id); await expire(confirmed.id);
        await run();
        assert.equal((await row(stale.id)).status, 'cancelled');
        assert.equal(await refundSum(), 90);
        assert.equal(await stockOf(stale.m1), 5);
        assert.equal(Number((await F.one('SELECT COUNT(*) n FROM coupon_usages WHERE order_id = ?', [stale.id])).n), 0);
        assert.equal((await row(confirmed.id)).status, 'confirmed');
        assert.equal((await row(fresh.id)).status, 'pending');
        assert.equal(await F.walletBalance(confirmed.u.id), 0);
    });

    test('satıcı onayı ile yarış: iade edilen sipariş onaylı kalamaz', async () => {
        for (let i = 0; i < 4; i++) {
            const o = await paidOrder('wallet');
            await expire(o.id);
            await Promise.all([run(), o.sc.put(`/api/orders/seller/orders/${o.id}/status`, { status: 'confirmed' })]);
            assert.equal((await row(o.id)).status === 'cancelled', await F.walletBalance(o.u.id) === 100);
        }
    });
});

describe('kısmi iade (admin)', () => {
    test('kalemlere dağıtılır; kalan tam iade yalnızca farkı iade eder; fazlası reddedilir', async () => {
        const o = await paidOrder();
        const r = await partial(o.id, { refundAmount: 75, reason: 'eksik ürün' });
        assert.equal(r.status, 200, r.text);
        assert.deepEqual((await refunds()).map((c) => Number(c.body.price)).sort(), [15, 60]);
        assert.equal((await partial(o.id, { refundAmount: 25.01, reason: 'x' })).status, 400);
        assert.equal((await o.c.put(`/api/orders/${o.id}/cancel`, {})).body.refund.refunded, 25);
        assert.equal(await refundSum(), 100);
    });
    test('cüzdan siparişinde kısmi iade sonrası iptal yalnızca kalanı yükler', async () => {
        const o = await paidOrder('wallet');
        assert.equal((await partial(o.id, { refundAmount: 30, reason: 'x' })).status, 200);
        assert.equal(await F.walletBalance(o.u.id), 30);
        await o.c.put(`/api/orders/${o.id}/cancel`, {});
        assert.equal(await F.walletBalance(o.u.id), 100);
    });
    test('kart siparişinde kısmi iade cüzdana yapılabilir', async () => {
        const o = await paidOrder();
        const r = await partial(o.id, { refundAmount: 20, reason: 'x', refundTo: 'wallet' });
        assert.equal(r.body.refundedTo, 'wallet');
        assert.equal(await F.walletBalance(o.u.id), 20);
        await o.c.put(`/api/orders/${o.id}/cancel`, {});
        assert.equal(await refundSum(), 80);
    });
    test('eşzamanlı kısmi iadeler toplamı aşamaz', async () => {
        const o = await paidOrder('wallet');
        await Promise.all([1, 2, 3, 4].map(() => partial(o.id, { refundAmount: 40, reason: 'x' })));
        assert.equal(await F.walletBalance(o.u.id), 80);
    });
    test('geçersiz tutar ve yetkisiz roller', async () => {
        const o = await paidOrder('wallet');
        for (const refundAmount of [0, -5, 'abc', null, 1e9]) assert.equal((await partial(o.id, { refundAmount, reason: 'x' })).status, 400, String(refundAmount));
        assert.equal((await support.post(`/api/orders/${o.id}/partial-refund`, { refundAmount: 5, reason: 'x' })).status, 403);
        assert.equal((await o.c.post(`/api/orders/${o.id}/partial-refund`, { refundAmount: 5, reason: 'x' })).status, 403);
        assert.equal(await F.walletBalance(o.u.id), 0);
    });
});

describe('cüzdandan para çekme', () => {
    const IBAN = 'TR33 0006 1005 1978 6457 8413 26';
    async function rich(balance = 500) {
        const u = await F.createUser({ walletBalance: balance, fullname: 'Işıl İnci' });
        const c = new Client(); await c.login(u.email);
        return { u, c };
    }
    const ask = (c, over = {}) => c.post('/api/buyer/wallet/withdraw', { amount: 100, iban: IBAN, accountHolder: 'ışıl inci', password: F.PASSWORD, ...over });

    test('talep bakiyeyi hemen düşer; admin öder; tekrar ödenemez/reddedilemez', async () => {
        const { u, c } = await rich();
        const r = await ask(c);
        assert.equal(r.status, 200, r.text);
        assert.equal(await F.walletBalance(u.id), 400);
        const mine = (await c.get('/api/buyer/wallet/withdrawals')).body;
        assert.equal(mine.withdrawals[0].iban, 'TR33 **** **** **** **** 1326');
        const id = r.body.withdrawal.id;
        const listed = (await admin.get('/api/admin/withdrawals')).body.withdrawals.find((w) => w.id === id);
        assert.equal(listed.iban, IBAN.replace(/\s/g, ''));
        assert.equal((await admin.post(`/api/admin/withdrawals/${id}/pay`, {})).status, 400, 'referans zorunlu');
        assert.equal((await admin.post(`/api/admin/withdrawals/${id}/pay`, { reference: 'EFT-1' })).status, 200);
        assert.equal((await admin.post(`/api/admin/withdrawals/${id}/pay`, { reference: 'EFT-2' })).status, 400);
        assert.equal((await admin.post(`/api/admin/withdrawals/${id}/reject`, { note: 'x' })).status, 400);
        assert.equal((await c.delete(`/api/buyer/wallet/withdrawals/${id}`)).status, 400);
        assert.equal(await F.walletBalance(u.id), 400);
    });

    test('red ve kullanıcı iptali tutarı bir kez geri yükler (eşzamanlı dahil)', async () => {
        const { u, c } = await rich();
        const id = (await ask(c)).body.withdrawal.id;
        await Promise.all([
            admin.post(`/api/admin/withdrawals/${id}/reject`, { note: 'IBAN hatalı' }), admin.post(`/api/admin/withdrawals/${id}/reject`, { note: 'x' }),
            c.delete(`/api/buyer/wallet/withdrawals/${id}`), c.delete(`/api/buyer/wallet/withdrawals/${id}`)
        ]);
        assert.equal(await F.walletBalance(u.id), 500);
    });

    test('eşzamanlı talepler: yalnızca biri geçer, bakiye eksiye düşmez', async () => {
        const { u, c } = await rich(150);
        const rs = await Promise.all([1, 2, 3, 4].map(() => ask(c)));
        assert.equal(rs.filter((r) => r.status === 200).length, 1);
        assert.equal(await F.walletBalance(u.id), 50);
    });

    test('para çekme ile sipariş aynı bakiyeyi iki kez harcayamaz', async () => {
        const s = await F.createSeller();
        const m = await F.createMeal(s.sellerId, { price: 90 });
        for (let i = 0; i < 3; i++) {
            const { u, c } = await rich(100);
            await Promise.all([ask(c), c.post('/api/orders', { cart: F.cartOf([m]), deliveryType: 'pickup', paymentMethod: 'wallet' })]);
            assert.ok(await F.walletBalance(u.id) >= 0);
        }
    });

    test('doğrulamalar: tutar, IBAN, ad, şifre', async () => {
        const { u, c } = await rich();
        for (const amount of [0, 49.99, -100, 100.001, 'abc', null, 501, [100], { a: 1 }, 1e308]) assert.equal((await ask(c, { amount })).status, 400, JSON.stringify(amount));
        for (const iban of ['', 'TR00', IBAN.replace('26', '27'), 'DE89370400440532013000', null, {}]) assert.equal((await ask(c, { iban })).status, 400, String(iban));
        for (const accountHolder of ['Başka Biri', '', null, ['Işıl İnci']]) assert.equal((await ask(c, { accountHolder })).status, 400, String(accountHolder));
        for (const password of ['yanlis', '', null, {}]) assert.equal((await ask(c, { password })).status, 401, String(password));
        assert.equal(await F.walletBalance(u.id), 500);
    });

    test('kartla yüklenen para bekleme süresinde çekilemez, sonra çekilebilir', async () => {
        const { u, c } = await rich(0);
        await completeThreeDS(c, await c.post('/api/buyer/wallet/topup', { amount: 300, cardData: CARD }));
        assert.equal((await c.get('/api/buyer/wallet/withdrawals')).body.withdrawable, 0);
        assert.equal((await ask(c)).status, 400);
        await F.q('UPDATE wallet_transactions SET created_at = DATE_SUB(NOW(), INTERVAL 15 DAY) WHERE user_id = ?', [u.id]);
        assert.equal((await ask(c)).status, 200);
    });

    test('kart → sipariş → cüzdana iade → IBAN yoluyla kart nakde çevrilemez', async () => {
        const o = await paidOrder();
        await o.c.put(`/api/orders/${o.id}/cancel`, { refundTo: 'wallet' });
        assert.equal(await F.walletBalance(o.u.id), 100);
        assert.equal((await ask(o.c, { accountHolder: 'Test buyer' })).status, 400);
        assert.equal(await F.walletBalance(o.u.id), 100);
    });

    test('kart → cüzdan → cüzdanla sipariş → iptal yoluyla da bekleme süresi atlatılamaz', async () => {
        const { c } = await rich(0);
        await completeThreeDS(c, await c.post('/api/buyer/wallet/topup', { amount: 100, cardData: CARD }));
        const s = await F.createSeller();
        const m = await F.createMeal(s.sellerId, { price: 100 });
        const r = await c.post('/api/orders', { cart: F.cartOf([m]), deliveryType: 'pickup', paymentMethod: 'wallet' });
        await c.put(`/api/orders/${r.body.orderId}/cancel`, {});
        assert.equal((await ask(c)).status, 400);
    });

    test('yetki: başkasının talebi, support, satıcı, anonim', async () => {
        const a = await rich(); const b = await rich();
        const id = (await ask(a.c)).body.withdrawal.id;
        assert.equal((await b.c.delete(`/api/buyer/wallet/withdrawals/${id}`)).status, 404);
        assert.equal((await b.c.get('/api/buyer/wallet/withdrawals')).body.withdrawals.length, 0);
        for (const cl of [support, a.c]) {
            assert.equal((await cl.get('/api/admin/withdrawals')).status, 403);
            assert.equal((await cl.post(`/api/admin/withdrawals/${id}/pay`, { reference: 'x' })).status, 403);
        }
        // Sayfa isteği: ham JSON 403 yerine kendi paneline yönlendirilir
        const page = await support.get('/admin/withdrawals');
        assert.equal(page.status, 302);
        assert.equal(page.headers.location, '/admin/users');
        assert.equal((await admin.get('/admin/withdrawals')).status, 200);
        assert.equal((await new Client().get('/api/buyer/wallet/withdrawals')).status, 401);
    });

    test('bekleyen talep varken hesap silinemez; sonuçlanınca IBAN maskelenir', async () => {
        const { u, c } = await rich(100);
        const id = (await ask(c)).body.withdrawal.id;
        assert.equal((await c.delete('/api/auth/delete-account', { password: F.PASSWORD })).status, 400);
        await admin.post(`/api/admin/withdrawals/${id}/pay`, { reference: 'EFT-9' });
        assert.equal((await c.delete('/api/auth/delete-account', { password: F.PASSWORD })).status, 200);
        const w = await F.one('SELECT iban, account_holder FROM wallet_withdrawals WHERE user_id = ?', [u.id]);
        assert.deepEqual({ ...w }, { iban: 'TR**1326', account_holder: 'Silindi' });
    });
});
