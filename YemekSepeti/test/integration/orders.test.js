/**
 * Sipariş yaşam döngüsü: oluşturma (fiyat/stok/kupon/teslimat tipleri), erişim kontrolü, iptal,
 * satıcı durum akışı, kurye akışı, kargo, iyzico (sahte sunucu) ve cüzdan ödemeleri.
 */
const { test, describe, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { Client } = require('../helpers/client');
const F = require('../helpers/fixtures');

after(() => F.close());

function mock(path, body) {
    const url = new URL(path, process.env.TEST_IYZICO_MOCK_URL);
    return new Promise((resolve) => {
        const data = body ? JSON.stringify(body) : '';
        const req = http.request(url, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' } }, (res) => {
            let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve(d ? JSON.parse(d) : null));
        });
        req.end(data);
    });
}

async function buyerClient(opts) {
    const u = await F.createUser(opts);
    const c = new Client(); await c.login(u.email);
    return { u, c };
}
async function sellerClient(opts) {
    const s = await F.createSeller(opts);
    const c = new Client('partner'); await c.login(s.email);
    return { s, c };
}
const order = (c, body) => c.post('/api/orders', { deliveryType: 'pickup', paymentMethod: 'cash', ...body });
const card = { cardHolderName: 'Test Kart', cardNumber: '5528790000000008', expireMonth: '12', expireYear: '2030', cvc: '123' };

