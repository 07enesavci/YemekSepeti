/**
 * Alıcı modülü: profil, adresler, şifre, kayıtlı kartlar (iyzico token), cüzdan, kuponlar,
 * değerlendirmeler, favoriler, bildirimler, öneri/şikayet, push abonelikleri.
 */
const { test, describe, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { Client } = require('../helpers/client');
const F = require('../helpers/fixtures');
const { completeThreeDS } = require('../helpers/threeds');

after(() => F.close());

function mock(path, body) {
    const url = new URL(path, process.env.TEST_IYZICO_MOCK_URL);
    return new Promise((resolve) => {
        const req = http.request(url, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' } }, (res) => {
            let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve(d ? JSON.parse(d) : null));
        });
        req.end(body ? JSON.stringify(body) : '');
    });
}
async function buyer(opts) {
    const u = await F.createUser(opts);
    const c = new Client(); await c.login(u.email);
    return { u, c };
}

describe('profil', () => {
    test('görüntüle ve güncelle', async () => {
        const { u, c } = await buyer();
        assert.equal((await c.get('/api/buyer/profile')).status, 200);
        const r = await c.put('/api/buyer/profile', { fullname: 'Güncel Ad', phone: '05551112233' });
        assert.equal(r.status, 200, r.text);
        assert.equal((await F.one('SELECT fullname FROM users WHERE id = ?', [u.id])).fullname, 'Güncel Ad');
    });
    test('XSS içeren ad olduğu gibi saklanır ama API JSON döner (render tarafı escape eder)', async () => {
        const { c } = await buyer();
        await c.put('/api/buyer/profile', { fullname: '<img src=x onerror=alert(1)>', phone: '05551112233' });
        const r = await c.get('/api/buyer/profile');
        assert.match(r.headers['content-type'], /application\/json/);
    });
    test('satıcı alıcı profil API\'sini kullanamaz', async () => {
        const s = await F.createSeller();
        const c = new Client('partner'); await c.login(s.email);
        assert.equal((await c.get('/api/buyer/profile')).status, 403);
    });
});

describe('adresler', () => {
    test('ekle / listele / güncelle / sil', async () => {
        const { c } = await buyer();
        const add = await c.post('/api/buyer/addresses', { title: 'Ev', district: 'Kadıköy', city: 'İstanbul', detail: 'Moda Cad. 1', isDefault: true });
        assert.ok(add.status === 200 || add.status === 201, add.text);
        const list = await c.get('/api/buyer/addresses');
        assert.equal(list.body.data.length, 1);
        const id = list.body.data[0].id;
        assert.equal((await c.put(`/api/buyer/addresses/${id}`, { title: 'İş', district: 'Şişli', city: 'İstanbul', detail: 'X' })).status, 200);
        assert.equal((await c.delete(`/api/buyer/addresses/${id}`)).status, 200);
        assert.equal((await c.get('/api/buyer/addresses')).body.data.length, 0);
    });
    test('başkasının adresi güncellenemez/silinemez', async () => {
        const other = await F.createUser();
        const addr = await F.createAddress(other.id);
        const { c } = await buyer();
        assert.notEqual((await c.put(`/api/buyer/addresses/${addr.id}`, { title: 'hack', district: 'a', city: 'b', detail: 'c' })).status, 200);
        assert.notEqual((await c.delete(`/api/buyer/addresses/${addr.id}`)).status, 200);
        assert.equal((await F.one('SELECT title FROM addresses WHERE id = ?', [addr.id])).title, 'Ev');
    });
    test('eksik alanlar reddedilir', async () => {
        const { c } = await buyer();
        assert.equal((await c.post('/api/buyer/addresses', { title: 'Ev' })).status, 400);
    });
});

describe('şifre değiştirme', () => {
    test('mevcut şifre doğruysa değişir; yanlışsa / zayıfsa reddedilir', async () => {
        const { u, c } = await buyer();
        assert.ok([400, 401].includes((await c.put('/api/buyer/password', { currentPassword: 'Yanlis123!', newPassword: 'YeniSifre1!' })).status));
        assert.equal((await c.put('/api/buyer/password', { currentPassword: F.PASSWORD, newPassword: 'zayif' })).status, 400);
        const ok = await c.put('/api/buyer/password', { currentPassword: F.PASSWORD, newPassword: 'YeniSifre1!' });
        assert.equal(ok.status, 200, ok.text);
        await new Client().login(u.email, 'YeniSifre1!');
    });
});

