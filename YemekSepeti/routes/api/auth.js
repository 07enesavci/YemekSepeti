const express = require("express");
const router = express.Router();
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const multer = require("multer");
const db = require("../../config/database");
const { User, EmailVerificationCode, Seller, Courier, Address } = require("../../models");
const { Op } = require("sequelize");
const { sendVerificationCode, sendPasswordResetLink } = require("../../config/email");
const { validatePassword } = require('../../lib/passwordPolicy');
const { writeLog } = require('../../config/logger');
const { body, validationResult } = require('express-validator');
const { authLimiter, strictLimiter, verifyCodeLimiter, uploadLimiter } = require('../../middleware/security');
const { submitDocumentsJsonValidation, handleValidationErrors: handleValidate } = require('../../middleware/validate');
const { getDomainType, roleAllowedOnDomain } = require('../../middleware/auth');
const { isGoogleOAuthConfigured } = require('../../config/google-oauth');
const { regenerateSession, destroyUserSessions } = require('../../lib/sessionHelper');
const externalUrls = require('../../lib/externalUrls');
const { removeMerchantDocument } = require('../../lib/uploadFiles');

// --- MAGIC BYTES KONTROLÜ (Belge yüklemeleri için) ---
// İzin verilen belge türlerinin magic bytes imzaları (PDF, JPG, PNG)
const DOCUMENT_SIGNATURES = [
    { ext: '.pdf', magic: [0x25, 0x50, 0x44, 0x46] },          // %PDF
    { ext: '.jpg', magic: [0xFF, 0xD8, 0xFF] },                  // JPEG
    { ext: '.png', magic: [0x89, 0x50, 0x4E, 0x47] }            // PNG
];

/** Buffer'ın ilk byte'larına bakarak belge türünü tespit eder; uzantıyı döndürür (bilinmiyorsa null). */
function detectDocumentExt(buf) {
    if (!buf || buf.length < 4) return null;
    for (const sig of DOCUMENT_SIGNATURES) {
        let match = true;
        for (let i = 0; i < sig.magic.length; i++) {
            if (buf[i] !== sig.magic[i]) { match = false; break; }
        }
        if (match) return sig.ext;
    }
    return null;
}

function detectDocumentExtFromFile(filePath) {
    try {
        const fd = fs.openSync(filePath, 'r');
        const buf = Buffer.alloc(8);
        fs.readSync(fd, buf, 0, 8, 0);
        fs.closeSync(fd);
        return detectDocumentExt(buf);
    } catch (_) {
        return null;
    }
}

function removeUploadedFiles(files) {
    if (!files) return;
    for (const fieldFiles of Object.values(files)) {
        for (const f of fieldFiles || []) {
            try { fs.unlinkSync(f.path); } catch (_) {}
        }
    }
}

/**
 * Yüklenen belgeleri magic bytes ile doğrular ve dosya uzantısını İÇERİKTEN üretir.
 * GÜVENLİK: Uzantı kullanıcının verdiği dosya adından ALINMAZ. Eskiden "%PDF<script>..." içerikli
 * "kimlik.html" dosyası magic kontrolünü geçip .html olarak kaydediliyor, admin "Tam Boyut Aç"
 * dediğinde admin domaininde script çalışıyordu (stored XSS).
 * Hata varsa tüm dosyaları siler ve hata mesajı döndürür.
 */
function verifyDocumentFiles(files) {
    if (!files) return null;
    for (const fieldFiles of Object.values(files)) {
        for (const f of fieldFiles) {
            const ext = detectDocumentExtFromFile(f.path);
            if (!ext) {
                removeUploadedFiles(files);
                return `Yüklenen dosya geçerli bir belge değil (${f.fieldname}). Yalnızca PDF, JPG ve PNG kabul edilir.`;
            }
            const finalPath = f.path + ext;
            fs.renameSync(f.path, finalPath);
            f.path = finalPath;
            f.filename = path.basename(finalPath);
        }
    }
    return null;
}

function newDocumentBaseName(fieldName) {
    return `${fieldName}-${Date.now()}-${crypto.randomBytes(12).toString('hex')}`;
}

// --- YARDIMCI FONKSİYONLAR ---
async function hashPassword(password) {
    const salt = await bcrypt.genSalt(10);
    return await bcrypt.hash(password, salt);
}

async function comparePassword(password, hashedPassword) {
    return await bcrypt.compare(password, hashedPassword);
}

function getBaseUrl(req) {
    const configuredBaseUrl = (process.env.BASE_URL || '').trim();
    if (configuredBaseUrl) return configuredBaseUrl.replace(/\/+$/, '');
    // Güvenlik: istemcinin gönderdiği Host header'ına ASLA güvenilmez (Host Header Injection
    // ile şifre sıfırlama linki saldırgan kontrolündeki bir domaine yönlendirilebilir).
    // BASE_URL tanımlı değilse, sunucunun bildiği güvenilir buyer domain'i kullanılır.
    const buyerDomain = (process.env.BUYER_DOMAIN || '').trim();
    if (buyerDomain && !buyerDomain.includes('localhost')) return `https://${buyerDomain}`;
    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    return `${isHttps ? 'https' : 'http'}://${buyerDomain || 'localhost:3000'}`;
}