describe('sipariş oluşturma', () => {
    test('gel-al: tutarlar sunucuda hesaplanır, istemci fiyatı yok sayılır', async () => {
        const { s } = await sellerClient();
        const meal = await F.createMeal(s.sellerId, { price: 80 });
        const { c } = await buyerClient();
        const cart = F.cartOf([meal, 2]);
        cart[0].price = 1; cart[0].urun.price = 1;
        const r = await order(c, { cart });
        assert.equal(r.status, 200, r.text);
        assert.equal(r.body.subtotal, '160.00');
        assert.equal(r.body.deliveryFee, '0.00');
        assert.equal(r.body.total, '160.00');
        const items = await F.q('SELECT meal_price, quantity FROM order_items WHERE order_id = ?', [r.body.orderId]);
        assert.equal(Number(items[0].meal_price), 80);
    });

    test('adrese teslim: satıcının teslimat ücreti eklenir', async () => {
        const { s } = await sellerClient({ deliveryFee: 25 });
        const meal = await F.createMeal(s.sellerId, { price: 100 });
        const { u, c } = await buyerClient();
        const addr = await F.createAddress(u.id);
        const r = await order(c, { cart: F.cartOf([meal]), deliveryType: 'delivery', address: addr.id });
        assert.equal(r.status, 200, r.text);
        assert.equal(r.body.total, '125.00');
    });

    test('başkasının adresi kullanılamaz; adresi olmayan teslimat siparişi 400', async () => {
        const { s } = await sellerClient();
        const meal = await F.createMeal(s.sellerId);
        const other = await F.createUser();
        const otherAddr = await F.createAddress(other.id);
        const { c } = await buyerClient();
        const r = await order(c, { cart: F.cartOf([meal]), deliveryType: 'delivery', address: otherAddr.id });
        assert.equal(r.status, 400);
    });

    test('adet doğrulaması (0, 51, ondalık, negatif)', async () => {
        const { s } = await sellerClient();
        const meal = await F.createMeal(s.sellerId);
        const { c } = await buyerClient();
        for (const q of [0, 51, 1.5, -2, 'abc']) {
            const r = await order(c, { cart: [{ mealId: meal.id, quantity: q, urun: { id: meal.id } }] });
            assert.equal(r.status, 400, `adet ${q}`);
        }
    });

    test('boş sepet, onaysız/pasif ürün reddedilir', async () => {
        const { s } = await sellerClient();
        const { c } = await buyerClient();
        assert.equal((await order(c, { cart: [] })).status, 400);
        const unapproved = await F.createMeal(s.sellerId, { approved: false });
        const unavailable = await F.createMeal(s.sellerId, { available: false });
        assert.equal((await order(c, { cart: F.cartOf([unapproved]) })).status, 400);
        assert.equal((await order(c, { cart: F.cartOf([unavailable]) })).status, 400);
    });

    test('farklı satıcılar ve kargo+normal ürün karışık sepet reddedilir', async () => {
        const { s: s1 } = await sellerClient();
        const { s: s2 } = await sellerClient();
        const m1 = await F.createMeal(s1.sellerId);
        const m2 = await F.createMeal(s2.sellerId);
        const cargo = await F.createMeal(s1.sellerId, { uzakMesafe: true });
        const { c } = await buyerClient();
        assert.equal((await order(c, { cart: F.cartOf([m1], [m2]) })).status, 400);
        assert.equal((await order(c, { cart: F.cartOf([m1], [cargo]) })).status, 400);
    });

    test('stok: düşer, yetersiz stokta 400, sınırsız (-1) dokunulmaz', async () => {
        const { s } = await sellerClient();
        const limited = await F.createMeal(s.sellerId, { stock: 3 });
        const unlimited = await F.createMeal(s.sellerId, { stock: -1 });
        const { c } = await buyerClient();
        assert.equal((await order(c, { cart: F.cartOf([limited, 2]) })).status, 200);
        assert.equal((await F.one('SELECT stock_quantity FROM meals WHERE id = ?', [limited.id])).stock_quantity, 1);
        const { c: c2 } = await buyerClient();
        assert.equal((await order(c2, { cart: F.cartOf([limited, 2]) })).status, 400);
        assert.equal((await order(c2, { cart: F.cartOf([unlimited, 5]) })).status, 200);
        assert.equal((await F.one('SELECT stock_quantity FROM meals WHERE id = ?', [unlimited.id])).stock_quantity, -1);
    });

    test('gel-al kapalı satıcıda pickup reddedilir', async () => {
        const { s } = await sellerClient({ pickup: false });
        const meal = await F.createMeal(s.sellerId);
        const { c } = await buyerClient();
        assert.equal((await order(c, { cart: F.cartOf([meal]) })).status, 400);
    });

    test('aynı sipariş 30 sn içinde tekrar gönderilirse yeni sipariş oluşmaz (çift tıklama)', async () => {
        const { s } = await sellerClient();
        const meal = await F.createMeal(s.sellerId);
        const { u, c } = await buyerClient();
        const a = await order(c, { cart: F.cartOf([meal]) });
        const b = await order(c, { cart: F.cartOf([meal]) });
        assert.equal(a.status, 200);
        assert.equal(b.status, 200);
        assert.equal(Number((await F.one('SELECT COUNT(*) n FROM orders WHERE user_id = ?', [u.id])).n), 1);
    });
});

