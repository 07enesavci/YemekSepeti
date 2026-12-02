const express = require('express');
const router = express.Router();
const { requireAuth } = require('../../middleware/auth');
const { sequelize } = require('../../config/sequelize');
const pushHelper = require('../../lib/pushHelper');

const PUSH_HOSTS = /^(fcm\.googleapis\.com|android\.googleapis\.com|([\w-]+\.)*push\.services\.mozilla\.com|([\w-]+\.)*notify\.windows\.com|([\w-]+\.)*push\.apple\.com)$/;
function isPushServiceUrl(endpoint) {
    try {
        const u = new URL(endpoint);
        return u.protocol === 'https:' && !u.port && !u.username && !u.password && PUSH_HOSTS.test(u.hostname.toLowerCase());
    } catch (_) {
        return false;
    }
}

// Public VAPID anahtarını döndür (frontend abone olurken kullanır)
router.get('/public-key', (req, res) => {
    const key = pushHelper.getPublicKey();
    if (!key) return res.status(503).json({ success: false, message: 'Push servisi yapılandırılmamış.' });
    res.json({ success: true, publicKey: key });
});

// Aboneliği kaydet
router.post('/subscribe', requireAuth, async (req, res) => {
    try {
        const userId = req.session?.user?.id || req.user?.id;
        if (!userId) return res.status(401).json({ success: false, message: 'Oturum gerekli.' });

        const { endpoint, keys } = req.body || {};
        if (typeof endpoint !== 'string' || !keys || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string' || !keys.p256dh || !keys.auth) {
            return res.status(400).json({ success: false, message: 'Geçersiz abonelik verisi.' });
        }
        // SSRF koruması: sunucu bu adrese istek atar. Yasak listesi (127.0.0.1, 10.x ...) IPv6, 169.254.x, DNS
        // gibi yollarla aşılabildiği için yalnızca tarayıcıların gerçek push servislerine izin verilir.
        if (!isPushServiceUrl(endpoint)) {
            return res.status(400).json({ success: false, message: 'Geçersiz push endpoint URL\'si.' });
        }

        await sequelize.query(
            `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
             VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), p256dh = VALUES(p256dh), auth = VALUES(auth)`,
            { replacements: [userId, endpoint, keys.p256dh, keys.auth] }
        );

        res.json({ success: true, message: 'Bildirim aboneliği kaydedildi.' });
    } catch (err) {
        console.error('Push subscribe error:', err);
        res.status(500).json({ success: false, message: 'Abonelik kaydedilemedi.' });
    }
});

// Aboneliği sil
router.post('/unsubscribe', requireAuth, async (req, res) => {
    try {
        const userId = req.session?.user?.id || req.user?.id;
        const { endpoint } = req.body || {};
        if (typeof endpoint !== 'string' || !endpoint) return res.status(400).json({ success: false, message: 'Endpoint gerekli.' });

        await sequelize.query(
            'DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?',
            { replacements: [userId, endpoint] }
        );
        res.json({ success: true, message: 'Abonelik kaldırıldı.' });
    } catch (err) {
        console.error('Push unsubscribe error:', err);
        res.status(500).json({ success: false, message: 'Abonelik silinemedi.' });
    }
});

// Aboneliği test et (manuel)
router.post('/test', requireAuth, async (req, res) => {
    try {
        const userId = req.session?.user?.id || req.user?.id;
        const result = await pushHelper.sendPushToUser(userId, {
            title: 'Test Bildirimi',
            body: 'Push bildirimleri çalışıyor 🎉',
            icon: '/favicon.png',
            tag: 'test'
        });
        res.json({ success: true, result });
    } catch (err) {
        console.error('push test error:', err?.message);
        res.status(500).json({ success: false, message: 'Test bildirimi gönderilemedi.' });
    }
});

module.exports = router;
