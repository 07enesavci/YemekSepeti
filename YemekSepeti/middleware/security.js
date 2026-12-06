const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const crypto = require('crypto');

function requireEnv(req, res, next) {
    if (process.env.NODE_ENV !== 'production') return next();
    const required = ['SESSION_SECRET', 'DB_HOST', 'DB_NAME'];
    const missing = required.filter(key => !process.env[key] || process.env[key].trim() === '');
    if (missing.length > 0) {
        console.error('[Security] Eksik env:', missing.join(', '));
        return res.status(500).json({ success: false, message: 'Sunucu yapılandırma hatası.' });
    }
    next();
}

// Başlangıçta eksik/zayıf yapılandırmayı bir kez logla
(function warnMissingOptionalEnv() {
    if (!process.env.CARD_ENCRYPTION_KEY) {
        console.warn('[Security] CARD_ENCRYPTION_KEY tanımlı değil — eski (şifreli saklanan) kayıtlı kartlar ile ödeme yapılamaz.');
    }
    if (process.env.NODE_ENV === 'production' && /degistirin/i.test(process.env.SESSION_SECRET || '')) {
        console.error('[Security] SESSION_SECRET örnek değer — üretimde mutlaka değiştirin!');
    }
})();

/**
 * İstemcinin gerçek IP'si.
 * - RATE_LIMIT_IP_HEADER tanımlıysa (ör. Cloudflare arkasında "cf-connecting-ip") o başlık kullanılır.
 *   UYARI: Bu yalnızca origin sunucuya SADECE o proxy üzerinden erişilebiliyorsa güvenlidir;
 *   doğrudan erişilebiliyorsa başlık sahte gönderilebilir.
 * - Aksi halde Express'in "trust proxy" ayarına (TRUST_PROXY) göre hesaplanan req.ip kullanılır.
 *   X-Forwarded-For'un en soldaki değeri ASLA körü körüne alınmaz (sahte IP ile limit atlatılamaz).
 */
function getClientIp(req) {
    const headerName = (process.env.RATE_LIMIT_IP_HEADER || '').trim().toLowerCase();
    if (headerName) {
        const v = req.headers[headerName];
        if (v) return String(v).split(',')[0].trim();
    }
    return req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
}

// Rate limit anahtarı. Eskiden doğrudan req.socket.remoteAddress kullanılıyordu; IIS/Cloudflare
// arkasında bu adres TÜM istemciler için aynı (proxy / named pipe) olduğundan herkes tek bir
// kovayı paylaşıyordu: birinin 10 hatalı girişi tüm sitenin girişini 15 dk kilitliyordu.
function socketIpKey(req) {
    return getClientIp(req);
}

// Testlerde rate limit kapatılabilir — ama YALNIZCA NODE_ENV=test iken (üretimde env ile kapatılamaz).
const RATE_LIMIT_DISABLED = process.env.NODE_ENV === 'test' && process.env.DISABLE_RATE_LIMIT === 'true';
function shouldSkipRateLimit(req) {
    return RATE_LIMIT_DISABLED || req.method === 'OPTIONS';
}

// Genel API rate limit. Giriş yapmış kullanıcı IP'ye değil kullanıcıya göre sayılır (aynı ofis/NAT
// arkasındakiler birbirinin kotasını yemez); girişsiz istekler IP'ye göre sayılır.
// Admin alan adı sayfaları açılışta 6-8 istek attığı için orada sınır daha yüksektir.
const API_LIMIT_DEFAULT = 200;
const API_LIMIT_ADMIN = 600;
function apiLimitKey(req) {
    const u = req.session && req.session.user;
    if (u && u.id) return 'u:' + u.id;
    return socketIpKey(req);
}
function apiLimitMax(req) {
    try {
        const { getDomainType } = require('./auth');
        if (getDomainType(req) === 'admin') return API_LIMIT_ADMIN;
    } catch (_) {}
    return API_LIMIT_DEFAULT;
}
const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: apiLimitMax,
    keyGenerator: apiLimitKey,
    message: { success: false, message: 'Çok fazla istek. Lütfen biraz bekleyin.' },
    standardHeaders: true,
    legacyHeaders: false,
    validate: false,
    skip: shouldSkipRateLimit
});

// Auth endpoint'leri: 15 dakikada 10 BAŞARISIZ deneme (brute-force önleme).
// Başarılı girişler sayılmaz: aynı IP'yi paylaşan kullanıcılar (ofis, yurt, mobil operatör NAT'ı)
// birbirinin başarılı girişleri yüzünden kilitlenmesin.
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    skipSuccessfulRequests: true,
    keyGenerator: socketIpKey,
    message: { success: false, message: 'Çok fazla giriş denemesi. 15 dakika sonra tekrar deneyin.' },
    standardHeaders: true,
    legacyHeaders: false,
    validate: false,
    skip: shouldSkipRateLimit
});

