/**
 * Testleri gerçek .env'den yalıtır. Uygulama modülleri require('dotenv').config() ile .env'i yükler; dotenv tanımlı
 * anahtara dokunmadığından .env'deki her anahtar (test ortamında yoksa) boş tanımlanır. Böylece canlı SMTP, ödeme,
 * veritabanı SSL ayarı ve gizli anahtarlar test süreçlerine sızmaz. (test/integration/env-isolation.test.js)
 */
const fs = require('fs');
const path = require('path');

function isolateRealEnv(env = process.env) {
    const realEnv = path.join(__dirname, '..', '.env');
    if (!fs.existsSync(realEnv)) return env;
    for (const key of Object.keys(require('dotenv').parse(fs.readFileSync(realEnv)))) {
        if (!Object.prototype.hasOwnProperty.call(env, key)) env[key] = '';
    }
    return env;
}

module.exports = { isolateRealEnv };
