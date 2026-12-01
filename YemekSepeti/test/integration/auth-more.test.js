/**
 * Google ile giriş/kayıt, base64 belge gönderme, sıfırlama token'ı tip güvenliği.
 */
const { test, describe, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Client } = require('../helpers/client');
const { external } = require('../helpers/externalMock');
const F = require('../helpers/fixtures');

after(() => F.close());
beforeEach(() => external.reset());
const DOCS = path.resolve(__dirname, '..', '..', 'public', 'uploads', 'merchants');
const listDocs = () => (fs.existsSync(DOCS) ? fs.readdirSync(DOCS).sort() : []);

describe('şifre sıfırlama token tipi', () => {
    // MySQL "code = 7" karşılaştırmasında metni sayıya çevirir: '7abc...' = 7 DOĞRU olur.
    async function withToken(code) {
        const u = await F.createUser();
        await new Client().post('/api/auth/forgot-password', { email: u.email });
        await F.q(`UPDATE email_verification_codes SET code = ? WHERE email = ? AND type = 'password_reset'`, [code, u.email]);
        return u;
    }
    for (const [name, token] of [['sayı', 7], ['true', true], ['dizi', [7]], ['nesne', { a: 1 }]]) {
        test(`${name} token ile hesap ele geçirilemez`, async () => {
            const u = await withToken((token === true ? '1' : '7') + 'a'.repeat(63));
            const r = await new Client().post('/api/auth/reset-password', { token, email: u.email, password: 'Saldirgan9!' });
            assert.equal(r.status, 400, r.text);
            const v = await new Client().post('/api/auth/reset-password/validate', { token, email: u.email });
            assert.equal(v.body.valid, false);
            await new Client().login(u.email);
        });
    }
    test('aynı token iki eşzamanlı istekte yalnızca bir kez kullanılır', async () => {
        const u = await F.createUser();
        await new Client().post('/api/auth/forgot-password', { email: u.email });
        const { code } = await F.one(`SELECT code FROM email_verification_codes WHERE email = ? AND type = 'password_reset'`, [u.email]);
        const rs = await Promise.all(['Birinci9!', 'Ikincis9!'].map((password) => new Client().post('/api/auth/reset-password', { token: code, email: u.email, password })));
        assert.deepEqual(rs.map((r) => r.status).sort(), [200, 400]);
    });
});

