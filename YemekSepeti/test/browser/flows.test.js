/**
 * Gerçek tarayıcıda uçtan uca kullanıcı akışları: arayüz + API + sahte iyzico birlikte.
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { BASE } = require('../helpers/client');
const F = require('../helpers/fixtures');
const { launchBrowser, prepareContext, isChromium, BROWSER } = require('../helpers/browser');

let browser;
before(async () => {
    browser = await launchBrowser();
    await new Promise((r) => bank.listen(0, '127.0.0.1', r));
    bankUrl = `http://bank.localhost:${bank.address().port}/3ds`;
    if (!browser) assert.notEqual(process.env.TEST_BROWSER_REQUIRED, 'true', 'tarayıcı başlatılamadı');
});
after(async () => { if (browser) await browser.close(); bank.close(); await F.close(); });

const ORIGIN = `http://localhost:${BASE.port}`;
let bankHtml = '';
let bankUrl;
const bank = require('http').createServer((req, res) => res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(bankHtml));

async function open(user) {
    const ctx = await browser.newContext();
    await prepareContext(ctx);
    // Dış istekler kesilir (deterministik). WebKit'te istek yakalama açıkken gezinmeler takıldığından orada uygulanmaz.
    if (BROWSER !== 'webkit') await ctx.route((u) => !u.hostname.endsWith('localhost') && u.hostname !== '127.0.0.1', (r) => r.abort());
    // Teslimat bölgesi seçim penceresi akışların önüne geçmesin
    await ctx.addInitScript(() => { try { localStorage.setItem('ys_delivery_area', JSON.stringify({ il: 'İstanbul', ilce: 'Kadıköy', mahalle: 'Moda' })); } catch (_) {} });
    const page = await ctx.newPage();
    page.setDefaultTimeout(10000);
    page.dialogs = [];
    page.on('dialog', (d) => { page.dialogs.push(d.message()); d.accept().catch(() => {}); });
    await page.goto(`${ORIGIN}/login`);
    const st = await page.evaluate(async ([email, password]) => (await fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) })).status, [user.email, F.PASSWORD]);
    assert.equal(st, 200);
    return { ctx, page };
}
const cartCount = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('evLezzetleriSepet') || '[]').length);

/** Satıcı sayfasından sepete ekle → ödeme sayfası, gel-al, sözleşme onayı */
async function toCheckout({ price = 80, walletBalance = 0 } = {}) {
    const seller = await F.createSeller();
    const meal = await F.createMeal(seller.sellerId, { price, stock: 5 });
    const user = await F.createUser({ walletBalance });
    await F.createAddress(user.id);
    const { ctx, page } = await open(user);
    await page.goto(`${ORIGIN}/buyer/seller-profile/${seller.sellerId}`);
    await page.waitForSelector(`.sepete-ekle-btn[data-item-id="${meal.id}"]`, { state: 'attached' });
    await page.waitForTimeout(400); // tıklama dinleyicileri menü çizildikten 100 ms sonra bağlanıyor
    await page.locator(`.sepete-ekle-btn[data-item-id="${meal.id}"]`).first().evaluate((n) => n.click());
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('evLezzetleriSepet') || '[]').length === 1);
    await page.goto(`${ORIGIN}/buyer/checkout`);
    await page.waitForSelector('#payment-cash', { state: 'attached' });
    await page.locator('#delivery-type-pickup').evaluate((n) => n.click());
    await page.locator('#terms').evaluate((n) => { if (!n.checked) n.click(); });
    return { seller, meal, user, ctx, page };
}
async function payWithNewCard(page) {
    await page.locator('#card-new').evaluate((n) => n.click());
    await page.fill('#card-name', 'Test Kart');
    await page.fill('#card-number', '5528790000000008');
    await page.fill('#card-expiry', '12/30');
    await page.fill('#card-cvc', '123');
    await page.locator('#complete-order-btn').evaluate((n) => n.click());
    await page.waitForURL(/\/3ds\/start\//);
}
/**
 * Banka, uygulamadan AYRI bir site (bank.localhost ≠ localhost): callback gerçek çapraz site POST olarak gelir, SameSite=Lax çerez gitmez.
 * Sayfa gerçek bir mini sunucudan gelir. WebKit (Windows) route ile doldurulan sayfadan ve localhost ailesi dışındaki
 * bir host'tan (127.0.0.1, bank.test) *.localhost'a gezinme başlatmıyor.
 */
async function finishBank(page, ok = true) {
    const { fields, action } = await page.evaluate(() => {
        const f = document.getElementById('f');
        return { action: f.action, fields: Object.fromEntries(new FormData(f)) };
    });
    if (!ok) Object.assign(fields, { status: 'failure', mdStatus: '0' });
    const inputs = Object.entries(fields).map(([k, v]) => `<input name="${k}" value="${v}">`).join('');
    bankHtml = `<form id="f" method="post" action="${action}">${inputs}</form>`;
    await page.goto(bankUrl);
    await page.evaluate(() => document.getElementById('f').submit());
}
const lastOrder = (u) => F.one('SELECT id, status, payment_method FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 1', [u.id]);

describe('tarayıcı: uçtan uca akışlar', { timeout: 300000 }, () => {
    test('kart + 3D Secure: banka sayfası → onay sayfası; oturum korunur, sepet ödeme sonrası temizlenir', async (t) => {
        if (!browser) return t.skip('tarayıcı yok');
        const { user, ctx, page } = await toCheckout();
        await payWithNewCard(page);
        assert.equal(await cartCount(page), 1, 'ödeme kesinleşmeden sepet silinmemeli');
        assert.equal((await lastOrder(user)).status, 'awaiting_payment');
        await finishBank(page);
        await page.waitForURL(/\/buyer\/order-confirmation\/\d+/);
        await page.waitForFunction(() => JSON.parse(localStorage.getItem('evLezzetleriSepet') || '[]').length === 0);
        assert.equal((await lastOrder(user)).status, 'pending');
        await ctx.close();
    });

    test('3DS reddi: ödeme sayfasına uyarıyla döner, sepet ve oturum korunur', async (t) => {
        if (!browser) return t.skip('tarayıcı yok');
        const { user, ctx, page } = await toCheckout();
        await payWithNewCard(page);
        await finishBank(page, false);
        await page.waitForURL((u) => u.pathname === '/buyer/checkout');
        await page.waitForSelector('text=Ödeme tamamlanamadı');
        assert.equal(await cartCount(page), 1);
        assert.equal((await lastOrder(user)).status, 'payment_failed');
        await ctx.close();
    });

    test('cüzdanla ödeme seçeneği görünür ve çalışır', async (t) => {
        if (!browser) return t.skip('tarayıcı yok');
        const { user, ctx, page } = await toCheckout({ price: 80, walletBalance: 200 });
        await page.waitForSelector('#payment-wallet', { state: 'attached' });
        await page.locator('#payment-wallet').evaluate((n) => n.click());
        await page.locator('#complete-order-btn').evaluate((n) => n.click());
        await page.waitForURL(/\/buyer\/order-confirmation\/\d+/);
        assert.equal((await lastOrder(user)).payment_method, 'wallet');
        assert.equal(await F.walletBalance(user.id), 120);
        await ctx.close();
    });

    test('kapıda ödeme', async (t) => {
        if (!browser) return t.skip('tarayıcı yok');
        const { user, ctx, page } = await toCheckout();
        await page.locator('#payment-cash').evaluate((n) => n.click());
        await page.locator('#complete-order-btn').evaluate((n) => n.click());
        await page.waitForURL(/\/buyer\/order-confirmation\/\d+/);
        assert.equal((await lastOrder(user)).payment_method, 'cash');
        await ctx.close();
    });

    test('token\'lı kayıtlı kart: ödeme sayfasında CVC istenmez', async (t) => {
        if (!browser) return t.skip('tarayıcı yok');
        const { user, ctx, page } = await toCheckout();
        await F.q(`INSERT INTO payment_cards (user_id, card_name, card_number, card_expiry_month, card_expiry_year, iyzico_card_user_key, iyzico_card_token) VALUES (?, 'K', '0008', 1, 2031, 'cuk', 'ctk')`, [user.id]);
        await page.reload();
        const id = (await F.one('SELECT id FROM payment_cards WHERE user_id = ?', [user.id])).id;
        await page.waitForSelector(`#card-${id}`, { state: 'attached' });
        await page.locator('#delivery-type-pickup').evaluate((n) => n.click());
        await page.locator(`#card-${id}`).evaluate((n) => n.click());
        await page.locator('#terms').evaluate((n) => { if (!n.checked) n.click(); });
        await page.locator('#complete-order-btn').evaluate((n) => n.click());
        await page.waitForURL(/\/3ds\/start\//);
        await ctx.close();
    });

    test('para çekme formu: talep oluşturulur ve listede görünür', async (t) => {
        if (!browser) return t.skip('tarayıcı yok');
        const user = await F.createUser({ walletBalance: 300, fullname: 'Ayşe Çelik' });
        const { ctx, page } = await open(user);
        await page.goto(`${ORIGIN}/buyer/wallet`);
        await page.waitForFunction(() => /300/.test(document.getElementById('withdrawable-amount').textContent));
        await page.fill('#withdraw-amount', '120,50');
        await page.fill('#withdraw-iban', 'TR33 0006 1005 1978 6457 8413 26');
        await page.fill('#withdraw-holder', 'Ayşe Çelik');
        await page.click('#withdraw-submit');
        await page.fill('#custom-password-input', F.PASSWORD);
        await page.click('#custom-password-ok');
        await page.waitForSelector('text=Talebiniz alındı');
        assert.equal(await F.walletBalance(user.id), 179.5);
        await page.goto(`${ORIGIN}/buyer/wallet`);
        await page.waitForSelector('.withdraw-item:has-text("Bekliyor")');
        await ctx.close();
    });

    test('hesap silme penceresi şifre sorar ve siler', async (t) => {
        if (!browser) return t.skip('tarayıcı yok');
        const user = await F.createUser();
        const { ctx, page } = await open(user);
        await page.goto(`${ORIGIN}/buyer/profile`);
        await page.locator('#btn-delete-account').evaluate((n) => n.click());
        await page.fill('#custom-password-input', F.PASSWORD);
        await page.click('#custom-password-ok');
        await page.waitForSelector('text=Hesabınız silindi');
        assert.equal((await F.one('SELECT fullname FROM users WHERE id = ?', [user.id])).fullname, 'Silinmiş Kullanıcı');
        await ctx.close();
    });
});