describe('kayıtlı kartlar (iyzico kart saklama)', () => {
    beforeEach(() => mock('/__mock/reset', {}));

    test('kart iyzico\'ya kaydedilir; DB\'de yalnızca token + son 4 hane, CVC/PAN yok', async () => {
        const { u, c } = await buyer();
        const r = await c.post('/api/buyer/payment-cards', { cardName: 'Maaş Kartı', cardNumber: '5528 7900 0000 0008', expiryMonth: 12, expiryYear: 2030, cvc: '123', isDefault: true });
        assert.equal(r.status, 200, r.text);
        const row = await F.one('SELECT * FROM payment_cards WHERE user_id = ?', [u.id]);
        assert.equal(row.card_number, '0008');
        assert.match(row.iyzico_card_token, /^ctk_/);
        assert.ok(!row.card_number_encrypted);
        assert.equal('card_cvc' in row, false, 'CVC kolonu olmamalı');
        assert.doesNotMatch(JSON.stringify(row), /5528790000000008/);
        const list = await c.get('/api/buyer/payment-cards');
        assert.equal(list.body.data[0].cardNumber, '**** **** **** 0008');
        assert.equal(list.body.data[0].isTokenized, true);
    });
    test('aynı kullanıcının ikinci kartı aynı cardUserKey ile kaydedilir', async () => {
        const { u, c } = await buyer();
        await c.post('/api/buyer/payment-cards', { cardName: 'A', cardNumber: '5528790000000008', expiryMonth: 1, expiryYear: 2031 });
        await c.post('/api/buyer/payment-cards', { cardName: 'B', cardNumber: '4766620000000001', expiryMonth: 2, expiryYear: 2032 });
        const rows = await F.q('SELECT DISTINCT iyzico_card_user_key k FROM payment_cards WHERE user_id = ?', [u.id]);
        assert.equal(rows.length, 1);
    });
    test('geçersiz kart numarası / tarih reddedilir; iyzico reddederse 400', async () => {
        const { c } = await buyer();
        assert.equal((await c.post('/api/buyer/payment-cards', { cardName: 'A', cardNumber: '12ab', expiryMonth: 1, expiryYear: 2030 })).status, 400);
        assert.equal((await c.post('/api/buyer/payment-cards', { cardName: 'A', cardNumber: '5528790000000008', expiryMonth: 13, expiryYear: 2030 })).status, 400);
        await mock('/__mock/fail-next', { path: '/cardstorage/card' });
        assert.equal((await c.post('/api/buyer/payment-cards', { cardName: 'A', cardNumber: '5528790000000008', expiryMonth: 1, expiryYear: 2030 })).status, 400);
    });
    test('kart bilgisini aynı değerlerle güncellemek 404 vermez (affectedRows = eşleşen satır)', async () => {
        const { u, c } = await buyer();
        await c.post('/api/buyer/payment-cards', { cardName: 'A', cardNumber: '5528790000000008', expiryMonth: 1, expiryYear: 2030 });
        const id = (await F.one('SELECT id FROM payment_cards WHERE user_id = ?', [u.id])).id;
        const body = { cardName: 'Yeni Ad', expiryMonth: 2, expiryYear: 2031 };
        assert.equal((await c.put(`/api/buyer/payment-cards/${id}`, body)).status, 200);
        assert.equal((await c.put(`/api/buyer/payment-cards/${id}`, body)).status, 200);
        const { c: other } = await buyer();
        assert.equal((await other.put(`/api/buyer/payment-cards/${id}`, body)).status, 404);
    });
    test('silme iyzico kasasından da siler; başkasının kartı silinemez', async () => {
        const { u, c } = await buyer();
        await c.post('/api/buyer/payment-cards', { cardName: 'A', cardNumber: '5528790000000008', expiryMonth: 1, expiryYear: 2030 });
        const id = (await F.one('SELECT id FROM payment_cards WHERE user_id = ?', [u.id])).id;
        const { c: other } = await buyer();
        assert.equal((await other.delete(`/api/buyer/payment-cards/${id}`)).status, 404);
        assert.equal((await c.delete(`/api/buyer/payment-cards/${id}`)).status, 200);
        await new Promise((r) => setTimeout(r, 100));
        const calls = await mock('/__mock/calls');
        assert.ok(calls.some((x) => x.method === 'DELETE' && x.path === '/cardstorage/card'));
    });
    test('kayıtlı (token) kartla sipariş CVC istemez ve token ile ödenir', async () => {
        const s = await F.createSeller();
        const meal = await F.createMeal(s.sellerId, { price: 40 });
        const { u, c } = await buyer();
        await c.post('/api/buyer/payment-cards', { cardName: 'A', cardNumber: '5528790000000008', expiryMonth: 1, expiryYear: 2030 });
        const cardId = (await F.one('SELECT id FROM payment_cards WHERE user_id = ?', [u.id])).id;
        await mock('/__mock/reset', {});
        const r = await c.post('/api/orders', { cart: F.cartOf([meal]), deliveryType: 'pickup', paymentMethod: 'iyzico', iyzicoSavedCardId: cardId });
        assert.equal(r.status, 200, r.text);
        const calls = await mock('/__mock/calls');
        const pay = calls.find((x) => x.path === '/payment/auth' || x.path === '/payment/3dsecure/initialize');
        assert.ok(pay.body.paymentCard.cardToken);
        assert.equal(pay.body.paymentCard.cardNumber, undefined);
    });
    test('başkasının kayıtlı kartıyla ödeme yapılamaz', async () => {
        const s = await F.createSeller();
        const meal = await F.createMeal(s.sellerId);
        const { u, c } = await buyer();
        await c.post('/api/buyer/payment-cards', { cardName: 'A', cardNumber: '5528790000000008', expiryMonth: 1, expiryYear: 2030 });
        const cardId = (await F.one('SELECT id FROM payment_cards WHERE user_id = ?', [u.id])).id;
        const { c: thief } = await buyer();
        const r = await thief.post('/api/orders', { cart: F.cartOf([meal]), deliveryType: 'pickup', paymentMethod: 'iyzico', iyzicoSavedCardId: cardId });
        assert.equal(r.status, 400);
    });
});