describe('kuponlar', () => {
    test('sabit indirim uygulanır, kişi başı limit 1', async () => {
        const { s } = await sellerClient();
        const meal = await F.createMeal(s.sellerId, { price: 100 });
        const coupon = await F.createCoupon({ value: 30 });
        const { c } = await buyerClient();
        const r = await order(c, { cart: F.cartOf([meal]), couponCode: coupon.code.toLowerCase() });
        assert.equal(r.status, 200, r.text);
        assert.equal(r.body.total, '70.00');
        assert.equal(r.body.discountAmount, '30.00');
        const meal2 = await F.createMeal(s.sellerId, { price: 120 });
        const again = await order(c, { cart: F.cartOf([meal2]), couponCode: coupon.code });
        assert.equal(again.status, 400);
    });

    test('yüzde indirim azami tutarla sınırlanır; indirim ara toplamı geçemez', async () => {
        const { s } = await sellerClient();
        const meal = await F.createMeal(s.sellerId, { price: 200 });
        const pct = await F.createCoupon({ discountType: 'percentage', value: 50 });
        await F.q('UPDATE coupons SET max_discount_amount = 40 WHERE id = ?', [pct.id]);
        const { c } = await buyerClient();
        assert.equal((await order(c, { cart: F.cartOf([meal]), couponCode: pct.code })).body.total, '160.00');
        const big = await F.createCoupon({ value: 1000 });
        const meal2 = await F.createMeal(s.sellerId, { price: 50 });
        const { c: c2 } = await buyerClient();
        assert.equal((await order(c2, { cart: F.cartOf([meal2]), couponCode: big.code })).body.total, '0.00');
    });

    test('minimum tutar, toplam kullanım limiti, satıcı kısıtı, geçersiz kod', async () => {
        const { s } = await sellerClient();
        const { s: other } = await sellerClient();
        const meal = await F.createMeal(s.sellerId, { price: 50 });
        const minCoupon = await F.createCoupon({ minOrder: 100 });
        const limited = await F.createCoupon({ usageLimit: 1 });
        const sellerOnly = await F.createCoupon({ sellerIds: [other.sellerId] });
        const { c } = await buyerClient();
        assert.equal((await order(c, { cart: F.cartOf([meal]), couponCode: minCoupon.code })).status, 400);
        assert.equal((await order(c, { cart: F.cartOf([meal]), couponCode: sellerOnly.code })).status, 400);
        assert.equal((await order(c, { cart: F.cartOf([meal]), couponCode: 'YOKBOYLE' })).status, 400);
        const { c: c2 } = await buyerClient();
        assert.equal((await order(c2, { cart: F.cartOf([meal]), couponCode: limited.code })).status, 200);
        const { c: c3 } = await buyerClient();
        assert.equal((await order(c3, { cart: F.cartOf([meal]), couponCode: limited.code })).status, 400);
    });

    test('POST /api/cart/validate-coupon', async () => {
        const coupon = await F.createCoupon({ value: 10, minOrder: 50 });
        const { c } = await buyerClient();
        const ok = await c.post('/api/cart/validate-coupon', { code: coupon.code, subtotal: 100 });
        assert.equal(ok.status, 200, ok.text);
        const bad = await c.post('/api/cart/validate-coupon', { code: 'YOK', subtotal: 100 });
        assert.ok(bad.status >= 400 || bad.body.success === false);
    });
});

describe('erişim kontrolü', () => {
    test('sipariş detayı: sahibi ve satıcısı görür, başkaları göremez', async () => {
        const { s, c: sc } = await sellerClient();
        const { c: otherSeller } = await sellerClient();
        const meal = await F.createMeal(s.sellerId);
        const { c } = await buyerClient();
        const { c: stranger } = await buyerClient();
        const id = (await order(c, { cart: F.cartOf([meal]) })).body.orderId;
        assert.equal((await c.get(`/api/orders/${id}`)).status, 200);
        assert.equal((await stranger.get(`/api/orders/${id}`)).status, 403);
        assert.equal((await new Client().get(`/api/orders/${id}`)).status, 401);
        // Satıcılar alışveriş API'lerini partner domaininde kullanamaz (sipariş bilgisi /seller/orders ile gelir)
        assert.equal((await sc.get(`/api/orders/${id}`)).status, 403);
        assert.equal((await otherSeller.get(`/api/orders/${id}`)).status, 403);
    });

    test('aktif/geçmiş siparişler yalnızca kendi kullanıcı ID\'si ile', async () => {
        const { u, c } = await buyerClient();
        const other = await F.createUser();
        assert.equal((await c.get(`/api/orders/active/${u.id}`)).status, 200);
        assert.equal((await c.get(`/api/orders/past/${u.id}`)).status, 200);
        assert.equal((await c.get(`/api/orders/active/${other.id}`)).status, 403);
        assert.equal((await c.get(`/api/orders/past/${other.id}`)).status, 403);
    });

    test('satıcı başka satıcının siparişini güncelleyemez', async () => {
        const { s } = await sellerClient();
        const { c: otherSeller } = await sellerClient();
        const meal = await F.createMeal(s.sellerId);
        const { c } = await buyerClient();
        const id = (await order(c, { cart: F.cartOf([meal]) })).body.orderId;
        assert.equal((await otherSeller.put(`/api/orders/seller/orders/${id}/status`, { status: 'confirmed' })).status, 404);
    });

    test('alıcı satıcı API\'sini çağıramaz', async () => {
        const { c } = await buyerClient();
        assert.equal((await c.put('/api/orders/seller/orders/1/status', { status: 'confirmed' })).status, 403);
    });
});

