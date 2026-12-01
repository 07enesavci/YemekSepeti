/**
 * Kimlik doğrulama — giriş, oturum, çıkış
 */
const express = require("express");
const crypto = require("crypto");
const path = require("path");
const { User, Seller, Courier } = require("../../../models");
const { body } = require('express-validator');
const { authLimiter } = require('../../../middleware/security');
const { getDomainType, roleAllowedOnDomain } = require('../../../middleware/auth');
const { comparePassword, buildSessionUserData, handleValidationErrors } = require("../../../lib/authHelpers");
const router = express.Router();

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
                const { Courier } = require("../../../models");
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

module.exports = router;