describe('cüzdan', () => {
    beforeEach(() => mock('/__mock/reset', {}));

    test('bakiye ve hareketler', async () => {
        const { c } = await buyer({ walletBalance: 12.5 });
        const r = await c.get('/api/buyer/wallet');
        assert.equal(r.body.data.balance, 12.5);
    });
    test('para yükleme: tutar sınırları, başarılı yüklemede bakiye artar', async () => {
        const { u, c } = await buyer();
        const card = { cardHolderName: 'T K', cardNumber: '5528790000000008', expireMonth: '12', expireYear: '2030', cvc: '123' };
        assert.equal((await c.post('/api/buyer/wallet/topup', { amount: 5, cardData: card })).status, 400);
        assert.equal((await c.post('/api/buyer/wallet/topup', { amount: 6000, cardData: card })).status, 400);
        const r = await c.post('/api/buyer/wallet/topup', { amount: 150, cardData: card });
        assert.equal(r.status, 200, r.text);
        assert.equal(await F.walletBalance(u.id), 0, 'doğrulama öncesi bakiye artmamalı');
        await completeThreeDS(c, r);
        assert.equal(await F.walletBalance(u.id), 150);
    });
    test('ödeme başarısızsa bakiye artmaz', async () => {
        const { u, c } = await buyer();
        await mock('/__mock/fail-next', { path: '/payment/auth' });
        await mock('/__mock/fail-next', { path: '/payment/3dsecure/initialize' });
        const card = { cardHolderName: 'T K', cardNumber: '5528790000000008', expireMonth: '12', expireYear: '2030', cvc: '123' };
        const r = await c.post('/api/buyer/wallet/topup', { amount: 100, cardData: card });
        assert.equal(r.status, 400);
        assert.equal(await F.walletBalance(u.id), 0);
    });
    test('kayıtlı token kartla yükleme CVC istemez', async () => {
        const { u, c } = await buyer();
        await c.post('/api/buyer/payment-cards', { cardName: 'A', cardNumber: '5528790000000008', expiryMonth: 1, expiryYear: 2030 });
        const cardId = (await F.one('SELECT id FROM payment_cards WHERE user_id = ?', [u.id])).id;
        const r = await c.post('/api/buyer/wallet/topup', { amount: 50, savedCardId: cardId });
        assert.equal(r.status, 200, r.text);
        await completeThreeDS(c, r);
        assert.equal(await F.walletBalance(u.id), 50);
    });
});

