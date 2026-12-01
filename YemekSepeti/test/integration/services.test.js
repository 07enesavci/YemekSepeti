/**
 * Servis katmanı: yarım kalan güncelleme, sahiplik, sınır değerler ve tarih hesabı.
 */
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('../helpers/client');
const F = require('../helpers/fixtures');

after(() => F.close());
async function buyer(opts) {
    const u = await F.createUser(opts);
    const c = new Client(); await c.login(u.email);
    return { u, c };
}
async function seller() {
    const s = await F.createSeller();
    const c = new Client('partner'); await c.login(s.email);
    return { s, c };
}
const ADDR = { title: 'Ev', district: 'Kadıköy', city: 'İstanbul', detail: 'Moda 1', isDefault: true };

describe('adres servisi', () => {
    test('geçersiz istek varsayılan adresi bozmaz', async () => {
        const { u, c } = await buyer();
        await c.post('/api/buyer/addresses', ADDR);
        for (const bad of [{ latitude: 'abc' }, { title: ['x'] }, { detail: {} }, { city: '   ' }, { longitude: 'Infinity' }]) {
            assert.equal((await c.post('/api/buyer/addresses', { ...ADDR, ...bad })).status, 400, JSON.stringify(bad));
        }
        const rows = await F.q('SELECT is_default FROM addresses WHERE user_id = ?', [u.id]);
        assert.deepEqual(rows.map((r) => r.is_default), [1]);
    });
    test('tek varsayılan adres kalır; başkasının adresi değiştirilemez/silinemez', async () => {
        const a = await buyer(); const b = await buyer();
        const id1 = (await a.c.post('/api/buyer/addresses', ADDR)).body.addressId;
        const id2 = (await a.c.post('/api/buyer/addresses', ADDR)).body.addressId;
        assert.equal((await a.c.put(`/api/buyer/addresses/${id1}`, { isDefault: true })).status, 200);
        assert.deepEqual((await F.q('SELECT id FROM addresses WHERE user_id = ? AND is_default = 1', [a.u.id])).map((r) => r.id), [id1]);
        assert.equal((await b.c.put(`/api/buyer/addresses/${id2}`, { title: 'hack', isDefault: true })).status, 404);
        assert.equal((await b.c.delete(`/api/buyer/addresses/${id2}`)).status, 404);
        assert.equal((await a.c.put(`/api/buyer/addresses/${id1}`, { title: { a: 1 } })).status, 400);
        assert.equal((await F.one('SELECT title FROM addresses WHERE id = ?', [id2])).title, 'Ev');
    });
});

describe('kart servisi', () => {
    test('zaten varsayılan kart yeniden varsayılan yapılınca öyle kalır', async () => {
        const { u, c } = await buyer();
        const body = { cardName: 'K', cardNumber: '5528790000000008', expiryMonth: 1, expiryYear: 2031, isDefault: true };
        const id = (await c.post('/api/buyer/payment-cards', body)).body.cardId;
        assert.equal((await c.put(`/api/buyer/payment-cards/${id}`, { cardName: 'K2', expiryMonth: 1, expiryYear: 2031, isDefault: true })).status, 200);
        const row = await F.one('SELECT card_name, is_default FROM payment_cards WHERE user_id = ?', [u.id]);
        assert.deepEqual({ ...row }, { card_name: 'K2', is_default: 1 });
    });
    test('başkasının kartı değiştirilemez, silinemez, ödemede kullanılamaz; token sızmaz', async () => {
        const a = await buyer(); const b = await buyer();
        const id = (await a.c.post('/api/buyer/payment-cards', { cardName: 'K', cardNumber: '5528790000000008', expiryMonth: 1, expiryYear: 2031 })).body.cardId;
        assert.equal((await b.c.put(`/api/buyer/payment-cards/${id}`, { cardName: 'X', expiryMonth: 1, expiryYear: 2031 })).status, 404);
        assert.equal((await b.c.delete(`/api/buyer/payment-cards/${id}`)).status, 404);
        assert.equal((await b.c.post('/api/buyer/wallet/topup', { amount: 50, savedCardId: id })).status, 400);
        assert.doesNotMatch((await a.c.get('/api/buyer/payment-cards')).text, /ctk_|cuk_|55287900/);
    });
    test('kart numarası ve CVC veritabanına yazılmaz', async () => {
        const { u, c } = await buyer();
        await c.post('/api/buyer/payment-cards', { cardName: 'K', cardNumber: '5528 7900 0000 0008', expiryMonth: 1, expiryYear: 2031, cvc: '987' });
        const row = JSON.stringify(await F.one('SELECT * FROM payment_cards WHERE user_id = ?', [u.id]));
        assert.doesNotMatch(row, /552879|"987"|cvc/i);
    });
});

