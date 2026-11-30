/**
 * Oturum yardımcıları.
 */

/** Session'ı yenile (session fixation önlemi). Eski session verisi silinir. */
function regenerateSession(req) {
    return new Promise((resolve, reject) => {
        if (!req.session || typeof req.session.regenerate !== 'function') return resolve();
        req.session.regenerate((err) => (err ? reject(err) : resolve()));
    });
}

/**
 * Bir kullanıcıya ait tüm kayıtlı oturumları siler (MySQL session store kullanılıyorsa).
 * Askıya alma / silme / şifre sıfırlama sonrası çağrılır. MemoryStore'da (geliştirme) sessizce geçer;
 * orada da server.js'deki periyodik is_active kontrolü oturumu düşürür.
 */
async function destroyUserSessions(userId) {
    if (!userId) return;
    try {
        const { sequelize } = require('../models');
        await sequelize.query(
            "DELETE FROM sessions WHERE JSON_UNQUOTE(JSON_EXTRACT(data, '$.user.id')) = ?",
            { replacements: [String(userId)] }
        );
    } catch (_) {
        // sessions tablosu yok (MemoryStore) — kritik değil
    }
}

module.exports = { regenerateSession, destroyUserSessions };