// Rolüne göre doğru giriş sayfası URL'i (satıcı/kurye → partner, admin → admin, alıcı → buyer).
// Mevcut isteğin protokol ve portunu korur (dev: :3000, prod: standart port).
function loginUrlForRole(req, role) {
    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    const proto = isHttps ? 'https' : 'http';
    const hostHeader = String((req.headers && req.headers.host) || '');
    const portMatch = hostHeader.match(/:(\d+)$/);
    const port = portMatch ? portMatch[0] : ''; // ':3000' veya ''
    const clean = (d) => String(d || '').replace(/^https?:\/\//, '').replace(/\/+$/, '').replace(/:\d+$/, '');

    let domain;
    if (role === 'admin' || role === 'super_admin' || role === 'support') {
        domain = clean(process.env.ADMIN_DOMAIN || 'admin.localhost');
    } else if (role === 'seller' || role === 'courier') {
        domain = clean(process.env.PARTNER_DOMAIN || 'partner.localhost');
    } else {
        domain = clean(process.env.BUYER_DOMAIN || 'localhost');
    }
    return `${proto}://${domain}${port}/login`;
}

function getGoogleOAuthConfig(req) {
    const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
    const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
    const fallbackRedirect = `${getBaseUrl(req)}/api/auth/google/callback`;
    /** Boş bırakılırsa her host (localhost, partner.localhost) için doğru callback kullanılır; Google Console'da her URI yetkilendirilmeli. */
    const redirectUri = ((process.env.GOOGLE_REDIRECT_URI || '').trim() || fallbackRedirect);

    return {
        clientId,
        clientSecret,
        redirectUri,
        configured: isGoogleOAuthConfigured()
    };
}

function parseGoogleOAuthState(state) {
    try {
        const decoded = Buffer.from(String(state), 'base64').toString('utf8');
        const parsed = JSON.parse(decoded);
        if (!parsed || typeof parsed !== 'object') return null;
        return parsed;
    } catch {
        return null;
    }
}

function clearGoogleOAuthSession(req) {
    if (req.session) {
        delete req.session.googleOAuth;
    }
}

function getPostLoginRedirect(userData) {
    if (!userData) return '/';
    if (userData.role === 'admin' || userData.role === 'super_admin' || userData.role === 'support') return '/admin/users';
    if (userData.role === 'seller') {
        if (!userData.sellerId) return '/register/documents';
        if (!userData.sellerApproved) return '/seller/pending-approval';
        if (userData.sellerId) return `/seller/${userData.sellerId}/dashboard`;
        return '/seller/dashboard';
    }
    if (userData.role === 'courier') {
        if (!userData.courierId) return '/register/documents';
        if (!userData.courierApproved) return '/courier/pending-approval';
        return `/courier/${userData.courierId}/dashboard`;
    }
    return '/';
}

async function buildSessionUserData(user) {
    const userData = { id: user.id, email: user.email, fullname: user.fullname, role: user.role };

    try {
        if (user.role === 'seller') {
            const seller = await Seller.findOne({ where: { user_id: user.id } });
            if (seller) {
                userData.sellerId = seller.id;
                userData.sellerApproved = !!seller.is_active;
            } else {
                userData.sellerApproved = false;
            }
        } else if (user.role === 'courier') {
            const courier = await Courier.findOne({ where: { user_id: user.id } });
            if (courier) {
                userData.courierId = courier.id;
                userData.courierApproved = !!courier.is_active;
            } else {
                userData.courierApproved = false;
            }
        }
    } catch (_) {
        // Eski şema/kolon eksikliği nedeniyle login tamamen fail etmesin.
        if (user.role === 'seller') userData.sellerApproved = false;
        if (user.role === 'courier') userData.courierApproved = false;
    }

    return userData;
}

function generateVerificationCode() {
    return (100000 + crypto.randomInt(900000)).toString();
}

async function saveVerificationCode(email, code, type) {
    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + 5);
    const normalizedCode = String(code).trim().replace(/\s+/g, '');
    await EmailVerificationCode.destroy({ where: { email: email, type: type } });
    await EmailVerificationCode.create({
        email: email,
        code: normalizedCode,
        type: type,
        expires_at: expiresAt,
        used: false
    });
}

async function verifyCode(email, code, type) {
    const normalizedCode = String(code).trim().replace(/\s+/g, '');
    const dbCode = await EmailVerificationCode.findOne({
        where: { email: email, code: normalizedCode, type: type, used: false, expires_at: { [Op.gt]: new Date() } }
    });
    if (!dbCode) return false;
    const [claimed] = await EmailVerificationCode.update({ used: true }, { where: { id: dbCode.id, used: false } });
    return claimed === 1;
}

function handleValidationErrors(req, res, next) {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        const msg = errors.array()[0]?.msg || 'Geçersiz veri.';
        return res.status(400).json({ success: false, message: msg });
    }
    next();
}

// --- ROTALAR ---

// LOGIN (rate limit sadece giriş denemeleri için; /me, logout vb. sayılmaz)
router.post("/login", authLimiter, [
    body('email').isString().withMessage('Geçerli bir e-posta girin.').bail().isEmail().withMessage('Geçerli bir e-posta girin.'),
    body('password').isString().withMessage('Şifre gerekli.').bail().notEmpty().withMessage('Şifre gerekli.')
], handleValidationErrors, async (req, res) => {
    const { email, password } = req.body;
    try {
        // User modelinde password defaultScope ile dışlanır; login için withPassword scope'u gerekir.
        const user = await User.scope('withPassword').findOne({
            where: { email },
            attributes: ['id', 'email', 'password', 'fullname', 'phone', 'role', 'is_active']
        });
        if (!user || !(await comparePassword(password, user.password))) {
            return res.status(401).json({ success: false, message: "Hatalı e-posta veya şifre." });
        }
        if (user.is_active === false) {
            return res.status(403).json({ success: false, message: "Hesabınız pasif veya silinmiş görünüyor." });
        }
        const domainType = getDomainType(req);
        if (!roleAllowedOnDomain(user.role, domainType)) {
            return res.status(403).json({ success: false, message: "Bu hesap bu domain üzerinden giriş yapamaz." });
        }
        const userData = await buildSessionUserData(user);

        // Session'ı yenile (oturum sabitleme saldırısını önler)
        await new Promise((resolve, reject) => {
            req.session.regenerate((err) => {
                if (err) return reject(err);
                resolve();
            });
        });

        req.session.user = userData;
        req.session.isAuthenticated = true;
        req.session.loginAt = Date.now();
        req.session.csrfToken = require('crypto').randomBytes(32).toString('hex');

        // Oturum süresini role'e göre ayarla
        const isAdmin = ['admin', 'super_admin', 'support'].includes(user.role);
        if (req.body.remember_me && !isAdmin) {
            req.session.cookie.maxAge = global.SESSION_MAX_AGE_REMEMBER || (30 * 24 * 60 * 60 * 1000);
        } else if (isAdmin) {
            req.session.cookie.maxAge = global.SESSION_MAX_AGE_ADMIN || (60 * 60 * 1000);
        } else {
            req.session.cookie.maxAge = global.SESSION_MAX_AGE_DEFAULT || (4 * 60 * 60 * 1000);
        }

        if (typeof req.session.save === 'function') {
            req.session.save((err) => {
                if (err) console.error("Session save error in login:", err);
                res.json({ success: true, user: userData, csrfToken: req.session.csrfToken });
            });
        } else {
            res.json({ success: true, user: userData, csrfToken: req.session.csrfToken });
        }
    } catch (error) {
        console.error("Login error:", error);
        res.status(500).json({ success: false, message: "Giriş hatası." });
    }
});