describe('menü servisi', () => {
    test('sınır değerler 500 değil 400 verir', async () => {
        const { s, c } = await seller();
        const base = { category: 'Ana', name: 'Mantı', price: 10 };
        for (const bad of [{ price: '1e999' }, { price: 1e12 }, { name: ['x'] }, { name: 'x'.repeat(256) }, { category: 'x'.repeat(101) }, { description: { a: 1 } },
            { imageUrl: 'https://x/' + 'a'.repeat(500) }, { name: '   ' }]) {
            assert.equal((await c.post('/api/seller/menu', { ...base, ...bad })).status, 400, JSON.stringify(bad).slice(0, 60));
        }
        assert.equal((await F.q('SELECT id FROM meals WHERE seller_id = ?', [s.sellerId])).length, 0);
        assert.equal((await c.post('/api/seller/menu/bulk-price', { percent: 'abc' })).status, 400);
    });
    test('ürün güncellemesi gönderilmeyen stoğu ezmez', async () => {
        const { s, c } = await seller();
        const meal = await F.createMeal(s.sellerId, { stock: 5 });
        const upd = c.put(`/api/seller/menu/${meal.id}`, { name: 'Yeni' });
        await F.q('UPDATE meals SET stock_quantity = 3 WHERE id = ?', [meal.id]);
        assert.equal((await upd).status, 200);
        assert.equal((await F.one('SELECT stock_quantity FROM meals WHERE id = ?', [meal.id])).stock_quantity, 3);
    });
    test('favorileyen alıcıya bildirim gider', async () => {
        const { s, c } = await seller(); const { u } = await buyer();
        await F.q('INSERT INTO user_favorite_sellers (user_id, seller_id, created_at) VALUES (?, ?, NOW())', [u.id, s.sellerId]);
        await c.post('/api/seller/menu', { category: 'A', name: 'Börek', price: 10 });
        for (let i = 0; i < 20; i++) {
            if (await F.one(`SELECT id FROM notifications WHERE user_id = ? AND message LIKE '%Börek%'`, [u.id])) return;
            await new Promise((r) => setTimeout(r, 50));
        }
        assert.fail('bildirim oluşmadı');
    });
});

describe('satıcı profili', () => {
    test('bir alan reddedilirse hiçbir alan yazılmaz', async () => {
        const { s, c } = await seller();
        const email = `yeni-${F.uid()}@test.local`;
        for (const bad of [{ shopName: '<b>' }, { logoUrl: '/../.env' }, { location: 5 }, { description: 'x'.repeat(5001) }]) {
            assert.equal((await c.put('/api/seller/profile', { email, fullname: 'Değişti', ...bad })).status, 400, Object.keys(bad)[0]);
        }
        const row = await F.one('SELECT email, fullname FROM users WHERE id = ?', [s.id]);
        assert.deepEqual({ ...row }, { email: s.email, fullname: 'Test seller' });
    });
    test('e-posta değişince doğrulama düşer ve 6 haneli kod üretilir', async () => {
        const { s, c } = await seller();
        const email = `yeni-${F.uid()}@test.local`;
        const r = await c.put('/api/seller/profile', { email });
        assert.equal(r.body.emailChangeRequiresVerification, true);
        assert.equal((await F.one('SELECT email_verified FROM users WHERE id = ?', [s.id])).email_verified, 0);
        assert.match((await F.one(`SELECT code FROM email_verification_codes WHERE email = ? AND type = 'email_change'`, [email])).code, /^\d{6}$/);
    });
});

