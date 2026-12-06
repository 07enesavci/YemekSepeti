try {
    const express = require("express");
    const path = require("path");
    const session = require("express-session");
    const expressLayouts = require('express-ejs-layouts');
    const fs = require('fs');
    const http = require('http');
    const net = require('net');
    const { Server: SocketIOServer } = require('socket.io');
    const app = express();
    require("dotenv").config();
    const { isGoogleOAuthConfigured } = require("./config/google-oauth");

    // IIS / Cloudflare proxy arkasında req.ip ve X-Forwarded-For doğru çalışsın (rate-limit 520 hatasını önler)
    // TRUST_PROXY: uygulama ile istemci arasındaki proxy sayısı (IIS=1, Cloudflare+IIS=2). Varsayılan 1.
    const _trustProxy = parseInt(process.env.TRUST_PROXY || '1', 10);
    app.set("trust proxy", Number.isFinite(_trustProxy) && _trustProxy >= 0 ? _trustProxy : 1);
    // X-Powered-By başlığı tüm yanıtlardan kaldır (helmet sadece normal yanıtları kapatır; hata handler'ı atlar)
    app.disable('x-powered-by');

    // Global io objesi - routes dosyalarından erişilebilir
    global.io = null;

    // --- LOGLAMA (rotasyon: 14 gün, günlük dosya) ---
    const { writeLog, debugLog } = require('./config/logger');

    // --- HATA VE UYARI YÖNETİMİ ---
    const originalEmitWarning = process.emitWarning;
    process.emitWarning = function(warning, type, code, ctor) {
        if (type === 'DeprecationWarning' && (warning && warning.toString().includes('Buffer()'))) {
            return;
        }
        return originalEmitWarning.apply(process, arguments);
    };

    // BİLİNÇLİ TERCİH: yakalanmamış istisna loglanır, süreç kapatılmaz. Kapatmak (Node önerisi) kaynağı
    // bilinmeyen tekrarlayan bir hatada (ör. bulut MySQL bağlantı kopması → dinleyicisiz 'error') IISNode
    // altında çök-yeniden başla döngüsüne ve canlı sipariş socket'lerinin kopmasına yol açabilir.
    // Bu loglar düzenli izlenmeli; görülen her kaynak yerinde yakalanmalı.
    process.on('uncaughtException', (error) => {
        writeLog('ERROR', 'Uncaught Exception', { message: error && error.message, stack: error && error.stack });
        console.error('Uncaught Exception:', error);
    });

    process.on('unhandledRejection', (reason, promise) => {
        writeLog('ERROR', 'Unhandled Rejection', { 
            reason: reason ? reason.toString() : 'unknown',
            stack: reason && reason.stack ? reason.stack : 'no stack'
        });
    });

    // --- VERİTABANI: şema hazırlığı (model tabloları + migration'lar) ---
    // Eskiden her açılışta ~20 ALTER TABLE çalışıyordu (ve liste iki kez kopyalanmıştı).
    // Artık lib/migrator.js bekleyen migration'ları bir kez çalıştırıp schema_migrations'a kaydediyor.
    global.__schemaReady = false;
    try {
        const { sequelize } = require("./models");
        const { prepareDatabase } = require('./lib/migrator');
        const { approveAllSellersOnStartupIfEnabled } = require('./config/sequelize');
        prepareDatabase(sequelize, { log: (m) => writeLog('INFO', m) })
            .then(async (ran) => {
                await approveAllSellersOnStartupIfEnabled();
                global.__schemaReady = true;
                writeLog('INFO', 'Veritabanı hazır', { migrations: ran });
                console.log(`✅ Veritabanı hazır (${ran.length} yeni migration)`);
            })
            .catch((err) => {
                writeLog('ERROR', 'Veritabanı hazırlama hatası', { error: err.message });
                console.error("❌ Veritabanı hazırlama hatası:", err.message);
            });
    } catch (err) {
        writeLog('ERROR', 'Sequelize modülü yüklenemedi', { error: err.message });
    }

    // --- VIEW ENGINE VE LAYOUT ---
    let viewsPath;
    try {
        viewsPath = path.resolve(__dirname, 'views');
        if (!fs.existsSync(viewsPath)) {
            writeLog('ERROR', 'Views klasörü bulunamadı', { path: viewsPath });
        } else {
            app.use(expressLayouts);
            app.set('layout', 'layouts/main');
            app.set('view engine', 'ejs');
            app.set('views', viewsPath);
            writeLog('INFO', 'Views klasörü yüklendi', { path: viewsPath });
        }
    } catch (err) {
        writeLog('ERROR', 'EJS yapılandırma hatası', { error: err.message });
    }

    // --- LOGLAMA MIDDLEWARE ---
    app.use((req, res, next) => {
        try {
            const startTime = Date.now();
            res.on('finish', () => {
                try {
                    const duration = Date.now() - startTime;
                    const logData = {
                        method: req.method,
                        url: req.url,
                        statusCode: res.statusCode,
                        duration: `${duration}ms`,
                        // Rate limit ile aynı kaynak: proxy arkasında req.ip ara geçidin IP'si olabilir
                        ip: require('./middleware/security').getClientIp(req)
                    };
                    const level = res.statusCode >= 500 ? 'ERROR' : res.statusCode >= 400 ? 'WARN' : 'INFO';
                    writeLog(level, `${req.method} ${req.path} - ${res.statusCode}`, logData);
                } catch (logError) {}
            });
            next();
        } catch (middlewareError) {
            next();
        }
    });

    // --- CORS VE HEADERLAR ---
    // Güvenli CORS: production domain'leri + localhost + env'den extra
    const _buildCorsAllowList = () => {
        const extra = (process.env.ALLOWED_ORIGINS || '').split(',').map(o => o.trim()).filter(Boolean);
        const buyerDomain  = process.env.BUYER_DOMAIN  || 'evlezzetleri.site';
        const partnerDomain = process.env.PARTNER_DOMAIN || `partner.${buyerDomain}`;
        const adminDomain  = process.env.ADMIN_DOMAIN  || `admin.${buyerDomain}`;
        const productionOrigins = [
            `https://${buyerDomain}`, `http://${buyerDomain}`,
            `https://${partnerDomain}`, `http://${partnerDomain}`,
            `https://${adminDomain}`, `http://${adminDomain}`
        ];
        const devOrigins = [
            'http://localhost:3000', 'http://localhost:3001', 'http://localhost:3002',
            'http://127.0.0.1:3000', 'http://127.0.0.1:3001', 'http://127.0.0.1:3002',
            'http://partner.localhost:3000', 'http://admin.localhost:3000',
            'http://partner.localhost:3001', 'http://admin.localhost:3001'
        ];
        return new Set([...devOrigins, ...productionOrigins, ...extra]);
    };
    const _corsAllowSet = _buildCorsAllowList();

    // Socket.IO CORS için de kullanılır
    const _isCorsAllowed = (origin) => {
        if (!origin) return true; // same-origin veya server-to-server
        if (_corsAllowSet.has(origin)) return true;
        // Üretim: ALLOWED_ORIGINS env'de tanımlı değilse localhost dışına izin verme
        return false;
    };

    app.use((req, res, next) => {
        const origin = req.headers.origin;
        if (origin && _isCorsAllowed(origin)) {
            res.header("Access-Control-Allow-Origin", origin);
            res.header("Access-Control-Allow-Credentials", "true");
            res.header("Vary", "Origin");
        }
        res.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
        res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization, X-CSRF-Token");
        if (req.method === "OPTIONS") return res.sendStatus(200);
        next();
    });

    // Base64 belge yükleme (4 belge x 5MB) 2MB'a sığmaz: o uç gövdesini kendisi, oturum/rol
    // kontrolünden SONRA daha yüksek limitle ayrıştırır (routes/api/auth/documents.js).
    const jsonParser = express.json({ limit: '2mb' });
    app.use((req, res, next) => (
        req.method === 'POST' && req.path === '/api/auth/submit-documents-json' ? next() : jsonParser(req, res, next)
    ));
    app.use(express.urlencoded({ extended: true, limit: '2mb' }));

    // Express 5 uyumu:
    // - req.query her erişimde URL'den yeniden ayrıştırılan bir getter; aşağıdaki temizlik ve
    //   express-validator sanitizer'ları üzerine yazamaz (değişiklik sessizce kaybolur).
    //   İstek başına bir kez ayrıştırıp yazılabilir bir özellik yapıyoruz.
    // - Gövdesiz isteklerde req.body artık undefined (Express 4'te {}); route'lar {} varsayıyor.
    // - HTTP parametre kirliliği: tekrarlanan parametre (?location=a&location=b) dizi gelir; hiçbir route
    //   dizi beklemiyor ve string metotları (toLowerCase/trim) 500'e düşüyordu. Son değer kullanılır.
    app.use((req, _res, next) => {
        const query = req.query;
        for (const k of Object.keys(query)) {
            if (Array.isArray(query[k])) query[k] = query[k][query[k].length - 1];
        }
        Object.defineProperty(req, 'query', { value: query, writable: true, configurable: true, enumerable: true });
        if (req.body === undefined) req.body = {};
        next();
    });

    // Null byte ve CRLF karakterlerini tüm string alanlardan temizle.
    // Null byte → MySQL/driver'ı çökertiyor (500); CRLF → header injection denemeleri.
    app.use((req, _res, next) => {
        const sanitizeStr = (v) => (typeof v === 'string' ? v.replace(/[\x00\r\n]/g, '') : v); // eslint-disable-line no-control-regex -- null byte bilerek siliniyor
        const sanitizeObj = (obj) => {
            if (!obj || typeof obj !== 'object') return;
            for (const k of Object.keys(obj)) {
                if (typeof obj[k] === 'string') obj[k] = sanitizeStr(obj[k]);
                else if (obj[k] && typeof obj[k] === 'object') sanitizeObj(obj[k]);
            }
        };
        if (req.body) sanitizeObj(req.body);
        if (req.query) sanitizeObj(req.query);
        next();
    });

    // Konum popup'ını panel/domain bazlı global kontrol et
    app.use((req, res, next) => {
        const host = String((req.headers && req.headers.host) || '').split(':')[0].toLowerCase();
        const pathName = String(req.path || '').toLowerCase();
        const isPanelHost = host.includes('admin') || host.includes('partner');
        const isPanelPath = pathName.startsWith('/admin') || pathName.startsWith('/seller') || pathName.startsWith('/courier');
        const isAuthPath = pathName === '/login' || pathName === '/register' || pathName === '/forgot-password' || pathName === '/reset-password' || pathName.startsWith('/auth/') || pathName.startsWith('/register/documents');
        res.locals.enableDeliveryModal = !(isPanelHost || isPanelPath || isAuthPath);
        res.locals.isAdminDomain = host.includes('admin');
        next();
    });

    // --- PWA: manifest.json ve sw.js EN BAŞTA (session/DB'den önce; production 404 önleme) ---
    const manifestPath = path.resolve(__dirname, 'public', 'manifest.json');
    const swPath = path.resolve(__dirname, 'public', 'sw.js');
    const robotsPath = path.resolve(__dirname, 'public', 'robots.txt');
    app.get('/robots.txt', (req, res) => {
        res.set('Cache-Control', 'public, max-age=86400');
        // helmet bu handler'dan SONRA eklendiği için nosniff'i burada manuel set ediyoruz.
        res.set('X-Content-Type-Options', 'nosniff');
        res.type('text/plain');
        if (fs.existsSync(robotsPath)) {
            res.sendFile(robotsPath);
        } else {
            res.send('User-agent: *\nDisallow: /admin\nDisallow: /partner\nDisallow: /api/\nAllow: /\n');
        }
    });

    app.get('/manifest.json', (req, res) => {
        res.set('Cache-Control', 'public, max-age=0');
        res.type('application/manifest+json');
        if (fs.existsSync(manifestPath)) {
            res.sendFile(manifestPath);
        } else {
            res.json({ name: 'Ev Lezzetleri', short_name: 'Ev Lezzetleri', start_url: '/', display: 'standalone', icons: [] });
        }
    });
    app.get('/sw.js', (req, res) => {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        res.type('application/javascript');
        if (fs.existsSync(swPath)) {
            res.sendFile(swPath);
        } else {
            res.send('self.addEventListener("install",function(e){self.skipWaiting();});self.addEventListener("activate",function(e){e.waitUntil(self.clients.claim());});');
        }
    });

    // --- FAVICON ---
    const faviconSvgPath = path.resolve(__dirname, 'public', 'favicon.svg');
    const faviconPngPath = path.resolve(__dirname, 'public', 'favicon.png');
    app.get('/favicon.svg', (req, res) => {
        res.set('Cache-Control', 'public, max-age=86400');
        if (fs.existsSync(faviconSvgPath)) return res.type('image/svg+xml').sendFile(faviconSvgPath);
        res.status(404).end();
    });
    app.get('/favicon.png', (req, res) => {
        res.set('Cache-Control', 'public, max-age=86400');
        if (fs.existsSync(faviconPngPath)) return res.type('image/png').sendFile(faviconPngPath);
        res.status(404).end();
    });
    app.get('/favicon.ico', (req, res) => {
        if (fs.existsSync(faviconPngPath)) return res.type('image/png').sendFile(faviconPngPath);
        res.status(204).end();
    });

    // --- SESSION YAPILANDIRMASI ---
    let sessionStore = null;
    if (process.env.NODE_ENV === 'production' || process.env.USE_MYSQL_SESSION === 'true') {
        let mysqlSessionModule = null;
        try {
            // express-mysql-session daha stabildir, yoksa connect-mysql2 dener
            try {
                mysqlSessionModule = require.resolve('express-mysql-session');
            } catch(e) {
                mysqlSessionModule = require.resolve('connect-mysql2');
            }
        } catch (resolveError) {}
        
        if (mysqlSessionModule) {
            try {
                const MySQLStore = require(mysqlSessionModule)(session);
                const sessionDbSsl = require('./config/dbSsl').getDbSslConfig();
                const storeConfig = {
                    host: process.env.DB_HOST || 'localhost',
                    port: parseInt(process.env.DB_PORT, 10) || 3306,
                    user: process.env.DB_USER || 'root',
                    password: process.env.DB_PASSWORD || '',
                    database: process.env.DB_NAME || 'yemek_sepeti',
                    createTableIfNotExists: true,
                    ...(sessionDbSsl ? { ssl: sessionDbSsl } : {}),
                    connectionLimit: 10,
                    charset: 'utf8mb4'
                };
                sessionStore = new MySQLStore(storeConfig);
            } catch (error) {
                writeLog('WARN', 'MySQL Session Store başlatılamadı', { error: error.message });
            }
        }
    }

    // Oturum süresi: normal kullanıcılar 4 saat, admin 1 saat (login sırasında ayarlanır)
    const SESSION_MAX_AGE_DEFAULT = 4 * 60 * 60 * 1000;  // 4 saat
    const SESSION_MAX_AGE_ADMIN   = 1 * 60 * 60 * 1000;  // 1 saat
    const SESSION_MAX_AGE_REMEMBER = 30 * 24 * 60 * 60 * 1000; // 30 gün (beni hatırla)
    global.SESSION_MAX_AGE_DEFAULT = SESSION_MAX_AGE_DEFAULT;
    global.SESSION_MAX_AGE_ADMIN   = SESSION_MAX_AGE_ADMIN;
    global.SESSION_MAX_AGE_REMEMBER = SESSION_MAX_AGE_REMEMBER;

    // Tüm subdomain'lerde session paylaşımı için cookie domain
    // COOKIE_DOMAIN (yoksa BUYER_DOMAIN) → .example.com ; .com.tr gibi uzantılar lib/cookieDomain.js'te tanınır
    const _rootDomain = require('./lib/cookieDomain').getCookieDomain();

    // Üretimde SESSION_SECRET yoksa ya da örnek değerdeyse sunucu AÇILMAZ (bilinen bir anahtarla
    // oturum çerezi imzalanırsa herkes sahte oturum üretebilir). Geliştirmede yedek değer kullanılır.
    if (process.env.NODE_ENV === 'production') {
        const s = (process.env.SESSION_SECRET || '').trim();
        if (!s || /degistirin/i.test(s)) {
            console.error('[Security] SESSION_SECRET tanımlı değil veya örnek değerde — üretimde sunucu başlatılamaz.');
            process.exit(1);
        }
    }

    const sessionConfig = {
        name: 'ys-sid',
        secret: process.env.SESSION_SECRET || 'gizli-anahtar-degistirin',
        resave: false,
        saveUninitialized: false,
        store: sessionStore || undefined,
        cookie: {
            // 'auto': trust proxy + req.secure'a göre belirlenir.
            // Gerçek HTTPS (prod, reverse-proxy arkası) → Secure cookie;
            // düz HTTP (yerel admin.localhost geliştirme) → Secure değil, böylece
            // tarayıcı/oturum cookie'si gönderilir ve giriş kalıcı olur.
            // NODE_ENV=production iken düz HTTP üzerinde Secure cookie hiç set edilmiyordu;
            // bu yüzden admin girişi "başarılı" dönüp oturum hemen kayboluyordu.
            secure: 'auto',
            httpOnly: true,
            sameSite: 'lax',
            maxAge: SESSION_MAX_AGE_DEFAULT,
            // Tüm subdomain'lerin (admin./partner.) session paylaşımı için kök domain.
            // localhost'ta _rootDomain undefined → host-only cookie (admin.localhost'a özel).
            domain: _rootDomain
        }
    };

    // Bellek sızıntısı uyarısını gizle
    const originalWarn = console.warn;
    console.warn = function(...args) {
        if (args[0] && typeof args[0] === 'string' && args[0].includes('MemoryStore')) return;
        originalWarn.apply(console, args);
    };

    // Session middleware örneği — hem HTTP route'larında hem Socket.IO'da paylaşılır
    let sessionMiddlewareInstance;
    try {
        sessionMiddlewareInstance = session(sessionConfig);
        app.use(sessionMiddlewareInstance);
    } catch (sessionError) {
        sessionMiddlewareInstance = (req, res, next) => { req.session = {}; next(); };
        app.use(sessionMiddlewareInstance);
    }
    console.warn = originalWarn;

    // --- LOCALS MIDDLEWARE ---
    app.use((req, res, next) => {
        try {
            res.locals.user = req.session ? (req.session.user || null) : null;
            res.locals.path = req.path;
            res.locals.cartCount = 0;
            next();
        } catch (error) {
            next();
        }
    });

    // Satıcı/Kurye onay durumunu güncelle.
    // Not: statik dosya ve socket isteklerinde DB sorgusu çalıştırma; aksi halde bağlantı havuzu dolup
    // JS/CSS dosyaları 500 dönebilir ve panelde canlı güncelleme bozulur.
    app.use(async (req, res, next) => {
        try {
            const p = req.path || '';
            const isStaticOrSocketRequest =
                p.startsWith('/assets') ||
                p.startsWith('/public') ||
                (p.startsWith('/uploads') && !p.startsWith('/uploads/merchants')) ||
                p.startsWith('/socket.io') ||
                p === '/manifest.json' ||
                p === '/sw.js' ||
                p === '/robots.txt' ||
                p === '/favicon.ico';
            if (isStaticOrSocketRequest) return next();

            // Askıya alınmış / silinmiş kullanıcıların açık oturumlarını düşür.
            // Her istekte DB'ye gitmemek için kontrol oturum başına en fazla 60 sn'de bir yapılır.
            if (req.session && req.session.isAuthenticated && req.session.user && req.session.user.id) {
                const ACTIVE_CHECK_INTERVAL_MS = 60 * 1000;
                const lastCheck = req.session.activeCheckedAt || 0;
                if (Date.now() - lastCheck > ACTIVE_CHECK_INTERVAL_MS) {
                    const { User } = require('./models');
                    const dbUser = await User.findByPk(req.session.user.id, { attributes: ['id', 'is_active'] });
                    if (!dbUser || dbUser.is_active === false || dbUser.is_active === 0) {
                        req.session.user = null;
                        req.session.isAuthenticated = false;
                        res.locals.user = null;
                        return next();
                    }
                    req.session.activeCheckedAt = Date.now();
                }
            }

            const user = res.locals.user;
            if (user && user.role === 'seller') {
                const { Seller } = require('./models');
                let seller = user.sellerId ? await Seller.findByPk(user.sellerId) : null;
                if (!seller) {
                    seller = await Seller.findOne({ where: { user_id: user.id } });
                }
                if (user.sellerId && !seller) {
                    req.session.user = null;
                    req.session.isAuthenticated = false;
                    res.locals.user = null;
                    return next();
                }
                if (seller && req.session && req.session.user) {
                    req.session.user.sellerId = seller.id;
                    const approved = !!seller.is_active;
                    req.session.user.sellerApproved = approved;
                    res.locals.user = { ...user, sellerId: seller.id, sellerApproved: approved };
                } else if (!seller) {
                    res.locals.user = { ...user, sellerApproved: false };
                }
            } else if (user && user.role === 'courier') {
                const { Courier } = require('./models');
                const courier = await Courier.findOne({ where: { user_id: user.id } });
                if (!courier) {
                    res.locals.user = { ...user, courierId: null, courierApproved: false };
                    if (req.session && req.session.user) {
                        req.session.user.courierId = null;
                        req.session.user.courierApproved = false;
                    }
                    return next();
                }
                const approved = !!courier.is_active;
                res.locals.user = { ...user, courierId: courier.id, courierApproved: approved };
                if (req.session && req.session.user) {
                    req.session.user.courierId = courier.id;
                    req.session.user.courierApproved = approved;
                }
            }
            next();
        } catch (err) {
            next();
        }
    });

    const {
        requireRole,
        requireSellerApproved,
        requireCourierApproved,
        enforceRoleDomain,
        getDomainType,
        restrictPanelNavigation,
        blockShoppingApisOnPanelHosts
    } = require('./middleware/auth');
    const { requireEnv, apiLimiter, helmetMiddleware, cspNonce, csrfProtection, csrfTokenRoute } = require('./middleware/security');

    app.use(restrictPanelNavigation);
    app.use(requireEnv);
    app.use(cspNonce);
    // /assets adreslerine dosya sürümü eklenir: Cloudflare önbelleği deploy sonrası eski JS vermesin
    app.use(require('./lib/assetVersion').assetVersionMiddleware);
    app.use(helmetMiddleware());
    app.use(enforceRoleDomain);
    app.use('/api', apiLimiter);

    // CSRF token endpoint (giriş yapmamış kullanıcılar dahil herkes alabilir)
    app.get('/api/csrf-token', csrfTokenRoute);
    // Tüm durum değiştiren API isteklerine CSRF koruması
    app.use('/api', csrfProtection);

    // Partner/Admin domainlerinde giriş yoksa sadece login ekranına izin ver.
    app.use((req, res, next) => {
        try {
            const domainType = getDomainType(req);
            const isRestrictedDomain = domainType === 'partner' || domainType === 'admin';
            if (!isRestrictedDomain) return next();

            const isAuthed = !!(req.session && req.session.isAuthenticated && req.session.user);
            if (isAuthed) return next();

            const p = req.path || '';
            const isLoginPage = p === '/login';
            const isRegisterPage = p === '/register';
            const isAuthApi = p.startsWith('/api/auth/');
            const isPasswordResetPage = p === '/forgot-password' || p === '/reset-password';
            const isStaticAsset =
                p.startsWith('/assets') ||
                p.startsWith('/public') ||
                (p.startsWith('/uploads') && !p.startsWith('/uploads/merchants')) ||
                p.startsWith('/socket.io') ||
                p === '/manifest.json' ||
                p === '/sw.js' ||
                p === '/robots.txt' ||
                p === '/favicon.ico' ||
                p === '/favicon.png' ||
                p === '/favicon.svg';

            if (isLoginPage || isStaticAsset) return next();
            // Partner kök adresi: giriş/kayıt yönlendiren "Partner portalı" karşılama sayfası (girişsiz görülür)
            if (domainType === 'partner' && p === '/') return next();
            if (domainType === 'partner' && (isRegisterPage || isAuthApi || isPasswordResetPage)) return next();
            if (domainType === 'admin' && isAuthApi) {
                // Admin domainde kayıt endpointleri kapalı; sadece login/logout/me izinli.
                const allowedAdminAuthPaths = new Set(['/api/auth/login', '/api/auth/logout', '/api/auth/me']);
                if (allowedAdminAuthPaths.has(p)) return next();
            }

            if (p.startsWith('/api/')) {
                return res.status(401).json({ success: false, message: 'Önce giriş yapmalısınız.', redirect: '/login' });
            }
            return res.redirect('/login');
        } catch (_) {
            return next();
        }
    });

    // --- HEALTH CHECK (yük dengeleyici / izleme) ---
    const healthHandler = (req, res) => {
        res.status(200).json({ ok: true, ready: !!global.__schemaReady, timestamp: new Date().toISOString(), service: 'ev-lezzetleri' });
    };
    app.get('/health', healthHandler);
    app.get('/api/health', healthHandler);

    // --- API ROUTE'LARI (statik dosyalardan önce; böylece /api/sellers vb. kesin eşleşir) ---
    app.use(blockShoppingApisOnPanelHosts);
    app.use('/api/auth', require('./routes/api/auth'));
    app.use('/api/address', require('./routes/api/address'));
    const routeFiles = [
        "/api/sellers", "/api/seller", "/api/orders",
        "/api/admin", "/api/cart", "/api/courier", "/api/buyer", "/api/upload",
        "/api/notifications", "/api/favorites", "/api/reviews", "/api/push",
        "/api/feedback", "/api/payments"
    ];

    routeFiles.forEach(route => {
        try {
            const routePath = path.resolve(__dirname, `routes${route}.js`);
            if (fs.existsSync(routePath)) {
                const routeModule = require(routePath);
                if (routeModule) {
                    app.use(route, routeModule);
                    writeLog('INFO', `Route yüklendi: ${route}`, { path: routePath });
                } else {
                    writeLog('ERROR', `Route modülü geçersiz: ${route}`, { path: routePath, moduleType: typeof routeModule });
                }
            } else {
                writeLog('ERROR', `Route dosyası bulunamadı: ${route}`, { path: routePath });
            }
        } catch (error) {
            writeLog('ERROR', `Route yüklenirken hata: ${route}`, {
                error: error.message,
                stack: error.stack,
                path: path.resolve(__dirname, `routes${route}.js`)
            });
            // Testte sessizce yutulursa bozuk route dosyası 404'e düşer ve testler yanlışlıkla geçer
            if (process.env.NODE_ENV === 'test') throw error;
        }
    });

    // --- STATİK DOSYALAR (API route'larından sonra) ---
    const assetsPath = path.resolve(__dirname, 'assets');
    if (fs.existsSync(assetsPath)) app.use('/assets', express.static(assetsPath));

    const uploadsPath = path.resolve(__dirname, 'public', 'uploads');
    if (!fs.existsSync(uploadsPath)) {
        try { fs.mkdirSync(uploadsPath, { recursive: true }); } catch (err) {}
    }

    // GÜVENLİK: Satıcı/kurye kimlik belgeleri (public/uploads/merchants) yalnızca admin/super_admin/support'a açıktır.
    // Bu kontrol TÜM static middleware'lerden ÖNCE çalışmalıdır; aksi halde express.static(publicPath)
    // dosyayı /uploads/merchants/... veya /public/uploads/merchants/... yolundan yetkisiz sunar.
    // Yol; URL-decode (%6D → m), ters bölü, '..' ve büyük/küçük harf (Windows dosya sistemi) varyasyonlarına
    // karşı normalize edilerek kontrol edilir.
    const MERCHANT_DOC_PATH_RE = /^\/(public\/)?uploads\/merchants(\/|$)/i;
    const MERCHANT_DOC_ALLOWED_EXT = new Set(['.pdf', '.jpg', '.jpeg', '.png']);
    app.use((req, res, next) => {
        let decoded;
        try {
            decoded = decodeURIComponent(req.path || '');
        } catch (_) {
            return res.status(400).send('Geçersiz istek.');
        }
        const normalized = path.posix.normalize(decoded.replace(/\\/g, '/'));
        if (!MERCHANT_DOC_PATH_RE.test(normalized)) return next();

        const isAuthed = !!(req.session && req.session.isAuthenticated && req.session.user);
        if (!isAuthed) return res.status(401).json({ success: false, message: 'Bu belgeye erişim için giriş yapmanız gerekiyor.' });
        const role = req.session.user.role;
        if (!['admin', 'super_admin', 'support'].includes(role)) {
            return res.status(403).json({ success: false, message: 'Bu belgelere erişim izniniz yok.' });
        }
        // Yalnızca belge türleri sunulur — .html/.svg gibi tarayıcıda script çalıştırabilecek
        // dosyalar (ör. eski yüklemelerden kalan polyglot dosyalar) hiçbir koşulda servis edilmez.
        const ext = path.extname(normalized).toLowerCase();
        if (!MERCHANT_DOC_ALLOWED_EXT.has(ext)) {
            return res.status(404).json({ success: false, message: 'Belge bulunamadı.' });
        }
        const fileName = path.basename(normalized);
        const filePath = path.join(uploadsPath, 'merchants', fileName);
        if (!fs.existsSync(filePath)) {
            return res.status(404).json({ success: false, message: 'Belge bulunamadı.' });
        }
        res.set('Cache-Control', 'private, no-store');
        res.set('X-Content-Type-Options', 'nosniff');
        return res.sendFile(filePath);
    });

    const publicPath = path.resolve(__dirname, 'public');
    if (fs.existsSync(publicPath)) {
        // /public/* erişimi korunurken robots.txt, manifest.json, favicon gibi root dosyalar doğrudan erişilebilir
        app.use('/public', express.static(publicPath));
        app.use(express.static(publicPath, { index: false }));
    }
    app.use('/uploads', express.static(uploadsPath));

    // Socket.IO client library manual serve (npm paketinden)
    app.get('/socket.io/socket.io.js', (req, res) => {
        try {
            const socketIOClientPath = path.resolve(__dirname, 'node_modules/socket.io-client/dist/socket.io.min.js');
            if (fs.existsSync(socketIOClientPath)) {
                res.sendFile(socketIOClientPath);
            } else {
                res.status(404).send('Socket.IO client library not found');
            }
        } catch (err) {
            res.status(500).send('Error loading Socket.IO client library');
        }
    });

    // --- SAYFA ROUTE'LARI ---
    app.get("/", (req, res) => {
        try {
            const domainType = getDomainType(req);
            if (domainType === 'partner' && !(req.session && req.session.user)) {
                const port = process.env.PORT || 3000;
                const buyerDomain = String(process.env.BUYER_DOMAIN || 'localhost').split(',')[0].trim();
                const storefrontUrl =
                    process.env.PUBLIC_STOREFRONT_URL ||
                    (buyerDomain.includes('localhost') || buyerDomain === '127.0.0.1'
                        ? `http://${buyerDomain}:${port}/`
                        : `https://${buyerDomain}/`);
                return res.render("common/partner-landing", {
                    title: "Partner Portalı",
                    pageCss: "auth.css",
                    enableDeliveryModal: false,
                    storefrontUrl
                });
            }
            res.render("index", { title: "Ana Sayfa", pageCss: "home.css", pageJs: "home.js" });
        } catch (error) {
            renderError(res, error, "Ana Sayfa");
        }
    });

    app.get("/login", (req, res) => {
        try {
            const domainType = getDomainType(req);
            const authType = domainType === 'admin' ? 'admin' : (domainType === 'partner' ? 'partner' : 'buyer');
            const enableDeliveryModal = !(domainType === 'admin' || domainType === 'partner');
            res.render("common/login", { title: "Giriş Yap", pageCss: "auth.css", pageJs: "auth.js", authType, enableDeliveryModal, googleOAuthEnabled: isGoogleOAuthConfigured() });
        } 
        catch (error) { renderError(res, error, "Login"); }
    });

    app.get("/register", (req, res) => {
        try {
            const domainType = getDomainType(req);
            if (domainType === 'admin') {
                return res.redirect('/login');
            }
            const authType = domainType === 'admin' ? 'admin' : (domainType === 'partner' ? 'partner' : 'buyer');
            const enableDeliveryModal = !(domainType === 'admin' || domainType === 'partner');
            res.render("common/register", { title: "Kayıt Ol", pageCss: "auth.css", pageJs: "auth.js", authType, enableDeliveryModal, googleOAuthEnabled: isGoogleOAuthConfigured() });
        } 
        catch (error) { renderError(res, error, "Register"); }
    });

    app.get("/auth/google-coming-soon", (req, res) => {
        try {
            const intent = req.query.intent === 'register' ? 'register' : 'login';
            const statusTitle = intent === 'register' ? 'Google ile Kayıt Yakında' : 'Google ile Giriş Yakında';
            const backUrl = intent === 'register' ? '/register' : '/login';
            const backButtonText = intent === 'register' ? 'Kayıt Ekranına Dön' : 'Giriş Ekranına Dön';

            res.render("common/google-auth-coming-soon", {
                title: statusTitle,
                pageCss: "auth.css",
                statusTitle,
                backUrl,
                backButtonText
            });
        } catch (error) {
            renderError(res, error, "Google Auth Bilgi");
        }
    });

    app.get("/register/documents", requireRole(['seller', 'courier']), async (req, res) => {
        try {
            const user = req.session && req.session.user;
            if (!user || (user.role !== 'seller' && user.role !== 'courier')) return res.redirect('/');
            const { Seller, Courier } = require('./models');
            const documentsPageLocals = {
                title: "Belgeleri Yükleyin",
                pageCss: "auth.css",
                role: user.role,
                documentsOnlyNav: true,
                isPartnerDomain: getDomainType(req) === 'partner',
                enableDeliveryModal: false
            };
            if (user.role === 'seller') {
                const seller = await Seller.findOne({ where: { user_id: user.id }, attributes: ['id'] });
                if (seller) return res.redirect(302, `/seller/${seller.id}/dashboard`);
                return res.render("common/register-documents", documentsPageLocals);
            }
            const courier = await Courier.findOne({ where: { user_id: user.id }, attributes: ['id'] });
            if (courier) return res.redirect(302, `/courier/${courier.id}/dashboard`);
            return res.render("common/register-documents", documentsPageLocals);
        } catch (err) {
            renderError(res, err, "Belgeler");
        }
    });

    app.get("/about", (req, res) => res.render("common/about", { title: "Hakkımızda" }));
    app.get("/contact", (req, res) => res.render("common/contact", { title: "İletişim" }));
    app.get("/terms", (req, res) => res.render("common/terms", { title: "Kullanım Koşulları" }));
    app.get("/forgot-password", (req, res) => res.render("common/forgot-password", { title: "Şifremi Unuttum", pageCss: "auth.css", pageJs: "auth.js", enableDeliveryModal: false }));
    app.get("/reset-password", (req, res) => res.render("common/reset-password", { title: "Şifre Sıfırla", pageCss: "auth.css", pageJs: "auth.js", enableDeliveryModal: false }));

    // --- ALICI (BUYER) ROUTE'LARI ---
    app.get("/buyer/cart", requireRole('buyer'), (req, res) => res.render("buyer/cart", { title: "Sepetim", pageCss: "cart.css", pageJs: "cart.js" }));
    app.get("/buyer/checkout", requireRole('buyer'), (req, res) => res.render("buyer/checkout", { title: "Ödeme", pageCss: "checkout.css", pageJs: "checkout.js" }));
    app.get("/buyer/orders", requireRole('buyer'), (req, res) => res.render("buyer/orders", { title: "Siparişlerim", pageCss: "orders.css", pageJs: "orders.js", user: req.session.user || null }));
    app.get("/buyer/order-confirmation/:orderId", requireRole('buyer'), (req, res) => res.render("buyer/order-confirmation", { title: "Sipariş Onayı", pageCss: "order-confirmation.css", orderId: req.params.orderId }));
    app.get("/buyer/profile", requireRole('buyer'), (req, res) => res.render("buyer/profile", { title: "Profilim", pageCss: "profile.css", pageJs: "profile.js", user: req.session.user || null }));
    app.get("/buyer/addresses", requireRole('buyer'), (req, res) => res.render("buyer/addresses", { title: "Adreslerim", pageCss: "profile.css", pageJs: "addresses.js", user: req.session.user || null }));
    app.get("/buyer/security", requireRole('buyer'), (req, res) => res.render("buyer/security", { title: "Güvenlik", pageCss: "profile.css", pageJs: "security.js", user: req.session.user || null }));
    app.get("/buyer/wallet", requireRole('buyer'), (req, res) => res.render("buyer/wallet", { title: "Cüzdan & Kuponlar", pageCss: "profile.css", pageJs: "wallet.js", user: req.session.user || null }));
    app.get("/buyer/favorites", requireRole('buyer'), (req, res) => res.render("buyer/favorites", { title: "Favori Restoranlar", pageCss: "profile.css", pageJs: "favorites.js", user: req.session.user || null }));
    app.get("/buyer/feedback", requireRole('buyer'), (req, res) => res.render("buyer/feedback", { title: "Öneri & Şikayet", pageCss: "profile.css", pageJs: "feedback.js", user: req.session.user || null }));
    app.get("/buyer/seller-profile/:id", (req, res) => res.render("buyer/seller-profile", { title: "Satıcı Profili", pageCss: "seller-profile.css", pageJs: "seller-profile.js", sellerId: req.params.id }));
    app.get("/buyer/:id/profile", requireRole('buyer'), (req, res) => res.render("buyer/profile", { title: "Profilim", pageCss: "profile.css", pageJs: "profile.js", user: req.session.user || null, buyerId: req.params.id }));

    // --- SATICI (SELLER) ROUTE'LARI ---
    app.get("/seller/pending-approval", requireRole('seller'), async (req, res) => {
        try {
            const { Seller } = require('./models');
            const sellerId = req.session && req.session.user && req.session.user.sellerId;
            if (!sellerId) {
                return res.render("common/seller-pending", {
                    title: "Satıcı kaydı",
                    pageCss: "auth.css",
                    pendingNoSeller: true
                });
            }
            const seller = await Seller.findByPk(sellerId);
            if (seller && seller.is_active) return res.redirect('/seller/dashboard');
            res.render("common/seller-pending", { title: "Başvuru Değerlendiriliyor", pageCss: "auth.css" });
        } catch (err) {
            renderError(res, err, "Bekleme");
        }
    });
    app.get("/seller/dashboard", requireRole('seller'), requireSellerApproved, (req, res) => res.render("seller/dashboard", { title: "Satıcı Paneli", pageCss: "seller-dashboard.css", pageJs: "seller.js" }));
    app.get("/seller/orders", requireRole('seller'), requireSellerApproved, (req, res) => res.render("seller/orders", { title: "Gelen Siparişler", pageCss: "seller-orders.css", pageJs: "seller.js" }));
    app.get("/seller/menu", requireRole('seller'), requireSellerApproved, (req, res) => res.render("seller/menu", { title: "Menü Yönetimi", pageCss: "seller-menu.css", pageJs: "seller.js" }));
    app.get("/seller/earnings", requireRole('seller'), requireSellerApproved, (req, res) => res.render("seller/earnings", { title: "Kazanç Raporları", pageCss: "seller-earnings.css", pageJs: "seller.js" }));
    app.get("/seller/profile", requireRole('seller'), requireSellerApproved, (req, res) => res.render("seller/profile", { title: "Restoran Profili", pageCss: "seller-profile.css", pageJs: "seller.js" }));
    app.get("/seller/coupons", requireRole('seller'), requireSellerApproved, (req, res) => res.render("seller/coupons", { title: "Kupon Yönetimi", pageCss: "seller-dashboard.css", pageJs: "seller.js" }));
    app.get("/seller/uzak-mesafe", requireRole('seller'), requireSellerApproved, (req, res) => res.render("seller/uzak-mesafe", { title: "Uzak Mesafe Kargo Menüsü", pageCss: "seller-menu.css", pageJs: "seller.js" }));
    app.get("/seller/own-couriers", requireRole('seller'), requireSellerApproved, (req, res) => res.render("seller/own-couriers", { title: "Kurye Yönetimi", pageCss: "seller-dashboard.css", pageJs: "seller.js" }));
    app.get("/seller/reviews", requireRole('seller'), requireSellerApproved, (req, res) => res.render("seller/reviews", { title: "Müşteri Yorumları", pageCss: "seller-dashboard.css", pageJs: "seller.js" }));
    app.get("/seller/:id/reviews", requireRole('seller'), requireSellerApproved, requireSelfSeller, (req, res) => res.render("seller/reviews", { title: "Müşteri Yorumları", pageCss: "seller-dashboard.css", pageJs: "seller.js", sellerId: req.params.id }));
    app.get("/seller/feedback", requireRole('seller'), requireSellerApproved, (req, res) => res.render("seller/feedback", { title: "Öneri & Şikayet", pageCss: "seller-dashboard.css", pageJs: "feedback.js" }));

    // URL :id parametresi session'daki seller ID ile eşleşmeli (IDOR önlemi)
    function requireSelfSeller(req, res, next) {
        const urlId = parseInt(req.params.id, 10);
        const sessionId = req.session && req.session.user && req.session.user.sellerId;
        if (!sessionId || urlId !== parseInt(sessionId, 10)) {
            const correctId = sessionId || '';
            return res.redirect('/seller/' + correctId + '/dashboard');
        }
        next();
    }

    app.get("/seller/:id/dashboard", requireRole('seller'), requireSellerApproved, requireSelfSeller, (req, res) => res.render("seller/dashboard", { title: "Satıcı Paneli", pageCss: "seller-dashboard.css", pageJs: "seller.js", sellerId: req.params.id }));
    app.get("/seller/:id/orders", requireRole('seller'), requireSellerApproved, requireSelfSeller, (req, res) => res.render("seller/orders", { title: "Gelen Siparişler", pageCss: "seller-orders.css", pageJs: "seller.js", sellerId: req.params.id }));
    app.get("/seller/:id/menu", requireRole('seller'), requireSellerApproved, requireSelfSeller, (req, res) => res.render("seller/menu", { title: "Menü Yönetimi", pageCss: "seller-menu.css", pageJs: "seller.js", sellerId: req.params.id }));
    app.get("/seller/:id/earnings", requireRole('seller'), requireSellerApproved, requireSelfSeller, (req, res) => res.render("seller/earnings", { title: "Kazanç Raporları", pageCss: "seller-earnings.css", pageJs: "seller.js", sellerId: req.params.id }));
    app.get("/seller/:id/profile", requireRole('seller'), requireSellerApproved, requireSelfSeller, (req, res) => res.render("seller/profile", { title: "Restoran Profili", pageCss: "seller-profile.css", pageJs: "seller.js", sellerId: req.params.id }));
    app.get("/seller/:id/coupons", requireRole('seller'), requireSellerApproved, requireSelfSeller, (req, res) => res.render("seller/coupons", { title: "Kupon Yönetimi", pageCss: "seller-dashboard.css", pageJs: "seller.js", sellerId: req.params.id }));
    app.get("/seller/:id/uzak-mesafe", requireRole('seller'), requireSellerApproved, requireSelfSeller, (req, res) => res.render("seller/uzak-mesafe", { title: "Uzak Mesafe Kargo Menüsü", pageCss: "seller-menu.css", pageJs: "seller.js", sellerId: req.params.id }));
    app.get("/seller/:id/own-couriers", requireRole('seller'), requireSellerApproved, requireSelfSeller, (req, res) => res.render("seller/own-couriers", { title: "Kurye Yönetimi", pageCss: "seller-dashboard.css", pageJs: "seller.js", sellerId: req.params.id }));
    app.get("/seller/:id/feedback", requireRole('seller'), requireSellerApproved, requireSelfSeller, (req, res) => res.render("seller/feedback", { title: "Öneri & Şikayet", pageCss: "seller-dashboard.css", pageJs: "feedback.js", sellerId: req.params.id }));

    // --- KURYE (COURIER) ROUTE'LARI ---
    app.get("/courier/pending-approval", requireRole('courier'), async (req, res) => {
        try {
            const { Courier } = require('./models');
            const userId = req.session && req.session.user && req.session.user.id;
            if (!userId) return res.redirect('/');
            const courier = await Courier.findOne({ where: { user_id: userId } });
            if (courier && courier.is_active) return res.redirect('/courier/dashboard');
            res.render("common/courier-pending", { title: "Başvuru Değerlendiriliyor", pageCss: "auth.css" });
        } catch (err) {
            renderError(res, err, "Bekleme");
        }
    });
    // URL :id parametresi session'daki kullanıcıyla eşleşmeli (IDOR önlemi)
    function requireSelfCourier(req, res, next) {
        const urlId = parseInt(req.params.id, 10);
        // URL'deki :id couriers.id'dir (users.id'ye geri düşülmez — iki farklı ID alanı karıştırılmaz)
        const sessionId = req.session && req.session.user && req.session.user.courierId;
        if (!sessionId) return res.redirect('/courier/pending-approval');
        if (urlId !== parseInt(sessionId, 10)) {
            return res.redirect('/courier/' + sessionId + '/dashboard');
        }
        next();
    }

    app.get("/courier/:id/dashboard", requireRole('courier'), requireCourierApproved, requireSelfCourier, (req, res) => res.render("courier/dashboard", { title: "Kurye Paneli", pageCss: "courier.css", pageJs: "courier.js", courierId: req.params.id }));
    app.get("/courier/:id/available", requireRole('courier'), requireCourierApproved, requireSelfCourier, (req, res) => res.render("courier/available", { title: "Müsait Siparişler", pageCss: "courier.css", pageJs: "courier.js", courierId: req.params.id }));
    app.get("/courier/:id/history", requireRole('courier'), requireCourierApproved, requireSelfCourier, (req, res) => res.render("courier/history", { title: "Teslimat Geçmişi", pageCss: "courier.css", pageJs: "courier.js", courierId: req.params.id }));
    app.get("/courier/:id/profile", requireRole('courier'), requireCourierApproved, requireSelfCourier, (req, res) => res.render("courier/profile", { title: "Kurye Profili", pageCss: "courier.css", pageJs: "courier.js", courierId: req.params.id }));
    app.get("/courier/:id/reports", requireRole('courier'), requireCourierApproved, requireSelfCourier, (req, res) => res.render("courier/reports", { title: "Raporlar", pageCss: "courier.css", pageJs: "courier.js", courierId: req.params.id }));
    app.get("/courier/:id/feedback", requireRole('courier'), requireCourierApproved, requireSelfCourier, (req, res) => res.render("courier/feedback", { title: "Öneri & Şikayet", pageCss: "courier.css", pageJs: "feedback.js", courierId: req.params.id }));

    // ID'siz kurye URL'leri için otomatik yönlendirme (F5 / manuel URL ihtiyacını azaltır)
    app.get("/courier/dashboard", requireRole('courier'), requireCourierApproved, (req, res) => {
        const courierId = req.session?.user?.courierId;
        if (!courierId) return res.redirect("/courier/pending-approval");
        return res.redirect(`/courier/${courierId}/dashboard`);
    });
    app.get("/courier/available", requireRole('courier'), requireCourierApproved, (req, res) => {
        const courierId = req.session?.user?.courierId;
        if (!courierId) return res.redirect("/courier/pending-approval");
        return res.redirect(`/courier/${courierId}/available`);
    });
    app.get("/courier/history", requireRole('courier'), requireCourierApproved, (req, res) => {
        const courierId = req.session?.user?.courierId;
        if (!courierId) return res.redirect("/courier/pending-approval");
        return res.redirect(`/courier/${courierId}/history`);
    });
    app.get("/courier/profile", requireRole('courier'), requireCourierApproved, (req, res) => {
        const courierId = req.session?.user?.courierId;
        if (!courierId) return res.redirect("/courier/pending-approval");
        return res.redirect(`/courier/${courierId}/profile`);
    });
    app.get("/courier/feedback", requireRole('courier'), requireCourierApproved, (req, res) => {
        const courierId = req.session?.user?.courierId;
        if (!courierId) return res.redirect("/courier/pending-approval");
        return res.redirect(`/courier/${courierId}/feedback`);
    });
    app.get("/courier/reports", requireRole('courier'), requireCourierApproved, (req, res) => {
        const courierId = req.session?.user?.courierId;
        if (!courierId) return res.redirect("/courier/pending-approval");
        return res.redirect(`/courier/${courierId}/reports`);
    });

    // --- ADMIN ROUTE'LARI ---
    app.get("/admin/users", requireRole(['admin','super_admin','support']), (req, res) => res.render("admin/user-management", { title: "Kullanıcı Yönetimi", pageCss: "admin.css", pageJs: "admin.js" }));
    app.get("/admin/orders", requireRole(['admin','super_admin','support']), (req, res) => res.render("admin/orders", { title: "Sipariş Yönetimi", pageCss: "admin.css", pageJs: "admin.js" }));
    app.get("/admin/feedback", requireRole(['admin','super_admin','support']), (req, res) => res.render("admin/feedback", { title: "Öneri & Şikayet", pageCss: "admin.css", pageJs: "admin.js" }));
    app.get("/admin/coupons", requireRole(['admin','super_admin','support']), (req, res) => res.render("admin/coupons", { title: "Kupon Yönetimi", pageCss: "admin.css", pageJs: "admin.js" }));
    app.get("/admin/sellers", requireRole(['admin','super_admin','support']), (req, res) => res.render("admin/sellers", { title: "Satıcı Onayları", pageCss: "admin.css", pageJs: "admin.js" }));
    app.get("/admin/all-sellers", requireRole(['admin','super_admin','support']), (req, res) => res.render("admin/all-sellers", { title: "Tüm Satıcılar", pageCss: "admin.css", pageJs: "admin.js" }));
    app.get("/admin/couriers", requireRole(['admin','super_admin','support']), (req, res) => res.render("admin/couriers", { title: "Kurye Onayları", pageCss: "admin.css", pageJs: "admin.js" }));
    app.get("/admin/all-couriers", requireRole(['admin','super_admin','support']), (req, res) => res.render("admin/all-couriers", { title: "Tüm Kuryeler", pageCss: "admin.css", pageJs: "admin.js" }));
    app.get("/admin/menu-control", requireRole(['admin','super_admin','support']), (req, res) => res.render("admin/menu-control", { title: "Menü Kontrol", pageCss: "admin.css", pageJs: "admin.js" }));
    app.get("/admin/uzak-mesafe-menu-control", requireRole(['admin','super_admin','support']), (req, res) => res.render("admin/menu-control", { title: "Uzak Mesafe Menü Kontrol", pageCss: "admin.css", pageJs: "admin.js", uzakMesafe: true }));
    app.get("/admin/reports", requireRole(['admin','super_admin','support']), (req, res) => res.render("admin/reports", { title: "Raporlar", pageCss: "admin.css", pageJs: "admin.js" }));
    app.get("/admin/review-requests", requireRole(['admin','super_admin','support']), (req, res) => res.render("admin/review-requests", { title: "Dükkan Yorumları", pageCss: "admin.css", pageJs: "admin.js" }));
    app.get("/admin/withdrawals", requireRole(['admin','super_admin']), (req, res) => res.render("admin/withdrawals", { title: "Para Çekme Talepleri", pageCss: "admin.css" }));
    app.get("/admin/settings", requireRole(['admin','super_admin']), (req, res) => res.render("admin/settings", { title: "Ayarlar", pageCss: "admin.css", pageJs: "admin.js" }));

    // --- HATA YAKALAMA FONKSİYONLARI ---
    function renderError(res, error, pageName) {
        writeLog('ERROR', `${pageName} render hatası`, { error: error.message, stack: error.stack });
        // Stack trace hiçbir zaman kullanıcıya gösterilmez
        try {
            return res.status(500).render('common/500', { layout: false, title: 'Sunucu Hatası' });
        } catch (_) {
            res.status(500).send('<h1>500 - Sunucu Hatası</h1><p>Bir hata oluştu. Lütfen daha sonra tekrar deneyin.</p>');
        }
    }

    // --- 404 VE GENEL HATA YAKALAMA ---
    app.use((req, res) => {
        if (!req.path.includes('.well-known')) writeLog('WARN', `404: ${req.url}`);
        if (req.path.startsWith('/api/')) {
            return res.status(404).json({ success: false, message: 'Kaynak bulunamadı.' });
        }
        try {
            res.status(404).render('common/404', { layout: false });
        } catch (_) {
            res.status(404).send('<h1>404 - Sayfa Bulunamadı</h1>');
        }
    });

    app.use((err, req, res, next) => {
        // Body çok büyük (express.json limit aşıldı)
        if (err.type === 'entity.too.large' || err.status === 413) {
            if (req.path.startsWith('/api/')) {
                return res.status(413).json({ success: false, message: 'İstek boyutu çok büyük.' });
            }
            return res.status(413).send('<h1>413 - İstek Çok Büyük</h1>');
        }
        // Bozuk JSON body (body-parser SyntaxError) — farklı body-parser sürümleri farklı property koyar
        if (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && (err.status === 400 || err.statusCode === 400))) {
            if (req.path.startsWith('/api/')) {
                return res.status(400).json({ success: false, message: 'Geçersiz JSON formatı.' });
            }
            return res.status(400).send('<h1>400 - Geçersiz İstek</h1>');
        }
        writeLog('ERROR', 'Server error occurred', { message: err.message, stack: err.stack, url: req.url });
        // Hiçbir koşulda stack trace veya detaylı hata mesajı gösterilmez
        if (req.path.startsWith('/api/')) {
            return res.status(500).json({ success: false, message: 'Sunucu hatası. Lütfen daha sonra tekrar deneyin.' });
        }
        try {
            res.status(500).render('common/500', { layout: false, title: 'Sunucu Hatası' });
        } catch (_) {
            res.status(500).send('<h1>500 - Sunucu Hatası</h1><p>Bir hata oluştu. Lütfen daha sonra tekrar deneyin.</p>');
        }
    });

    // --- SERVER BAŞLATMA (KRİTİK DÜZELTME BURADA YAPILDI) ---
    // IISNode, process.env.PORT içine Named Pipe yolu atar. 
    // Bu yüzden direkt bunu dinlemeliyiz. Karmaşık port kontrollerine gerek yoktur.
    const PORT = process.env.PORT || 3000;

    // HTTP server ve Socket.IO oluştur
    const server = http.createServer(app);
    global.io = new SocketIOServer(server, {
        cors: {
            origin: (origin, callback) => {
                if (_isCorsAllowed(origin)) {
                    callback(null, true);
                } else {
                    callback(new Error('Socket.IO: İzin verilmeyen origin.'));
                }
            },
            credentials: true,
            methods: ["GET", "POST"]
        },
        transports: ['websocket', 'polling']
    });

    // Socket.IO isteklerinde session verisine erişebilmek için aynı session middleware örneğini paylaş
    global.io.engine.use(sessionMiddlewareInstance);

    // Socket.IO authentication middleware — session ile doğrula, handshake.query'e güvenme
    global.io.use((socket, next) => {
        const session = socket.request.session;
        if (!session || !session.user) {
            // Oturum yoksa guest olarak devam et
            socket.userId = 'guest';
            socket.userRole = 'guest';
            return next();
        }
        socket.userId = session.user.id;
        socket.userRole = session.user.role;
        next();
    });

    // Socket.IO connection handling
    global.io.on('connection', (socket) => {
        const userId = socket.userId;
        const userRole = socket.userRole;
        debugLog('Socket.IO bağlantı', { socketId: socket.id, userId, role: userRole || 'unknown' });

        if (userId && userId !== 'guest') {
            // Her kullanıcı kendi user ID ile genel odaya girer
            socket.join(`user-${userId}`);

            if (userRole === 'seller') {
                const sellerRoom = `seller-${userId}`;
                socket.join(sellerRoom);
                debugLog('Socket room', { room: sellerRoom });
            }
            if (userRole === 'courier') {
                const courierRoom = `courier-${userId}`;
                socket.join(courierRoom);
                debugLog('Socket room', { room: courierRoom });
            }
            if (userRole === 'buyer' || userRole === 'user') {
                const buyerRoom = `buyer-${userId}`;
                socket.join(buyerRoom);
                debugLog('Socket room', { room: buyerRoom });
            }
            if (userRole === 'admin' || userRole === 'super_admin' || userRole === 'support') {
                socket.join('admin');
                debugLog('Socket room', { room: 'admin' });
            }
        } else {
            debugLog('Socket guest bağlantı', { socketId: socket.id });
        }

        socket.on('disconnect', () => {
            debugLog('Socket.IO ayrıldı', { socketId: socket.id, userId });
        });

        socket.on('error', (error) => {
            console.error(`Socket.IO error - Socket ID: ${socket.id}:`, error);
        });
    });

    // Zamanlanmış görevler: çalışma saatleri auto-toggle + sipariş timeout
    try {
        const { startScheduledTasks } = require('./lib/scheduledTasks');
        startScheduledTasks();
    } catch (err) {
        console.warn('⚠️ Zamanlanmış görevler başlatılamadı:', err.message);
    }

    const isIisnode = !!process.env.IISNODE_VERSION;
    const isNumericPort = /^\d+$/.test(String(PORT));

    const listenServer = (portToUse) => {
        // Aktif portu CORS allow listesine dinamik olarak ekle (port fallback durumlarında)
        _corsAllowSet.add(`http://localhost:${portToUse}`);
        _corsAllowSet.add(`http://127.0.0.1:${portToUse}`);

        server.once('error', (err) => {
            throw err;
        });
        server.listen(portToUse, () => {
            writeLog('INFO', 'Server başarıyla başlatıldı', {
                port: portToUse,
                mode: isIisnode ? 'IISNode' : 'Standalone',
                nodeVersion: process.version,
                socketIO: 'enabled'
            });
            console.log(`Sunucu ${portToUse} portunda çalışıyor (Socket.IO etkin)...`);
        });
    };

    const findAvailablePort = (startPort, maxAttempts = 5) => {
        return new Promise((resolve) => {
            const tryPort = (port, attemptsLeft) => {
                const tester = net.createServer();

                tester.once('error', () => {
                    tester.close(() => {});
                    if (attemptsLeft > 0) {
                        tryPort(port + 1, attemptsLeft - 1);
                    } else {
                        resolve(startPort);
                    }
                });

                tester.once('listening', () => {
                    tester.close(() => resolve(port));
                });

                tester.listen(port);
            };

            tryPort(startPort, maxAttempts);
        });
    };

    if (!isIisnode && isNumericPort) {
        const requestedPort = Number(PORT);
        findAvailablePort(requestedPort, 10).then((availablePort) => {
            if (availablePort !== requestedPort) {
                writeLog('WARN', 'Port dolu, fallback porta geçiliyor', {
                    fromPort: requestedPort,
                    toPort: availablePort
                });
                console.warn(`Port ${requestedPort} kullanımda. ${availablePort} portu deneniyor...`);
            }
            listenServer(availablePort);
        }).catch((err) => {
            console.error("Port tespit hatası:", err);
            listenServer(requestedPort);
        });
    } else {
        listenServer(PORT);
    }

    module.exports = app;

} catch (startupError) {
    console.error("Kritik başlatma hatası:", startupError);
    const express = require("express");
    const errorApp = express();
    // Stack trace kullanıcıya gösterilmez (dosya yolları / kod yapısı sızmasın); ayrıntı yalnızca sunucu logunda.
    errorApp.use((req, res) => res.status(500).send('<h1>Sunucu geçici olarak kullanılamıyor</h1><p>Lütfen daha sonra tekrar deneyin.</p>'));
    module.exports = errorApp;
}