describe('iptal', () => {
    test('alıcı pending siparişi iptal eder; stok ve kupon geri gelir', async () => {
        const { s } = await sellerClient();
        const meal = await F.createMeal(s.sellerId, { stock: 5, price: 100 });
        const coupon = await F.createCoupon({ value: 10 });
        const { c } = await buyerClient();
        const id = (await order(c, { cart: F.cartOf([meal, 2]), couponCode: coupon.code })).body.orderId;
        assert.equal((await F.one('SELECT stock_quantity FROM meals WHERE id = ?', [meal.id])).stock_quantity, 3);
        const r = await c.put(`/api/orders/${id}/cancel`, {});
        assert.equal(r.status, 200, r.text);
        assert.equal((await F.one('SELECT status FROM orders WHERE id = ?', [id])).status, 'cancelled');
        assert.equal((await F.one('SELECT stock_quantity FROM meals WHERE id = ?', [meal.id])).stock_quantity, 5, 'stok geri gelmeli');
        assert.equal(Number((await F.one('SELECT COUNT(*) n FROM coupon_usages WHERE order_id = ?', [id])).n), 0, 'kupon kullanımı geri alınmalı');
        const second = await c.put(`/api/orders/${id}/cancel`, {});
        assert.equal(second.status, 400);
        assert.equal((await F.one('SELECT stock_quantity FROM meals WHERE id = ?', [meal.id])).stock_quantity, 5, 'ikinci iptal stoğu tekrar artırmamalı');
    });

    test('hazırlanan sipariş alıcı tarafından iptal edilemez', async () => {
        const { s } = await sellerClient();
        const meal = await F.createMeal(s.sellerId);
        const { c } = await buyerClient();
        const id = (await order(c, { cart: F.cartOf([meal]) })).body.orderId;
        await F.q(`UPDATE orders SET status = 'preparing' WHERE id = ?`, [id]);
        assert.equal((await c.put(`/api/orders/${id}/cancel`, {})).status, 400);
    });

    test('satıcı iptali stoğu geri getirir', async () => {
        const { s, c: sc } = await sellerClient();
        const meal = await F.createMeal(s.sellerId, { stock: 4 });
        const { c } = await buyerClient();
        const id = (await order(c, { cart: F.cartOf([meal, 3]) })).body.orderId;
        const r = await sc.put(`/api/orders/seller/orders/${id}/status`, { status: 'cancelled' });
        assert.equal(r.status, 200, r.text);
        assert.equal((await F.one('SELECT stock_quantity FROM meals WHERE id = ?', [meal.id])).stock_quantity, 4);
    });

    test('admin iptali stoğu geri getirir', async () => {
        const { s } = await sellerClient();
        const meal = await F.createMeal(s.sellerId, { stock: 2 });
        const { c } = await buyerClient();
        const id = (await order(c, { cart: F.cartOf([meal, 2]) })).body.orderId;
        const a = await F.createUser({ role: 'admin' });
        const ac = new Client('admin'); await ac.login(a.email);
        assert.equal((await ac.put(`/api/admin/orders/${id}/status`, { status: 'cancelled' })).status, 200);
        assert.equal((await F.one('SELECT stock_quantity FROM meals WHERE id = ?', [meal.id])).stock_quantity, 2);
    });

    test('tekrar sipariş (repeat): yalnızca teslim edilmiş siparişler, önceki ürünleri döner', async () => {
        const { s } = await sellerClient();
        const meal = await F.createMeal(s.sellerId);
        const { c } = await buyerClient();
        const { c: stranger } = await buyerClient();
        const id = (await order(c, { cart: F.cartOf([meal, 2]) })).body.orderId;
        assert.equal((await c.post(`/api/orders/${id}/repeat`, {})).status, 400, 'teslim edilmemiş');
        await F.q(`UPDATE orders SET status = 'delivered' WHERE id = ?`, [id]);
        assert.notEqual((await stranger.post(`/api/orders/${id}/repeat`, {})).status, 200, 'başkasının siparişi');
        const r = await c.post(`/api/orders/${id}/repeat`, {});
        assert.equal(r.status, 200, r.text);
        assert.equal(r.body.items.length, 1);
    });
});

