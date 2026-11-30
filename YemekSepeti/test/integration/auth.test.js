/**
 * Kimlik doğrulama: kayıt, e-posta doğrulama, giriş/çıkış, oturum, şifre sıfırlama.
 */
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('../helpers/client');
const F = require('../helpers/fixtures');

after(() => F.close());

async function registrationCode(email) {
    const row = await F.one(`SELECT code FROM email_verification_codes WHERE email = ? AND type = 'registration' ORDER BY id DESC LIMIT 1`, [email.toLowerCase()]);
    return row && row.code;
}

describe('kayıt + e-posta doğrulama', () => {
    test('alıcı kaydı uçtan uca', async () => {
        const email = `Yeni.Kisi.${F.uid()}@Gmail.com`;
        const c = new Client();
        const r1 = await c.post('/api/auth/register', { email });
        assert.equal(r1.status, 200);
        assert.equal(r1.body.requiresVerification, true);
        const code = await registrationCode(email);
        assert.match(code, /^\d{6}$/);
        const r2 = await c.post('/api/auth/verify-email', { email, code, fullname: 'Yeni Kişi', password: 'Guclu123!', role: 'buyer' });
        assert.equal(r2.status, 201, r2.text);
        assert.equal(r2.body.user.email, email.toLowerCase());
        assert.equal(r2.body.token, undefined, 'JWT dönmemeli');
        assert.equal((await c.get('/api/auth/me')).body.user.role, 'buyer');
    });

    test('kayıtlı e-posta için de aynı yanıt (enumeration yok)', async () => {
        const u = await F.createUser();
        const r = await new Client().post('/api/auth/register', { email: u.email });
        assert.equal(r.status, 200);
        assert.equal(await registrationCode(u.email), null);
    });

    test('yanlış/eksik kod, zayıf şifre, geçersiz e-posta', async () => {
        const email = `k-${F.uid()}@test.local`;
        await new Client().post('/api/auth/register', { email });
        const code = await registrationCode(email);
        const c = new Client();
        assert.equal((await c.post('/api/auth/verify-email', { email, code: '000000', fullname: 'A B', password: 'Guclu123!' })).status, 400);
        assert.equal((await c.post('/api/auth/verify-email', { email, code, fullname: 'A B', password: 'zayif' })).status, 400);
        assert.equal((await c.post('/api/auth/verify-email', { email, code: 'abc', fullname: 'A B', password: 'Guclu123!' })).status, 400);
        assert.equal((await c.post('/api/auth/register', { email: 'gecersiz' })).status, 400);
    });

    test('kod tek kullanımlık', async () => {
        const email = `t-${F.uid()}@test.local`;
        await new Client().post('/api/auth/register', { email });
        const code = await registrationCode(email);
        // zayıf şifreyle ilk deneme kodu harcamamalı mı? Kod doğrulandıktan sonra şifre kontrolü yapılır:
        const ok = await new Client().post('/api/auth/verify-email', { email, code, fullname: 'Tek Kullanım', password: 'Guclu123!' });
        assert.equal(ok.status, 201);
        const again = await new Client().post('/api/auth/verify-email', { email, code, fullname: 'Tek Kullanım', password: 'Guclu123!' });
        assert.equal(again.status, 400);
    });

    test('alıcı domaininde satıcı/admin rolü ile kayıt olunamaz', async () => {
        for (const role of ['seller', 'admin', 'super_admin']) {
            const email = `r-${F.uid()}@test.local`;
            await new Client().post('/api/auth/register', { email });
            const code = await registrationCode(email);
            const r = await new Client().post('/api/auth/verify-email', { email, code, fullname: 'Rol Deneme', password: 'Guclu123!', role });
            assert.equal(r.status, 403, role);
        }
    });

    test('partner domaininde satıcı kaydı belgelere yönlendirir', async () => {
        const email = `s-${F.uid()}@test.local`;
        const c = new Client('partner');
        await c.post('/api/auth/register', { email });
        const code = await registrationCode(email);
        const r = await c.post('/api/auth/verify-email', { email, code, fullname: 'Satıcı Aday', password: 'Guclu123!', role: 'seller' });
        assert.equal(r.status, 201, r.text);
        assert.equal(r.body.needsDocuments, true);
        assert.equal(r.body.redirectUrl, '/register/documents');
    });

    test('admin domaininde kayıt kapalı', async () => {
        assert.equal((await new Client('admin').post('/api/auth/register', { email: `a-${F.uid()}@t.local` })).status, 401);
    });
});

