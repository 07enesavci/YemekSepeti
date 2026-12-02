const fs = require('fs');
const path = require('path');
require('dotenv').config();

/**
 * Tüm MySQL bağlantıları (mysql2 pool, Sequelize, session store) için ortak SSL ayarı.
 *
 * Varsayılan: sunucu sertifikası DOĞRULANIR (rejectUnauthorized: true). Eskiden false idi; bu,
 * araya giren birinin (MITM) sahte sertifikayla DB trafiğini — şifreler, oturumlar — okumasına izin veriyordu.
 *
 * - Bulut sağlayıcı kendi CA'sını kullanıyorsa (ör. Aiven) DB_CA_PATH=./ca.pem verin.
 * - TiDB Cloud / PlanetScale gibi herkese açık CA kullanan sağlayıcılarda DB_CA_PATH gerekmez.
 * - Yalnızca geçici/acil durumda doğrulamayı kapatmak için: DB_SSL_REJECT_UNAUTHORIZED=false
 */
function isCloudDB() {
    return !!(process.env.DB_HOST && (process.env.DB_HOST.includes('aivencloud.com') || process.env.DB_SSL === 'true'));
}

let warned = false;

function getDbSslConfig() {
    if (!isCloudDB()) return false;
    const rejectUnauthorized = process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false';
    if (!rejectUnauthorized && !warned) {
        warned = true;
        console.warn('[SECURITY] DB_SSL_REJECT_UNAUTHORIZED=false — veritabanı sertifikası doğrulanmıyor (MITM riski).');
    }
    const cfg = { rejectUnauthorized, minVersion: 'TLSv1.2' };
    if (process.env.DB_CA_PATH) {
        // Göreli yol proje köküne göre çözülür: iisnode'da çalışma dizini uygulama klasörü olmayabilir
        cfg.ca = fs.readFileSync(path.resolve(__dirname, '..', process.env.DB_CA_PATH));
    }
    return cfg;
}

module.exports = { getDbSslConfig, isCloudDB };