function startGoogleOAuth(req, res, intent) {
    const safeIntent = intent === 'register' ? 'register' : 'login';
    const oauthConfig = getGoogleOAuthConfig(req);

    if (!oauthConfig.configured) {
        const page = safeIntent === 'register' ? '/register' : '/login';
        return res.redirect(`${page}?googleError=not_configured`);
    }

    const dt = getDomainType(req);
    if (dt === 'admin') {
        return res.redirect('/login?googleError=not_configured');
    }
    /** partner.* → satıcı/kurye; diğer → alıcı (buyer) akışı */
    const portal = dt === 'partner' ? 'partner' : 'buyer';

    const csrfToken = crypto.randomBytes(24).toString('hex');
    const statePayload = Buffer.from(JSON.stringify({ csrf: csrfToken, intent: safeIntent, portal }), 'utf8').toString('base64');

    req.session.googleOAuth = {
        state: csrfToken,
        intent: safeIntent,
        portal,
        createdAt: Date.now()
    };

    const googleAuthUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    googleAuthUrl.searchParams.set('client_id', oauthConfig.clientId);
    googleAuthUrl.searchParams.set('redirect_uri', oauthConfig.redirectUri);
    googleAuthUrl.searchParams.set('response_type', 'code');
    googleAuthUrl.searchParams.set('scope', 'openid email profile');
    googleAuthUrl.searchParams.set('state', statePayload);
    googleAuthUrl.searchParams.set('prompt', 'select_account');
    googleAuthUrl.searchParams.set('access_type', 'offline');

    return res.redirect(googleAuthUrl.toString());
}

router.get('/google/login', (req, res) => startGoogleOAuth(req, res, 'login'));
router.get('/google/register', (req, res) => startGoogleOAuth(req, res, 'register'));

router.get('/google/callback', async (req, res) => {
    const fallbackIntent = req.session?.googleOAuth?.intent === 'register' ? 'register' : 'login';
    const fallbackPage = fallbackIntent === 'register' ? '/register' : '/login';
    const fallbackWithError = (errorCode) => `${fallbackPage}?googleError=${encodeURIComponent(errorCode)}`;

    try {
        const { code, state, error } = req.query;
        if (error) {
            clearGoogleOAuthSession(req);
            return res.redirect(fallbackWithError('access_denied'));
        }

        if (!code || !state || !req.session?.googleOAuth) {
            clearGoogleOAuthSession(req);
            return res.redirect(fallbackWithError('invalid_state'));
        }

        const parsedState = parseGoogleOAuthState(state);
        const sessionState = req.session.googleOAuth;
        const isStateValid = parsedState && parsedState.csrf && parsedState.csrf === sessionState.state;

        if (!isStateValid) {
            clearGoogleOAuthSession(req);
            return res.redirect(fallbackWithError('invalid_state'));
        }

        // state tek kullanımlık. intent/portal istemcinin düzenleyebildiği state'ten değil, OTURUMDAN okunur;
        // aksi halde portal "partner" yapılarak alıcı domaininde satıcı oturumu açılabiliyordu.
        clearGoogleOAuthSession(req);
        const intent = sessionState.intent === 'register' ? 'register' : 'login';
        const portal = sessionState.portal === 'partner' ? 'partner' : 'buyer';
        const oauthConfig = getGoogleOAuthConfig(req);
        const redirectWithIntentError = (errorCode) => `/${intent}?googleError=${encodeURIComponent(errorCode)}`;

        if (!oauthConfig.configured) {
            clearGoogleOAuthSession(req);
            return res.redirect(redirectWithIntentError('not_configured'));
        }
        const domainTypeCb = getDomainType(req);
        if (domainTypeCb === 'admin') {
            clearGoogleOAuthSession(req);
            return res.redirect('/login?googleError=not_configured');
        }

        const tokenResponse = await fetch(externalUrls.googleToken, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: new URLSearchParams({
                code: String(code),
                client_id: oauthConfig.clientId,
                client_secret: oauthConfig.clientSecret,
                redirect_uri: oauthConfig.redirectUri,
                grant_type: 'authorization_code'
            })
        });

        if (!tokenResponse.ok) {
            clearGoogleOAuthSession(req);
            return res.redirect(redirectWithIntentError('token_exchange_failed'));
        }

        const tokenData = await tokenResponse.json();
        if (!tokenData.access_token) {
            clearGoogleOAuthSession(req);
            return res.redirect(redirectWithIntentError('token_missing'));
        }

        const profileResponse = await fetch(externalUrls.googleUserinfo, {
            headers: {
                Authorization: `Bearer ${tokenData.access_token}`
            }
        });

        if (!profileResponse.ok) {
            clearGoogleOAuthSession(req);
            return res.redirect(redirectWithIntentError('profile_fetch_failed'));
        }

        const profileData = await profileResponse.json();
        const email = String(profileData.email || '').trim().toLowerCase();
        if (!email) {
            clearGoogleOAuthSession(req);
            return res.redirect(redirectWithIntentError('email_missing'));
        }

        // Doğrulanmamış Google e-postası başkasına ait olabilir: hesaba bağlanamaz, hesap açamaz
        if (profileData.email_verified !== true && profileData.email_verified !== 'true') {
            return res.redirect(redirectWithIntentError('email_not_verified'));
        }

        let user = await User.findOne({ where: { email } });

        if (intent === 'login') {
            if (!user) {
                clearGoogleOAuthSession(req);
                return res.redirect('/register?googleError=account_not_found');
            }
            if (portal === 'partner') {
                if (user.role !== 'seller' && user.role !== 'courier') {
                    clearGoogleOAuthSession(req);
                    return res.redirect('/login?googleError=wrong_role_partner');
                }
            } else if (user.role !== 'buyer') {
                clearGoogleOAuthSession(req);
                return res.redirect('/login?googleError=wrong_role_buyer');
            }
        } else {
            if (!user) {
                if (portal === 'partner') {
                    clearGoogleOAuthSession(req);
                    return res.redirect('/register?googleError=partner_use_email');
                }
                const generatedPassword = crypto.randomBytes(32).toString('hex');
                const fallbackName = email.split('@')[0] || 'Google Kullanıcısı';
                const fullname = String(profileData.name || fallbackName).trim().slice(0, 255) || 'Google Kullanıcısı';

                user = await User.create({
                    email,
                    password: await hashPassword(generatedPassword),
                    fullname,
                    role: 'buyer',
                    email_verified: true
                });
            } else {
                if (portal === 'partner') {
                    if (user.role !== 'seller' && user.role !== 'courier') {
                        clearGoogleOAuthSession(req);
                        return res.redirect('/login?googleError=account_not_found');
                    }
                } else if (user.role !== 'buyer') {
                    clearGoogleOAuthSession(req);
                    return res.redirect('/login?googleError=account_not_found');
                }
            }
        }

        if (user.email_verified !== true) {
            await user.update({ email_verified: true });
        }

        if (user.is_active === false) {
            clearGoogleOAuthSession(req);
            return res.redirect('/login?googleError=inactive_account');
        }

        const userData = await buildSessionUserData(user);
        // Session fixation önlemi (googleOAuth state'i de bununla temizlenir)
        await regenerateSession(req);
        req.session.user = userData;
        req.session.isAuthenticated = true;
        req.session.loginAt = Date.now();
        req.session.csrfToken = crypto.randomBytes(32).toString('hex');

        // Partner portal (satıcı/kurye) → partner subdomain'ine yönlendir
        const redirectPath = getPostLoginRedirect(userData);
        if (portal === 'partner' && (userData.role === 'seller' || userData.role === 'courier')) {
            const partnerDomain = process.env.PARTNER_DOMAIN || 'partner.evlezzetleri.site';
            const proto = req.secure || req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
            return res.redirect(`${proto}://${partnerDomain}${redirectPath}`);
        }
        return res.redirect(redirectPath);
    } catch (error) {
        clearGoogleOAuthSession(req);
        return res.redirect(fallbackWithError('oauth_failed'));
    }
});