describe('giriş / çıkış / oturum', () => {
    test('doğru şifre ile giriş; yanlış şifre ve olmayan kullanıcı aynı mesaj', async () => {
        const u = await F.createUser();
        const ok = await new Client().post('/api/auth/login', { email: u.email, password: F.PASSWORD });
        assert.equal(ok.status, 200);
        assert.ok(ok.body.csrfToken);
        const bad = await new Client().post('/api/auth/login', { email: u.email, password: 'Yanlis123!' });
        const none = await new Client().post('/api/auth/login', { email: `yok-${F.uid()}@t.local`, password: 'Yanlis123!' });
        assert.equal(bad.status, 401);
        assert.equal(none.status, 401);
        assert.equal(bad.body.message, none.body.message);
    });

    test('e-posta büyük/küçük harf duyarsız giriş', async () => {
        const u = await F.createUser();
        const r = await new Client().post('/api/auth/login', { email: u.email.toUpperCase(), password: F.PASSWORD });
        assert.equal(r.status, 200);
    });

    test('geçersiz giriş gövdesi 400', async () => {
        const c = new Client();
        assert.equal((await c.post('/api/auth/login', { email: ['x'], password: 'a' })).status, 400);
        assert.equal((await c.post('/api/auth/login', { email: 'a@b.c' })).status, 400);
    });

    test('/me, session-info, extend-session, logout', async () => {
        const u = await F.createUser();
        const c = new Client(); await c.login(u.email);
        const me = await c.get('/api/auth/me');
        assert.equal(me.body.user.id, u.id);
        const info = await c.get('/api/auth/session-info');
        assert.ok(info.body.expiresAt);
        assert.equal((await c.post('/api/auth/extend-session', {})).status, 200);
        assert.equal((await c.post('/api/auth/logout', {})).status, 200);
        assert.equal((await c.get('/api/auth/me')).status, 401);
    });

    test('satıcı /me onay bilgisi döner; kurye courierId (couriers.id) döner', async () => {
        const seller = await F.createSeller({ isActive: false });
        const s = new Client('partner'); await s.login(seller.email);
        const me = await s.get('/api/auth/me');
        assert.equal(me.body.user.sellerId, seller.sellerId);
        assert.equal(me.body.user.sellerApproved, false);
        const courier = await F.createCourier();
        const k = new Client('partner'); await k.login(courier.email);
        assert.equal((await k.get('/api/auth/me')).body.user.courierId, courier.courierId);
    });
});

describe('şifre sıfırlama', () => {
    test('uçtan uca: token tek kullanımlık, eski oturumlar düşer', async () => {
        const u = await F.createUser();
        const old = new Client(); await old.login(u.email);
        const c = new Client();
        assert.equal((await c.post('/api/auth/forgot-password', { email: u.email })).status, 200);
        const tok = await F.one(`SELECT code FROM email_verification_codes WHERE email = ? AND type = 'password_reset'`, [u.email]);
        assert.match(tok.code, /^[a-f0-9]{64}$/);
        const v = await c.post('/api/auth/reset-password/validate', { token: tok.code, email: u.email });
        assert.equal(v.body.valid, true);
        const r = await c.post('/api/auth/reset-password', { token: tok.code, email: u.email, password: 'YeniSifre9!' });
        assert.equal(r.status, 200, r.text);
        assert.equal((await old.get('/api/auth/me')).status, 401, 'eski oturum düşmeli');
        await new Client().login(u.email, 'YeniSifre9!');
        const reuse = await c.post('/api/auth/reset-password', { token: tok.code, email: u.email, password: 'BaskaSifre9!' });
        assert.equal(reuse.status, 400);
    });

    test('olmayan e-posta için aynı yanıt; geçersiz token reddedilir; zayıf şifre reddedilir', async () => {
        const r = await new Client().post('/api/auth/forgot-password', { email: `yok-${F.uid()}@t.local` });
        assert.equal(r.status, 200);
        const v = await new Client().post('/api/auth/reset-password/validate', { token: 'x'.repeat(64), email: 'a@b.c' });
        assert.equal(v.body.valid, false);
        const u = await F.createUser();
        await new Client().post('/api/auth/forgot-password', { email: u.email });
        const tok = await F.one(`SELECT code FROM email_verification_codes WHERE email = ? AND type = 'password_reset'`, [u.email]);
        const weak = await new Client().post('/api/auth/reset-password', { token: tok.code, email: u.email, password: 'kisa' });
        assert.equal(weak.status, 400);
    });

    test('süresi dolmuş token reddedilir', async () => {
        const u = await F.createUser();
        await new Client().post('/api/auth/forgot-password', { email: u.email });
        await F.q(`UPDATE email_verification_codes SET expires_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE email = ?`, [u.email]);
        const tok = await F.one(`SELECT code FROM email_verification_codes WHERE email = ? AND type = 'password_reset'`, [u.email]);
        const r = await new Client().post('/api/auth/reset-password', { token: tok.code, email: u.email, password: 'YeniSifre9!' });
        assert.equal(r.status, 400);
    });
});

