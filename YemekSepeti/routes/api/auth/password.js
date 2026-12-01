/**
 * Kimlik doğrulama — şifre sıfırlama
 */
const express = require("express");
const crypto = require("crypto");
const { User, EmailVerificationCode } = require("../../../models");
const { Op } = require("sequelize");
const { sendPasswordResetLink } = require("../../../config/email");
const { validatePassword } = require('../../../lib/passwordPolicy');
const { writeLog } = require('../../../config/logger');
const { body } = require('express-validator');
const { strictLimiter } = require('../../../middleware/security');
const { destroyUserSessions } = require('../../../lib/sessionHelper');
const { hashPassword, getBaseUrl } = require("../../../lib/authHelpers");
const router = express.Router();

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
                const { sequelize: seqInst } = require('../../../models');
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

module.exports = router;