// REGISTER (Önce kod gönderir)
// Rate limit: dakikada 5 deneme (strictLimiter)
router.post("/register", strictLimiter, [
    // normalizeEmail() KULLANILMAZ: gmail adreslerindeki noktaları silip /verify-email ile uyumsuz
    // hale getiriyordu (ali.veli@gmail.com kayıt olamıyordu). Her yerde aynı: trim + küçük harf.
    body('email').isString().bail().trim().toLowerCase().isEmail().withMessage('Geçerli bir e-posta girin.')
], handleValidationErrors, async (req, res) => {
    const { email } = req.body;
    const GENERIC_MSG = "Eğer bu e-posta geçerliyse, doğrulama kodu gönderildi.";
    try {
        const domainType = getDomainType(req);
        if (domainType === 'admin') {
            return res.status(403).json({ success: false, message: "Admin domaininde kayıt kapalıdır." });
        }

        const existingUser = await User.findOne({ where: { email }, attributes: ['id', 'email'] });
        if (existingUser) {
            // Email adresinin varlığını sızdırma — her zaman aynı mesaj
            return res.json({ success: true, requiresVerification: true, message: GENERIC_MSG });
        }

        const code = generateVerificationCode();
        await saveVerificationCode(email, code, 'registration');
        await sendVerificationCode(email, code, 'registration');

        res.json({ success: true, requiresVerification: true, message: GENERIC_MSG });
    } catch (error) {
        res.status(500).json({ success: false, message: "Kayıt başlatılamadı." });
    }
});

// VERIFY EMAIL & HESAP OLUŞTUR (3. adım: belgeler ayrı sayfada)
router.post("/verify-email", verifyCodeLimiter, [
    body('email').isString().bail().trim().toLowerCase().isEmail().withMessage('Geçerli bir e-posta girin.'),
    body('code').isString().bail().trim().matches(/^\d{6}$/).withMessage('Geçersiz veya süresi dolmuş kod.'),
    body('fullname').isString().bail().trim().isLength({ min: 2, max: 100 }).withMessage('Ad soyad 2-100 karakter olmalıdır.'),
    body('password').isString().withMessage('Şifre gerekli.')
], handleValidationErrors, async (req, res) => {
    const { email, code, fullname, password, role = "buyer" } = req.body;

    try {
        const domainType = getDomainType(req);
        if (domainType === 'admin') {
            return res.status(403).json({ success: false, message: "Admin domaininde kayıt kapalıdır." });
        }
        const isValid = await verifyCode(email, code, 'registration');
        if (!isValid) return res.status(400).json({ success: false, message: "Geçersiz veya süresi dolmuş kod." });

        if (!roleAllowedOnDomain(role, domainType)) {
            return res.status(403).json({ success: false, message: "Bu domain üzerinde bu rol ile kayıt olamazsınız." });
        }
        const pwCheck = validatePassword(password);
        if (!pwCheck.ok) {
            return res.status(400).json({ success: false, message: pwCheck.message });
        }
        const alreadyExists = await User.findOne({ where: { email }, attributes: ['id'] });
        if (alreadyExists) {
            return res.status(400).json({ success: false, message: "Kayıt tamamlanamadı. Bu e-posta ile giriş yapmayı deneyin." });
        }
        const hashedPassword = await hashPassword(password);
        const user = await User.create({
            email,
            password: hashedPassword,
            fullname,
            role,
            email_verified: true
        });

        const userData = { id: user.id, email, fullname, role };
        // Session fixation önlemi: oturum açılırken session ID yenilenir
        await regenerateSession(req);
        req.session.user = userData;
        req.session.isAuthenticated = true;
        req.session.loginAt = Date.now();
        req.session.csrfToken = crypto.randomBytes(32).toString('hex');

        if (role === 'seller' || role === 'courier') {
            return res.status(201).json({
                success: true,
                user: userData,
                needsDocuments: true,
                redirectUrl: '/register/documents',
                csrfToken: req.session.csrfToken
            });
        }

        res.status(201).json({ success: true, user: userData, csrfToken: req.session.csrfToken });
    } catch (error) {
        console.error("Kayıt Hatası:", error);
        res.status(500).json({ success: false, message: "Kayıt tamamlanamadı." });
    }
});

// BELGE YÜKLE (Satıcı/Kurye — 3. adım, giriş yapmış kullanıcı)
// Prod ortamda çalışma dizini farklı olabildiği için absolute path kullan.
const docsUploadDir = path.resolve(__dirname, '..', '..', 'public', 'uploads', 'merchants');
if (!fs.existsSync(docsUploadDir)) fs.mkdirSync(docsUploadDir, { recursive: true });
const documentStorage = multer.diskStorage({
    destination: function (req, file, cb) { cb(null, docsUploadDir); },
    // Uzantısız geçici ad; gerçek uzantı içerik doğrulandıktan sonra verifyDocumentFiles'ta eklenir.
    filename: function (req, file, cb) {
        cb(null, newDocumentBaseName(file.fieldname));
    }
});