describe('sayfa erişimi', () => {
    test('herkese açık sayfalar 200', async () => {
        const c = new Client();
        for (const p of ['/', '/login', '/register', '/about', '/contact', '/terms', '/forgot-password', '/reset-password']) {
            assert.equal((await c.get(p)).status, 200, p);
        }
    });
    test('korumalı sayfalar login\'e yönlenir', async () => {
        const r = await new Client().get('/buyer/orders');
        assert.equal(r.status, 302);
        assert.match(r.headers.location, /^\/login\?redirect=/);
    });
    test('alıcı sayfaları alıcıya açık', async () => {
        const u = await F.createUser();
        const c = new Client(); await c.login(u.email);
        for (const p of ['/buyer/cart', '/buyer/checkout', '/buyer/orders', '/buyer/profile', '/buyer/addresses',
            '/buyer/security', '/buyer/wallet', '/buyer/favorites', '/buyer/feedback']) {
            assert.equal((await c.get(p)).status, 200, p);
        }
    });
    test('satıcı ve kurye panelleri', async () => {
        const seller = await F.createSeller();
        const s = new Client('partner'); await s.login(seller.email);
        for (const p of ['dashboard', 'orders', 'menu', 'earnings', 'profile', 'coupons', 'uzak-mesafe', 'own-couriers', 'reviews', 'feedback']) {
            assert.equal((await s.get(`/seller/${seller.sellerId}/${p}`)).status, 200, p);
        }
        assert.equal((await s.get(`/seller/${seller.sellerId + 999}/dashboard`)).status, 302, 'başka satıcının ID\'si');
        const courier = await F.createCourier();
        const k = new Client('partner'); await k.login(courier.email);
        for (const p of ['dashboard', 'available', 'history', 'profile', 'reports', 'feedback']) {
            assert.equal((await k.get(`/courier/${courier.courierId}/${p}`)).status, 200, p);
        }
    });
    test('onaysız satıcı/kurye bekleme sayfasına yönlenir', async () => {
        const seller = await F.createSeller({ isActive: false });
        const s = new Client('partner'); await s.login(seller.email);
        assert.match((await s.get('/seller/dashboard')).headers.location, /pending-approval/);
        const courier = await F.createCourier({ isActive: false });
        const k = new Client('partner'); await k.login(courier.email);
        assert.match((await k.get(`/courier/${courier.courierId}/dashboard`)).headers.location, /pending-approval/);
    });
    test('admin sayfaları', async () => {
        const a = await F.createUser({ role: 'admin' });
        const c = new Client('admin'); await c.login(a.email);
        for (const p of ['users', 'orders', 'feedback', 'coupons', 'sellers', 'all-sellers', 'couriers', 'all-couriers',
            'menu-control', 'uzak-mesafe-menu-control', 'reports', 'review-requests', 'settings']) {
            assert.equal((await c.get(`/admin/${p}`)).status, 200, p);
        }
    });
});
