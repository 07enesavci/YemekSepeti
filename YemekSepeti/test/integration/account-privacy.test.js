/**
 * KVKK: hesap silme (anonimleştirme) ve kişisel veri dışa aktarma.
 */
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Client } = require('../helpers/client');
const F = require('../helpers/fixtures');

after(() => F.close());
const MERCH = path.resolve(__dirname, '..', '..', 'public', 'uploads', 'merchants');

describe('GET /api/auth/my-data', () => {
    test('oturumsuz 401', async () => {
        assert.equal((await new Client().get('/api/auth/my-data')).status, 401);
    });

    test('kendi verilerini indirir; şifre hash\'i ve kart numarası yok', async () => {
        const seller = await F.createSeller();
        const meal = await F.createMeal(seller.sellerId, { price: 50 });
        const u = await F.createUser({ fullname: 'Veri Sahibi' });
        await F.createAddress(u.id);
        await F.q(`INSERT INTO payment_cards (user_id, card_name, card_number, card_expiry_month, card_expiry_year) VALUES (?, 'Kart', '4242', 12, 2030)`, [u.id]);
        const c = new Client(); await c.login(u.email);
        const order = await c.post('/api/orders', { cart: F.cartOf([meal, 2]), deliveryType: 'pickup', paymentMethod: 'cash' });
        assert.equal(order.status, 200, order.text);

        const r = await c.get('/api/auth/my-data');
        assert.equal(r.status, 200);
        assert.match(r.headers['content-disposition'], /attachment; filename="kisisel-verilerim-/);
        const data = JSON.parse(r.text);
        assert.equal(data.profile.email, u.email);
        assert.equal(data.profile.fullname, 'Veri Sahibi');
        assert.equal(data.addresses.length, 1);
        assert.equal(data.orders.length, 1);
        assert.equal(data.orders[0].items[0].quantity, 2);
        assert.equal(data.paymentCards[0].last_four, '4242');
        assert.doesNotMatch(r.text, /\$2[aby]\$/, 'bcrypt hash sızmamalı');
        assert.doesNotMatch(r.text, /"password"/);
    });

    test('başka kullanıcının verisi gelmez', async () => {
        const a = await F.createUser({ fullname: 'Ayşe Gizli' });
        const b = await F.createUser();
        const c = new Client(); await c.login(b.email);
        const r = await c.get('/api/auth/my-data');
        assert.doesNotMatch(r.text, /Ayşe Gizli/);
        assert.doesNotMatch(r.text, new RegExp(a.email.replace('.', '\\.')));
    });
});

describe('DELETE /api/auth/delete-account', () => {
    test('şifresiz/yanlış şifre ile silinemez', async () => {
        const u = await F.createUser();
        const c = new Client(); await c.login(u.email);
        assert.equal((await c.delete('/api/auth/delete-account', {})).status, 401);
        assert.equal((await c.delete('/api/auth/delete-account', { password: 'Yanlis123!' })).status, 401);
        assert.equal((await F.one('SELECT is_active FROM users WHERE id = ?', [u.id])).is_active, 1);
    });

    test('aktif siparişi varken silinemez', async () => {
        const seller = await F.createSeller();
        const meal = await F.createMeal(seller.sellerId);
        const u = await F.createUser();
        const c = new Client(); await c.login(u.email);
        await c.post('/api/orders', { cart: F.cartOf([meal]), deliveryType: 'pickup', paymentMethod: 'cash' });
        const r = await c.delete('/api/auth/delete-account', { password: F.PASSWORD });
        assert.equal(r.status, 400);
        assert.match(r.body.message, /aktif sipariş/);
    });

    test('cüzdan bakiyesi varken silinemez', async () => {
        const u = await F.createUser({ walletBalance: 25 });
        const c = new Client(); await c.login(u.email);
        const r = await c.delete('/api/auth/delete-account', { password: F.PASSWORD });
        assert.equal(r.status, 400);
        assert.match(r.body.message, /25\.00 TL/);
    });

    test('alıcı: anonimleştirilir, adres/kart/bildirim silinir, sipariş geçmişi korunur, oturum düşer', async () => {
        const seller = await F.createSeller();
        const meal = await F.createMeal(seller.sellerId);
        const u = await F.createUser({ fullname: 'Silinecek Kişi' });
        const addr = await F.createAddress(u.id);
        const spare = await F.q(`INSERT INTO addresses (user_id, title, full_address, district, city, is_default, created_at, updated_at)
                                 VALUES (?, 'İş', 'Gizli Sok. 5', 'Beşiktaş', 'İstanbul', 0, NOW(), NOW())`, [u.id]);
        await F.q(`INSERT INTO payment_cards (user_id, card_name, card_number, card_expiry_month, card_expiry_year) VALUES (?, 'K', '1111', 1, 2031)`, [u.id]);
        await F.q(`INSERT INTO notifications (user_id, type, title, message, is_read, created_at) VALUES (?, 'info', 't', 'm', 0, NOW())`, [u.id]);

        const c = new Client(); await c.login(u.email);
        const o = await c.post('/api/orders', { cart: F.cartOf([meal]), deliveryType: 'delivery', address: addr.id, paymentMethod: 'cash' });
        assert.equal(o.status, 200, o.text);
        await F.q(`UPDATE orders SET status = 'delivered' WHERE id = ?`, [o.body.orderId]);

        const r = await c.delete('/api/auth/delete-account', { password: F.PASSWORD });
        assert.equal(r.status, 200, r.text);

        const row = await F.one('SELECT email, fullname, phone, is_active FROM users WHERE id = ?', [u.id]);
        assert.equal(row.fullname, 'Silinmiş Kullanıcı');
        assert.equal(row.is_active, 0);
        assert.equal(row.phone, null);
        assert.match(row.email, /@deleted\.invalid$/);

        const usedAddr = await F.one('SELECT full_address FROM addresses WHERE id = ?', [addr.id]);
        assert.equal(usedAddr.full_address, 'Silindi', 'siparişte kullanılan adres içeriği silinmeli');
        assert.equal(await F.one('SELECT id FROM addresses WHERE id = ?', [spare.insertId]), null, 'kullanılmayan adres tamamen silinmeli');
        assert.equal(Number((await F.one('SELECT COUNT(*) n FROM payment_cards WHERE user_id = ?', [u.id])).n), 0);
        assert.equal(Number((await F.one('SELECT COUNT(*) n FROM notifications WHERE user_id = ?', [u.id])).n), 0);
        assert.ok(await F.one('SELECT id FROM orders WHERE id = ?', [o.body.orderId]), 'sipariş kaydı korunmalı');

        assert.equal((await c.get('/api/auth/me')).status, 401);
        const relogin = await new Client().post('/api/auth/login', { email: u.email, password: F.PASSWORD });
        assert.equal(relogin.status, 401);
    });

    test('aynı e-posta ile yeniden kayıt olunabilir', async () => {
        const u = await F.createUser();
        const c = new Client(); await c.login(u.email);
        assert.equal((await c.delete('/api/auth/delete-account', { password: F.PASSWORD })).status, 200);
        const again = await F.createUser({ email: u.email });
        assert.ok(again.id);
    });

    test('kurye: belge dosyaları diskten silinir', async () => {
        fs.mkdirSync(MERCH, { recursive: true });
        const name = `idCard-kvkk-${F.uid()}.png`;
        fs.writeFileSync(path.join(MERCH, name), 'x');
        const courier = await F.createCourier();
        await F.q('UPDATE couriers SET id_card = ? WHERE id = ?', [`/uploads/merchants/${name}`, courier.courierId]);
        const c = new Client('partner'); await c.login(courier.email);
        const r = await c.delete('/api/auth/delete-account', { password: F.PASSWORD });
        assert.equal(r.status, 200, r.text);
        assert.equal(fs.existsSync(path.join(MERCH, name)), false);
        const row = await F.one('SELECT id_card, is_active FROM couriers WHERE id = ?', [courier.courierId]);
        assert.equal(row.id_card, null);
        assert.equal(row.is_active, 0);
    });

    test('satıcı: dükkan kapanır ve pasifleşir', async () => {
        const seller = await F.createSeller();
        const c = new Client('partner'); await c.login(seller.email);
        assert.equal((await c.delete('/api/auth/delete-account', { password: F.PASSWORD })).status, 200);
        const row = await F.one('SELECT is_active, is_open FROM sellers WHERE id = ?', [seller.sellerId]);
        assert.equal(row.is_active, 0);
        assert.equal(row.is_open, 0);
    });

    test('admin/destek hesabı bu uçla silinemez', async () => {
        const a = await F.createUser({ role: 'support' });
        const c = new Client('admin'); await c.login(a.email);
        assert.equal((await c.delete('/api/auth/delete-account', { password: F.PASSWORD })).status, 403);
    });

    test('admin silmesi aynı anonimleştirmeyi uygular', async () => {
        const admin = await F.createUser({ role: 'admin' });
        const a = new Client('admin'); await a.login(admin.email);
        const u = await F.createUser({ fullname: 'Admin Silecek' });
        assert.equal((await a.delete(`/api/admin/users/${u.id}`)).status, 200);
        const row = await F.one('SELECT fullname, email FROM users WHERE id = ?', [u.id]);
        assert.equal(row.fullname, 'Silinmiş Kullanıcı');
        assert.match(row.email, /@deleted\.invalid$/);
    });
});
