/**
 * Güvenlik regresyon testleri — ilk denetimde bulunan açıkların geri gelmediğini doğrular.
 */
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Client, multipart } = require('../helpers/client');
const F = require('../helpers/fixtures');

const MERCH = path.resolve(__dirname, '..', '..', 'public', 'uploads', 'merchants');
after(() => F.close());

describe('kimlik belgeleri (/uploads/merchants)', () => {
    const png = 'idCard-regtest.png';
    const html = 'idCard-regtest.html';
    fs.mkdirSync(MERCH, { recursive: true });
    fs.writeFileSync(path.join(MERCH, png), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    fs.writeFileSync(path.join(MERCH, html), '%PDF<script>alert(1)</script>');
    after(() => { for (const f of [png, html]) { try { fs.unlinkSync(path.join(MERCH, f)); } catch (_) {} } });

    const variants = [
        `/uploads/merchants/${png}`, `/public/uploads/merchants/${png}`, `/uploads/%6Derchants/${png}`,
        `/Uploads/Merchants/${png}`, `/uploads/sellers/../merchants/${png}`, `/uploads%2fmerchants/${png}`,
        `/uploads/merchants%2f${png}`, `/./uploads/merchants/${png}`
    ];
    for (const v of variants) {
        test(`anonim erişim engelli: ${v}`, async () => {
            const r = await new Client().get(v);
            assert.ok([400, 401, 404].includes(r.status), `status ${r.status}`);
            assert.notEqual(r.buffer[0], 0x89, 'dosya içeriği sızmamalı');
        });
    }

    test('alıcı ve satıcı erişemez, admin erişir', async () => {
        const buyer = await F.createUser();
        const c = new Client(); await c.login(buyer.email);
        assert.equal((await c.get(`/uploads/merchants/${png}`)).status, 403);

        const admin = await F.createUser({ role: 'admin' });
        const a = new Client('admin'); await a.login(admin.email);
        const r = await a.get(`/uploads/merchants/${png}`);
        assert.equal(r.status, 200);
        assert.equal(r.headers['x-content-type-options'], 'nosniff');
        assert.match(r.headers['cache-control'], /no-store/);
    });

    test('admin dahi .html/.svg belgeyi açamaz', async () => {
        const admin = await F.createUser({ role: 'admin' });
        const a = new Client('admin'); await a.login(admin.email);
        assert.equal((await a.get(`/uploads/merchants/${html}`)).status, 404);
    });
});

describe('belge yükleme (submit-documents)', () => {
    const pdfHtml = '%PDF-1.4\n<html><script>alert(document.domain)</script></html>';

    test('anonim yükleme 401 ve diske yazmaz', async () => {
        const before = fs.readdirSync(MERCH).length;
        const r = await new Client('partner').request('POST', '/api/auth/submit-documents', {
            raw: multipart([{ name: 'idCard', filename: 'x.pdf', type: 'application/pdf', content: pdfHtml }])
        });
        assert.equal(r.status, 401);
        assert.equal(fs.readdirSync(MERCH).length, before);
    });

    test('alıcı rolü belge yükleyemez (403)', async () => {
        const u = await F.createUser();
        const c = new Client(); await c.login(u.email);
        const r = await c.request('POST', '/api/auth/submit-documents', {
            raw: multipart([{ name: 'idCard', filename: 'x.pdf', type: 'application/pdf', content: pdfHtml }])
        });
        assert.ok([403].includes(r.status), String(r.status));
    });

    test('polyglot dosyanın uzantısı içerikten belirlenir (.html/.svg değil)', async () => {
        const u = await F.createUser({ role: 'courier' });
        const c = new Client('partner'); await c.login(u.email);
        const r = await c.request('POST', '/api/auth/submit-documents', {
            raw: multipart([
                { name: 'idCard', filename: 'kimlik.html', type: 'application/pdf', content: pdfHtml },
                { name: 'driverLicense', filename: 'e.svg', type: 'image/png', content: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from('<svg onload=alert(1)>')]) }
            ])
        });
        assert.equal(r.status, 201, r.text);
        const row = await F.one('SELECT id_card, driver_license FROM couriers WHERE user_id = ?', [u.id]);
        assert.match(row.id_card, /\.pdf$/);
        assert.match(row.driver_license, /\.png$/);
        for (const p of [row.id_card, row.driver_license]) {
            try { fs.unlinkSync(path.join(MERCH, path.basename(p))); } catch (_) {}
        }
    });

    test('geçersiz içerik reddedilir ve diskte dosya bırakılmaz', async () => {
        const u = await F.createUser({ role: 'courier' });
        const c = new Client('partner'); await c.login(u.email);
        const before = fs.readdirSync(MERCH).length;
        const r = await c.request('POST', '/api/auth/submit-documents', {
            raw: multipart([
                { name: 'idCard', filename: 'a.pdf', type: 'application/pdf', content: '<html>sahte pdf</html>' },
                { name: 'driverLicense', filename: 'b.png', type: 'image/png', content: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }
            ])
        });
        assert.equal(r.status, 400);
        assert.equal(fs.readdirSync(MERCH).length, before);
    });
});