describe('Google OAuth', () => {
    async function start(intent = 'login', domain = 'buyer') {
        const c = new Client(domain);
        const r = await c.get(`/api/auth/google/${intent}`);
        assert.equal(r.status, 302, r.text);
        const u = new URL(r.headers.location, 'http://x');
        return { c, url: u, state: u.searchParams.get('state') };
    }
    const callback = (c, state, code = 'abc') => c.get(`/api/auth/google/callback?code=${code}&state=${encodeURIComponent(state)}`);
    const profile = (email, extra = {}) => external.set('userinfo', { email, email_verified: true, name: 'Google Kişi', ...extra });

    test('yönlendirme Google\'a gider, state taşır; admin domaininde kapalı', async () => {
        const { url, state } = await start();
        assert.equal(url.origin, 'https://accounts.google.com');
        assert.ok(state);
        const adm = await new Client('admin').get('/api/auth/google/login');
        assert.notEqual(adm.status, 200);
        assert.doesNotMatch(String(adm.headers.location), /accounts\.google/);
    });
    test('kayıtlı alıcı giriş yapar', async () => {
        const u = await F.createUser();
        await profile(u.email.toUpperCase());
        const { c, state } = await start();
        const before = { ...c.cookies };
        const r = await callback(c, state);
        assert.equal(r.status, 302);
        assert.doesNotMatch(r.headers.location, /googleError/);
        assert.equal((await c.get('/api/auth/me')).body.user.id, u.id);
        assert.notDeepEqual(c.cookies, before, 'oturum kimliği yenilenmeli');
    });
    test('kayıt niyetiyle yeni alıcı oluşturulur', async () => {
        const email = `g-${F.uid()}@gmail.com`;
        await profile(email);
        const { c, state } = await start('register');
        await callback(c, state);
        const row = await F.one('SELECT role, email_verified FROM users WHERE email = ?', [email]);
        assert.deepEqual({ ...row }, { role: 'buyer', email_verified: 1 });
    });
    test('doğrulanmamış Google e-postası hesaba giremez ve hesap açamaz', async () => {
        const u = await F.createUser();
        for (const v of [false, 'false', undefined]) {
            await profile(u.email, { email_verified: v });
            const { c, state } = await start();
            assert.match((await callback(c, state)).headers.location, /googleError=email_not_verified/);
            assert.equal((await c.get('/api/auth/me')).status, 401);
        }
        const email = `g-${F.uid()}@gmail.com`;
        await profile(email, { email_verified: false });
        const { c, state } = await start('register');
        await callback(c, state);
        assert.equal(await F.one('SELECT id FROM users WHERE email = ?', [email]), null);
    });
    test('state yok / yanlış / başka oturumun state\'i reddedilir (CSRF)', async () => {
        const u = await F.createUser();
        await profile(u.email);
        const a = await start();
        const b = await start();
        for (const st of ['', 'bozuk', b.state]) {
            const fresh = await start();
            assert.match((await callback(fresh.c, st)).headers.location, /googleError=invalid_state/);
        }
        assert.match((await callback(new Client(), a.state)).headers.location, /googleError=invalid_state/);
    });
    test('state tek kullanımlık', async () => {
        const u = await F.createUser();
        await profile(u.email);
        const { c, state } = await start();
        await callback(c, state);
        assert.match((await callback(c, state)).headers.location, /googleError=invalid_state/);
        // başarısız denemede de state tüketilir
        await profile(u.email, { email_verified: false });
        const x = await start();
        assert.match((await callback(x.c, x.state)).headers.location, /email_not_verified/);
        assert.match((await callback(x.c, x.state)).headers.location, /googleError=invalid_state/);
    });
    test('state içindeki portal/intent değiştirilerek kısıt aşılamaz', async () => {
        const seller = await F.createSeller();
        await profile(seller.email);
        const { c, state } = await start('login', 'buyer');
        const p = JSON.parse(Buffer.from(state, 'base64').toString());
        const forged = Buffer.from(JSON.stringify({ ...p, portal: 'partner' })).toString('base64');
        await callback(c, forged);
        assert.equal((await c.get('/api/auth/me')).status, 401, 'alıcı domaininde satıcı oturumu açıldı');
    });
    test('personel, satıcı ve pasif hesap alıcı domaininden giremez', async () => {
        const admin = await F.createUser({ role: 'admin' });
        const seller = await F.createSeller();
        const passive = await F.createUser({ isActive: false });
        for (const u of [admin, seller, passive]) {
            await profile(u.email);
            const { c, state } = await start();
            assert.match((await callback(c, state)).headers.location, /googleError=/);
            assert.equal((await c.get('/api/auth/me')).status, 401);
        }
    });
    test('partner domaininde satıcı girer, yeni kayıt e-postaya yönlenir', async () => {
        const seller = await F.createSeller();
        await profile(seller.email);
        const a = await start('login', 'partner');
        await callback(a.c, a.state);
        assert.equal((await a.c.get('/api/auth/me')).body.user.id, seller.id);
        await profile(`p-${F.uid()}@gmail.com`);
        const b = await start('register', 'partner');
        assert.match((await callback(b.c, b.state)).headers.location, /partner_use_email/);
    });
    test('token/profil hatası ve reddedilen izin oturum açmaz', async () => {
        await external.set('token', {}, 400);
        let x = await start();
        assert.match((await callback(x.c, x.state)).headers.location, /token_exchange_failed/);
        await external.set('token', { access_token: 't' });
        await external.set('userinfo', {}, 500);
        x = await start();
        assert.match((await callback(x.c, x.state)).headers.location, /profile_fetch_failed/);
        x = await start();
        assert.match((await x.c.get('/api/auth/google/callback?error=access_denied')).headers.location, /access_denied/);
    });
});

