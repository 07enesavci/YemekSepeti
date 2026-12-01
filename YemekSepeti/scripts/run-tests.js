/**
 * Test orkestratörü — `npm test`
 *
 * 1) .env.test (yoksa ortam değişkenleri) ile TEST veritabanını sıfırdan oluşturur
 *    (GÜVENLİK: DB_NAME "_test" ile bitmiyorsa çalışmayı reddeder — yanlışlıkla canlı DB silinmesin).
 * 2) Sahte iyzico sunucusunu başlatır.
 * 3) Uygulamayı ayrı bir süreçte (NODE_ENV=test) başlatır ve şema hazır olana kadar bekler.
 * 4) `node --test` ile test/ altındaki tüm *.test.js dosyalarını sırayla çalıştırır.
 *
 * Yalnızca birim testleri: `npm run test:unit` (DB/sunucu gerektirmez).
 */
const path = require('path');
const fs = require('fs');
const net = require('net');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const envFile = path.join(ROOT, '.env.test');
if (fs.existsSync(envFile)) {
    require('dotenv').config({ path: envFile, override: true });
}
// Gerçek .env (canlı SMTP/DB_SSL/gizli anahtarlar) test süreçlerine sızmasın
require('./test-env').isolateRealEnv(process.env);
const mysql = require('mysql2/promise');
const { createIyzicoMock } = require('../test/helpers/iyzicoMock');
const { createExternalMock } = require('../test/helpers/externalMock');

function freePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.listen(0, '127.0.0.1', () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
        srv.on('error', reject);
    });
}

function getJson(url) {
    return new Promise((resolve) => {
        http.get(url, (res) => {
            let d = '';
            res.on('data', (c) => { d += c; });
            res.on('end', () => { try { resolve(JSON.parse(d)); } catch (_) { resolve(null); } });
        }).on('error', () => resolve(null));
    });
}

async function resetDatabase() {
    const name = process.env.DB_NAME || '';
    if (!/_test$/.test(name)) {
        throw new Error(`Güvenlik: DB_NAME "_test" ile bitmeli (şu an: "${name}"). Testler veritabanını SİLER.`);
    }
    const conn = await mysql.createConnection({
        host: process.env.DB_HOST || '127.0.0.1',
        port: parseInt(process.env.DB_PORT || '3306', 10),
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || ''
    });
    await conn.query(`DROP DATABASE IF EXISTS \`${name}\``);
    await conn.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await conn.end();
}

async function main() {
    // npm test -- dosya1 dosya2 ... (verilmezse hepsi)
    const files = process.argv.length > 2 ? process.argv.slice(2) : require('./test-files').listTests();
    if (!files.length) throw new Error('Çalıştırılacak test yok.');
    await resetDatabase();

    const mock = createIyzicoMock();
    const mockPort = await mock.start();
    const external = createExternalMock();
    const externalUrl = `http://127.0.0.1:${await external.start()}`;
    const vapid = require('web-push').generateVAPIDKeys();
    const appPort = await freePort();
    const baseUrl = `http://127.0.0.1:${appPort}`;

    const serverEnv = {
        ...process.env,
        NODE_ENV: 'test',
        PORT: String(appPort),
        DISABLE_RATE_LIMIT: 'true',
        USE_MYSQL_SESSION: 'true',
        ORDER_TIMEOUT_MINUTES: '0',
        SESSION_SECRET: 'test-session-secret',
        CARD_ENCRYPTION_KEY: 'test-card-key',
        IYZICO_API_KEY: 'test-api-key',
        IYZICO_SECRET_KEY: 'test-secret-key',
        IYZICO_BASE_URL: `http://127.0.0.1:${mockPort}`,
        TEST_EXTERNAL_MOCK_URL: externalUrl,
        GOOGLE_CLIENT_ID: 'test-google-id',
        GOOGLE_CLIENT_SECRET: 'test-google-secret',
        GOOGLE_REDIRECT_URI: '',
        VAPID_PUBLIC_KEY: vapid.publicKey,
        VAPID_PRIVATE_KEY: vapid.privateKey,
        // Tarayıcı testleri localhost kullanır; 3DS dönüşü aynı host'a gelmeli (çerez host'a bağlı)
        BASE_URL: `http://localhost:${appPort}`,
        // Rastgele test portu sabit geliştirme listesinde yok: partner/admin panellerinde Socket.IO 400 dönüyordu
        ALLOWED_ORIGINS: ['localhost', 'partner.localhost', 'admin.localhost'].map((h) => `http://${h}:${appPort}`).join(',')
    };
    const logFile = path.join(ROOT, 'logs', 'test-server.log');
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const logStream = fs.createWriteStream(logFile);
    const server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: serverEnv });
    server.stdout.pipe(logStream);
    server.stderr.pipe(logStream);

    const stop = async () => {
        server.kill();
        await mock.stop().catch(() => {});
        await external.stop().catch(() => {});
    };

    const deadline = Date.now() + 120000;
    let ready = false;
    while (Date.now() < deadline) {
        const h = await getJson(`${baseUrl}/health`);
        if (h && h.ready) { ready = true; break; }
        if (server.exitCode !== null) break;
        await new Promise((r) => setTimeout(r, 500));
    }
    if (!ready) {
        await stop();
        console.error(`Sunucu hazır olmadı. Log: ${logFile}`);
        process.exit(1);
    }

    const runner = spawn(process.execPath, ['--test', '--test-concurrency=1', '--test-reporter=spec', ...files], {
        cwd: ROOT,
        stdio: 'inherit',
        env: {
            ...process.env,
            // Test süreci uygulama modüllerini doğrudan çağırabilsin (ör. mutabakat görevi)
            IYZICO_API_KEY: serverEnv.IYZICO_API_KEY,
            IYZICO_SECRET_KEY: serverEnv.IYZICO_SECRET_KEY,
            IYZICO_BASE_URL: serverEnv.IYZICO_BASE_URL,
            TEST_BASE_URL: baseUrl,
            TEST_EXTERNAL_MOCK_URL: externalUrl,
            TEST_IYZICO_MOCK_URL: `http://127.0.0.1:${mockPort}`
        }
    });
    const code = await new Promise((resolve) => runner.on('exit', resolve));
    await stop();
    console.log(`Sunucu logu: ${logFile}`);
    process.exit(code);
}

main().catch((err) => {
    console.error(err.message);
    process.exit(1);
});