describe('ödeme yöntemi ve satıcı doğrulaması (POST /api/orders)', () => {
    test('ödeme yöntemi yok / credit_card / bilinmeyen → 400 ve sipariş oluşmaz', async () => {
        const seller = await F.createSeller();
        const meal = await F.createMeal(seller.sellerId);
        const buyer = await F.createUser();
        const c = new Client(); await c.login(buyer.email);
        for (const paymentMethod of [undefined, 'credit_card', 'free', '']) {
            const r = await c.post('/api/orders', { cart: F.cartOf([meal]), deliveryType: 'pickup', paymentMethod });
            assert.equal(r.status, 400, `paymentMethod=${paymentMethod}`);
        }
        const cnt = await F.one('SELECT COUNT(*) AS n FROM orders WHERE user_id = ?', [buyer.id]);
        assert.equal(Number(cnt.n), 0);
    });

    test('sahte sellerId: sipariş ürünün gerçek satıcısına yazılır', async () => {
        const real = await F.createSeller();
        const other = await F.createSeller();
        const meal = await F.createMeal(real.sellerId);
        const buyer = await F.createUser();
        const c = new Client(); await c.login(buyer.email);
        const r = await c.post('/api/orders', { cart: F.cartOf([meal, 1, other.sellerId]), deliveryType: 'pickup', paymentMethod: 'cash' });
        assert.equal(r.status, 200, r.text);
        const o = await F.one('SELECT seller_id FROM orders WHERE id = ?', [r.body.orderId]);
        assert.equal(o.seller_id, real.sellerId);
    });

    test('sahte sellerId ile kapalı/onaysız dükkân atlatılamaz', async () => {
        const open = await F.createSeller();
        const closed = await F.createSeller({ isOpen: false });
        const inactive = await F.createSeller({ isActive: false });
        const buyer = await F.createUser();
        const c = new Client(); await c.login(buyer.email);
        for (const s of [closed, inactive]) {
            const meal = await F.createMeal(s.sellerId);
            const r = await c.post('/api/orders', { cart: F.cartOf([meal, 1, open.sellerId]), deliveryType: 'pickup', paymentMethod: 'cash' });
            assert.equal(r.status, 400, r.text);
        }
    });
});

describe('oturum güvenliği', () => {
    test('askıya alınan kullanıcının oturumu anında düşer', async () => {
        const victim = await F.createUser();
        const v = new Client(); await v.login(victim.email);
        assert.equal((await v.get('/api/auth/me')).status, 200);
        const admin = await F.createUser({ role: 'admin' });
        const a = new Client('admin'); await a.login(admin.email);
        const r = await a.put(`/api/admin/users/${victim.id}/suspend`, {});
        assert.equal(r.body.status, 'suspended');
        assert.equal((await v.get('/api/auth/me')).status, 401);
    });

    test('pasif kullanıcı giriş yapamaz', async () => {
        const u = await F.createUser({ isActive: false });
        const r = await new Client().post('/api/auth/login', { email: u.email, password: F.PASSWORD });
        assert.equal(r.status, 403);
    });

    test('login session ID\'yi yeniler (fixation)', async () => {
        const u = await F.createUser();
        const c = new Client();
        await c.get('/api/csrf-token');
        const before = c.cookies['ys-sid'];
        await c.login(u.email);
        assert.ok(c.cookies['ys-sid'] && c.cookies['ys-sid'] !== before);
    });

    test('rol yanlış domainde giriş yapamaz', async () => {
        const seller = await F.createSeller();
        const r = await new Client('buyer').post('/api/auth/login', { email: seller.email, password: F.PASSWORD });
        assert.equal(r.status, 403);
        const admin = await F.createUser({ role: 'admin' });
        const r2 = await new Client('partner').post('/api/auth/login', { email: admin.email, password: F.PASSWORD });
        assert.equal(r2.status, 403);
    });

    test('farklı site Origin ile oturumlu POST reddedilir (CSRF)', async () => {
        const u = await F.createUser();
        const c = new Client(); await c.login(u.email);
        const r = await c.post('/api/buyer/addresses', { title: 'x' }, { headers: { Origin: 'https://evil.example' } });
        assert.equal(r.status, 403);
    });
});

describe('hata sayfaları bilgi sızdırmaz', () => {
    test('404 JSON ve X-Powered-By yok', async () => {
        const r = await new Client().get('/api/yok-boyle-bir-sey');
        assert.equal(r.status, 404);
        assert.equal(r.headers['x-powered-by'], undefined);
    });
    test('bozuk JSON 400, stack trace yok', async () => {
        const c = new Client();
        const r = await c.request('POST', '/api/auth/login', { raw: { buf: Buffer.from('{bozuk'), type: 'application/json' } });
        assert.equal(r.status, 400);
        assert.doesNotMatch(r.text, /at \w+ \(|node_modules/);
    });
});

describe('Express 5 uyumu: girdi temizliği', () => {
    test('query içindeki null byte temizlenir (req.query getter üzerine yazılabilir)', async () => {
        const seller = await F.createSeller();
        const admin = await F.createUser({ role: 'admin' });
        const c = new Client('admin'); await c.login(admin.email);
        // Temizlik çalışmazsa arama "\0" içerir ve hiçbir satıcıyla eşleşmez
        const e = seller.email;
        const search = encodeURIComponent(e.slice(0, 4)) + '%00' + encodeURIComponent(e.slice(4));
        const r = await c.get(`/api/admin/all-sellers?search=${search}`);
        assert.equal(r.status, 200);
        assert.ok(r.text.includes(e), 'null byte temizlenmiş arama satıcıyı bulmalı');
    });

    test('gövdesiz POST 500 vermez (req.body undefined değil)', async () => {
        // forgot-password gövdeyi try dışında açar: req.body undefined olsaydı 500 dönerdi
        const r = await new Client().request('POST', '/api/auth/forgot-password');
        assert.equal(r.status, 200, `status ${r.status}`);
    });
});