describe('değerlendirmeler', () => {
    async function deliveredOrder() {
        const s = await F.createSeller();
        const meal = await F.createMeal(s.sellerId);
        const b = await buyer();
        const id = (await b.c.post('/api/orders', { cart: F.cartOf([meal]), deliveryType: 'pickup', paymentMethod: 'cash' })).body.orderId;
        return { ...b, s, id };
    }
    test('teslim edilmemiş sipariş değerlendirilemez; teslim sonrası bir kez değerlendirilir', async () => {
        const { c, s, id } = await deliveredOrder();
        assert.equal((await c.post('/api/reviews', { order_id: id, rating: 5, comment: 'Harika' })).status, 404);
        await F.q(`UPDATE orders SET status = 'delivered' WHERE id = ?`, [id]);
        assert.equal((await c.post('/api/reviews', { order_id: id, rating: 5, comment: 'Harika' })).status, 201);
        assert.equal((await c.post('/api/reviews', { order_id: id, rating: 4, comment: 'Tekrar' })).status, 400);
        const pub = await new Client().get(`/api/reviews/seller/${s.sellerId}`);
        assert.equal(pub.status, 200);
    });
    test('geçersiz puan ve başkasının siparişi', async () => {
        const { c, id } = await deliveredOrder();
        await F.q(`UPDATE orders SET status = 'delivered' WHERE id = ?`, [id]);
        assert.equal((await c.post('/api/reviews', { order_id: id, rating: 9 })).status, 400);
        const { c: other } = await buyer();
        assert.equal((await other.post('/api/reviews', { order_id: id, rating: 5 })).status, 404);
    });
    test('satıcı yanıtı ve silme talebi; admin talebi değerlendirir', async () => {
        const { c, s, id } = await deliveredOrder();
        await F.q(`UPDATE orders SET status = 'delivered' WHERE id = ?`, [id]);
        const rev = await c.post('/api/reviews', { order_id: id, rating: 1, comment: 'Kötü' });
        const reviewId = rev.body.review.id;
        const sc = new Client('partner'); await sc.login(s.email);
        assert.equal((await sc.post(`/api/reviews/${reviewId}/reply`, { reply: 'Özür dileriz' })).status, 200);
        assert.equal((await sc.post(`/api/reviews/mine/${reviewId}/request-deletion`, {})).status, 200);
        const otherSeller = await F.createSeller();
        const os = new Client('partner'); await os.login(otherSeller.email);
        assert.notEqual((await os.post(`/api/reviews/${reviewId}/reply`, { reply: 'hack' })).status, 200);
        const admin = await F.createUser({ role: 'admin' });
        const ac = new Client('admin'); await ac.login(admin.email);
        assert.equal((await ac.post(`/api/admin/reviews/${reviewId}/reject-deletion`, {})).status, 200);
    });
});

describe('favoriler', () => {
    test('ekle / kontrol / listele / çıkar', async () => {
        const s = await F.createSeller();
        const { c } = await buyer();
        assert.ok([200, 201].includes((await c.post(`/api/favorites/${s.sellerId}`, {})).status));
        assert.equal((await c.get(`/api/favorites/check/${s.sellerId}`)).body.isFavorite, true);
        assert.ok((await c.get('/api/favorites')).body.favorites.length >= 1);
        assert.equal((await c.delete(`/api/favorites/${s.sellerId}`)).status, 200);
        assert.equal((await c.get(`/api/favorites/check/${s.sellerId}`)).body.isFavorite, false);
    });
    test('oturumsuz 401', async () => {
        assert.equal((await new Client().get('/api/favorites')).status, 401);
    });
});