const documentsUpload = multer({
    storage: documentStorage,
    limits: {
        // 5MB/dosya: IIS/Cloudflare timeout ve 520 riskini azaltır
        fileSize: 5 * 1024 * 1024,
        files: 5,
        fields: 20
    },
    fileFilter: function (req, file, cb) {
        const okMime = /^(application\/pdf|image\/(jpeg|jpg|png))$/i.test(file.mimetype || '');
        if (!okMime) return cb(new Error('Yalnızca PDF, JPG ve PNG belgeleri yüklenebilir.'));
        cb(null, true);
    }
}).fields([
    { name: 'taxPlate', maxCount: 1 },
    { name: 'idCard', maxCount: 1 },
    { name: 'activityCert', maxCount: 1 },
    { name: 'businessLicense', maxCount: 1 },
    { name: 'driverLicense', maxCount: 1 }
]);

// Belge yüklemeden ÖNCE oturum/rol/tekrar kontrolü: giriş yapmamış biri diske dosya yazamaz
// (eskiden multer auth'tan önce çalıştığı için anonim istekler diski doldurabiliyordu).
async function requireDocumentUploader(req, res, next) {
    try {
        if (!req.session || !req.session.user || !req.session.isAuthenticated) {
            return res.status(401).json({ success: false, message: "Oturum bulunamadı. Lütfen giriş yapın." });
        }
        const { role, id: userId } = req.session.user;
        if (role !== 'seller' && role !== 'courier') {
            return res.status(403).json({ success: false, message: "Bu işlem sadece satıcı veya kurye için geçerlidir." });
        }
        const existing = role === 'seller'
            ? await Seller.findOne({ where: { user_id: userId }, attributes: ['id'] })
            : await Courier.findOne({ where: { user_id: userId }, attributes: ['id'] });
        if (existing) return res.status(400).json({ success: false, message: "Belgeler zaten gönderildi." });
        next();
    } catch (err) {
        return res.status(500).json({ success: false, message: "Belgeler yüklenemedi." });
    }
}

router.post("/submit-documents", uploadLimiter, requireDocumentUploader, (req, res, next) => {
    documentsUpload(req, res, (err) => {
        if (!err) {
            return next();
        }
        removeUploadedFiles(req.files);
        console.error("[submit-documents] Multer hatası:", err.code || err.message);
        const msg =
            err.code === 'LIMIT_FILE_SIZE'
                ? 'Dosya boyutu çok büyük. Lütfen daha küçük dosya yükleyin.'
                : (err.message || 'Dosya yükleme hatası.');
        return res.status(400).json({ success: false, message: msg });
    });
}, async (req, res) => {
    // Başarısız her yanıtta yüklenen dosyaları diskte bırakma
    const origStatus = res.status.bind(res);
    res.status = (code) => {
        if (code >= 400) removeUploadedFiles(req.files);
        return origStatus(code);
    };
    try {
        const { role } = req.session.user;
        const userId = req.session.user.id;
        const files = req.files || {};

        // Magic bytes doğrulaması: yüklenen belgeler gerçek PDF/JPG/PNG mı?
        const magicErr = verifyDocumentFiles(files);
        if (magicErr) {
            return res.status(400).json({ success: false, message: magicErr });
        }
        const getPath = (name) => (files[name] && files[name][0] && files[name][0].path) ? `/uploads/merchants/${path.basename(files[name][0].path)}` : null;

        if (role === 'seller') {
            const existing = await Seller.findOne({ where: { user_id: userId } });
            if (existing) return res.status(400).json({ success: false, message: "Belgeler zaten gönderildi." });
            const user = await User.findByPk(userId);
            if (!user) return res.status(404).json({ success: false, message: "Kullanıcı bulunamadı." });
            const taxPlate = getPath('taxPlate');
            const idCard = getPath('idCard');
            const activityCert = getPath('activityCert');
            const businessLicense = getPath('businessLicense');
            if (!taxPlate || !idCard || !activityCert || !businessLicense) {
                return res.status(400).json({ success: false, message: "Satıcı için 4 belge zorunludur." });
            }

            // Adres bilgisi (multipart endpoint için body'den alıyoruz)
            const addrCity = (req.body && req.body.city) || '';
            const addrDistrict = (req.body && req.body.district) || '';
            const addrNeighborhood = (req.body && req.body.neighborhood) || '';
            const addrFull = (req.body && req.body.full_address) || '';
            const locationText = (addrDistrict && addrCity) ? `${addrDistrict}, ${addrCity}` : 'Belirtilmedi';

            const seller = await Seller.create({
                user_id: userId,
                shop_name: user.fullname + "'nın Mutfağı",
                location: locationText,
                is_active: false,
                is_open: true,
                tax_plate: taxPlate,
                id_card: idCard,
                activity_cert: activityCert,
                business_license: businessLicense
            });

            if (addrCity && addrFull) {
                try {
                    const fullAddressText = [addrNeighborhood, addrFull].filter(Boolean).join(', ');
                    await Address.create({
                        user_id: userId,
                        title: 'İşyeri Adresi',
                        full_address: fullAddressText,
                        district: addrDistrict || null,
                        city: addrCity,
                        is_default: true
                    });
                } catch (addrErr) {
                    console.error("[submit-documents] Adres kaydı:", addrErr.message);
                }
            }

            req.session.user.sellerId = seller.id;
            req.session.user.sellerApproved = false;
            writeLog('INFO', 'Satıcı belgeleri kaydedildi', { userId: req.session.user.id });
            return res.status(201).json({ success: true, redirectUrl: '/seller/pending-approval' });
        }

        if (role === 'courier') {
            const existing = await Courier.findOne({ where: { user_id: userId } });
            if (existing) return res.status(400).json({ success: false, message: "Belgeler zaten gönderildi." });
            const idCard = getPath('idCard');
            const driverLicense = getPath('driverLicense');
            if (!idCard || !driverLicense) {
                return res.status(400).json({ success: false, message: "Kurye için Kimlik ve Ehliyet belgeleri zorunludur." });
            }
            const courier = await Courier.create({
                user_id: userId,
                id_card: idCard,
                driver_license: driverLicense,
                is_active: false
            });
            req.session.user.courierId = courier.id;
            req.session.user.courierApproved = false;
            writeLog('INFO', 'Kurye belgeleri kaydedildi', { userId: req.session.user.id });
            return res.status(201).json({ success: true, redirectUrl: '/courier/pending-approval' });
        }

        return res.status(403).json({ success: false, message: "Bu işlem sadece satıcı veya kurye için geçerlidir." });
    } catch (error) {
        if (error.name === 'SequelizeUniqueConstraintError') return res.status(400).json({ success: false, message: "Belgeler zaten gönderildi." });
        console.error("[submit-documents] Hata:", error.message, error.stack);
        res.status(500).json({ success: false, message: "Belgeler yüklenemedi." });
    }
});

