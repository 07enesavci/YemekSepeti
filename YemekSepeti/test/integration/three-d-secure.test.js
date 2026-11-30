/**
 * iyzico 3D Secure: sipariş ve cüzdan yükleme. Sahte iyzico sunucusu gerçek SDK ile konuşur;
 * testler bankanın yaptığı gibi callback'e çerezsiz, çapraz site POST atar.
 */
const { test, describe, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { Client } = require('../helpers/client');
const F = require('../helpers/fixtures');

after(async () => {
    await F.close();
    await require('../../models').sequelize.close();
});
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
const CARD = { cardHolderName: 'Test Kart', cardNumber: '5528790000000008', expireMonth: '12', expireYear: '2030', cvc: '123' };
const CALLBACK = '/api/payments/iyzico/3ds/callback';

function bankPost(fields) {
    const buf = Buffer.from(new URLSearchParams(fields).toString());
    return new Client().request('POST', CALLBACK, {
        raw: { buf, type: 'application/x-www-form-urlencoded' }, headers: { Origin: 'https://banka.example' }
    });
}
function formFields(html) {
    return Object.fromEntries([...html.matchAll(/name="(\w+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
}
async function buyer(opts) {
    const u = await F.createUser(opts);
    const c = new Client(); await c.login(u.email);
    return { u, c };
}
async function startOrder({ stock = 5, price = 100, qty = 1, coupon } = {}) {
    const s = await F.createSeller();
    const meal = await F.createMeal(s.sellerId, { price, stock });
    const { u, c } = await buyer();
    const r = await c.post('/api/orders', { cart: F.cartOf([meal, qty]), deliveryType: 'pickup', paymentMethod: 'iyzico', iyzicoCard: CARD, couponCode: coupon });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.requires3ds, true);
    const page = await c.get(r.body.redirectUrl);
    return { s, meal, u, c, id: r.body.orderId, redirectUrl: r.body.redirectUrl, page, fields: formFields(page.text) };
}
const row = (id) => F.one('SELECT status, iyzico_payment_data, payment_conversation_id FROM orders WHERE id = ?', [id]);
const stockOf = async (meal) => (await F.one('SELECT stock_quantity FROM meals WHERE id = ?', [meal.id])).stock_quantity;
const callsTo = async (p) => (await mock('/__mock/calls')).filter((x) => x.path === p);
const expire = (id) => F.q('UPDATE orders SET created_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 HOUR) WHERE id = ?', [id]);
const reconcile = () => require('../../lib/scheduledTasks').cleanupAbandonedPayments();

describe('3DS sipariş: başarılı akış', () => {
    test('doğrulama öncesi ödeme alınmaz, satıcı görmez; doğrulama sonrası sipariş açılır', async () => {
        const { s, meal, c, id, fields } = await startOrder();
        assert.equal((await row(id)).status, 'awaiting_payment');
        assert.equal(await stockOf(meal), 4, 'stok ayrılmalı');
        assert.equal((await callsTo('/payment/3dsecure/auth')).length, 0);
        const sc = new Client('partner'); await sc.login(s.email);
        for (const tab of ['new', 'preparing', 'ready', 'history']) {
            const list = await sc.get(`/api/orders/seller/orders?tab=${tab}`);
            assert.ok(!(list.body.orders || []).some((o) => o.id === id), tab);
        }
        assert.equal((await sc.put(`/api/orders/seller/orders/${id}/status`, { status: 'confirmed' })).status, 400);

        const r = await bankPost(fields);
        assert.equal(r.status, 303);
        assert.equal(r.headers.location, `/buyer/order-confirmation/${id}`);
        assert.equal(r.headers['set-cookie'], undefined, 'callback kullanıcının oturum çerezini ezmemeli');
        const o = await row(id);
        assert.equal(o.status, 'pending');
        assert.ok(JSON.parse(o.iyzico_payment_data).itemTransactions.length);
        assert.equal((await c.get(`/api/orders/${id}`)).status, 200);
    });

    test('banka sayfası: yalnızca sahibi, bir kez; uygulamanın CSP\'si gevşemez', async () => {
        const { c, page, redirectUrl, fields } = await startOrder();
        assert.equal(page.status, 200);
        assert.ok(fields.paymentId);
        assert.match(page.headers['content-security-policy'], /form-action https:/);
        assert.equal((await c.get(redirectUrl)).status, 404, 'ikinci kez açılamaz');
        const other = await startOrder();
        assert.equal((await c.get(other.redirectUrl)).status, 404, 'başkasının sayfası');
        assert.equal((await c.get('/api/payments/iyzico/3ds/start/__proto__/1')).status, 404);
    });

    test('callback tekrarı ve eşzamanlı çift callback: tek tahsilat, tek sipariş', async () => {
        const { id, fields } = await startOrder();
        const rs = await Promise.all([bankPost(fields), bankPost(fields), bankPost(fields)]);
        assert.ok(rs.every((r) => r.status === 303));
        assert.ok(rs.every((r) => !/payment=failed/.test(r.headers.location)), rs.map((r) => r.headers.location).join(' '));
        assert.equal((await row(id)).status, 'pending');
        assert.equal((await callsTo('/payment/3dsecure/auth')).length, 1);
        assert.equal((await callsTo('/payment/refund')).length, 0);
        assert.match((await bankPost(fields)).headers.location, /order-confirmation/);
    });

    test('kupon + kalem toplamı ödenen tutara eşit, 0 TL kalem gönderilmez', async () => {
        const coupon = await F.createCoupon({ value: 30 });
        await startOrder({ price: 99.99, qty: 3, coupon: coupon.code });
        const [call] = await callsTo('/payment/3dsecure/initialize');
        const sum = call.body.basketItems.reduce((a, b) => a + parseFloat(b.price), 0);
        assert.equal(sum.toFixed(2), '269.97');
        assert.equal(call.body.paidPrice, '269.97');
        assert.ok(call.body.basketItems.every((b) => parseFloat(b.price) > 0));
        assert.match(call.body.callbackUrl, /\/api\/payments\/iyzico\/3ds\/callback$/);
    });

    test('ödeme sonrası alıcı iptali iyzico iadesi yapar', async () => {
        const { c, id, fields } = await startOrder();
        await bankPost(fields);
        assert.equal((await c.put(`/api/orders/${id}/cancel`, {})).status, 200);
        assert.equal((await callsTo('/payment/refund')).length, 1);
    });
});

describe('3DS sipariş: başarısız akış', () => {
    test('banka reddi: stok ve kupon geri gelir, tahsilat yok', async () => {
        const coupon = await F.createCoupon({ value: 10 });
        const { meal, id, fields } = await startOrder({ coupon: coupon.code });
        const r = await bankPost({ ...fields, status: 'failure', mdStatus: '0' });
        assert.equal(r.headers.location, '/buyer/checkout?payment=failed');
        assert.equal((await row(id)).status, 'payment_failed');
        assert.equal(await stockOf(meal), 5);
        assert.equal(Number((await F.one('SELECT COUNT(*) n FROM coupon_usages WHERE order_id = ?', [id])).n), 0);
        assert.equal((await callsTo('/payment/3dsecure/auth')).length, 0);
    });

    test('mdStatus 1 dışındaki değerler kabul edilmez', async () => {
        for (const mdStatus of ['2', '4', '', '01']) {
            const { id, fields } = await startOrder();
            await bankPost({ ...fields, mdStatus });
            assert.equal((await row(id)).status, 'payment_failed', `mdStatus=${mdStatus}`);
        }
    });

    test('iyzico tahsilatı reddeder → payment_failed, stok iade', async () => {
        const { meal, id, fields } = await startOrder();
        await mock('/__mock/fail-next', { path: '/payment/3dsecure/auth' });
        assert.match((await bankPost(fields)).headers.location, /payment=failed/);
        assert.equal((await row(id)).status, 'payment_failed');
        assert.equal(await stockOf(meal), 5);
    });

    test('3DS başlatılamazsa 400, stok iade', async () => {
        const s = await F.createSeller();
        const meal = await F.createMeal(s.sellerId, { stock: 2 });
        const { c } = await buyer();
        await mock('/__mock/fail-next', { path: '/payment/3dsecure/initialize' });
        const r = await c.post('/api/orders', { cart: F.cartOf([meal]), deliveryType: 'pickup', paymentMethod: 'iyzico', iyzicoCard: CARD });
        assert.equal(r.status, 400);
        assert.equal(await stockOf(meal), 2);
    });

    test('başarısız ödemeden hemen sonra aynı sepet yeniden denenebilir', async () => {
        const { meal, c, fields } = await startOrder();
        await bankPost({ ...fields, status: 'failure', mdStatus: '0' });
        const r = await c.post('/api/orders', { cart: F.cartOf([meal]), deliveryType: 'pickup', paymentMethod: 'iyzico', iyzicoCard: CARD });
        assert.equal(r.body.requires3ds, true, r.text);
    });

    test('0 TL tutar kartla ödenemez', async () => {
        const s = await F.createSeller();
        const meal = await F.createMeal(s.sellerId, { price: 20, stock: 1 });
        const coupon = await F.createCoupon({ value: 500 });
        const { c } = await buyer();
        const r = await c.post('/api/orders', { cart: F.cartOf([meal]), deliveryType: 'pickup', paymentMethod: 'iyzico', iyzicoCard: CARD, couponCode: coupon.code });
        assert.equal(r.status, 400);
        assert.equal(await stockOf(meal), 1);
    });

    test('admin ödemesi tamamlanmamış siparişi elle ilerletemez', async () => {
        const { id } = await startOrder();
        const a = await F.createUser({ role: 'admin' });
        const ac = new Client('admin'); await ac.login(a.email);
        for (const status of ['confirmed', 'delivered', 'cancelled']) {
            assert.equal((await ac.put(`/api/admin/orders/${id}/status`, { status })).status, 400);
        }
        assert.equal((await row(id)).status, 'awaiting_payment');
    });
});

describe('3DS saldırı senaryoları', () => {
    test('uydurma conversationId ve paymentId sipariş açmaz', async () => {
        const { id, fields } = await startOrder();
        for (const conversationId of [`ORDER-${id}-aaaaaaaaaaaa`, 'ORDER-1', "ORDER-1' OR 1=1", '', '%']) {
            await bankPost({ ...fields, conversationId });
        }
        assert.equal((await row(id)).status, 'awaiting_payment');
        await bankPost({ ...fields, paymentId: '99999999' });
        assert.equal((await row(id)).status, 'payment_failed');
    });

    test('ucuz siparişin paymentId\'si pahalı siparişi açamaz', async () => {
        const cheap = await startOrder({ price: 10 });
        const expensive = await startOrder({ price: 1000 });
        await bankPost({ ...expensive.fields, paymentId: cheap.fields.paymentId });
        assert.equal((await row(expensive.id)).status, 'payment_failed');
    });

    test('aynı tutarlı başka siparişin ÖDENMİŞ paymentId\'si yeniden kullanılamaz ve o ödeme iade edilmez', async () => {
        const paid = await startOrder();
        await bankPost(paid.fields);
        const victim = await startOrder();
        // Tamamlama yanıtı kopuk → kod iyzico'ya durumu sorar, "SUCCESS" alır; basketId uyuşmadığı için reddedilmeli
        await mock('/__mock/drop-next', { path: '/payment/3dsecure/auth' });
        await bankPost({ ...victim.fields, paymentId: paid.fields.paymentId });
        assert.equal((await row(victim.id)).status, 'payment_failed');
        assert.equal((await callsTo('/payment/refund')).length, 0, 'geçerli ödeme iade edilmemeli');
        assert.equal((await row(paid.id)).status, 'pending');
    });

    test('tutar uyuşmazlığı ve fraud şüphesi: sipariş açılmaz, ödeme iade edilir', async () => {
        for (const fields of [{ paidPrice: '1.00' }, { fraudStatus: 0 }, { fraudStatus: -1 }]) {
            await mock('/__mock/reset', {});
            const o = await startOrder();
            await mock('/__mock/override-next', { path: '/payment/3dsecure/auth', fields });
            await bankPost(o.fields);
            assert.equal((await row(o.id)).status, 'payment_failed', JSON.stringify(fields));
            assert.equal((await callsTo('/payment/refund')).length, 1, JSON.stringify(fields));
        }
    });
});

describe('3DS belirsiz sonuç ve mutabakat', () => {
    test('para çekildi ama yanıt koptu → durum sorgulanır, sipariş kaybolmaz', async () => {
        const { id, fields } = await startOrder();
        await mock('/__mock/drop-next', { path: '/payment/3dsecure/auth' });
        assert.match((await bankPost(fields)).headers.location, /order-confirmation/);
        assert.equal((await row(id)).status, 'pending');
    });

    test('sorgu da başarısızsa sipariş İPTAL EDİLMEZ; mutabakat sonradan tamamlar', async () => {
        const { meal, id, fields } = await startOrder();
        await mock('/__mock/drop-next', { path: '/payment/3dsecure/auth' });
        await mock('/__mock/drop-next', { path: '/payment/detail' });
        assert.equal((await bankPost(fields)).headers.location, '/buyer/orders?payment=pending');
        assert.equal((await row(id)).status, 'awaiting_payment');
        // Bu sırada sahte "banka reddi" callback'i siparişi düşürememeli
        await bankPost({ ...fields, status: 'failure', mdStatus: '0' });
        assert.equal((await row(id)).status, 'awaiting_payment');
        await expire(id);
        // iyzico hâlâ yanıt vermiyor → bekletilir
        await mock('/__mock/drop-next', { path: '/payment/detail' });
        await reconcile();
        assert.equal((await row(id)).status, 'awaiting_payment');
        await reconcile();
        assert.equal((await row(id)).status, 'pending');
        assert.equal(await stockOf(meal), 4);
    });

    test('terk edilmiş ödeme süre dolunca düşer, stok/kupon iade; süresi dolmayan dokunulmaz', async () => {
        const coupon = await F.createCoupon({ value: 5 });
        const stale = await startOrder({ coupon: coupon.code });
        const fresh = await startOrder();
        await expire(stale.id);
        await reconcile();
        assert.equal((await row(stale.id)).status, 'payment_failed');
        assert.equal(await stockOf(stale.meal), 5);
        assert.equal((await row(fresh.id)).status, 'awaiting_payment');
        // Geç gelen banka onayı: sipariş düşmüş → tahsilat yapılmaz
        assert.match((await bankPost(stale.fields)).headers.location, /payment=failed/);
        assert.equal((await callsTo('/payment/3dsecure/auth')).length, 0);
        await reconcile();
        assert.equal(await stockOf(stale.meal), 5, 'stok iki kez iade edilmemeli');
    });
});

describe('3DS cüzdan yükleme', () => {
    async function startTopup(amount = 100) {
        const { u, c } = await buyer();
        const r = await c.post('/api/buyer/wallet/topup', { amount, cardData: CARD });
        assert.equal(r.status, 200, r.text);
        assert.equal(r.body.requires3ds, true);
        const page = await c.get(r.body.redirectUrl);
        return { u, c, fields: formFields(page.text) };
    }
    const topupRow = (u) => F.one('SELECT status FROM wallet_topups WHERE user_id = ?', [u.id]);

    test('bakiye yalnızca doğrulama sonrası ve bir kez eklenir (tekrar + eşzamanlı)', async () => {
        const { u, fields } = await startTopup(150);
        assert.equal(await F.walletBalance(u.id), 0);
        await Promise.all([bankPost(fields), bankPost(fields)]);
        const r = await bankPost(fields);
        assert.equal(r.headers.location, '/buyer/wallet?topup=success');
        assert.equal(await F.walletBalance(u.id), 150);
        assert.equal(Number((await F.one('SELECT COUNT(*) n FROM wallet_transactions WHERE user_id = ?', [u.id])).n), 1);
    });

    test('banka reddi / tahsilat reddi bakiye eklemez', async () => {
        const a = await startTopup();
        await bankPost({ ...a.fields, status: 'failure', mdStatus: '0' });
        assert.equal((await topupRow(a.u)).status, 'failed');
        const b = await startTopup();
        await mock('/__mock/fail-next', { path: '/payment/3dsecure/auth' });
        assert.equal((await bankPost(b.fields)).headers.location, '/buyer/wallet?payment=failed');
        assert.equal(await F.walletBalance(a.u.id), 0);
        assert.equal(await F.walletBalance(b.u.id), 0);
    });

    test('sipariş ödemesi cüzdan yüklemesi olarak kullanılamaz', async () => {
        const o = await startOrder({ price: 100 });
        const t = await startTopup(100);
        await bankPost({ ...t.fields, paymentId: o.fields.paymentId });
        assert.equal(await F.walletBalance(t.u.id), 0);
    });

    test('eşzamanlı mutabakat (birden çok worker) bakiyeyi bir kez ekler', async () => {
        const a = await startTopup(90);
        await mock('/__mock/drop-next', { path: '/payment/3dsecure/auth' });
        await mock('/__mock/drop-next', { path: '/payment/detail' });
        await bankPost(a.fields);
        await F.q('UPDATE wallet_topups SET created_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 HOUR) WHERE user_id = ?', [a.u.id]);
        const { reconcileTopup } = require('../../lib/paymentFinalizer');
        const rows = await F.q('SELECT * FROM wallet_topups WHERE user_id = ?', [a.u.id]);
        await Promise.all([1, 2, 3].map(() => reconcileTopup(rows[0])));
        assert.equal(await F.walletBalance(a.u.id), 90);
        assert.equal((await callsTo('/payment/refund')).length, 0);
    });

    test('yanıt koparsa mutabakat bakiyeyi tamamlar; terk edilen yükleme expired', async () => {
        const a = await startTopup(80);
        await mock('/__mock/drop-next', { path: '/payment/3dsecure/auth' });
        await mock('/__mock/drop-next', { path: '/payment/detail' });
        await bankPost(a.fields);
        assert.equal(await F.walletBalance(a.u.id), 0);
        const b = await startTopup(60);
        await F.q('UPDATE wallet_topups SET created_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 HOUR) WHERE user_id IN (?)', [[a.u.id, b.u.id]]);
        await reconcile();
        assert.equal(await F.walletBalance(a.u.id), 80);
        assert.equal(await F.walletBalance(b.u.id), 0);
        assert.equal((await topupRow(b.u)).status, 'expired');
    });
});