describe('belge gönderme (JSON/base64)', () => {
    const b64 = (buf, mime = 'image/png') => `data:${mime};base64,${Buffer.from(buf).toString('base64')}`;
    const PNG = Buffer.from('89504e470d0a1a0a00000000', 'hex');
    const docs = (names, content = b64(PNG)) => Object.fromEntries(names.map((n) => [n, content]));
    const SELLER = ['taxPlate', 'idCard', 'activityCert', 'businessLicense'];
    async function applicant(role) {
        const u = await F.createUser({ role });
        const c = new Client('partner'); await c.login(u.email);
        return { u, c, send: (body) => c.post('/api/auth/submit-documents-json', body) };
    }
    async function cleanup(before) {
        for (const f of listDocs()) if (!before.includes(f)) fs.unlinkSync(path.join(DOCS, f));
    }

    test('satıcı başvurusu: onaysız satıcı + işyeri adresi; tekrar gönderilemez', async () => {
        const before = listDocs();
        const { u, send } = await applicant('seller');
        const r = await send({ documents: docs(SELLER), address: { city: 'İstanbul', district: 'Kadıköy', neighborhood: 'Moda', full_address: 'Sokak 1' } });
        assert.equal(r.status, 201, r.text);
        const s = await F.one('SELECT is_active, id_card, location FROM sellers WHERE user_id = ?', [u.id]);
        assert.equal(s.is_active, 0);
        assert.match(s.id_card, /^\/uploads\/merchants\/idCard-\d+-[a-f0-9]{24}\.png$/);
        assert.equal((await F.one('SELECT city FROM addresses WHERE user_id = ?', [u.id])).city, 'İstanbul');
        assert.equal(listDocs().length - before.length, 4);
        assert.equal((await send({ documents: docs(SELLER) })).status, 400);
        await cleanup(before);
    });
    test('kurye başvurusu', async () => {
        const before = listDocs();
        const { u, send } = await applicant('courier');
        assert.equal((await send({ documents: docs(['idCard', 'driverLicense']) })).status, 201);
        assert.equal((await F.one('SELECT is_active FROM couriers WHERE user_id = ?', [u.id])).is_active, 0);
        await cleanup(before);
    });
    test('eksik/sahte belge reddedilir ve diskte dosya kalmaz', async () => {
        const before = listDocs();
        const { send } = await applicant('seller');
        assert.equal((await send({ documents: docs(SELLER.slice(0, 3)) })).status, 400);
        assert.equal((await send({ documents: { ...docs(SELLER), idCard: b64('<html><script>1</script>') } })).status, 400);
        assert.equal((await send({ documents: { ...docs(SELLER), idCard: 'http://x' } })).status, 400);
        assert.equal((await send({ documents: 'x' })).status, 400);
        assert.deepEqual(listDocs(), before);
    });
    test('bozuk adres tipi 400 döner ve diskte dosya kalmaz', async () => {
        const before = listDocs();
        const { send } = await applicant('seller');
        for (const address of [{ city: 5 }, { city: ['x'] }, { full_address: {} }]) {
            assert.equal((await send({ documents: docs(SELLER), address })).status, 400, JSON.stringify(address));
        }
        assert.deepEqual(listDocs(), before);
    });
    test('eşzamanlı çift gönderimde tek başvuru, fazladan dosya yok', async () => {
        const before = listDocs();
        const { u, send } = await applicant('courier');
        const body = { documents: docs(['idCard', 'driverLicense']) };
        const rs = await Promise.all([send(body), send(body)]);
        assert.deepEqual(rs.map((r) => r.status).sort(), [201, 400]);
        assert.equal((await F.q('SELECT id FROM couriers WHERE user_id = ?', [u.id])).length, 1);
        assert.equal(listDocs().length - before.length, 2);
        await cleanup(before);
    });
    test('alıcı ve anonim gönderemez', async () => {
        const b = new Client(); await b.login((await F.createUser()).email);
        assert.equal((await b.post('/api/auth/submit-documents-json', { documents: {} })).status, 403);
        assert.equal((await new Client('partner').post('/api/auth/submit-documents-json', { documents: {} })).status, 401);
    });
});