// Yöntem 2: JSON ile base64 belge yükleme (multipart 520 alıyorsa kullanılır)
function saveBase64ToFile(fieldName, dataUrlOrBase64, destDir) {
    if (!dataUrlOrBase64 || typeof dataUrlOrBase64 !== 'string') return null;
    const base64 = dataUrlOrBase64.replace(/^data:[^;]+;base64,/, '');
    const buf = Buffer.from(base64, 'base64');
    if (buf.length > 5 * 1024 * 1024) return null;
    // Uzantı istemcinin beyan ettiği MIME'dan değil, içeriğin kendisinden belirlenir
    const ext = detectDocumentExt(buf);
    if (!ext) return null;
    const filename = newDocumentBaseName(fieldName) + ext;
    const fullPath = path.join(destDir, filename);
    fs.writeFileSync(fullPath, buf);
    return '/uploads/merchants/' + filename;
}

router.post("/submit-documents-json", uploadLimiter, requireDocumentUploader, submitDocumentsJsonValidation, handleValidate, async (req, res) => {
    const addr = (req.body && req.body.address) || {};
    if (typeof addr !== 'object' || ['city', 'district', 'neighborhood', 'full_address'].some((k) => addr[k] != null && typeof addr[k] !== 'string')) {
        return res.status(400).json({ success: false, message: "Geçersiz adres bilgisi." });
    }
    // Başarısız her yanıtta yazılan belgeleri diskte bırakma
    const written = [];
    const origStatus = res.status.bind(res);
    res.status = (code) => {
        if (code >= 400) written.splice(0).forEach(removeMerchantDocument);
        return origStatus(code);
    };
    try {
        const role = req.session.user.role;
        const userId = req.session.user.id;
        const docs = (req.body && req.body.documents) || {};
        const saved = {};
        const fieldNames = role === 'seller'
            ? ['taxPlate', 'idCard', 'activityCert', 'businessLicense']
            : ['idCard', 'driverLicense'];
        for (const name of fieldNames) {
            const webPath = saveBase64ToFile(name, docs[name], docsUploadDir);
            if (webPath) { saved[name] = webPath; written.push(webPath); }
        }
        const missing = fieldNames.filter(function(n) { return !saved[n]; });
        if (missing.length > 0) {
            return res.status(400).json({ success: false, message: "Eksik veya geçersiz belge (yalnızca PDF/JPG/PNG): " + missing.join(', ') });
        }
        if (role === 'seller') {
            const existing = await Seller.findOne({ where: { user_id: userId } });
            if (existing) return res.status(400).json({ success: false, message: "Belgeler zaten gönderildi." });
            const user = await User.findByPk(userId);
            if (!user) return res.status(404).json({ success: false, message: "Kullanıcı bulunamadı." });

            // Adres bilgisi
            const addrCity = (addr.city || '').trim();
            const addrDistrict = (addr.district || '').trim();
            const addrNeighborhood = (addr.neighborhood || '').trim();
            const addrFull = (addr.full_address || '').trim();
            const locationText = (addrDistrict && addrCity) ? `${addrDistrict}, ${addrCity}` : 'Belirtilmedi';

            const seller = await Seller.create({
                user_id: userId,
                shop_name: user.fullname + "'nın Mutfağı",
                location: locationText,
                is_active: false,
                is_open: true,
                tax_plate: saved.taxPlate,
                id_card: saved.idCard,
                activity_cert: saved.activityCert,
                business_license: saved.businessLicense
            });

            // Adres kaydı oluştur (başarısız olsa bile satıcı kaydı tamam sayılır)
            if (addrCity && addrFull) {
                try {
                    const fullAddressText = [addrNeighborhood, addrFull].filter(Boolean).join(', ');
                    await Address.create({
                        user_id: userId,
                        title: 'İşyeri Adresi',
                        full_address: fullAddressText,
                        district: addrDistrict || null,
                        city: addrCity,
                        is_default: true
                    });
                } catch (addrErr) {
                    console.error("[submit-documents-json] Adres kaydı:", addrErr.message);
                }
            }

            req.session.user.sellerId = seller.id;
            req.session.user.sellerApproved = false;
            return res.status(201).json({ success: true, redirectUrl: '/seller/pending-approval' });
        }
        if (role === 'courier') {
            const existing = await Courier.findOne({ where: { user_id: userId } });
            if (existing) return res.status(400).json({ success: false, message: "Belgeler zaten gönderildi." });
            const courier = await Courier.create({
                user_id: userId,
                id_card: saved.idCard,
                driver_license: saved.driverLicense,
                is_active: false
            });
            req.session.user.courierId = courier.id;
            req.session.user.courierApproved = false;
            return res.status(201).json({ success: true, redirectUrl: '/courier/pending-approval' });
        }
        return res.status(403).json({ success: false, message: "Bu işlem sadece satıcı veya kurye için geçerlidir." });
    } catch (error) {
        if (error.name === 'SequelizeUniqueConstraintError') return res.status(400).json({ success: false, message: "Belgeler zaten gönderildi." });
        console.error("[submit-documents-json] Hata:", error.message, error.stack);
        res.status(500).json({ success: false, message: "Belgeler yüklenemedi." });
    }
});

// Şifre sıfırlama linkinin geçerlilik süresi (dakika). Kısa tutulur ki e-postaya
// sonradan erişen biri hesabı ele geçiremesin. Tek kaynak — hem DB expiry hem e-posta metni bunu kullanır.
const PASSWORD_RESET_TTL_MINUTES = 15;
const isResetToken = (t) => typeof t === 'string' && /^[a-f0-9]{64}$/.test(t);

