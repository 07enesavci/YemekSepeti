/**
 * Gerçek tarayıcı testi (kurulu Edge/Chrome, playwright-core).
 *  1) XSS: kullanıcı kontrolündeki HER metin alanına HTML payload'ı konur; tüm sayfalar her rolle gezilir, detay/düzenle
 *     düğmeleri tıklanır. DOM'da payload'dan doğan tek bir element bile oluşmamalı.
 *  2) CSP: hiçbir sayfa CSP ihlali veya yakalanmamış JS hatası üretmemeli; enjekte edilen script çalışmamalı.
 * Tarayıcı bulunamazsa atlanır (CI'da TEST_BROWSER_REQUIRED=true ile zorunlu).
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { BASE } = require('../helpers/client');
const F = require('../helpers/fixtures');

const P = `"'><i class=xssp></i>`;
let browser, skip = false;
const D = {};

const { launchBrowser: launch, prepareContext, BROWSER } = require('../helpers/browser');

async function seed() {
    const now = 'UTC_TIMESTAMP()';
    D.seller = await F.createSeller();
    D.buyer = await F.createUser({ walletBalance: 900 });
    D.courier = await F.createCourier();
    D.admin = await F.createUser({ role: 'admin' });
    D.pendingSeller = await F.createSeller({ isActive: false });
    D.pendingCourier = await F.createCourier({ isActive: false });
    for (const u of [D.seller, D.buyer, D.courier, D.admin, D.pendingSeller, D.pendingCourier]) {
        await F.q('UPDATE users SET fullname = ?, phone = ? WHERE id = ?', [P, P.slice(0, 20), u.id]);
    }
    for (const s of [D.seller, D.pendingSeller]) {
        await F.q(`UPDATE sellers SET shop_name = ?, location = ?, description = ?, logo_url = ?, banner_url = ?, has_own_couriers = 1, uzak_mesafe_enabled = 1,
                   tax_plate = ?, id_card = ?, activity_cert = ?, business_license = ? WHERE id = ?`,
        [P, P, P, `/uploads/${P}.png`, `/uploads/${P}.png`, `/uploads/merchants/${P}.png`, `/uploads/merchants/${P}.png`, `/uploads/merchants/${P}.png`, `/uploads/merchants/${P}.png`, s.sellerId]);
    }
    await F.q('UPDATE couriers SET id_card = ?, driver_license = ?, seller_id = ? WHERE user_id IN (?)', [`/uploads/merchants/${P}.png`, `/uploads/merchants/${P}.png`, D.seller.sellerId, [D.courier.id, D.pendingCourier.id]]);
    D.meal = await F.createMeal(D.seller.sellerId, { name: P, price: 100, stock: 2 });
    const cargo = await F.createMeal(D.seller.sellerId, { name: P, uzakMesafe: true });
    const unapproved = await F.createMeal(D.seller.sellerId, { name: P, approved: false });
    await F.q('UPDATE meals SET category = ?, description = ?, image_url = ? WHERE id IN (?)', [P, P, `/uploads/${P}.png`, [D.meal.id, cargo.id, unapproved.id]]);
    const addr = await F.createAddress(D.buyer.id);
    await F.q('UPDATE addresses SET title = ?, full_address = ?, district = ?, city = ? WHERE id = ?', [P, P, P, P, addr.id]);
    for (const sellerIds of [null, [D.seller.sellerId]]) {
        const c = await F.createCoupon({ code: P + (sellerIds ? 'A' : 'B'), sellerIds });
        await F.q('UPDATE coupons SET description = ?, created_by = ? WHERE id = ?', [P, sellerIds ? D.seller.id : D.admin.id, c.id]);
    }
    D.orders = {};
    for (const [status, type, courier] of [['pending', 'delivery', null], ['confirmed', 'pickup', null], ['preparing', 'delivery', null], ['ready', 'delivery', null],
        ['ready', 'delivery', D.courier.id], ['on_delivery', 'delivery', D.courier.id], ['on_delivery', 'cargo', null], ['delivered', 'delivery', D.courier.id], ['cancelled', 'delivery', null]]) {
        const o = await F.q(`INSERT INTO orders (order_number, user_id, seller_id, address_id, courier_id, delivery_type, payment_method, subtotal, delivery_fee, discount_amount,
                total_amount, status, coupon_code, cargo_company, cargo_tracking_number, is_pool_requested, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 'cash', 100, 10, 5, 105, ?, ?, ?, ?, ?, ${now}, ${now})`,
        [`O-${F.uid()}`, D.buyer.id, D.seller.sellerId, addr.id, courier, type, status, P, P, P, courier ? 0 : 1]);
        await F.q('INSERT INTO order_items (order_id, meal_id, meal_name, meal_price, quantity, subtotal, created_at) VALUES (?, ?, ?, 100, 1, 100, NOW())', [o.insertId, D.meal.id, P]);
        if (courier) await F.q(`INSERT INTO courier_tasks (order_id, courier_id, pickup_location, delivery_location, status, estimated_payout, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 10, ${now}, ${now})`, [o.insertId, courier, P, P, status === 'delivered' ? 'delivered' : 'assigned']);
        D.orders[status] = o.insertId;
    }
    await F.q(`INSERT INTO reviews (order_id, user_id, seller_id, rating, comment, seller_reply, deletion_requested, created_at, updated_at) VALUES (?, ?, ?, 5, ?, ?, 1, ${now}, ${now})`, [D.orders.delivered, D.buyer.id, D.seller.sellerId, P, P]);
    for (const [u, role] of [[D.buyer, 'buyer'], [D.seller, 'seller'], [D.courier, 'courier']]) {
        await F.q(`INSERT INTO feedbacks (user_id, role, type, subject, message, status, admin_note, created_at, updated_at) VALUES (?, ?, 'complaint', ?, ?, 'open', ?, ${now}, ${now})`, [u.id, role, P, P, P]);
        await F.q(`INSERT INTO notifications (user_id, type, title, message, is_read, created_at) VALUES (?, 'info', ?, ?, 0, ${now})`, [u.id, P, P]);
    }
    await F.q(`INSERT INTO payment_cards (user_id, card_name, card_number, card_expiry_month, card_expiry_year, iyzico_card_token) VALUES (?, ?, '4242', 1, 2031, 'ctk')`, [D.buyer.id, P]);
    await F.q(`INSERT INTO wallet_transactions (user_id, transaction_type, amount, balance_after, description, created_at) VALUES (?, 'deposit', 10, 10, ?, ${now})`, [D.buyer.id, P]);
    await F.q(`INSERT INTO wallet_withdrawals (user_id, amount, iban, account_holder, status, admin_note) VALUES (?, 60, 'TR330006100519786457841326', ?, 'pending', NULL), (?, 60, 'TR330006100519786457841326', ?, 'rejected', ?)`, [D.buyer.id, P, D.buyer.id, P, P]);
    await F.q('INSERT INTO user_favorite_sellers (user_id, seller_id, created_at) VALUES (?, ?, NOW())', [D.buyer.id, D.seller.sellerId]);
}

before(async () => {
    browser = await launch();
    if (!browser) {
        assert.notEqual(process.env.TEST_BROWSER_REQUIRED, 'true', 'tarayıcı başlatılamadı');
        skip = true;
        return;
    }
    await seed();
}, { timeout: 60000 });
after(async () => { if (browser) await browser.close(); await F.close(); });

const HOST = { buyer: 'localhost', partner: 'partner.localhost', admin: 'admin.localhost' };
const origin = (d) => `http://${HOST[d]}:${BASE.port}`;

async function session(domain, user) {
    const ctx = await browser.newContext();
    await prepareContext(ctx);
    // Dış ağ kapalı (harita/font/CDN): test deterministik kalsın. WebKit'te istek yakalama açıkken gezinmeler takıldığından orada uygulanmaz.
    if (BROWSER !== 'webkit') await ctx.route((u) => !u.hostname.endsWith('localhost'), (r) => r.abort());
    const page = await ctx.newPage();
    const problems = [];
    page.on('pageerror', (e) => {
        if (/\b(L|Chart|gsap) is not defined|\b(L|Chart|gsap)\b.*undefined/.test(e.message)) return;
        // WebKit'te dış ağ açık: dış servisin (harita/geocoding) reddettiği istek, kod yakalasa da pageerror olarak gelir
        if (/due to access control checks/.test(e.message) && !/localhost/.test(e.message)) return;
        // WebKit, gezinme sırasında iptal edilen (kodun yakaladığı) fetch'i de bu mesajla bildirir. Aynı origin'e
        // giden istekte gerçek CORS hatası olamaz; farklı alt alan adına giden istekler raporlanmaya devam eder.
        if (/due to access control checks/.test(e.message)) {
            const m = /([\w.-]+:\d+)\//.exec(e.message);
            try { if (m && m[1] === new URL(page.url()).host) return; } catch (_) {}
        }
        problems.push(`JS hatası: ${e.message}`);
    });
    page.on('console', (m) => {
        if (/Content Security Policy/i.test(m.text()) && !/fonts\.g|unpkg|jsdelivr|openstreetmap/.test(m.text())) problems.push(`CSP: ${m.text().slice(0, 220)}`);
        // Canlı bildirim kanalı (Socket.IO) sunucu tarafından reddedilmemeli (ör. CORS izin listesi)
        if (/WebSocket connection to 'ws:\/\/[\w.]*localhost[^']*' failed: Unexpected response code/i.test(m.text())) problems.push(`Socket: ${m.text().slice(0, 160)}`);
    });
    page.on('dialog', (d) => d.dismiss().catch(() => {}));
    await page.goto(`${origin(domain)}/login`, { waitUntil: 'domcontentloaded' });
    if (user) {
        const st = await page.evaluate(async ([email, password]) => (await fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) })).status, [user.email, F.PASSWORD]);
        assert.equal(st, 200);
    }
    return { ctx, page, problems };
}

const SAFE_CLICK = /detay|görüntüle|belge|incele|düzenle|istatistik|geçmiş|geçmiş|menü|yorum|kupon|harita|performans|tamamlanan|hazır|yolda|yükle|seç|yanıt|🔔/i;
// "Bildirimleri Aç" tarayıcı izin istemi açar (WebKit'te yanıtsız kalır); XSS yüzeyi değil
const UNSAFE_CLICK = /sil|iptal|onayla|reddet|çıkış|gönder|kaydet|kapat|ödendi|indir|excel|uzat|askı|teslim|kabul|bildirimleri aç/i;

// Bir tıklamanın gecikmeli yönlendirmesi page.goto ile çakışabilir ("interrupted" / ERR_ABORTED /
// NS_BINDING_ABORTED). Yalnızca bu gezinme kesintilerinde yeniden dene; diğer hatalar aynen fırlar.
const NAV_RACE = /interrupted by another navigation|ERR_ABORTED|NS_BINDING_ABORTED|frame was detached|context was destroyed|Navigation .* is interrupted/i;
async function gotoStable(page, url) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await page.goto(url, { waitUntil: 'load' });
        } catch (e) {
            if (attempt >= 3 || !NAV_RACE.test(e.message)) throw e;
            await page.waitForLoadState('load').catch(() => {});
        }
    }
}

async function visit(s, domain, path) {
    const before = s.problems.length;
    await gotoStable(s.page, origin(domain) + path);
    await s.page.waitForTimeout(500);
    const found = new Set();
    const scan = async (where) => {
        const read = () => s.page.evaluate(() => [...document.querySelectorAll('.xssp')].map((e) => (e.closest('[id]') || {}).id + ' < ' + e.parentElement.outerHTML.slice(0, 140)));
        const hits = await read().catch(async (e) => {
            if (!/context was destroyed|navigat/i.test(e.message)) throw e;
            await s.page.waitForLoadState('load').catch(() => {});
            return read();
        });
        hits.forEach((h) => { if (![...found].some((f) => f.endsWith(h))) found.add(`${where}: #${h}`); });
    };
    await scan('yükleme');
    const count = Math.min(await s.page.locator('button, [role=tab], .tab-btn, .notification-btn, select').count(), 60);
    for (let i = 0; i < count; i++) {
        const el = s.page.locator('button, [role=tab], .tab-btn, .notification-btn, select').nth(i);
        const text = ((await el.textContent({ timeout: 200 }).catch(() => '')) || '') + ' ' + ((await el.getAttribute('class', { timeout: 200 }).catch(() => '')) || '') + ' ' + ((await el.getAttribute('title', { timeout: 200 }).catch(() => '')) || '');
        const label = text.replace(P, '');
        if (!SAFE_CLICK.test(label) && !/edit|detail|view|doc|bell|tab|notif|history|stats/i.test(label)) continue;
        if (UNSAFE_CLICK.test(label) || /delete|remove|approve|reject|logout|save|submit/i.test(label)) continue;
        await el.evaluate((n) => n.click()).catch(() => {});
        await s.page.waitForTimeout(60);
        if (new URL(s.page.url()).pathname !== path.split('?')[0]) { await gotoStable(s.page, origin(domain) + path); await s.page.waitForTimeout(200); continue; }
        await scan(`tık "${label.trim().replace(/\s+/g, ' ').slice(0, 30)}"`);
    }
    return { xss: [...found], problems: s.problems.slice(before) };
}

async function crawl(domain, user, paths, prepare) {
    const s = await session(domain, user);
    try {
        if (prepare) await prepare(s);
        const report = [];
        for (const p of paths) {
            const r = await visit(s, domain, p);
            if (r.xss.length || r.problems.length) report.push(`\n[${p}]\n  ` + [...new Set([...r.xss, ...r.problems])].join('\n  '));
        }
        assert.equal(report.join(''), '');
    } finally {
        await s.ctx.close();
    }
}

describe('tarayıcı: XSS ve CSP', { timeout: 600000 }, () => {
    test('ziyaretçi sayfaları', async (t) => {
        if (skip) return t.skip('tarayıcı yok');
        await crawl('buyer', null, ['/', '/login', '/register', '/forgot-password', '/reset-password?token=x&email=x', '/about', '/contact', '/terms', `/buyer/seller-profile/${D.seller.sellerId}`,
            `/login?redirect=${encodeURIComponent(P)}&googleError=${encodeURIComponent(P)}`, `/?q=${encodeURIComponent(P)}`, '/yok-sayfa']);
        await crawl('partner', null, ['/', '/login', '/register']);
        await crawl('buyer', null, ['/auth/google-coming-soon', `/auth/google-coming-soon?intent=register&x=${encodeURIComponent(P)}`]);
    });
    test('bekleme, belge yükleme ve ID\'siz panel sayfaları', async (t) => {
        if (skip) return t.skip('tarayıcı yok');
        await crawl('partner', D.pendingSeller, ['/seller/pending-approval']);
        await crawl('partner', D.pendingCourier, ['/courier/pending-approval']);
        const noShop = await F.createUser({ role: 'seller', fullname: P });
        await crawl('partner', noShop, ['/seller/pending-approval', '/register/documents']);
        const noCourier = await F.createUser({ role: 'courier', fullname: P });
        await crawl('partner', noCourier, ['/register/documents']);
        await crawl('partner', D.seller, ['dashboard', 'orders', 'menu', 'earnings', 'profile', 'coupons', 'uzak-mesafe', 'own-couriers', 'reviews', 'feedback'].map((p) => `/seller/${p}`));
        await crawl('buyer', D.buyer, [`/buyer/${D.buyer.id}/profile`]);
    });
    test('alıcı paneli', async (t) => {
        if (skip) return t.skip('tarayıcı yok');
        const item = { urun: { id: D.meal.id, ad: P, name: P, fiyat: 100, price: 100, gorsel: P, imageUrl: P, satici: P, sellerId: D.seller.sellerId }, adet: 1 };
        await crawl('buyer', D.buyer, ['/', '/buyer/cart', '/buyer/checkout', '/buyer/orders', '/buyer/profile', '/buyer/addresses', '/buyer/security', '/buyer/wallet', '/buyer/favorites', '/buyer/feedback',
            `/buyer/seller-profile/${D.seller.sellerId}`, `/buyer/seller-profile/${D.seller.sellerId}?tab=reviews`, `/buyer/order-confirmation/${D.orders.pending}`, '/buyer/wallet?payment=failed', `/buyer/checkout?payment=${encodeURIComponent(P)}`],
        async (s) => s.page.evaluate((it) => { for (const k of ['sepet', 'cart', 'evLezzetleriSepet', 'ys_cart']) localStorage.setItem(k, JSON.stringify([it])); }, item));
    });
    test('satıcı paneli', async (t) => {
        if (skip) return t.skip('tarayıcı yok');
        const id = D.seller.sellerId;
        await crawl('partner', D.seller, ['dashboard', 'orders', 'menu', 'earnings', 'profile', 'coupons', 'uzak-mesafe', 'own-couriers', 'reviews', 'feedback'].map((p) => `/seller/${id}/${p}`));
    });
    test('kurye paneli', async (t) => {
        if (skip) return t.skip('tarayıcı yok');
        await crawl('partner', D.courier, ['dashboard', 'available', 'history', 'profile', 'reports', 'feedback'].map((p) => `/courier/${D.courier.courierId}/${p}`));
    });
    test('admin paneli', async (t) => {
        if (skip) return t.skip('tarayıcı yok');
        await crawl('admin', D.admin, ['users', 'orders', 'feedback', 'coupons', 'sellers', 'all-sellers', 'couriers', 'all-couriers', 'menu-control', 'uzak-mesafe-menu-control', 'reports', 'review-requests', 'withdrawals', 'settings'].map((p) => `/admin/${p}`));
    });

    test('CSP: enjekte edilen inline script, olay niteliği ve dış script çalışmaz', async (t) => {
        if (skip) return t.skip('tarayıcı yok');
        const s = await session('buyer', null);
        const ran = await s.page.evaluate(async () => {
            const div = document.createElement('div');
            div.innerHTML = '<img src="x" onerror="window.__a=1"><svg onload="window.__a=1"></svg><a id="jsl" href="javascript:window.__a=1">x</a><iframe srcdoc="<script>parent.__a=1</script>"></iframe>';
            document.body.appendChild(div);
            const sc = document.createElement('script'); sc.textContent = 'window.__a=1'; document.body.appendChild(sc);
            document.getElementById('jsl').click();
            await new Promise((r) => setTimeout(r, 400));
            return window.__a;
        });
        assert.equal(ran, undefined);
        await s.ctx.close();
    });

    test('CSP başlığı: unsafe-inline yok, nonce her yanıtta farklı', async (t) => {
        if (skip) return t.skip('tarayıcı yok');
        const { Client } = require('../helpers/client');
        const get = async () => (await new Client().get('/login')).headers['content-security-policy'];
        const a = await get(); const b = await get();
        const script = a.match(/script-src ([^;]+)/)[1];
        assert.doesNotMatch(script, /unsafe-inline|unsafe-eval|kaspersky|\*/);
        assert.match(script, /'nonce-[\w+/=-]{20,}'/);
        assert.notEqual(a, b);
        assert.match(a, /script-src-attr 'none'/);
        assert.match(a, /object-src 'none'/);
        assert.match(a, /base-uri 'self'/);
        const style = a.match(/style-src ([^;]+)/)[1];
        assert.doesNotMatch(style, /unsafe-inline|\*/);
        assert.match(style, /'nonce-/);
        assert.match(a, /style-src-attr 'none'/);
    });

    test('CSP: enjekte edilen satır içi stil ve <style> uygulanmaz', async (t) => {
        if (skip) return t.skip('tarayıcı yok');
        const s = await session('buyer', null);
        const r = await s.page.evaluate(async () => {
            const d = document.createElement('div');
            d.innerHTML = '<p id="a1" style="color: rgb(1, 2, 3)">x</p><style>#a2 { color: rgb(1, 2, 3) }</style><p id="a2">y</p>';
            document.body.appendChild(d);
            await new Promise((res) => setTimeout(res, 100));
            return ['a1', 'a2'].map((id) => getComputedStyle(document.getElementById(id)).color);
        });
        assert.ok(!r.includes('rgb(1, 2, 3)'), r.join());
        await s.ctx.close();
    });
});