describe('kupon servisi', () => {
    test('satıcı: geçersiz tür/tutar/kod 400', async () => {
        const { c } = await seller();
        const ok = () => ({ code: 'C' + F.uid(), discountType: 'fixed', discountValue: 10 });
        for (const bad of [{ discountType: 'zzz' }, { minOrderAmount: -1 }, { discountValue: '1e999' }, { code: ['x'] }, { code: 'x'.repeat(51) }, { description: {} }]) {
            assert.equal((await c.post('/api/seller/coupons', { ...ok(), ...bad })).status, 400, JSON.stringify(bad).slice(0, 50));
        }
    });
    test('satıcı başka satıcının kuponunu listede görmez', async () => {
        const a = await seller(); const b = await seller();
        const code = 'G' + F.uid();
        await a.c.post('/api/seller/coupons', { code, discountValue: 5 });
        assert.ok((await a.c.get('/api/seller/coupons')).text.includes(code));
        assert.ok(!(await b.c.get('/api/seller/coupons')).text.includes(code));
    });
    test('kullanılmış kupon silinmez, pasifleşir', async () => {
        const { s, c } = await seller(); const { u, c: bc } = await buyer();
        const code = 'U' + F.uid();
        await c.post('/api/seller/coupons', { code, discountValue: 5 });
        const meal = await F.createMeal(s.sellerId);
        const o = await bc.post('/api/orders', { cart: F.cartOf([meal]), deliveryType: 'pickup', paymentMethod: 'cash', couponCode: code });
        assert.ok(o.body.orderId, o.text);
        const { id } = await F.one('SELECT id FROM coupons WHERE code = ?', [code]);
        assert.equal((await c.delete(`/api/seller/coupons/${id}`)).status, 200);
        assert.equal((await F.one('SELECT is_active FROM coupons WHERE id = ?', [id])).is_active, 0);
        assert.ok(u.id);
    });
    test('admin güncellemesinde de yüzde 100 sınırı ve negatif tutar kontrolü', async () => {
        const a = new Client('admin'); await a.login((await F.createUser({ role: 'admin' })).email);
        const cp = await F.createCoupon();
        const put = (b) => a.put(`/api/admin/coupons/${cp.id}`, { code: cp.code, ...b });
        assert.equal((await put({ discountType: 'percentage', discountValue: 150 })).status, 400);
        assert.equal((await put({ discountValue: 10, maxDiscountAmount: -5 })).status, 400);
        assert.equal((await put({ discountType: 'percentage', discountValue: 50 })).status, 200);
    });
    test('süresi dolmuş, pasif ve limiti dolmuş kupon alıcıya listelenmez', async () => {
        const { c } = await buyer();
        const live = await F.createCoupon(); const old = await F.createCoupon(); const off = await F.createCoupon(); const full = await F.createCoupon({ usageLimit: 2 });
        await F.q('UPDATE coupons SET valid_until = DATE_SUB(NOW(), INTERVAL 1 DAY) WHERE id = ?', [old.id]);
        await F.q('UPDATE coupons SET is_active = 0 WHERE id = ?', [off.id]);
        await F.q('UPDATE coupons SET used_count = 2 WHERE id = ?', [full.id]);
        const codes = (await c.get('/api/buyer/wallet')).body.data.coupons.map((x) => x.code);
        assert.deepEqual([live, old, off, full].map((x) => codes.includes(x.code)), [true, false, false, false]);
    });
});

describe('sipariş detayı', () => {
    test('reddedilen görev değil geçerli görev gösterilir', async () => {
        const { s } = await seller(); const { u, c } = await buyer();
        const k = await F.createCourier(); const a = await F.createAddress(u.id);
        const id = (await F.q(`INSERT INTO orders (order_number, user_id, seller_id, courier_id, address_id, status, delivery_type, payment_method, subtotal, delivery_fee, discount_amount, total_amount, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 'on_delivery', 'delivery', 'cash', 100, 10, 0, 110, NOW(), NOW())`, ['D' + F.uid(), u.id, s.sellerId, k.id, a.id])).insertId;
        for (const [st, lat] of [['cancelled', 10], ['on_way', 41], ['cancelled', 20]]) {
            await F.q(`INSERT INTO courier_tasks (order_id, courier_id, pickup_location, delivery_location, estimated_payout, status, courier_latitude, courier_longitude, created_at, updated_at)
                VALUES (?, ?, 'a', 'b', 10, ?, ?, 29, NOW(), NOW())`, [id, k.id, st, lat]);
        }
        assert.equal((await c.get(`/api/orders/${id}`)).body.data.courierLatitude, 41);
        const kc = new Client('partner'); await kc.login(k.email);
        const active = (await kc.get('/api/courier/tasks/active')).body.tasks;
        assert.equal(active.filter((t) => t.id === id).length, 1);
    });
    test('başkası, başka satıcı ve anonim göremez', async () => {
        const { s, c: sc } = await seller(); const { u, c } = await buyer();
        const meal = await F.createMeal(s.sellerId);
        const id = (await c.post('/api/orders', { cart: F.cartOf([meal]), deliveryType: 'pickup', paymentMethod: 'cash' })).body.orderId;
        assert.equal((await c.get(`/api/orders/${id}`)).status, 200);
        assert.equal((await sc.get(`/api/orders/${id}`)).status, 403, 'alıcı API partner domaininde kapalı');
        assert.equal((await (await buyer()).c.get(`/api/orders/${id}`)).status, 403);
        assert.equal((await (await seller()).c.get(`/api/orders/${id}`)).status, 403);
        assert.equal((await new Client().get(`/api/orders/${id}`)).status, 401);
        assert.ok(u.id);
    });
});