// Şifre Sıfırlama - Link Gönder (DB tabanlı tek kullanımlık token, süreli)
// Rate limit: strictLimiter (dakikada 5 deneme)
router.post("/forgot-password", strictLimiter, async (req, res) => {
    const { email } = req.body;
    const GENERIC_OK = "Eğer bu e-posta kayıtlıysa sıfırlama bağlantısı gönderildi.";
    try {
        if (!email || typeof email !== 'string') {
            return res.json({ success: true, message: GENERIC_OK });
        }
        const normalizedEmail = email.trim().toLowerCase();
        const user = await User.findOne({ where: { email: normalizedEmail }, attributes: ['id', 'email', 'role'] });

        // Kullanıcı yoksa da aynı mesaj döndür (email enumeration'ı önler)
        if (!user) {
            return res.json({ success: true, message: GENERIC_OK });
        }

        // Tek kullanımlık rastgele token oluştur
        const resetToken = crypto.randomBytes(32).toString('hex');
        const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MINUTES * 60 * 1000);

        // Token'ı kaydet — tablo yapısına göre en uygun yöntemi dene
        try {
            await EmailVerificationCode.destroy({ where: { email: normalizedEmail, type: 'password_reset' } });
        } catch (_) { /* type kolonu yoksa geç */ }

        try {
            await EmailVerificationCode.create({
                email: normalizedEmail,
                code: resetToken,
                type: 'password_reset',
                expires_at: expiresAt,
                used: false
            });
        } catch (dbErr) {
            // ENUM veya kolon yoksa raw SQL ile dene
            try {
                const { sequelize: seqInst } = require('../../models');
                await seqInst.query(
                    "INSERT INTO email_verification_codes (email, code, type, expires_at, used, created_at, updated_at) VALUES (?, ?, 'password_reset', ?, 0, NOW(), NOW())",
                    { replacements: [normalizedEmail, resetToken, expiresAt] }
                );
            } catch (rawErr) {
                // İç hata loglanır ama dışarıya sızdırılmaz — email enumeration önlenir
                console.error('Token kayıt hatası:', rawErr.message);
                return res.json({ success: true, message: GENERIC_OK });
            }
        }

        // Güvenlik: Host header injection ile token çalınmasını önlemek için
        // baseUrl, kullanıcının gönderdiği Host header'ından değil getBaseUrl()'den (BASE_URL/BUYER_DOMAIN) alınır.
        const baseUrl = getBaseUrl(req);
        const resetLink = `${baseUrl}/reset-password?token=${resetToken}&email=${encodeURIComponent(normalizedEmail)}`;

        const emailResult = await sendPasswordResetLink(normalizedEmail, resetLink, PASSWORD_RESET_TTL_MINUTES);
        if (emailResult && emailResult.success === false) {
            writeLog('ERROR', 'Şifre sıfırlama maili gönderilemedi', { email: normalizedEmail, error: emailResult.error });
        }

        res.json({ success: true, message: GENERIC_OK });
    } catch (error) {
        console.error('Forgot password hatası:', error.message);
        res.status(500).json({ success: false, message: "İşlem sırasında hata oluştu. Lütfen tekrar deneyin." });
    }
});

// Şifre Sıfırlama - Token Doğrula (sayfa açılışında; süresi dolmuş/kullanılmış linki anında yakalar)
// Rate limit: strictLimiter (dakikada 5 deneme)
router.post("/reset-password/validate", strictLimiter, async (req, res) => {
    try {
        const { token, email } = req.body;
        if (!isResetToken(token) || typeof email !== 'string') {
            return res.json({ success: true, valid: false });
        }
        const normalizedEmail = String(email).trim().toLowerCase();
        const resetRecord = await EmailVerificationCode.findOne({
            where: {
                email: normalizedEmail,
                code: token,
                type: 'password_reset',
                used: false,
                expires_at: { [Op.gt]: new Date() }
            },
            attributes: ['expires_at']
        });
        if (!resetRecord) {
            // Geçersiz / süresi dolmuş / kullanılmış — token'ın neden geçersiz olduğunu sızdırma
            return res.json({ success: true, valid: false });
        }
        const remainingSeconds = Math.max(0, Math.floor((new Date(resetRecord.expires_at).getTime() - Date.now()) / 1000));
        return res.json({ success: true, valid: true, remainingSeconds });
    } catch (error) {
        console.error('Reset token doğrulama hatası:', error.message);
        return res.json({ success: true, valid: false });
    }
});

// Şifre Sıfırlama - Yeni Şifre Kaydet
// Rate limit: strictLimiter (dakikada 5 deneme)
router.post("/reset-password", strictLimiter, async (req, res) => {
    const { token, email, password } = req.body;
    try {
        if (!token || !email || !password) {
            return res.status(400).json({ success: false, message: "Gerekli bilgiler eksik." });
        }
        if (!isResetToken(token) || typeof email !== 'string' || typeof password !== 'string') {
            return res.status(400).json({ success: false, message: "Geçersiz veya süresi dolmuş bağlantı. Lütfen yeni sıfırlama isteği yapın." });
        }
        const pwCheck = validatePassword(password);
        if (!pwCheck.ok) {
            return res.status(400).json({ success: false, message: pwCheck.message });
        }

        const normalizedEmail = String(email).trim().toLowerCase();

        // Token'ı DB'den doğrula (tek kullanımlık, 15 dakika geçerli)
        const resetRecord = await EmailVerificationCode.findOne({
            where: {
                email: normalizedEmail,
                code: token,
                type: 'password_reset',
                used: false,
                expires_at: { [Op.gt]: new Date() }
            }
        });

        if (!resetRecord) {
            return res.status(400).json({ success: false, message: "Geçersiz veya süresi dolmuş bağlantı. Lütfen yeni sıfırlama isteği yapın." });
        }

        const user = await User.findOne({ where: { email: normalizedEmail } });
        if (!user) {
            return res.status(404).json({ success: false, message: "Kullanıcı bulunamadı." });
        }

        const hashedPassword = await hashPassword(password);
        // Önce token'ı koşullu olarak tüket: aynı bağlantı eşzamanlı iki istekte iki kez kullanılamaz
        const [claimed] = await EmailVerificationCode.update({ used: true }, { where: { id: resetRecord.id, used: false } });
        if (!claimed) {
            return res.status(400).json({ success: false, message: "Geçersiz veya süresi dolmuş bağlantı. Lütfen yeni sıfırlama isteği yapın." });
        }
        await user.update({ password: hashedPassword });

        // Şifre değiştikten sonra kullanıcıya ait tüm aktif oturumları sonlandır
        await destroyUserSessions(user.id);

        // Rolüne göre doğru giriş sayfasına yönlendir (satıcı/kurye → partner paneli, admin → admin paneli)
        res.json({
            success: true,
            message: "Şifreniz başarıyla güncellendi. Şimdi giriş yapabilirsiniz.",
            redirectUrl: loginUrlForRole(req, user.role)
        });
    } catch (error) {
        console.error('Reset password hatası:', error.message);
        res.status(500).json({ success: false, message: "Şifre sıfırlama sırasında hata oluştu." });
    }
});

