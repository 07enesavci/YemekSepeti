/**
 * Satıcı paneli API (menü, dükkan durumu, profil, kuponlar, raporlar, toplu fiyat, kendi kuryeleri, görsel yükleme)
 * ve kurye paneli API (profil, konum, raporlar).
 */
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Client, multipart } = require('../helpers/client');
const F = require('../helpers/fixtures');

after(() => F.close());
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

async function seller(opts) {
    const s = await F.createSeller(opts);
    const c = new Client('partner'); await c.login(s.email);
    return { s, c };
}
async function courier(opts) {
    const k = await F.createCourier(opts);
    const c = new Client('partner'); await c.login(k.email);
    return { k, c };
}

describe('satıcı: menü', () => {
    test('ekle → onay bekler → listele → güncelle → sil', async () => {
        const { s, c } = await seller();
        const add = await c.post('/api/seller/menu', { category: 'Ana Yemek', name: 'Mantı', description: 'Ev yapımı', price: 120, stockQuantity: 10 });
        assert.ok(add.status === 200 || add.status === 201, add.text);
        const meal = await F.one('SELECT id, is_approved FROM meals WHERE seller_id = ? AND name = ?', [s.sellerId, 'Mantı']);
        assert.equal(meal.is_approved, 0, 'yeni ürün admin onayı beklemeli');
        assert.ok((await c.get('/api/seller/menu')).text.includes('Mantı'));
        const upd = await c.put(`/api/seller/menu/${meal.id}`, { category: 'Ana Yemek', name: 'Kayseri Mantısı', description: 'x', price: 130 });
        assert.equal(upd.status, 200, upd.text);
        assert.equal((await c.delete(`/api/seller/menu/${meal.id}`)).status, 200);
    });
    test('geçersiz fiyat/boş ad ve dış görsel URL reddedilir', async () => {
        const { c } = await seller();
        assert.equal((await c.post('/api/seller/menu', { category: 'X', name: '', description: 'x', price: 10 })).status, 400);
        assert.equal((await c.post('/api/seller/menu', { category: 'X', name: 'A', description: 'x', price: -5 })).status, 400);
        assert.equal((await c.post('/api/seller/menu', { category: 'X', name: 'A', description: 'x', price: 10, imageUrl: 'javascript:alert(1)' })).status, 400);
    });
    test('başka satıcının ürünü güncellenemez/silinemez', async () => {
        const { s } = await seller();
        const meal = await F.createMeal(s.sellerId, { price: 50 });
        const { c: other } = await seller();
        assert.notEqual((await other.put(`/api/seller/menu/${meal.id}`, { category: 'X', name: 'hack', description: 'x', price: 1 })).status, 200);
        assert.notEqual((await other.delete(`/api/seller/menu/${meal.id}`)).status, 200);
        assert.equal(Number((await F.one('SELECT price FROM meals WHERE id = ?', [meal.id])).price), 50);
    });
    test('toplu fiyat güncelleme sınırlar içinde', async () => {
        const { s, c } = await seller();
        const meal = await F.createMeal(s.sellerId, { price: 100 });
        assert.equal((await c.post('/api/seller/menu/bulk-price', { percent: 500 })).status, 400);
        assert.equal((await c.post('/api/seller/menu/bulk-price', { percent: 10 })).status, 200);
        assert.equal(Number((await F.one('SELECT price FROM meals WHERE id = ?', [meal.id])).price), 110);
    });
    test('düşük stok raporu', async () => {
        const { s, c } = await seller();
        await F.createMeal(s.sellerId, { stock: 1, name: 'Az Kaldı' });
        const r = await c.get('/api/seller/reports/low-stock');
        assert.equal(r.status, 200);
        assert.match(r.text, /Az Kaldı/);
    });
});