// Kritik endpoint'ler: 1 dakikada 5 deneme (şifre sıfırlama, kayıt, doğrulama)
const strictLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 5,
    keyGenerator: socketIpKey,
    message: { success: false, message: 'Çok fazla deneme. Lütfen 1 dakika bekleyin.' },
    standardHeaders: true,
    legacyHeaders: false,
    validate: false,
    skip: shouldSkipRateLimit
});

// E-posta doğrulama kodu denemeleri: 6 haneli kod 5 dk geçerli; 5 dakikada 10 deneme.
// (Ayrı kova: kayıt/şifre sıfırlama istekleriyle paylaşılmaz.)
const verifyCodeLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 10,
    keyGenerator: socketIpKey,
    message: { success: false, message: 'Çok fazla doğrulama denemesi. Lütfen birkaç dakika bekleyin.' },
    standardHeaders: true,
    legacyHeaders: false,
    validate: false,
    skip: shouldSkipRateLimit
});

// Belge yükleme (disk yazan uç nokta): 15 dakikada 10 istek
const uploadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    keyGenerator: socketIpKey,
    message: { success: false, message: 'Çok fazla yükleme denemesi. Lütfen biraz bekleyin.' },
    standardHeaders: true,
    legacyHeaders: false,
    validate: false,
    skip: shouldSkipRateLimit
});

// Excel export endpoint'leri: her biri DB'de ağır bir sorgu + dosya üretimi tetikler.
// 5 dakikada 10 istekle sınırlandırarak art arda tetiklenen export'ların sunucuyu
// (DB bağlantı havuzu + CPU) zorlamasının önüne geçer.
const exportLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 10,
    keyGenerator: socketIpKey,
    message: { success: false, message: 'Çok fazla rapor indirme isteği. Lütfen birkaç dakika bekleyin.' },
    standardHeaders: true,
    legacyHeaders: false,
    validate: false,
    skip: shouldSkipRateLimit
});

// CSRF token oluştur ve doğrula (Double-Submit Cookie pattern)
function generateCsrfToken() {
    return crypto.randomBytes(32).toString('hex');
}

function csrfProtection(req, res, next) {
    // GET, HEAD, OPTIONS — salt okuma, CSRF gerekmez
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        if (req.session && !req.session.csrfToken) {
            req.session.csrfToken = generateCsrfToken();
        }
        if (req.session) res.locals.csrfToken = req.session.csrfToken;
        return next();
    }

    // Dış servis geri dönüşleri — muaf. (csrfProtection /api altına bağlı olduğu için req.path '/auth/...' olur;
    // eski kontrol req.path üzerinden '/api/...' arıyordu ve hiç eşleşmiyordu → originalUrl kullanılır.)
    //  - Google OAuth: state parametresi ile korunur
    //  - iyzico 3DS geri dönüşü: bankadan çapraz site POST; sonuç sunucudan iyzico'ya sorularak doğrulanır
    const fullPath = String(req.originalUrl || req.url || '').split('?')[0];
    if (fullPath.startsWith('/api/auth/google/')) return next();
    if (req.method === 'POST' && fullPath === '/api/payments/iyzico/3ds/callback') return next();

    // ── Katman 1: CSRF Token eşleşmesi (double-submit, birincil koruma) ──
    const sessionToken = req.session && req.session.csrfToken;
    const requestToken =
        (req.headers && req.headers['x-csrf-token']) ||
        (req.body && req.body._csrf) ||
        (req.query && req.query._csrf);

    if (sessionToken && requestToken && sessionToken === requestToken) {
        return next(); // ✅ Token eşleşti
    }

    // ── Katman 2: Origin / Referer same-site doğrulaması ──────────
    // ÖNEMLİ: Origin/Referer VARSA ve FARKLI site ise → oturum açık olsa bile
    // kesin CSRF kabul edilir ve reddedilir. Eskiden "req.session.user varsa serbest"
    // mantığı vardı; bu, token taşımayan cross-origin isteklerin (örn. saldırgan
    // sayfasından fetch + ele geçmiş/yan-kanal cookie) geçmesine yol açıyordu.
    // Artık tek koruma SameSite=Lax değil; origin doğrulaması da zorunlu.
    const origin  = (req.headers && req.headers['origin'])  || '';
    const referer = (req.headers && req.headers['referer']) || '';
    const host    = ((req.headers && req.headers['host']) || '').split(':')[0].toLowerCase();

    const getRootDomain = require('../lib/cookieDomain').rootDomainOf;
    const isSameSite = (value) => {
        try {
            const hn = new URL(value).hostname.toLowerCase();
            return hn === host || getRootDomain(hn) === getRootDomain(host);
        } catch (_) {
            return false; // ayrıştırılamayan origin/referer → güvenli tarafta reddet
        }
    };

    const denyCsrf = () => res.status(403).json({
        success: false,
        message: 'Güvenlik doğrulaması başarısız. Sayfayı yenileyip tekrar deneyin.'
    });

    if (origin) {
        return isSameSite(origin) ? next() : denyCsrf();   // farklı origin → reddet
    }
    if (referer) {
        return isSameSite(referer) ? next() : denyCsrf();  // farklı referer → reddet
    }

    // ── Origin ve Referer YOK ─────────────────────────────────────
    // Tarayıcı, cross-site fetch/XHR'de Origin başlığını DAİMA gönderir ve
    // SameSite=Lax cookie'yi cross-site POST'ta zaten göndermez. Dolayısıyla
    // başlıksız istek tarayıcı kaynaklı bir CSRF değildir (server-to-server veya
    // same-origin gezinme). Oturum açıksa izin ver, yoksa reddet.
    if (req.session && req.session.user) {
        return next();
    }
    return denyCsrf();
}