// Oturum bitiş zamanı (frontend countdown için)
router.get("/session-info", (req, res) => {
    if (!req.session || !req.session.isAuthenticated) {
        return res.status(401).json({ success: false, message: "Oturum yok." });
    }
    const maxAge = req.session.cookie && req.session.cookie.maxAge;
    const expiresAt = maxAge ? new Date(Date.now() + maxAge).toISOString() : null;
    res.json({ success: true, expiresAt });
});

// Oturum uzatma (kullanıcı "Uzat" butonuna basınca)
router.post("/extend-session", (req, res) => {
    if (!req.session || !req.session.isAuthenticated) {
        return res.status(401).json({ success: false, message: "Oturum yok." });
    }
    const userRole = req.session.user && req.session.user.role;
    const isAdmin = ['admin', 'super_admin', 'support'].includes(userRole);
    const newMaxAge = isAdmin
        ? (global.SESSION_MAX_AGE_ADMIN || 60 * 60 * 1000)
        : (global.SESSION_MAX_AGE_DEFAULT || 4 * 60 * 60 * 1000);

    req.session.cookie.maxAge = newMaxAge;
    req.session.save((err) => {
        if (err) return res.status(500).json({ success: false, message: "Oturum uzatılamadı." });
        const expiresAt = new Date(Date.now() + newMaxAge).toISOString();
        res.json({ success: true, expiresAt });
    });
});

// Mevcut Kullanıcı Bilgisi
router.get("/me", async (req, res) => {
    try {
        if (req.session && req.session.user && req.session.isAuthenticated) {
            const sessionUser = req.session.user;
            const dbUser = await User.findByPk(sessionUser.id, {
                attributes: ['id', 'email', 'fullname', 'phone', 'role', 'is_active']
            });
            if (!dbUser) {
                return res.status(401).json({ success: false, message: "Oturum bulunamadı." });
            }
            const fresh = await buildSessionUserData(dbUser);
            req.session.user = { ...sessionUser, ...fresh };
            const user = req.session.user;
            let sellerApproved = null;
            let courierApproved = null;
            if (user.role === 'seller' && user.sellerId) {
                const seller = await Seller.findByPk(user.sellerId);
                sellerApproved = !!(seller && seller.is_active);
            } else if (user.role === 'seller' && !user.sellerId) {
                sellerApproved = false;
            }
            if (user.role === 'courier') {
                const { Courier } = require("../../models");
                const courier = await Courier.findOne({ where: { user_id: user.id } });
                courierApproved = !!(courier && courier.is_active);
            }
            return res.json({
                success: true,
                user: {
                    id: user.id,
                    email: user.email,
                    fullname: user.fullname,
                    role: user.role,
                    sellerId: user.sellerId || null,
                    courierId: user.courierId || null,
                    sellerApproved,
                    courierApproved
                }
            });
        }
        return res.status(401).json({ success: false, message: "Oturum bulunamadı." });
    } catch (error) {
        console.error('Me endpoint hatası:', error);
        return res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
});

// Çıkış
router.post("/logout", (req, res) => {
    try {
        // Cookie domain hesapla (subdomain'lerde de temizlenebilmesi için)
        const buyerDomain = process.env.BUYER_DOMAIN || '';
        const rootDomain = (buyerDomain && buyerDomain !== 'localhost')
            ? '.' + buyerDomain.split('.').slice(-2).join('.')
            : undefined;
        const cookieOpts = { path: '/' };
        if (rootDomain && process.env.NODE_ENV === 'production') cookieOpts.domain = rootDomain;

        req.session.destroy((err) => {
            if (err) {
                console.error('Session destroy hatası:', err);
                return res.status(500).json({ success: false, message: "Çıkış yapılırken hata oluştu." });
            }
            res.clearCookie('ys-sid', cookieOpts);
            res.json({ success: true, message: "Başarıyla çıkış yapıldı." });
        });
    } catch (error) {
        console.error('Logout hatası:', error);
        res.status(500).json({ success: false, message: "Çıkış yapılırken hata oluştu." });
    }
});

// KVKK — Hesap silme (anonimleştirme). Admin/destek hesapları hariç. Mevcut şifre ile yeniden doğrulama zorunlu.
router.delete("/delete-account", strictLimiter, async (req, res) => {
    try {
        const sessionUser = req.session && req.session.isAuthenticated && req.session.user;
        if (!sessionUser) {
            return res.status(401).json({ success: false, message: "Oturum bulunamadı." });
        }
        const { anonymizeAccount } = require('../../lib/accountPrivacy');
        await anonymizeAccount(sessionUser.id, { password: req.body && req.body.password });
        writeLog('INFO', 'Kullanıcı hesabını sildi (anonimleştirildi)', { userId: sessionUser.id });
        req.session.destroy(() => {});
        res.clearCookie('ys-sid', { path: '/' });
        return res.json({ success: true, message: "Hesabınız silindi ve kişisel verileriniz anonimleştirildi." });
    } catch (error) {
        if (error.status) return res.status(error.status).json({ success: false, message: error.message });
        writeLog('ERROR', 'Hesap silme hatası', { error: error.message });
        return res.status(500).json({ success: false, message: "Hesap silinirken bir hata oluştu." });
    }
});

// KVKK — Kişisel verilerimi indir (JSON)
router.get("/my-data", async (req, res) => {
    try {
        const sessionUser = req.session && req.session.isAuthenticated && req.session.user;
        if (!sessionUser) {
            return res.status(401).json({ success: false, message: "Oturum bulunamadı." });
        }
        const { exportUserData } = require('../../lib/accountPrivacy');
        const data = await exportUserData(sessionUser.id);
        const date = new Date().toISOString().slice(0, 10);
        res.set('Content-Disposition', `attachment; filename="kisisel-verilerim-${date}.json"`);
        res.set('Cache-Control', 'no-store');
        return res.type('application/json').send(JSON.stringify(data, null, 2));
    } catch (error) {
        if (error.status) return res.status(error.status).json({ success: false, message: error.message });
        writeLog('ERROR', 'Veri dışa aktarma hatası', { error: error.message });
        return res.status(500).json({ success: false, message: "Verileriniz hazırlanamadı." });
    }
});

module.exports = router;