describe('satıcı durum akışı', () => {
    test('pending → confirmed → preparing → ready → delivered (gel-al)', async () => {
        const { s, c: sc } = await sellerClient();
        const meal = await F.createMeal(s.sellerId);
        const { c } = await buyerClient();
        const id = (await order(c, { cart: F.cartOf([meal]) })).body.orderId;
        for (const st of ['confirmed', 'preparing', 'ready', 'delivered']) {
            const r = await sc.put(`/api/orders/seller/orders/${id}/status`, { status: st });
            assert.equal(r.status, 200, `${st}: ${r.text}`);
        }
        assert.equal((await F.one('SELECT status FROM orders WHERE id = ?', [id])).status, 'delivered');
        const list = await sc.get('/api/orders/seller/orders?tab=completed');
        assert.equal(list.status, 200);
    });

    test('geçersiz geçişler reddedilir', async () => {
        const { s, c: sc } = await sellerClient();
        const meal = await F.createMeal(s.sellerId);
        const { u, c } = await buyerClient();
        const addr = await F.createAddress(u.id);
        const id = (await order(c, { cart: F.cartOf([meal]), deliveryType: 'delivery', address: addr.id })).body.orderId;
        assert.equal((await sc.put(`/api/orders/seller/orders/${id}/status`, { status: 'ready' })).status, 400, 'pending→ready');
        assert.equal((await sc.put(`/api/orders/seller/orders/${id}/status`, { status: 'on_delivery' })).status, 400, 'yetkisiz durum');
        await F.q(`UPDATE orders SET status = 'ready' WHERE id = ?`, [id]);
        assert.equal((await sc.put(`/api/orders/seller/orders/${id}/status`, { status: 'delivered' })).status, 400, 'adrese teslimde satıcı teslim edemez');
    });
});

describe('kurye akışı', () => {
    test('havuz → kabul → teslim al → teslim et; başka kurye müdahale edemez', async () => {
        const { s, c: sc } = await sellerClient();
        const meal = await F.createMeal(s.sellerId);
        const { u, c } = await buyerClient();
        const addr = await F.createAddress(u.id);
        const id = (await order(c, { cart: F.cartOf([meal]), deliveryType: 'delivery', address: addr.id })).body.orderId;
        for (const st of ['confirmed', 'preparing', 'ready']) await sc.put(`/api/orders/seller/orders/${id}/status`, { status: st });
        assert.equal((await sc.post(`/api/orders/seller/assign-courier/${id}`, {})).status, 200);

        const courier = await F.createCourier();
        const k = new Client('partner'); await k.login(courier.email);
        const other = await F.createCourier();
        const k2 = new Client('partner'); await k2.login(other.email);

        const avail = await k.get('/api/courier/available');
        assert.equal(avail.status, 200);
        assert.equal((await k.post(`/api/courier/tasks/${id}/accept`, {})).status, 200);
        assert.equal((await k2.post(`/api/courier/tasks/${id}/accept`, {})).status, 400, 'ikinci kurye alamaz');
        assert.equal((await k.put(`/api/courier/tasks/${id}/complete`, {})).status, 400, 'teslim almadan teslim edilemez');
        assert.equal((await k.put(`/api/courier/tasks/${id}/pickup`, {})).status, 200);
        assert.equal((await k2.put(`/api/courier/tasks/${id}/complete`, {})).status, 403);
        assert.equal((await k.put(`/api/courier/tasks/${id}/complete`, {})).status, 200);
        assert.equal((await F.one('SELECT status, courier_id FROM orders WHERE id = ?', [id])).status, 'delivered');
        assert.equal((await k.get('/api/courier/tasks/history')).status, 200);
        assert.equal((await k.get('/api/courier/earnings')).status, 200);
    });

    test('hazır olmayan / gel-al siparişi kurye alamaz', async () => {
        const { s } = await sellerClient();
        const meal = await F.createMeal(s.sellerId);
        const { u, c } = await buyerClient();
        const addr = await F.createAddress(u.id);
        const notReady = (await order(c, { cart: F.cartOf([meal]), deliveryType: 'delivery', address: addr.id })).body.orderId;
        const { c: c2 } = await buyerClient();
        const pickup = (await order(c2, { cart: F.cartOf([meal]) })).body.orderId;
        await F.q(`UPDATE orders SET status = 'ready' WHERE id = ?`, [pickup]);
        const courier = await F.createCourier();
        const k = new Client('partner'); await k.login(courier.email);
        assert.equal((await k.post(`/api/courier/tasks/${notReady}/accept`, {})).status, 400);
        assert.equal((await k.post(`/api/courier/tasks/${pickup}/accept`, {})).status, 400);
    });

    test('onaysız kurye API kullanamaz', async () => {
        const courier = await F.createCourier({ isActive: false });
        const k = new Client('partner'); await k.login(courier.email);
        assert.equal((await k.get('/api/courier/available')).status, 403);
    });
});

