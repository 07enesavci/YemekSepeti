/**
 * Kimlik doğrulama — KVKK: hesap silme ve veri indirme
 */
const express = require("express");
const path = require("path");
const { writeLog } = require('../../../config/logger');
const { body } = require('express-validator');
const { strictLimiter } = require('../../../middleware/security');
const router = express.Router();

// KVKK — Hesap silme (anonimleştirme). Admin/destek hesapları hariç. Mevcut şifre ile yeniden doğrulama zorunlu.
router.delete("/delete-account", strictLimiter, async (req, res) => {
    try {
        const sessionUser = req.session && req.session.isAuthenticated && req.session.user;
        if (!sessionUser) {
            return res.status(401).json({ success: false, message: "Oturum bulunamadı." });
        }
        const { anonymizeAccount } = require('../../../lib/accountPrivacy');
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
        const { exportUserData } = require('../../../lib/accountPrivacy');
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
