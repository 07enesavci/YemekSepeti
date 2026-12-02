/**
 * Satıcı teslimat ücreti ve minimum sipariş tutarı: profilden ayarlanır, sipariş anında sunucuda uygulanır.
 */
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('../helpers/client');
const F = require('../helpers/fixtures');

after(() => F.close());

async function sellerClient(opts) {
    const s = await F.createSeller(opts);
    const c = new Client('partner'); await c.login(s.email);
    return { s, c };
}
async function buyerWithAddress() {
    const u = await F.createUser();
    const a = await F.createAddress(u.id);
    const c = new Client(); await c.login(u.email);
    return { u, a, c };
}
const order = (c, body) => c.post('/api/orders', { paymentMethod: 'cash', ...body });
const sellerRow = (id) => F.one('SELECT delivery_fee, min_order_amount FROM sellers WHERE id = ?', [id]);

describe('satıcı profili: teslimat ücreti ve minimum sipariş', () => {
    test('profilde görünür ve güncellenir; 0 geçerli bir değerdir', async () => {
        const { s, c } = await sellerClient({ deliveryFee: 12.5 });
        const p0 = (await c.get('/api/seller/profile')).body.profile;
        assert.deepEqual([p0.deliveryFee, p0.minOrderAmount], [12.5, 0], 'yeni satıcıda minimum sınır yok');

        const r = await c.put('/api/seller/profile', { deliveryFee: 0, minOrderAmount: '120.456' });
        assert.equal(r.status, 200, r.text);
        const row = await sellerRow(s.sellerId);
        assert.deepEqual([parseFloat(row.delivery_fee), parseFloat(row.min_order_amount)], [0, 120.46]);
        const p1 = (await c.get('/api/seller/profile')).body.profile;
        assert.deepEqual([p1.deliveryFee, p1.minOrderAmount], [0, 120.46]);
    });

    test('geçersiz değerler 400 döner ve hiçbir alan yarım güncellenmez', async () => {
        const { s, c } = await sellerClient({ deliveryFee: 10 });
        const before = await sellerRow(s.sellerId);
        for (const body of [
            { deliveryFee: -1 }, { deliveryFee: 'abc' }, { deliveryFee: '' }, { deliveryFee: null }, { deliveryFee: [5] },
            { deliveryFee: 1000.01 }, { minOrderAmount: -0.01 }, { minOrderAmount: 10001 }, { minOrderAmount: {} },
            { shopName: 'Yeni Ad', deliveryFee: -5 }
        ]) {
            const r = await c.put('/api/seller/profile', body);
            assert.equal(r.status, 400, `${JSON.stringify(body)} → ${r.status}`);
        }
        assert.deepEqual(await sellerRow(s.sellerId), before);
        assert.notEqual((await F.one('SELECT shop_name FROM sellers WHERE id = ?', [s.sellerId])).shop_name, 'Yeni Ad');
    });

    test('vitrin listesi ve satıcı detayı güncel değerleri gösterir', async () => {
        const { s, c } = await sellerClient();
        await c.put('/api/seller/profile', { deliveryFee: 7.5, minOrderAmount: 90 });
        const detail = (await new Client().get(`/api/sellers/${s.sellerId}`)).body;
        const d = detail.seller || detail.data || detail;
        assert.deepEqual([d.deliveryFee, d.minOrderAmount], [7.5, 90]);
    });
});