describe('kargo (uzak mesafe)', () => {
    test('uzak mesafe ürün siparişi kargo olur; satıcı kargoya verir', async () => {
        const { s, c: sc } = await sellerClient();
        await F.q(`UPDATE sellers SET uzak_mesafe_enabled = 1, cargo_pricing_mode = 'flat', cargo_fee = 35 WHERE id = ?`, [s.sellerId]);
        const meal = await F.createMeal(s.sellerId, { uzakMesafe: true, price: 100 });
        const { u, c } = await buyerClient();
        const addr = await F.createAddress(u.id);
        const quote = await c.get(`/api/orders/cargo-quote?sellerId=${s.sellerId}&addressId=${addr.id}&subtotal=100`);
        assert.equal(quote.status, 200, quote.text);
        const r = await order(c, { cart: F.cartOf([meal]), deliveryType: 'delivery', address: addr.id });
        assert.equal(r.status, 200, r.text);
        assert.equal(r.body.deliveryFee, '35.00');
        assert.equal((await F.one('SELECT delivery_type FROM orders WHERE id = ?', [r.body.orderId])).delivery_type, 'cargo');
        for (const st of ['confirmed', 'preparing', 'ready']) await sc.put(`/api/orders/seller/orders/${r.body.orderId}/status`, { status: st });
        assert.equal((await sc.post(`/api/orders/seller/cargo-ship/${r.body.orderId}`, {})).status, 400, 'firma zorunlu');
        const ship = await sc.post(`/api/orders/seller/cargo-ship/${r.body.orderId}`, { cargoCompany: 'yurtici', cargoTrackingNumber: 'YT123' });
        assert.equal(ship.status, 200, ship.text);
        const row = await F.one('SELECT cargo_company, cargo_tracking_url FROM orders WHERE id = ?', [r.body.orderId]);
        assert.equal(row.cargo_company, 'Yurtiçi Kargo');
        assert.match(row.cargo_tracking_url, /YT123/);
    });
});

