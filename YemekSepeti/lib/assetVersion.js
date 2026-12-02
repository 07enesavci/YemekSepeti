/**
 * Otomatik önbellek kırma: HTML'deki /assets/... adreslerine dosyanın değişiklik zamanından türetilen ?v= eklenir.
 *
 * Neden: Cloudflare /assets dosyalarını 4 saat önbellekte tutuyor. Sürüm parametresi elle yazılıyordu ve çoğu
 * dosyada hiç yoktu; deploy sonrası tarayıcılar saatlerce eski JS'i yeni HTML/API ile çalıştırıyordu.
 * Artık değişen her dosya deploy anında yeni URL alır, değişmeyenler önbellekte kalır.
 */
const fs = require('fs');
const path = require('path');

const ASSETS_DIR = path.resolve(__dirname, '..', 'assets');
const TTL_MS = 30 * 1000; // dosya sistemine her istekte gidilmez
const cache = new Map();

function versionOf(urlPath) {
    const now = Date.now();
    const hit = cache.get(urlPath);
    if (hit && now - hit.at < TTL_MS) return hit.v;
    let v = '';
    const file = path.resolve(ASSETS_DIR, '.' + urlPath.slice('/assets'.length));
    if (file.startsWith(ASSETS_DIR + path.sep)) {
        try { v = Math.floor(fs.statSync(file).mtimeMs).toString(36); } catch (_) { /* dosya yok: adres olduğu gibi kalır */ }
    }
    cache.set(urlPath, { v, at: now });
    return v;
}

const ASSET_URL = /((?:src|href)=["'])(\/assets\/[^"'?#\s]+)(?:\?v=[^"'#\s]*)?(["'])/g;

function stampAssets(html) {
    return html.replace(ASSET_URL, (m, open, p, close) => {
        const v = versionOf(p);
        return v ? `${open}${p}?v=${v}${close}` : m;
    });
}

/** HTML yanıtlarındaki asset adreslerini damgalar (res.send üzerinden render edilen her sayfa) */
function assetVersionMiddleware(req, res, next) {
    const send = res.send;
    res.send = function (body) {
        if (typeof body === 'string' && /text\/html/.test(String(res.get('Content-Type') || 'text/html')) && body.includes('/assets/')) {
            body = stampAssets(body);
        }
        return send.call(this, body);
    };
    next();
}

module.exports = { assetVersionMiddleware, stampAssets, versionOf };
