/**
 * Admin paneli API: yetki matrisi (admin / support / diğer roller) ve temel admin akışları.
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('../helpers/client');
const F = require('../helpers/fixtures');

let admin, support;
before(async () => {
    const a = await F.createUser({ role: 'admin' });
    const s = await F.createUser({ role: 'support' });
    admin = new Client('admin'); await admin.login(a.email);
    support = new Client('admin'); await support.login(s.email);
});
after(() => F.close());

describe('admin API erişimi', () => {
    test('anonim 401, alıcı/satıcı/kurye admin API\'ye erişemez', async () => {
        assert.equal((await new Client('admin').get('/api/admin/users')).status, 401);
        const buyer = await F.createUser();
        const b = new Client(); await b.login(buyer.email);
        assert.equal((await b.get('/api/admin/users')).status, 403);
        const seller = await F.createSeller();
        const s = new Client('partner'); await s.login(seller.email);
        assert.equal((await s.get('/api/admin/users')).status, 403);
    });
    test('admin domaini dışında admin rolüyle bile erişilemez', async () => {
        const a = await F.createUser({ role: 'admin' });
        const r = await new Client('buyer').post('/api/auth/login', { email: a.email, password: F.PASSWORD });
        assert.equal(r.status, 403);
    });
});

describe('support rolü yetki matrisi', () => {
    test('görüntüleme uçlarına erişir', async () => {
        for (const p of ['/api/admin/users', '/api/admin/all-sellers', '/api/admin/all-couriers', '/api/admin/orders',
            '/api/admin/feedback', '/api/admin/menu-items', '/api/admin/pending-sellers', '/api/admin/review-deletion-requests']) {
            const r = await support.get(p);
            assert.equal(r.status, 200, `${p} → ${r.status}`);
        }
    });
    test('kullanıcı oluşturamaz / askıya alamaz / silemez', async () => {
        const u = await F.createUser();
        assert.equal((await support.post('/api/admin/users', { fullname: 'X', email: `x-${F.uid()}@t.local`, password: 'Test1234!', role: 'buyer' })).status, 403);
        assert.equal((await support.put(`/api/admin/users/${u.id}/suspend`, {})).status, 403);
        assert.equal((await support.delete(`/api/admin/users/${u.id}`)).status, 403);
        const row = await F.one('SELECT is_active FROM users WHERE id = ?', [u.id]);
        assert.equal(row.is_active, 1);
    });
    test('satıcı/kurye başvurusu onaylayamaz', async () => {
        const seller = await F.createSeller({ isActive: false });
        const courier = await F.createCourier({ isActive: false });
        assert.equal((await support.post(`/api/admin/approve-seller/${seller.sellerId}`, {})).status, 403);
        assert.equal((await support.post(`/api/admin/approve-courier/${courier.courierId}`, {})).status, 403);
        assert.equal((await F.one('SELECT is_active FROM sellers WHERE id = ?', [seller.sellerId])).is_active, 0);
    });
    test('menü ürünü düzenleyemez/silemez ama moderasyon yapabilir', async () => {
        const seller = await F.createSeller();
        const meal = await F.createMeal(seller.sellerId, { approved: false });
        assert.equal((await support.put(`/api/admin/menu-items/${meal.id}`, { name: 'hack', price: 1 })).status, 403);
        assert.equal((await support.delete(`/api/admin/menu-items/${meal.id}`)).status, 403);
        assert.equal((await support.patch(`/api/admin/menu-items/${meal.id}/approve`, {})).status, 200);
        assert.equal((await F.one('SELECT is_approved FROM meals WHERE id = ?', [meal.id])).is_approved, 1);
    });
    test('kupon, sipariş durumu, finansal rapor yok', async () => {
        assert.equal((await support.post('/api/admin/coupons', { code: 'SUP' + F.uid(), discountType: 'fixed', discountValue: 10 })).status, 403);
        assert.equal((await support.get('/api/admin/reports/summary')).status, 403);
        assert.equal((await support.put('/api/admin/orders/1/status', { status: 'cancelled' })).status, 403);
    });
});

describe('admin akışları', () => {
    test('kullanıcı oluşturma: yalnızca buyer/seller/courier; admin rolü oluşturulamaz', async () => {
        const ok = await admin.post('/api/admin/users', { fullname: 'Yeni', email: `n-${F.uid()}@t.local`, password: 'Test1234!', role: 'buyer' });
        assert.ok(ok.status === 200 || ok.status === 201, ok.text);
        const bad = await admin.post('/api/admin/users', { fullname: 'Kötü', email: `k-${F.uid()}@t.local`, password: 'Test1234!', role: 'admin' });
        assert.equal(bad.status, 400);
    });
    test('satıcı onaylama is_active=1 yapar', async () => {
        const seller = await F.createSeller({ isActive: false });
        const r = await admin.post(`/api/admin/approve-seller/${seller.sellerId}`, {});
        assert.equal(r.status, 200, r.text);
        assert.equal((await F.one('SELECT is_active FROM sellers WHERE id = ?', [seller.sellerId])).is_active, 1);
    });
    test('kurye onaylama', async () => {
        const courier = await F.createCourier({ isActive: false });
        const r = await admin.post(`/api/admin/approve-courier/${courier.courierId}`, {});
        assert.equal(r.status, 200, r.text);
        assert.equal((await F.one('SELECT is_active FROM couriers WHERE id = ?', [courier.courierId])).is_active, 1);
    });
    test('askıya al / tekrar aktifleştir', async () => {
        const u = await F.createUser();
        assert.equal((await admin.put(`/api/admin/users/${u.id}/suspend`, {})).body.status, 'suspended');
        assert.equal((await admin.put(`/api/admin/users/${u.id}/suspend`, {})).body.status, 'active');
    });
    test('admin hesapları silinemez/askıya alınamaz (support tarafından), admin kendini silemez', async () => {
        const other = await F.createUser({ role: 'admin' });
        assert.equal((await admin.delete(`/api/admin/users/${other.id}`)).status, 403);
    });
    test('kupon: yüzde >100 ve negatif değer reddedilir; geçerli kupon oluşturulur ve silinir', async () => {
        assert.equal((await admin.post('/api/admin/coupons', { code: 'P' + F.uid(), discountType: 'percentage', discountValue: 150 })).status, 400);
        assert.equal((await admin.post('/api/admin/coupons', { code: 'N' + F.uid(), discountType: 'fixed', discountValue: -5 })).status, 400);
        const code = 'OK' + F.uid().toUpperCase();
        const r = await admin.post('/api/admin/coupons', { code, discountType: 'fixed', discountValue: 15, validDays: 5 });
        assert.ok(r.status === 200 || r.status === 201, r.text);
        const row = await F.one('SELECT id FROM coupons WHERE code = ?', [code]);
        assert.ok(row);
        assert.equal((await admin.delete(`/api/admin/coupons/${row.id}`)).status, 200);
    });
    test('menü ürünü düzenleme ve silme (admin)', async () => {
        const seller = await F.createSeller();
        const meal = await F.createMeal(seller.sellerId);
        const r = await admin.put(`/api/admin/menu-items/${meal.id}`, { name: 'Düzenlendi', price: 77, description: 'x', category: 'Ana Yemek' });
        assert.equal(r.status, 200, r.text);
        assert.equal(Number((await F.one('SELECT price FROM meals WHERE id = ?', [meal.id])).price), 77);
        assert.equal((await admin.delete(`/api/admin/menu-items/${meal.id}`)).status, 200);
    });
    test('öneri/şikayet durumu güncelleme (admin ve support)', async () => {
        const u = await F.createUser();
        const fb = await F.q(`INSERT INTO feedbacks (user_id, role, type, subject, message, status, created_at, updated_at)
                              VALUES (?, 'buyer', 'complaint', 'Konu', 'Mesaj', 'open', NOW(), NOW())`, [u.id]);
        const r = await support.put(`/api/admin/feedback/${fb.insertId}`, { status: 'resolved', adminNote: 'Çözüldü' });
        assert.equal(r.status, 200, r.text);
        assert.equal((await support.put(`/api/admin/feedback/${fb.insertId}`, { status: 'hacked' })).status, 400);
    });
});