describe('iyzico ödemesi (sahte sunucu)', () => {
    beforeEach(() => mock('/__mock/reset', {}));

    test('yeni kartla ödeme: sepet kalemleri toplamı = ödenen tutar; ödeme verisi saklanır', async () => {
        const { s } = await sellerClient();
        const meal = await F.createMeal(s.sellerId, { price: 99.99 });
        const coupon = await F.createCoupon({ value: 10 });
        const { c } = await buyerClient();
        const r = await order(c, { cart: F.cartOf([meal, 3]), paymentMethod: 'iyzico', iyzicoCard: card, couponCode: coupon.code });
        assert.equal(r.status, 200, r.text);
        const calls = await mock('/__mock/calls');
        const pay = calls.find((x) => x.path === '/payment/auth' || x.path === '/payment/3dsecure/initialize');
        assert.ok(pay, 'iyzico çağrılmalı');
        const sum = pay.body.basketItems.reduce((a, b) => a + parseFloat(b.price), 0);
        assert.equal(sum.toFixed(2), pay.body.paidPrice);
        assert.equal(pay.body.paidPrice, '289.97');
    });

    test('ödeme başarısız → 400 ve sipariş/stok değişmez', async () => {
        const { s } = await sellerClient();
        const meal = await F.createMeal(s.sellerId, { stock: 2 });
        const { u, c } = await buyerClient();
        await mock('/__mock/fail-next', { path: '/payment/auth' });
        await mock('/__mock/fail-next', { path: '/payment/3dsecure/initialize' });
        const r = await order(c, { cart: F.cartOf([meal]), paymentMethod: 'iyzico', iyzicoCard: card });
        assert.equal(r.status, 400);
        assert.equal(Number((await F.one('SELECT COUNT(*) n FROM orders WHERE user_id = ? AND status NOT IN (?)', [u.id, ['awaiting_payment', 'payment_failed']])).n), 0);
        assert.equal((await F.one('SELECT stock_quantity FROM meals WHERE id = ?', [meal.id])).stock_quantity, 2);
    });

    test('kart bilgisi eksik → 400', async () => {
        const { s } = await sellerClient();
        const meal = await F.createMeal(s.sellerId);
        const { c } = await buyerClient();
        assert.equal((await order(c, { cart: F.cartOf([meal]), paymentMethod: 'iyzico', iyzicoCard: { cardNumber: '1' } })).status, 400);
        assert.equal((await order(c, { cart: F.cartOf([meal]), paymentMethod: 'iyzico' })).status, 400);
    });
});

describe('cüzdan ödemesi', () => {
    test('bakiye düşer; yetersiz bakiyede sipariş ve stok değişmez; iptalde iade; çift iade yok', async () => {
        const { s, c: sc } = await sellerClient();
        const meal = await F.createMeal(s.sellerId, { price: 60, stock: 5 });
        const { u, c } = await buyerClient({ walletBalance: 100 });
        const poor = await order(c, { cart: F.cartOf([meal, 2]), paymentMethod: 'wallet' });
        assert.equal(poor.status, 400);
        assert.equal(await F.walletBalance(u.id), 100);
        assert.equal((await F.one('SELECT stock_quantity FROM meals WHERE id = ?', [meal.id])).stock_quantity, 5);

        const ok = await order(c, { cart: F.cartOf([meal]), paymentMethod: 'wallet' });
        assert.equal(ok.status, 200, ok.text);
        assert.equal(await F.walletBalance(u.id), 40);
        const tx = await F.one(`SELECT amount FROM wallet_transactions WHERE related_order_id = ? AND transaction_type = 'order_payment'`, [ok.body.orderId]);
        assert.equal(Number(tx.amount), 60);

        assert.equal((await sc.put(`/api/orders/seller/orders/${ok.body.orderId}/status`, { status: 'cancelled' })).status, 200);
        assert.equal(await F.walletBalance(u.id), 100);
        assert.equal((await c.put(`/api/orders/${ok.body.orderId}/cancel`, {})).status, 400);
        assert.equal(await F.walletBalance(u.id), 100);
    });

    test('eşzamanlı iki cüzdan siparişi bakiyeyi eksiye düşüremez', async () => {
        const { s } = await sellerClient();
        const m1 = await F.createMeal(s.sellerId, { price: 70 });
        const m2 = await F.createMeal(s.sellerId, { price: 71 });
        const { u, c } = await buyerClient({ walletBalance: 100 });
        const [a, b] = await Promise.all([
            order(c, { cart: F.cartOf([m1]), paymentMethod: 'wallet' }),
            order(c, { cart: F.cartOf([m2]), paymentMethod: 'wallet' })
        ]);
        assert.equal([a.status, b.status].filter((x) => x === 200).length, 1);
        assert.ok(await F.walletBalance(u.id) >= 0);
    });
});