describe('sipariş anında minimum tutar', () => {
    test('adrese teslimde ara toplam minimumun altındaysa reddedilir; eşit ve üstü kabul edilir', async () => {
        const { s } = await sellerClient({ deliveryFee: 10 });
        await F.q('UPDATE sellers SET min_order_amount = 150 WHERE id = ?', [s.sellerId]);
        const meal = await F.createMeal(s.sellerId, { price: 75 });
        const { a, c } = await buyerWithAddress();

        const low = await order(c, { cart: F.cartOf([meal, 1]), deliveryType: 'delivery', address: a.id });
        assert.equal(low.status, 400, low.text);
        assert.match(low.body.message, /minimum sipariş tutarı 150\.00 TL/);
        assert.match(low.body.message, /75\.00 TL/);

        const equal = await order(c, { cart: F.cartOf([meal, 2]), deliveryType: 'delivery', address: a.id });
        assert.ok([200, 201].includes(equal.status), equal.text);
        const o = await F.one('SELECT subtotal, delivery_fee, total_amount FROM orders WHERE id = ?', [equal.body.orderId]);
        assert.deepEqual([o.subtotal, o.delivery_fee, o.total_amount].map(parseFloat), [150, 10, 160]);
    });

    test('gel-al siparişinde minimum uygulanmaz', async () => {
        const { s } = await sellerClient();
        await F.q('UPDATE sellers SET min_order_amount = 500 WHERE id = ?', [s.sellerId]);
        const meal = await F.createMeal(s.sellerId, { price: 40 });
        const { c } = await buyerWithAddress();
        const r = await order(c, { cart: F.cartOf([meal, 1]), deliveryType: 'pickup' });
        assert.ok([200, 201].includes(r.status), r.text);
    });

    test('kupon indirimi minimum kontrolünü etkilemez (indirim öncesi ara toplam)', async () => {
        const { s } = await sellerClient({ deliveryFee: 0 });
        await F.q('UPDATE sellers SET min_order_amount = 100 WHERE id = ?', [s.sellerId]);
        const meal = await F.createMeal(s.sellerId, { price: 100 });
        const cp = await F.createCoupon({ value: 60 });
        const { a, c } = await buyerWithAddress();
        const r = await order(c, { cart: F.cartOf([meal, 1]), deliveryType: 'delivery', address: a.id, couponCode: cp.code });
        assert.ok([200, 201].includes(r.status), r.text);
        const o = await F.one('SELECT subtotal, delivery_fee, discount_amount, total_amount FROM orders WHERE id = ?', [r.body.orderId]);
        assert.deepEqual([o.subtotal, o.delivery_fee, o.discount_amount, o.total_amount].map(parseFloat), [100, 0, 60, 40]);
    });

    test('minimum 0 iken her tutar kabul edilir; ücretsiz teslimatta toplam = ara toplam', async () => {
        const { s } = await sellerClient({ deliveryFee: 0 });
        const meal = await F.createMeal(s.sellerId, { price: 1 });
        const { a, c } = await buyerWithAddress();
        const r = await order(c, { cart: F.cartOf([meal, 1]), deliveryType: 'delivery', address: a.id });
        assert.ok([200, 201].includes(r.status), r.text);
        assert.equal(parseFloat((await F.one('SELECT total_amount FROM orders WHERE id = ?', [r.body.orderId])).total_amount), 1);
    });
});

describe('migration 006', () => {
    test('sütun varsayılanı 0; kimsenin seçmediği 50 TL sıfırlanır, bilinçli değerler korunur', async () => {
        const u = await F.createUser({ role: 'seller' });
        const ins = await F.q(`INSERT INTO sellers (user_id, shop_name, location, created_at, updated_at) VALUES (?, 'M', 'X', NOW(), NOW())`, [u.id]);
        assert.equal(parseFloat((await F.one('SELECT min_order_amount FROM sellers WHERE id = ?', [ins.insertId])).min_order_amount), 0);

        const a = await F.createSeller();
        const b = await F.createSeller();
        await F.q('UPDATE sellers SET min_order_amount = 50 WHERE id = ?', [a.sellerId]);
        await F.q('UPDATE sellers SET min_order_amount = 75 WHERE id = ?', [b.sellerId]);
        await require('../../migrations/006_min_order_default').up({ sequelize: { query: (sql) => F.q(sql) } });
        assert.equal(parseFloat((await F.one('SELECT min_order_amount FROM sellers WHERE id = ?', [a.sellerId])).min_order_amount), 0);
        assert.equal(parseFloat((await F.one('SELECT min_order_amount FROM sellers WHERE id = ?', [b.sellerId])).min_order_amount), 75);
    });
});