// CSRF token endpoint'i (frontend'den alınır)
function csrfTokenRoute(req, res) {
    if (!req.session.csrfToken) {
        req.session.csrfToken = generateCsrfToken();
    }
    const token = req.session.csrfToken;
    // Session'ı explicit kaydet — production'da timing sorununu önler
    req.session.save((err) => {
        if (err) console.error('[CSRF] Session save hatası:', err);
        res.json({ token });
    });
}

/** Her yanıt için tek kullanımlık CSP nonce'u. Şablonlarda: <script nonce="<%= cspNonce %>"> */
function cspNonce(req, res, next) {
    res.locals.cspNonce = crypto.randomBytes(18).toString('base64');
    next();
}

function helmetMiddleware() {
    return helmet({
        contentSecurityPolicy: {
            directives: {
                defaultSrc: ["'self'"],
                // 'unsafe-inline' ve CDN host'ları YOK: yalnızca kendi dosyalarımız ve nonce taşıyan etiketler çalışır.
                // (CDN host'una izin vermek, o CDN'deki HERHANGİ bir pakete izin vermektir.)
                scriptSrc: ["'self'", (req, res) => `'nonce-${res.locals.cspNonce}'`, "https://static.cloudflareinsights.com"],
                scriptSrcAttr: ["'none'"],
                // Satır içi style="" yasak; JS'in element.style ile yazması (CSSOM) CSP'den etkilenmez
                styleSrc: ["'self'", (req, res) => `'nonce-${res.locals.cspNonce}'`, "https://fonts.googleapis.com", "https://unpkg.com"],
                styleSrcAttr: ["'none'"],
                fontSrc: ["'self'", "https://fonts.gstatic.com", "https://unpkg.com"],
                imgSrc: ["'self'", "data:", "https:", "http:", "blob:"],
                connectSrc: ["'self'",
                    // Eski Safari 'self' içine ws/wss'i dahil etmez
                    (req) => { const h = String(req.headers.host || ''); return /^[\w.:-]+$/.test(h) ? `wss://${h}` : "'self'"; },
                    "https://nominatim.openstreetmap.org", "https://router.project-osrm.org", "https://*.tile.openstreetmap.org",
                    "https://cloudflareinsights.com"
                ],
                mediaSrc: ["'self'"],
                workerSrc: ["'self'", "blob:"],
                frameSrc: ["'self'", "https://www.openstreetmap.org"],
                objectSrc: ["'none'"],
                baseUri: ["'self'"],
                // http üzerinde çalışan geliştirme/test ortamında Safari (WebKit) tüm alt istekleri https'e yükseltip
                // siteyi tamamen bozuyordu (Chrome/Firefox localhost'u muaf tutar). Canlıda (HTTPS) açık kalır.
                upgradeInsecureRequests: process.env.NODE_ENV === 'production' ? [] : null
            }
        },
        crossOriginEmbedderPolicy: false
    });
}

module.exports = {
    requireEnv,
    apiLimiter,
    authLimiter,
    strictLimiter,
    verifyCodeLimiter,
    uploadLimiter,
    exportLimiter,
    csrfProtection,
    csrfTokenRoute,
    helmetMiddleware,
    cspNonce,
    getClientIp
};
