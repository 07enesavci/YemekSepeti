/**
 * Admin — hesap ayarları
 * (admin.js dosyasından bölündü — erişim kontrolü üst router'da)
 */
const express = require("express");
const bcrypt = require("bcryptjs");
const { User } = require("../../../models");
const { validatePassword } = require("../../../lib/passwordPolicy");
const router = express.Router();

// --- YORUM SİLME İSTEKLERİ BİTİŞ ---

// --- ADMIN AYARLARI ---
router.post("/settings/change-password", async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body;
        if (!currentPassword || !newPassword)
            return res.status(400).json({ success: false, message: "Tüm alanlar zorunludur." });
        const pwCheck = validatePassword(newPassword);
        if (!pwCheck.ok)
            return res.status(400).json({ success: false, message: pwCheck.message });

        const user = await User.findByPk(req.session.user.id, { attributes: ['id', 'password'] });
        if (!user) return res.status(404).json({ success: false, message: "Kullanıcı bulunamadı." });

        const isValid = await bcrypt.compare(currentPassword, user.password);
        if (!isValid) return res.status(401).json({ success: false, message: "Mevcut şifre yanlış." });

        const hashed = await bcrypt.hash(newPassword, 10);
        await user.update({ password: hashed });

        req.session.destroy(() => {});
        res.json({ success: true, message: "Şifre güncellendi. Lütfen tekrar giriş yapın." });
    } catch (err) {
        console.error("Admin change-password error:", err);
        res.status(500).json({ success: false, message: "Şifre değiştirilemedi." });
    }
});


router.post("/settings/update-profile", async (req, res) => {
    try {
        const { fullname, email } = req.body;
        if (!fullname || !email)
            return res.status(400).json({ success: false, message: "Ad ve e-posta zorunludur." });

        const emailTrimmed = email.trim().toLowerCase();
        const existing = await User.findOne({ where: { email: emailTrimmed } });
        if (existing && existing.id !== req.session.user.id)
            return res.status(400).json({ success: false, message: "Bu e-posta başka bir hesapta kullanılıyor." });

        await User.update({ fullname: fullname.trim(), email: emailTrimmed }, { where: { id: req.session.user.id } });

        req.session.user.fullname = fullname.trim();
        req.session.user.email = emailTrimmed;
        req.session.save(() => {});

        res.json({ success: true, message: "Profil güncellendi." });
    } catch (err) {
        console.error("Admin update-profile error:", err);
        res.status(500).json({ success: false, message: "Profil güncellenemedi." });
    }
});
// --- ADMIN AYARLARI BİTİŞ ---

module.exports = router;
