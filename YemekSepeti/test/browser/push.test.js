/**
 * Service worker + Web Push (gerçek tarayıcı). Push mesajı CDP ile service worker'a doğrudan iletilir
 * (dış push servisine gidilmez).
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { BASE } = require('../helpers/client');
const F = require('../helpers/fixtures');
const { launchBrowser, prepareContext, isChromium, BROWSER } = require('../helpers/browser');

let browser;
before(async () => {
    browser = await launchBrowser();
    if (!browser) assert.notEqual(process.env.TEST_BROWSER_REQUIRED, 'true', 'tarayıcı başlatılamadı');
});
after(async () => { if (browser) await browser.close(); await F.close(); });

const ORIGIN = `http://localhost:${BASE.port}`;

async function open() {
    const ctx = await browser.newContext();
    await prepareContext(ctx);
    if (isChromium) await ctx.grantPermissions(['notifications'], { origin: ORIGIN });
    // WebKit'te istek yakalama açıkken gezinmeler takılıyor (bkz. helpers/browser.js)
    if (BROWSER !== 'webkit') await ctx.route((u) => !u.hostname.endsWith('localhost'), (r) => r.abort());
    await ctx.addInitScript(() => { try { localStorage.setItem('ys_delivery_area', JSON.stringify({ il: 'İstanbul', ilce: 'Kadıköy', mahalle: 'Moda' })); } catch (_) {} });
    const page = await ctx.newPage();
    const u = await F.createUser();
    await page.goto(`${ORIGIN}/login`);
    await page.evaluate(async ([email, password]) => fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) }), [u.email, F.PASSWORD]);
    return { ctx, page };
}
/** ready kayıt yoksa sonsuza dek bekler: 5 sn sınır */
const swReady = async (page) => assert.equal(await page.evaluate(() => Promise.race([navigator.serviceWorker.ready.then(() => 'hazır'), new Promise((r) => setTimeout(() => r('kayıt yok'), 5000))])), 'hazır');
const regs = (page) => page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope + '|' + !!r.active));

describe('tarayıcı: service worker ve push', { timeout: 120000 }, () => {
    test('kayıt sayfa geçişlerinde silinmez', async (t) => {
        if (!browser) return t.skip('tarayıcı yok');
        const { ctx, page } = await open();
        await page.goto(`${ORIGIN}/`);
        await swReady(page);
        for (const p of ['/buyer/orders', '/', '/buyer/wallet']) {
            await page.goto(ORIGIN + p, { waitUntil: 'load' });
            await page.waitForTimeout(400);
            assert.deepEqual(await regs(page), [`${ORIGIN}/|true`], p);
        }
        await ctx.close();
    });

    test('push mesajı bildirim olarak gösterilir, tıklanınca adres korunur', async (t) => {
        if (!browser) return t.skip('tarayıcı yok');
        const { ctx, page } = await open();
        await page.goto(`${ORIGIN}/`);
        await swReady(page);
        await page.goto(`${ORIGIN}/buyer/orders`, { waitUntil: 'load' });
        await page.waitForTimeout(400);
        if (!isChromium) return t.skip('service worker içine erişim yalnızca Chromium');
        const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 5000 });
        // Headless Chrome bildirimleri saklamaz (getNotifications boş döner): işleyicinin çağrısı yakalanır
        const show = (payload) => sw.evaluate(async (data) => {
            const calls = [];
            self.registration.showNotification = async (title, o) => { calls.push([title, o.body, o.data && o.data.url]); };
            // Betikten üretilen olayda waitUntil hata verir; işleyici showNotification'ı ondan önce çağırır
            try { self.dispatchEvent(new self.PushEvent('push', { data })); } catch (_) {}
            delete self.registration.showNotification;
            return calls;
        }, JSON.stringify(payload));
        // Uygulamanın gönderdiği biçim (lib/notificationHelper.js): adres data.url içinde
        assert.deepEqual(await show({ title: 'Sipariş yolda', body: 'Kurye çıktı', tag: 't1', data: { url: '/buyer/orders' } }), [['Sipariş yolda', 'Kurye çıktı', '/buyer/orders']]);
        // Dış site adresi açılmaz
        for (const url of ['https://evil.test/x', '//evil.test/x', 'javascript:alert(1)']) {
            assert.deepEqual(await show({ title: 'X', data: { url } }), [['X', '', '/']], url);
        }
        await ctx.close();
    });

    test('service worker POST ve API isteklerini değiştirmez', async (t) => {
        if (!browser) return t.skip('tarayıcı yok');
        const { ctx, page } = await open();
        await page.goto(`${ORIGIN}/`);
        await swReady(page);
        await page.reload({ waitUntil: 'load' });
        const r = await page.evaluate(async () => {
            const me = await fetch('/api/auth/me');
            const bad = await fetch('/api/push/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            return [!!navigator.serviceWorker.controller, me.status, bad.status];
        });
        assert.deepEqual(r, [true, 200, 400]);
        await ctx.close();
    });
});