describe('satıcı: dükkan ve profil', () => {
    test('dükkanı aç/kapat', async () => {
        const { s, c } = await seller();
        assert.equal((await c.put('/api/seller/toggle-shop-status', { is_open: false })).status, 200);
        assert.equal((await F.one('SELECT is_open FROM sellers WHERE id = ?', [s.sellerId])).is_open, 0);
    });
    test('profil getir/güncelle; çalışma saatleri kaydedilir', async () => {
        const { s, c } = await seller();
        assert.equal((await c.get('/api/seller/profile')).status, 200);
        const hours = { days: { mon: { enabled: true, open: '09:00', close: '21:00' } }, autoToggle: false };
        const r = await c.put('/api/seller/profile', { shopName: 'Yeni İsim', description: 'Açıklama', workingHours: JSON.stringify(hours) });
        assert.equal(r.status, 200, r.text);
        const row = await F.one('SELECT shop_name, opening_hours FROM sellers WHERE id = ?', [s.sellerId]);
        assert.equal(row.shop_name, 'Yeni İsim');
        assert.match(String(typeof row.opening_hours === 'string' ? row.opening_hours : JSON.stringify(row.opening_hours)), /autoToggle/);
    });
    test('dashboard ve kazanç', async () => {
        const { c } = await seller();
        assert.equal((await c.get('/api/seller/dashboard')).status, 200);
        assert.equal((await c.get('/api/seller/earnings?period=month')).status, 200);
        assert.equal((await c.get('/api/seller/reports/summary')).status, 200);
    });
    test('Excel rapor indirme', async () => {
        const { c } = await seller();
        const r = await c.get('/api/seller/reports/export');
        assert.equal(r.status, 200);
        assert.match(r.headers['content-type'], /spreadsheetml/);
        assert.equal(r.buffer.slice(0, 2).toString(), 'PK');
    });
    test('onaysız satıcı panel API\'sini kullanamaz', async () => {
        const { c } = await seller({ isActive: false });
        assert.equal((await c.get('/api/seller/menu')).status, 403);
    });
});

describe('satıcı: kuponlar', () => {
    test('kendi dükkanına kupon oluşturur; alıcı yalnızca o dükkanda kullanır', async () => {
        const { s, c } = await seller();
        const code = 'S' + F.uid().toUpperCase();
        const r = await c.post('/api/seller/coupons', { code, discountType: 'fixed', discountValue: 15, minOrderAmount: 0, validDays: 7 });
        assert.ok(r.status === 200 || r.status === 201, r.text);
        const row = await F.one('SELECT applicable_seller_ids FROM coupons WHERE code = ?', [code]);
        assert.match(JSON.stringify(row.applicable_seller_ids), new RegExp(String(s.sellerId)));
        const { s: other } = await seller();
        const otherMeal = await F.createMeal(other.sellerId);
        const u = await F.createUser();
        const b = new Client(); await b.login(u.email);
        assert.equal((await b.post('/api/orders', { cart: F.cartOf([otherMeal]), deliveryType: 'pickup', paymentMethod: 'cash', couponCode: code })).status, 400);
    });
    test('yüzde > 100 ve negatif değer reddedilir', async () => {
        const { c } = await seller();
        assert.equal((await c.post('/api/seller/coupons', { code: 'X' + F.uid(), discountType: 'percentage', discountValue: 120 })).status, 400);
        assert.equal((await c.post('/api/seller/coupons', { code: 'Y' + F.uid(), discountType: 'fixed', discountValue: 0 })).status, 400);
    });
    test('başka satıcının kuponu silinemez', async () => {
        const { c } = await seller();
        const code = 'D' + F.uid().toUpperCase();
        await c.post('/api/seller/coupons', { code, discountType: 'fixed', discountValue: 5, validDays: 3 });
        const id = (await F.one('SELECT id FROM coupons WHERE code = ?', [code])).id;
        const { c: other } = await seller();
        assert.notEqual((await other.delete(`/api/seller/coupons/${id}`)).status, 200);
        assert.equal((await c.delete(`/api/seller/coupons/${id}`)).status, 200);
    });
});

describe('satıcı: kendi kuryeleri', () => {
    test('özellik kapalıyken davet edilemez; açılınca davet beklemeye düşer', async () => {
        const { s, c } = await seller();
        const { k } = await courier();
        assert.equal((await c.post('/api/seller/own-couriers', { email: k.email })).status, 400);
        await F.q('UPDATE sellers SET has_own_couriers = 1 WHERE id = ?', [s.sellerId]);
        const r = await c.post('/api/seller/own-couriers', { email: k.email });
        assert.equal(r.status, 200, r.text);
        const row = await F.one('SELECT invite_status, invited_by_seller_id FROM couriers WHERE user_id = ?', [k.id]);
        assert.equal(row.invite_status, 'pending');
        assert.equal(row.invited_by_seller_id, s.sellerId);
        assert.equal((await c.get('/api/seller/own-couriers')).status, 200);
    });
    test('kurye olmayan e-posta davet edilemez', async () => {
        const { s, c } = await seller();
        await F.q('UPDATE sellers SET has_own_couriers = 1 WHERE id = ?', [s.sellerId]);
        const buyer = await F.createUser();
        assert.equal((await c.post('/api/seller/own-couriers', { email: buyer.email })).status, 404);
    });
});

