/**
 * Sayfa erişim matrisi — her rol × her sayfa × her domain.
 *
 * Her sayfa için: beklenen durum kodu, (200 ise) doğru şablonun render edildiği (<title>) ve
 * (302 ise) doğru hedefe yönlendirildiği doğrulanır. Rol dışı erişim hiçbir zaman ham JSON
 * döndürmemeli; kullanıcı kendi paneline yönlenmeli.
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('../helpers/client');
const F = require('../helpers/fixtures');

after(() => F.close());

const titleOf = (html) => {
    const m = /<title>([^<|]*?)\s*\|/.exec(html || '');
    return m ? m[1].trim().replace(/&amp;/g, '&') : null;
};

async function page(c, path) {
    const r = await c.get(path);
    return { status: r.status, location: r.headers.location || '', title: titleOf(r.text), text: r.text, type: r.headers['content-type'] || '' };
}

async function expectPage(c, path, title) {
    const r = await page(c, path);
    assert.equal(r.status, 200, `${path} → ${r.status} ${r.location}`);
    assert.match(r.type, /text\/html/, `${path} HTML olmalı`);
    if (title) assert.equal(r.title, title, `${path} yanlış şablon`);
    // Sunucu yığın izi (dosya yolu) sızmamalı; sayfadaki istemci tarafı hata metinleri sorun değil
    assert.doesNotMatch(r.text, /at \w+ \((?:[A-Z]:\\|\/)|node_modules[\\/]/, `${path} yığın izi sızdırmamalı`);
}

async function expectRedirect(c, path, target) {
    const r = await page(c, path);
    assert.equal(r.status, 302, `${path} → ${r.status} (yönlendirme bekleniyordu)`);
    if (target instanceof RegExp) assert.match(r.location, target, `${path} → ${r.location}`);
    else assert.equal(r.location, target, `${path} → ${r.location}`);
}

const BUYER_PAGES = {
    cart: 'Sepetim', checkout: 'Ödeme', orders: 'Siparişlerim', profile: 'Profilim', addresses: 'Adreslerim',
    security: 'Güvenlik', wallet: 'Cüzdan & Kuponlar', favorites: 'Favori Restoranlar', feedback: 'Öneri & Şikayet'
};
const SELLER_PAGES = {
    dashboard: 'Satıcı Paneli', orders: 'Gelen Siparişler', menu: 'Menü Yönetimi', earnings: 'Kazanç Raporları',
    profile: 'Restoran Profili', coupons: 'Kupon Yönetimi', 'uzak-mesafe': 'Uzak Mesafe Kargo Menüsü',
    'own-couriers': 'Kurye Yönetimi', reviews: 'Müşteri Yorumları', feedback: 'Öneri & Şikayet'
};
const COURIER_PAGES = {
    dashboard: 'Kurye Paneli', available: 'Müsait Siparişler', history: 'Teslimat Geçmişi', profile: 'Kurye Profili',
    reports: 'Raporlar', feedback: 'Öneri & Şikayet'
};
const ADMIN_PAGES = {
    users: 'Kullanıcı Yönetimi', orders: 'Sipariş Yönetimi', feedback: 'Öneri & Şikayet', coupons: 'Kupon Yönetimi',
    sellers: 'Satıcı Onayları', 'all-sellers': 'Tüm Satıcılar', couriers: 'Kurye Onayları', 'all-couriers': 'Tüm Kuryeler',
    'menu-control': 'Menü Kontrol', 'uzak-mesafe-menu-control': 'Uzak Mesafe Menü Kontrol', reports: 'Raporlar',
    'review-requests': 'Dükkan Yorumları', withdrawals: 'Para Çekme Talepleri', settings: 'Ayarlar'
};
const ADMIN_ONLY = ['withdrawals', 'settings']; // support erişemez

describe('anonim ziyaretçi', () => {
    const c = new Client();
    test('herkese açık sayfalar render edilir', async () => {
        const pub = { '/': 'Ana Sayfa', '/login': 'Giriş Yap', '/register': 'Kayıt Ol', '/about': 'Hakkımızda',
            '/contact': 'İletişim', '/terms': 'Kullanım Koşulları', '/forgot-password': 'Şifremi Unuttum',
            '/reset-password': 'Şifre Sıfırla' };
        for (const [p, t] of Object.entries(pub)) await expectPage(c, p, t);
    });
    test('Google "yakında" sayfası giriş/kayıt amacına göre değişir', async () => {
        await expectPage(c, '/auth/google-coming-soon', 'Google ile Giriş Yakında');
        await expectPage(c, '/auth/google-coming-soon?intent=register', 'Google ile Kayıt Yakında');
        const r = await page(c, '/auth/google-coming-soon?intent=register');
        assert.match(r.text, /href="\/register"/);
    });
    test('satıcı vitrin sayfası girişsiz açılır', async () => {
        const s = await F.createSeller();
        await expectPage(c, `/buyer/seller-profile/${s.sellerId}`, 'Satıcı Profili');
    });
    test('PWA ve sistem dosyaları', async () => {
        for (const [p, re] of [['/robots.txt', /text\/plain/], ['/manifest.json', /json/], ['/sw.js', /javascript/],
            ['/favicon.svg', /svg/], ['/health', /json/], ['/api/health', /json/], ['/socket.io/socket.io.js', /javascript/]]) {
            const r = await c.get(p);
            assert.equal(r.status, 200, p);
            assert.match(r.headers['content-type'] || '', re, `${p} içerik türü`);
        }
        const robots = (await c.get('/robots.txt')).text;
        assert.match(robots, /Disallow:\s*\/admin/i, 'robots.txt admin panelini dizine kapatmalı');
        const manifest = JSON.parse((await c.get('/manifest.json')).text);
        assert.ok(manifest.name && manifest.start_url, 'manifest alanları');
    });
    test('korumalı sayfalar girişe yönlendirir (dönüş adresi korunur)', async () => {
        for (const p of [...Object.keys(BUYER_PAGES).map((k) => `/buyer/${k}`), '/buyer/order-confirmation/1', '/buyer/5/profile']) {
            await expectRedirect(c, p, `/login?redirect=${encodeURIComponent(p)}`);
        }
        for (const p of ['/seller/dashboard', '/seller/1/menu', '/courier/dashboard', '/courier/1/history', '/register/documents']) {
            await expectRedirect(c, p, /^\/login\?redirect=/);
        }
    });
    test('partner domaininde vitrin yerine partner karşılama sayfası, alıcı sayfaları kapalı', async () => {
        const p = new Client('partner');
        await expectPage(p, '/', 'Partner Portalı');
        await expectPage(p, '/login', 'Giriş Yap');
        await expectRedirect(p, '/buyer/cart', '/');
    });
    test('admin domaininde anonim kullanıcı her yerde girişe yönlenir', async () => {
        const a = new Client('admin');
        await expectRedirect(a, '/', '/login');
        await expectRedirect(a, '/register', '/login');
        await expectRedirect(a, '/buyer/cart', '/login');
        await expectRedirect(a, '/seller/dashboard', '/login');
        await expectRedirect(a, '/admin/users', /^\/login/);
        await expectPage(a, '/login', 'Giriş Yap');
    });
});

describe('alıcı', () => {
    let buyer, c;
    before(async () => {
        buyer = await F.createUser();
        c = new Client(); await c.login(buyer.email);
    });
    test('tüm alıcı sayfaları', async () => {
        for (const [p, t] of Object.entries(BUYER_PAGES)) await expectPage(c, `/buyer/${p}`, t);
        await expectPage(c, '/buyer/order-confirmation/123', 'Sipariş Onayı');
        await expectPage(c, `/buyer/${buyer.id}/profile`, 'Profilim');
        await expectPage(c, '/', 'Ana Sayfa');
    });
    test('satıcı/kurye/admin sayfaları alıcıyı kendi ana sayfasına yönlendirir (ham JSON yok)', async () => {
        for (const p of ['/seller/dashboard', '/seller/1/orders', '/courier/dashboard', '/courier/1/profile',
            '/admin/users', '/admin/withdrawals', '/register/documents', '/seller/pending-approval', '/courier/pending-approval']) {
            await expectRedirect(c, p, '/');
        }
    });
    test('alıcı oturumu partner/admin domaininde vitrine geri gönderilir', async () => {
        for (const d of ['partner', 'admin']) {
            const other = new Client(d); other.cookies = { ...c.cookies };
            await expectRedirect(other, '/about', /^http:\/\/localhost[:/]/);
        }
    });
});

describe('onaylı satıcı', () => {
    let s, c;
    before(async () => {
        s = await F.createSeller();
        c = new Client('partner'); await c.login(s.email);
    });
    test('ID\'siz ve ID\'li tüm panel sayfaları', async () => {
        for (const [p, t] of Object.entries(SELLER_PAGES)) {
            await expectPage(c, `/seller/${p}`, t);
            await expectPage(c, `/seller/${s.sellerId}/${p}`, t);
        }
    });
    test('başka satıcının ID\'si kendi paneline yönlendirir (IDOR)', async () => {
        for (const p of Object.keys(SELLER_PAGES)) {
            await expectRedirect(c, `/seller/${s.sellerId + 1000}/${p}`, `/seller/${s.sellerId}/dashboard`);
        }
    });
    test('partner domaininde ana sayfa ve bekleme/belgeler sayfaları panele yönlendirir', async () => {
        await expectRedirect(c, '/', `/seller/${s.sellerId}/dashboard`);
        await expectRedirect(c, '/seller/pending-approval', '/seller/dashboard');
        await expectRedirect(c, '/register/documents', `/seller/${s.sellerId}/dashboard`);
        await expectRedirect(c, '/buyer/cart', `/seller/${s.sellerId}/dashboard`);
    });
    test('kurye ve admin sayfaları satıcıyı kendi paneline yönlendirir (ham JSON yok)', async () => {
        for (const p of ['/courier/dashboard', '/courier/1/history', '/courier/pending-approval', '/admin/users', '/admin/settings']) {
            await expectRedirect(c, p, '/seller/dashboard');
        }
    });
    test('satıcı oturumu vitrin/admin domaininde partner girişine gönderilir', async () => {
        for (const d of ['buyer', 'admin']) {
            const other = new Client(d); other.cookies = { ...c.cookies };
            await expectRedirect(other, '/about', /^http:\/\/partner\.localhost[:/].*\/login$/);
        }
    });
});

describe('onay bekleyen ve dükkânı olmayan satıcı', () => {
    test('onay bekleyen satıcı: tüm panel sayfaları bekleme sayfasına yönlenir', async () => {
        const s = await F.createSeller({ isActive: false });
        const c = new Client('partner'); await c.login(s.email);
        for (const p of Object.keys(SELLER_PAGES)) {
            await expectRedirect(c, `/seller/${p}`, '/seller/pending-approval');
            await expectRedirect(c, `/seller/${s.sellerId}/${p}`, '/seller/pending-approval');
        }
        await expectPage(c, '/seller/pending-approval', 'Başvuru Değerlendiriliyor');
    });
    test('dükkân kaydı olmayan satıcı: bekleme sayfası "kayıt" modunda, belge yükleme açık', async () => {
        const u = await F.createUser({ role: 'seller' });
        const c = new Client('partner'); await c.login(u.email);
        await expectPage(c, '/seller/pending-approval', 'Satıcı kaydı');
        await expectPage(c, '/register/documents', 'Belgeleri Yükleyin');
        await expectRedirect(c, '/seller/dashboard', '/seller/pending-approval');
    });
});

describe('onaylı kurye', () => {
    let k, c;
    before(async () => {
        k = await F.createCourier();
        c = new Client('partner'); await c.login(k.email);
    });
    test('ID\'li tüm panel sayfaları', async () => {
        for (const [p, t] of Object.entries(COURIER_PAGES)) await expectPage(c, `/courier/${k.courierId}/${p}`, t);
    });
    test('ID\'siz adresler kendi ID\'li sayfasına yönlenir', async () => {
        for (const p of Object.keys(COURIER_PAGES)) await expectRedirect(c, `/courier/${p}`, `/courier/${k.courierId}/${p}`);
    });
    test('başka kuryenin ID\'si kendi paneline yönlendirir (IDOR)', async () => {
        for (const p of Object.keys(COURIER_PAGES)) {
            await expectRedirect(c, `/courier/${k.courierId + 1000}/${p}`, `/courier/${k.courierId}/dashboard`);
        }
    });
    test('ana sayfa, bekleme ve belge sayfaları panele yönlendirir', async () => {
        await expectRedirect(c, '/', `/courier/${k.courierId}/dashboard`);
        await expectRedirect(c, '/courier/pending-approval', '/courier/dashboard');
        await expectRedirect(c, '/register/documents', `/courier/${k.courierId}/dashboard`);
    });
    test('satıcı ve admin sayfaları kuryeyi kendi paneline yönlendirir (ham JSON yok)', async () => {
        for (const p of ['/seller/dashboard', `/seller/1/menu`, '/seller/pending-approval', '/admin/users']) {
            await expectRedirect(c, p, `/courier/${k.courierId}/dashboard`);
        }
    });
});

describe('onay bekleyen ve kaydı olmayan kurye', () => {
    test('onay bekleyen kurye: panel sayfaları bekleme sayfasına yönlenir', async () => {
        const k = await F.createCourier({ isActive: false });
        const c = new Client('partner'); await c.login(k.email);
        for (const p of Object.keys(COURIER_PAGES)) {
            await expectRedirect(c, `/courier/${k.courierId}/${p}`, '/courier/pending-approval');
            await expectRedirect(c, `/courier/${p}`, '/courier/pending-approval');
        }
        await expectPage(c, '/courier/pending-approval', 'Başvuru Değerlendiriliyor');
    });
    test('kurye kaydı olmayan kullanıcı: belge yükleme sayfası açık', async () => {
        const u = await F.createUser({ role: 'courier' });
        const c = new Client('partner'); await c.login(u.email);
        await expectPage(c, '/register/documents', 'Belgeleri Yükleyin');
        await expectPage(c, '/courier/pending-approval', 'Başvuru Değerlendiriliyor');
    });
});

describe('yönetim rolleri (admin / super_admin / support)', () => {
    for (const role of ['admin', 'super_admin', 'support']) {
        test(`${role}: yetkili olduğu tüm admin sayfaları`, async () => {
            const u = await F.createUser({ role });
            const c = new Client('admin'); await c.login(u.email);
            for (const [p, t] of Object.entries(ADMIN_PAGES)) {
                if (role === 'support' && ADMIN_ONLY.includes(p)) {
                    await expectRedirect(c, `/admin/${p}`, '/admin/users');
                } else {
                    await expectPage(c, `/admin/${p}`, t);
                }
            }
            await expectRedirect(c, '/', '/admin/users');
            for (const p of ['/buyer/cart', '/seller/dashboard', '/courier/dashboard']) await expectRedirect(c, p, '/admin/users');
        });
    }
    test('admin oturumu vitrin/partner domaininde admin paneline gönderilir', async () => {
        const u = await F.createUser({ role: 'admin' });
        const c = new Client('admin'); await c.login(u.email);
        for (const d of ['buyer', 'partner']) {
            const other = new Client(d); other.cookies = { ...c.cookies };
            await expectRedirect(other, '/about', /^http:\/\/admin\.localhost[:/].*\/admin\/users$/);
        }
    });
});

describe('rol dışı API isteği JSON 403 olarak kalır', () => {
    test('API yolları yönlendirilmez', async () => {
        const buyer = await F.createUser();
        const c = new Client(); await c.login(buyer.email);
        const r = await c.get('/api/seller/stats');
        assert.ok([401, 403].includes(r.status), `status ${r.status}`);
        assert.equal(r.body && r.body.success, false);
    });
});
