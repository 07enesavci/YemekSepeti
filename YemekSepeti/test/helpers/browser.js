/**
 * Test tarayıcısı. TEST_BROWSER ile seçilir:
 *   chrome (varsayılan; kurulu Chrome, yoksa Edge) | firefox | webkit (Safari motoru)
 * firefox/webkit için bir kez: npx playwright-core install firefox webkit
 */
const NAME = (process.env.TEST_BROWSER || 'chrome').toLowerCase();

async function launchBrowser() {
    let pw;
    try { pw = require('playwright-core'); } catch (_) { return null; }
    if (NAME === 'firefox' || NAME === 'webkit') {
        try { return await pw[NAME].launch(); } catch (_) { return null; }
    }
    for (const channel of ['chrome', 'msedge']) {
        try { return await pw.chromium.launch({ channel }); } catch (_) { /* sıradaki */ }
    }
    return null;
}

/**
 * Playwright'ın Windows/Linux WebKit derlemesinde pushManager.getSubscription() hiç dönmüyor ve sayfayı kilitliyor
 * (gerçek Safari Web Push'u destekler). Orada abonelik yokmuş gibi davranılır; push akışı Chromium'da test ediliyor.
 */
async function prepareContext(ctx) {
    if (NAME !== 'webkit') return;
    await ctx.addInitScript(() => {
        if (typeof PushManager === 'undefined') return;
        PushManager.prototype.getSubscription = () => Promise.resolve(null);
        PushManager.prototype.subscribe = () => Promise.reject(new Error('test: WebKit derlemesinde push yok'));
    });
}

module.exports = { launchBrowser, prepareContext, BROWSER: NAME, isChromium: !['firefox', 'webkit'].includes(NAME) };