describe('görsel yükleme (logo/banner/yemek)', () => {
    test('geçerli PNG yüklenir; uzantı içerikle uyuşmazsa/HTML ise reddedilir', async () => {
        const { s, c } = await seller();
        const ok = await c.request('POST', '/api/upload/seller/logo', { raw: multipart([{ name: 'logo', filename: 'logo.png', type: 'image/png', content: PNG }]) });
        assert.equal(ok.status, 200, ok.text);
        assert.match(ok.body.url, new RegExp(`^/uploads/sellers/${s.sellerId}/logo_\\d+_[a-f0-9]{32}\\.png$`));
        assert.ok(fs.existsSync(path.resolve(__dirname, '..', '..', 'public', ok.body.url.slice(1))));
        const html = await c.request('POST', '/api/upload/seller/banner', { raw: multipart([{ name: 'banner', filename: 'x.png', type: 'image/png', content: '<script>alert(1)</script>' }]) });
        assert.equal(html.status, 400);
        const svg = await c.request('POST', '/api/upload/meal/image', { raw: multipart([{ name: 'image', filename: 'x.svg', type: 'image/svg+xml', content: '<svg/>' }]) });
        assert.equal(svg.status, 400);
        try { fs.unlinkSync(path.resolve(__dirname, '..', '..', 'public', ok.body.url.slice(1))); } catch (_) {}
    });
    test('alıcı ve anonim yükleyemez', async () => {
        const u = await F.createUser();
        const b = new Client(); await b.login(u.email);
        const body = { raw: multipart([{ name: 'logo', filename: 'l.png', type: 'image/png', content: PNG }]) };
        assert.equal((await b.request('POST', '/api/upload/seller/logo', body)).status, 403);
        assert.equal((await new Client('partner').request('POST', '/api/upload/seller/logo', body)).status, 401);
    });
});

describe('kurye paneli', () => {
    test('profil getir/güncelle ve çevrimiçi durumu', async () => {
        const { k, c } = await courier();
        assert.equal((await c.get('/api/courier/profile')).status, 200);
        const r = await c.put('/api/courier/profile', { fullname: 'Hızlı Kurye', phone: '05550000000', status: 'online', vehicleType: 'motorcycle' });
        assert.equal(r.status, 200, r.text);
        const row = await F.one('SELECT fullname, courier_status FROM users WHERE id = ?', [k.id]);
        assert.equal(row.fullname, 'Hızlı Kurye');
        assert.equal(row.courier_status, 'online');
    });
    test('konum güncelleme: geçersiz koordinat reddedilir', async () => {
        const { c } = await courier();
        assert.equal((await c.put('/api/courier/location', { latitude: 41.0, longitude: 29.0 })).status, 200);
        assert.equal((await c.put('/api/courier/location', { latitude: 999, longitude: 29.0 })).status, 400);
        assert.equal((await c.put('/api/courier/location', { latitude: 'abc', longitude: 29.0 })).status, 400);
    });
    test('raporlar ve Excel', async () => {
        const { c } = await courier();
        assert.equal((await c.get('/api/courier/reports/shops')).status, 200);
        const x = await c.get('/api/courier/reports/export');
        assert.equal(x.status, 200);
        assert.equal(x.buffer.slice(0, 2).toString(), 'PK');
    });
    test('başkasının görevini görüntüleyemez', async () => {
        const s = await F.createSeller();
        const meal = await F.createMeal(s.sellerId);
        const u = await F.createUser();
        const addr = await F.createAddress(u.id);
        const b = new Client(); await b.login(u.email);
        const id = (await b.post('/api/orders', { cart: F.cartOf([meal]), deliveryType: 'delivery', address: addr.id, paymentMethod: 'cash' })).body.orderId;
        await F.q(`UPDATE orders SET status = 'ready', is_pool_requested = 1 WHERE id = ?`, [id]);
        const { c: k1 } = await courier();
        const { c: k2 } = await courier();
        assert.equal((await k1.post(`/api/courier/tasks/${id}/accept`, {})).status, 200);
        const task = await F.one('SELECT id FROM courier_tasks WHERE order_id = ?', [id]);
        assert.notEqual((await k2.get(`/api/courier/tasks/${task.id}`)).status, 200);
        assert.notEqual((await k2.patch(`/api/courier/tasks/${id}/location`, { latitude: 41, longitude: 29 })).status, 200);
    });
});
