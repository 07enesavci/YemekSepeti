/**
 * Kimlik doğrulama — kayıt ve e-posta doğrulama
 */
const express = require("express");
const crypto = require("crypto");
const { User, EmailVerificationCode } = require("../../../models");
const { Op } = require("sequelize");
const { sendVerificationCode, checkMailHealth } = require("../../../config/email");
const { writeLog } = require("../../../config/logger");
const { validatePassword } = require('../../../lib/passwordPolicy');
const { body } = require('express-validator');
const { strictLimiter, verifyCodeLimiter } = require('../../../middleware/security');
const { getDomainType, roleAllowedOnDomain } = require('../../../middleware/auth');
const { regenerateSession } = require('../../../lib/sessionHelper');
const { hashPassword, handleValidationErrors } = require("../../../lib/authHelpers");
const router = express.Router();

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

// REGISTER (Önce kod gönderir)
// Rate limit: dakikada 5 deneme (strictLimiter)
router.post("/register", strictLimiter, [
    // normalizeEmail() KULLANILMAZ: gmail adreslerindeki noktaları silip /verify-email ile uyumsuz
    // hale getiriyordu (ali.veli@gmail.com kayıt olamıyordu). Her yerde aynı: trim + küçük harf.
    body('email').isString().bail().trim().toLowerCase().isEmail().withMessage('Geçerli bir e-posta girin.')
], handleValidationErrors, async (req, res) => {
    const { email } = req.body;
    const GENERIC_MSG = "Eğer bu e-posta geçerliyse, doğrulama kodu gönderildi.";
    const MAIL_DOWN_MSG = "Doğrulama kodu şu anda gönderilemedi. Lütfen birkaç dakika sonra tekrar deneyin.";
    try {
        const domainType = getDomainType(req);
        if (domainType === 'admin') {
            return res.status(403).json({ success: false, message: "Admin domaininde kayıt kapalıdır." });
        }

        const existingUser = await User.findOne({ where: { email }, attributes: ['id', 'email'] });
        if (existingUser) {
            // Email adresinin varlığını sızdırma — her zaman aynı mesaj. SMTP arızasında kayıtsız adres 503
            // aldığı için kayıtlı adres de aynı 503'ü almalı (yoksa 200/503 farkı hesabın varlığını ele verir).
            if (!(await checkMailHealth())) {
                return res.status(503).json({ success: false, message: MAIL_DOWN_MSG });
            }
            return res.json({ success: true, requiresVerification: true, message: GENERIC_MSG });
        }

        const code = generateVerificationCode();
        await saveVerificationCode(email, code, 'registration');
        const sent = await sendVerificationCode(email, code, 'registration');
        if (!sent || !sent.success) {
            // SMTP çalışmıyorsa kullanıcı hiç gelmeyecek bir kodu beklemesin
            await EmailVerificationCode.destroy({ where: { email: email, type: 'registration' } }).catch(() => {});
            writeLog('ERROR', 'Kayıt doğrulama kodu gönderilemedi', { error: sent && sent.error });
            return res.status(503).json({ success: false, message: MAIL_DOWN_MSG });
        }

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

module.exports = router;