describe('bildirimler', () => {
    test('sipariş bildirimi oluşur, okundu işaretlenir; başkasınınki işaretlenemez', async () => {
        const s = await F.createSeller();
        const meal = await F.createMeal(s.sellerId);
        const { u, c } = await buyer();
        await c.post('/api/orders', { cart: F.cartOf([meal]), deliveryType: 'pickup', paymentMethod: 'cash' });
        await new Promise((r) => setTimeout(r, 150));
        const list = await c.get('/api/notifications');
        assert.equal(list.status, 200);
        const n = await F.one('SELECT id FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 1', [u.id]);
        assert.ok(n, 'bildirim oluşmalı');
        const { c: other } = await buyer();
        await other.put(`/api/notifications/${n.id}/read`, {});
        assert.equal((await F.one('SELECT is_read FROM notifications WHERE id = ?', [n.id])).is_read, 0);
        assert.equal((await c.put(`/api/notifications/${n.id}/read`, {})).status, 200);
        assert.equal((await F.one('SELECT is_read FROM notifications WHERE id = ?', [n.id])).is_read, 1);
        assert.equal((await c.get('/api/notifications/unread-count')).status, 200);
        assert.equal((await c.post('/api/notifications/read-all', {})).status, 200);
    });
});

describe('öneri / şikayet', () => {
    test('oluştur ve kendi kayıtlarını gör; geçersiz tür reddedilir', async () => {
        const { c } = await buyer();
        assert.equal((await c.post('/api/feedback', { type: 'hack', subject: 'a', message: 'b' })).status, 400);
        const r = await c.post('/api/feedback', { type: 'suggestion', subject: 'Öneri', message: 'Gece servisi olsun' });
        assert.ok(r.status === 200 || r.status === 201, r.text);
        const mine = await c.get('/api/feedback/mine');
        assert.ok(JSON.stringify(mine.body).includes('Gece servisi'));
    });
});

describe('push abonelikleri', () => {
    test('public key ucu ve abonelik doğrulaması', async () => {
        // VAPID anahtarı yoksa 503 (push devre dışı) — yapılandırılmışsa 200
        assert.ok([200, 503].includes((await new Client().get('/api/push/public-key')).status));
        const { c } = await buyer();
        assert.equal((await c.post('/api/push/subscribe', { endpoint: 'not-a-url' })).status, 400);
        assert.equal((await new Client().post('/api/push/subscribe', {})).status, 401);
    });
});

describe('herkese açık uçlar', () => {
    test('satıcı listesi yalnızca onaylı satıcıları ve onaylı ürünleri gösterir', async () => {
        const active = await F.createSeller();
        const inactive = await F.createSeller({ isActive: false });
        const approved = await F.createMeal(active.sellerId, { name: 'Onaylı Yemek' });
        await F.createMeal(active.sellerId, { name: 'Gizli Yemek', approved: false });
        const c = new Client();
        const list = await c.get('/api/sellers?limit=50');
        assert.equal(list.status, 200);
        const ids = JSON.stringify(list.body);
        assert.equal((await c.get(`/api/sellers/${inactive.sellerId}`)).status, 404);
        const menu = await c.get(`/api/sellers/${active.sellerId}/menu`);
        assert.equal(menu.status, 200);
        assert.match(menu.text, /Onaylı Yemek/);
        assert.doesNotMatch(menu.text, /Gizli Yemek/);
        assert.ok(ids.length > 2);
        assert.equal((await c.get(`/api/cart/product/${approved.id}`)).status, 200);
    });
    test('geçersiz ID parametreleri 400', async () => {
        const c = new Client();
        assert.equal((await c.get('/api/sellers/abc')).status, 400);
        assert.equal((await c.get('/api/sellers/1;DROP')).status, 400);
    });
    test('adres yardımcıları', async () => {
        const c = new Client();
        const cities = await c.get('/api/address/cities');
        assert.equal(cities.status, 200);
        assert.equal((await c.get(`/api/address/districts/${encodeURIComponent('İstanbul')}`)).status, 200);
        const ctx = await c.post('/api/address/delivery-context', { il: 'İstanbul', ilce: 'Kadıköy', mahalle: 'Moda' });
        assert.equal(ctx.status, 200, ctx.text);
    });
});
