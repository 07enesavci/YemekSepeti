/**
 * Admin: hesap ayarları, başvuru reddi, istatistik + Excel, grafik, yorum silme onayı, logo/banner.
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Client, multipart } = require('../helpers/client');
const F = require('../helpers/fixtures');

const PUBLIC = path.resolve(__dirname, '..', '..', 'public');
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
let admin, support;
before(async () => {
    admin = new Client('admin'); await admin.login((await F.createUser({ role: 'admin' })).email);
    support = new Client('admin'); await support.login((await F.createUser({ role: 'support' })).email);
});
after(() => F.close());

async function order(seller, { status = 'delivered', courierId = null, total = 100, daysAgo = 0 } = {}) {
    const u = await F.createUser();
    const a = await F.createAddress(u.id);
    const r = await F.q(
        `INSERT INTO orders (order_number, user_id, seller_id, courier_id, address_id, status, delivery_type, payment_method, subtotal, delivery_fee, discount_amount, total_amount, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'delivery', 'cash', ?, 10, 0, ?, DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY), NOW())`,
        ['T' + F.uid(), u.id, seller.sellerId, courierId, a.id, status, total - 10, total, daysAgo]
    );
    return { id: r.insertId, userId: u.id };
}

describe('admin ayarları', () => {
    async function freshAdmin(role = 'admin') {
        const u = await F.createUser({ role });
        const c = new Client('admin'); await c.login(u.email);
        return { u, c };
    }
    test('şifre değiştirme: yeni şifre çalışır, eski çalışmaz, tüm oturumlar düşer', async () => {
        const { u, c } = await freshAdmin();
        const other = new Client('admin'); await other.login(u.email);
        const r = await c.post('/api/admin/settings/change-password', { currentPassword: F.PASSWORD, newPassword: 'YeniSifre9!' });
        assert.equal(r.status, 200, r.text);
        assert.equal((await c.get('/api/admin/users')).status, 401);
        assert.equal((await other.get('/api/admin/users')).status, 401, 'diğer cihazdaki oturum da düşmeli');
        assert.equal((await new Client('admin').post('/api/auth/login', { email: u.email, password: F.PASSWORD })).status, 401);
        await new Client('admin').login(u.email, 'YeniSifre9!');
    });
    test('yanlış mevcut şifre, zayıf şifre, eksik/yanlış tipte alan', async () => {
        const { c } = await freshAdmin();
        const p = '/api/admin/settings/change-password';
        assert.equal((await c.post(p, { currentPassword: 'Yanlis123!', newPassword: 'YeniSifre9!' })).status, 401);
        assert.equal((await c.post(p, { currentPassword: F.PASSWORD, newPassword: 'zayif' })).status, 400);
        assert.equal((await c.post(p, { newPassword: 'YeniSifre9!' })).status, 400);
        assert.equal((await c.post(p, { currentPassword: { a: 1 }, newPassword: 'YeniSifre9!' })).status, 400);
    });
    test('profil güncelleme: e-posta benzersiz, geçerli ve metin olmalı', async () => {
        const { u, c } = await freshAdmin();
        const p = '/api/admin/settings/update-profile';
        const mail = `yeni-${F.uid()}@test.local`;
        assert.equal((await c.post(p, { fullname: ' Yeni Ad ', email: ` ${mail.toUpperCase()} ` })).status, 200);
        const row = await F.one('SELECT fullname, email FROM users WHERE id = ?', [u.id]);
        assert.deepEqual([row.fullname, row.email], ['Yeni Ad', mail]);
        const taken = await F.createUser();
        assert.equal((await c.post(p, { fullname: 'X Y', email: taken.email })).status, 400);
        assert.equal((await c.post(p, { fullname: 'X Y', email: 'gecersiz' })).status, 400);
        assert.equal((await c.post(p, { fullname: 'X Y', email: ['a@b.co'] })).status, 400);
        assert.equal((await c.post(p, { email: mail })).status, 400);
    });
    test('support da kendi şifresini değiştirebilir', async () => {
        const { c } = await freshAdmin('support');
        assert.equal((await c.post('/api/admin/settings/change-password', { currentPassword: F.PASSWORD, newPassword: 'YeniSifre9!' })).status, 200);
    });
});

describe('başvuru reddi', () => {
    test('kurye: bekleyen listede görünür; red hesabı siler', async () => {
        const k = await F.createCourier({ isActive: false });
        assert.ok((await admin.get('/api/admin/pending-couriers')).text.includes(k.email));
        assert.equal((await support.post(`/api/admin/reject-courier/${k.courierId}`, {})).status, 403);
        assert.equal((await admin.post(`/api/admin/reject-courier/${k.courierId}`, {})).status, 200);
        assert.equal(await F.one('SELECT id FROM couriers WHERE id = ?', [k.courierId]), null);
        assert.equal(await F.one('SELECT id FROM users WHERE id = ?', [k.id]), null);
        assert.equal((await admin.post(`/api/admin/reject-courier/${k.courierId}`, {})).status, 404);
    });
    test('satıcı: red hesabı ve yüklenen kimlik belgelerini siler', async () => {
        const s = await F.createSeller({ isActive: false });
        const rel = `/uploads/merchants/idCard-test-${F.uid()}.png`;
        fs.mkdirSync(path.join(PUBLIC, 'uploads/merchants'), { recursive: true });
        fs.writeFileSync(path.join(PUBLIC, rel), PNG);
        await F.q('UPDATE sellers SET id_card = ? WHERE id = ?', [rel, s.sellerId]);
        assert.equal((await support.post(`/api/admin/reject-seller/${s.sellerId}`, {})).status, 403);
        assert.equal((await admin.post(`/api/admin/reject-seller/${s.sellerId}`, {})).status, 200);
        assert.equal(await F.one('SELECT id FROM users WHERE id = ?', [s.id]), null);
        assert.equal(fs.existsSync(path.join(PUBLIC, rel)), false, 'reddedilen başvurunun kimlik belgesi diskte kalmamalı (KVKK)');
    });
    test('onaylanmış satıcı/kurye "red" ile silinemez, siparişleri korunur', async () => {
        const s = await F.createSeller();
        const o = await order(s);
        const k = await F.createCourier();
        assert.equal((await admin.post(`/api/admin/reject-seller/${s.sellerId}`, {})).status, 409);
        assert.equal((await admin.post(`/api/admin/reject-courier/${k.courierId}`, {})).status, 409);
        assert.ok(await F.one('SELECT id FROM orders WHERE id = ?', [o.id]));
        assert.ok(await F.one('SELECT id FROM users WHERE id = ?', [s.id]));
        assert.ok(await F.one('SELECT id FROM users WHERE id = ?', [k.id]));
    });
    test('sonradan pasife alınmış, siparişi olan satıcı/kurye silinmez', async () => {
        const s = await F.createSeller({ isActive: false });
        const k = await F.createCourier({ isActive: false });
        const o = await order(s, { courierId: k.id });
        assert.equal((await admin.post(`/api/admin/reject-seller/${s.sellerId}`, {})).status, 409);
        assert.equal((await admin.post(`/api/admin/reject-courier/${k.courierId}`, {})).status, 409);
        assert.ok(await F.one('SELECT id FROM orders WHERE id = ?', [o.id]));
    });
});

describe('istatistik ve Excel', () => {
    test('satıcı istatistiği: ödenmemiş siparişler aktif sayılmaz', async () => {
        const s = await F.createSeller();
        await order(s, { total: 100 });
        await order(s, { status: 'cancelled' });
        await order(s, { status: 'preparing' });
        await order(s, { status: 'awaiting_payment' });
        await order(s, { status: 'payment_failed' });
        const r = await admin.get(`/api/admin/seller-stats/${s.id}`);
        assert.equal(r.status, 200, r.text);
        assert.deepEqual(r.body.data.stats, { totalDelivered: 1, totalCancelled: 1, totalActive: 1, totalRevenue: 100 });
    });
    test('satıcı istatistiği tarih filtresi; bozuk tarih 400', async () => {
        const s = await F.createSeller();
        await order(s, { daysAgo: 20 });
        const day = new Date().toISOString().slice(0, 10);
        const r = await admin.get(`/api/admin/seller-stats/${s.id}?startDate=${day}&endDate=${day}`);
        assert.equal(r.body.data.stats.totalDelivered, 0);
        assert.equal((await admin.get(`/api/admin/seller-stats/${s.id}?startDate=abc&endDate=def`)).status, 400);
    });
    test('kurye istatistiği', async () => {
        const s = await F.createSeller();
        const k = await F.createCourier();
        await order(s, { courierId: k.id });
        await order(s, { courierId: k.id, status: 'cancelled' });
        const r = await admin.get(`/api/admin/courier-stats/${k.id}`);
        assert.equal(r.status, 200, r.text);
        assert.deepEqual(r.body.data.stats, { totalDelivered: 1, totalCancelled: 1, totalEstimatedEarnings: 10 });
        assert.equal(r.body.data.recentOrders.length, 2);
        assert.doesNotMatch(r.text, /\$2[aby]\$/, 'şifre özeti sızmamalı');
    });
    test('yanlış rol / geçersiz id', async () => {
        const u = await F.createUser();
        for (const p of ['seller-stats', 'courier-stats']) {
            assert.equal((await admin.get(`/api/admin/${p}/${u.id}`)).status, 404);
            assert.equal((await admin.get(`/api/admin/${p}/abc`)).status, 400);
            assert.equal((await admin.get(`/api/admin/${p}/${u.id}/export`)).status, 404);
        }
    });
    test('Excel: geçerli dosya, ters tarih aralığı reddedilir', async () => {
        const s = await F.createSeller();
        const k = await F.createCourier();
        await order(s, { courierId: k.id });
        for (const p of [`seller-stats/${s.id}`, `courier-stats/${k.id}`]) {
            const x = await admin.get(`/api/admin/${p}/export`);
            assert.equal(x.status, 200, p);
            assert.equal(x.buffer.slice(0, 2).toString(), 'PK');
            assert.equal((await admin.get(`/api/admin/${p}/export?startDate=2026-05-10&endDate=2026-05-01`)).status, 400);
        }
    });
    test('kurye listesi araç tipine göre filtrelenir', async () => {
        const k = await F.createCourier();
        await F.q(`UPDATE users SET vehicle_type = 'bicycle' WHERE id = ?`, [k.id]);
        const r = await admin.get('/api/admin/all-couriers?vehicleType=bicycle');
        assert.equal(r.status, 200, r.text);
        assert.ok(r.body.data.some((x) => x.id === k.id));
        assert.ok(!(await admin.get('/api/admin/all-couriers?vehicleType=car')).body.data.some((x) => x.id === k.id));
    });
});

describe('grafik', () => {
    test('7 gün; bugünkü sipariş ve ciro doğru güne yazılır', async () => {
        const before = (await admin.get('/api/admin/reports/chart')).body.chart;
        assert.equal(before.length, 7);
        const s = await F.createSeller();
        await order(s, { total: 250 });
        const after = (await admin.get('/api/admin/reports/chart')).body.chart;
        const sum = (c, k) => c.reduce((t, d) => t + d[k], 0);
        assert.equal(sum(after, 'orders') - sum(before, 'orders'), 1);
        assert.equal(Math.round(sum(after, 'revenue') - sum(before, 'revenue')), 250);
        assert.equal(after[6].orders - before[6].orders, 1, 'bugünün sütununa yazılmalı');
    });
    test('ödenmemiş sipariş grafiğe girmez; support erişemez', async () => {
        const before = (await admin.get('/api/admin/reports/chart')).body.chart[6].orders;
        await order(await F.createSeller(), { status: 'awaiting_payment' });
        assert.equal((await admin.get('/api/admin/reports/chart')).body.chart[6].orders, before);
        assert.equal((await support.get('/api/admin/reports/chart')).status, 403);
    });
});

describe('yorum silme onayı', () => {
    test('onay yorumu gizler ve puanı yeniden hesaplar; ikinci onay 404', async () => {
        const s = await F.createSeller();
        const add = async (rating, requested) => {
            const o = await order(s);
            return (await F.q(`INSERT INTO reviews (order_id, user_id, seller_id, rating, comment, is_visible, deletion_requested, created_at, updated_at) VALUES (?, ?, ?, ?, 'x', 1, ?, NOW(), NOW())`,
                [o.id, o.userId, s.sellerId, rating, requested])).insertId;
        };
        await add(5, 0);
        const bad = await add(1, 1);
        const normal = await add(5, 0);
        assert.equal((await admin.post(`/api/admin/reviews/${bad}/approve-deletion`, {})).status, 200);
        assert.equal((await F.one('SELECT is_visible FROM reviews WHERE id = ?', [bad])).is_visible, 0);
        assert.equal(Number((await F.one('SELECT rating FROM sellers WHERE id = ?', [s.sellerId])).rating), 5);
        assert.equal((await admin.post(`/api/admin/reviews/${bad}/approve-deletion`, {})).status, 404);
        assert.equal((await admin.post(`/api/admin/reviews/${normal}/approve-deletion`, {})).status, 404, 'talep yoksa silinemez');
    });
});

describe('logo / banner (admin)', () => {
    for (const kind of ['logo', 'banner']) {
        test(`${kind}: yükle, kaldır; dosya diskten de silinir`, async () => {
            const s = await F.createSeller();
            const up = await admin.request('POST', `/api/upload/admin/seller-${kind}/${s.sellerId}`, { raw: multipart([{ name: kind, filename: 'a.png', type: 'image/png', content: PNG }]) });
            assert.equal(up.status, 200, up.text);
            const file = path.join(PUBLIC, up.body.url);
            assert.ok(fs.existsSync(file));
            assert.equal((await support.delete(`/api/admin/seller/${s.sellerId}/remove-${kind}`)).status, 403);
            assert.equal((await admin.delete(`/api/admin/seller/${s.sellerId}/remove-${kind}`)).status, 200);
            assert.equal((await F.one(`SELECT ${kind}_url AS u FROM sellers WHERE id = ?`, [s.sellerId])).u, null);
            assert.equal(fs.existsSync(file), false, 'dosya diskte kaldı');
        });
        test(`${kind}: sahte resim, olmayan satıcı ve yetkisiz rol reddedilir`, async () => {
            const s = await F.createSeller();
            const body = (content) => ({ raw: multipart([{ name: kind, filename: 'a.png', type: 'image/png', content }]) });
            assert.equal((await admin.request('POST', `/api/upload/admin/seller-${kind}/${s.sellerId}`, body('<script>'))).status, 400);
            assert.equal((await admin.request('POST', `/api/upload/admin/seller-${kind}/99999999`, body(PNG))).status, 404);
            assert.equal((await support.request('POST', `/api/upload/admin/seller-${kind}/${s.sellerId}`, body(PNG))).status, 403);
        });
        test(`${kind}: kayıtlı yol uploads dışını gösteriyorsa dosya SİLİNMEZ`, async () => {
            const s = await F.createSeller();
            const victim = path.resolve(PUBLIC, '..', 'logs', `kurban-${F.uid()}.txt`);
            fs.writeFileSync(victim, 'x');
            await F.q(`UPDATE sellers SET ${kind}_url = ? WHERE id = ?`, [`/../logs/${path.basename(victim)}`, s.sellerId]);
            await admin.delete(`/api/admin/seller/${s.sellerId}/remove-${kind}`);
            assert.ok(fs.existsSync(victim), 'uploads dışındaki dosya silindi!');
            fs.unlinkSync(victim);
        });
    }
});
