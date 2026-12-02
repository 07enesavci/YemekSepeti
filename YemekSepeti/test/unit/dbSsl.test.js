/**
 * DB SSL ayarı: sertifika doğrulaması varsayılan açık; DB_CA_PATH göreli verilirse proje köküne göre çözülür
 * (iisnode altında çalışma dizini uygulama klasörü olmayabilir).
 */
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const KEYS = ['DB_HOST', 'DB_SSL', 'DB_CA_PATH', 'DB_SSL_REJECT_UNAUTHORIZED'];
let saved;
const load = () => { delete require.cache[require.resolve('../../config/dbSsl')]; return require('../../config/dbSsl'); };

describe('getDbSslConfig', () => {
    beforeEach(() => { saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]])); KEYS.forEach((k) => (process.env[k] = '')); }); // boş: modül yeniden yüklenince dotenv yerel .env'den doldurmasın
    afterEach(() => { KEYS.forEach((k) => (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]))); });

    test('bulut DB değilse SSL kapalı', () => {
        process.env.DB_HOST = '127.0.0.1';
        assert.equal(load().getDbSslConfig(), false);
    });

    test('bulut DB: doğrulama varsayılan açık; yalnızca açıkça false ile kapanır', () => {
        process.env.DB_HOST = 'x.aivencloud.com';
        assert.equal(load().getDbSslConfig().rejectUnauthorized, true);
        process.env.DB_SSL_REJECT_UNAUTHORIZED = 'false';
        assert.equal(load().getDbSslConfig().rejectUnauthorized, false);
    });

    test('göreli DB_CA_PATH çalışma dizininden bağımsız olarak proje kökünden okunur', () => {
        process.env.DB_SSL = 'true';
        process.env.DB_HOST = 'db.example.com';
        process.env.DB_CA_PATH = './ca.pem';
        const cwd = process.cwd();
        process.chdir(os.tmpdir());
        try {
            const cfg = load().getDbSslConfig();
            assert.deepEqual(cfg.ca, fs.readFileSync(path.resolve(__dirname, '..', '..', 'ca.pem')));
        } finally {
            process.chdir(cwd);
        }
    });

    test('mutlak DB_CA_PATH olduğu gibi kullanılır', () => {
        process.env.DB_SSL = 'true';
        process.env.DB_HOST = 'db.example.com';
        const abs = path.join(os.tmpdir(), `ys-ca-${process.pid}.pem`);
        fs.writeFileSync(abs, 'TEST-CA');
        process.env.DB_CA_PATH = abs;
        try {
            assert.equal(load().getDbSslConfig().ca.toString(), 'TEST-CA');
        } finally {
            fs.unlinkSync(abs);
        }
    });
});
