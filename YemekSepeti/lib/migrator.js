/**
 * Basit, bağımlılıksız migration çalıştırıcı.
 *
 * - migrations/NNN_ad.js dosyaları isim sırasıyla çalışır; her biri `up({ sequelize, queryInterface })` export eder.
 * - Çalışanlar `schema_migrations` tablosuna yazılır, bir daha çalışmaz.
 * - Aynı anda birden fazla süreç (iisnode birden çok worker açabilir) migration çalıştırmasın diye
 *   MySQL GET_LOCK kullanılır (desteklenmiyorsa kilitsiz devam edilir).
 *
 * Kullanım: açılışta otomatik (server.js) veya elle `npm run migrate`.
 */
const fs = require('fs');
const path = require('path');

const MIGRATIONS_DIR = path.resolve(__dirname, '..', 'migrations');
const LOCK_NAME = 'ys_schema_migrations';

function listMigrationFiles() {
    if (!fs.existsSync(MIGRATIONS_DIR)) return [];
    return fs.readdirSync(MIGRATIONS_DIR)
        .filter((f) => /^\d{3,}_[\w-]+\.js$/.test(f))
        .sort();
}

/**
 * GET_LOCK bağlantıya özeldir: kilit ile bırakma AYNI bağlantıda olmalı. Havuzdan rastgele bağlantıyla alınırsa
 * RELEASE_LOCK başka bağlantıya gider, kilit havuzdaki bağlantıda asılı kalır ve sonraki worker açılışta bekler.
 * Bu yüzden kilit süresince tek bir bağlantı ayrılır.
 */
async function acquireLock(sequelize) {
    const raw = await sequelize.connectionManager.getConnection({ type: 'write' });
    const giveBack = () => sequelize.connectionManager.releaseConnection(raw);
    const conn = raw.promise();
    let got;
    try {
        const [rows] = await conn.query('SELECT GET_LOCK(?, 60) AS got', [LOCK_NAME]);
        got = Number(rows[0].got) === 1;
    } catch (_) {
        giveBack();
        return async () => {}; // GET_LOCK desteklenmiyor: kilitsiz devam
    }
    if (!got) {
        giveBack();
        throw new Error('Migration kilidi alınamadı (başka bir süreç çalıştırıyor olabilir).');
    }
    return async () => {
        try { await conn.query('SELECT RELEASE_LOCK(?)', [LOCK_NAME]); } catch (_) { /* bağlantı koptuysa kilit zaten düşer */ }
        giveBack();
    };
}

/**
 * Migration'lar "kolon zaten var" gibi hataları bilerek yutar. Ama bağlantı kopması / kilit zaman aşımı da yutulursa
 * migration eksik kaldığı halde "çalıştı" diye kaydedilir ve bir daha denenmez. Geçici hatalar burada izlenir.
 */
const TRANSIENT = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'PROTOCOL_CONNECTION_LOST', 'ER_LOCK_WAIT_TIMEOUT', 'ER_LOCK_DEADLOCK', 'ER_QUERY_INTERRUPTED']);
function watchTransientErrors(sequelize) {
    let seen = null;
    const proxy = new Proxy(sequelize, {
        get(target, prop) {
            const value = target[prop];
            if (prop !== 'query') return typeof value === 'function' ? value.bind(target) : value;
            return async (...args) => {
                try { return await target.query(...args); } catch (err) {
                    const code = (err.parent && err.parent.code) || (err.original && err.original.code) || err.code;
                    if (TRANSIENT.has(code) || /Connection(Refused|Acquire|TimedOut)?Error/.test(err.name || '')) seen = seen || err;
                    throw err;
                }
            };
        }
    });
    return { sequelize: proxy, error: () => seen };
}

/**
 * Bekleyen migration'ları çalıştırır.
 * @returns {Promise<string[]>} çalıştırılan migration adları
 */
async function runMigrations(sequelize, { log = console.log } = {}) {
    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
            name VARCHAR(255) NOT NULL PRIMARY KEY,
            run_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    const release = await acquireLock(sequelize);
    try {
        const [doneRows] = await sequelize.query('SELECT name FROM schema_migrations');
        const done = new Set(doneRows.map((r) => r.name));
        const ran = [];
        for (const file of listMigrationFiles()) {
            const name = file.replace(/\.js$/, '');
            if (done.has(name)) continue;
            const mod = require(path.join(MIGRATIONS_DIR, file));
            if (typeof mod.up !== 'function') throw new Error(`Migration ${file} up() export etmiyor.`);
            log(`[migrate] ${name} çalışıyor...`);
            const watched = watchTransientErrors(sequelize);
            await mod.up({ sequelize: watched.sequelize, queryInterface: sequelize.getQueryInterface() });
            if (watched.error()) throw watched.error();
            await sequelize.query('INSERT INTO schema_migrations (name) VALUES (?)', { replacements: [name] });
            ran.push(name);
        }
        return ran;
    } finally {
        await release();
    }
}

/**
 * Veritabanını hazırlar: model tablolarını oluşturur (var olanlara dokunmaz) + migration'ları çalıştırır.
 * SEQUELIZE_ALTER_SYNC=true yalnızca geliştirmede kullanılmalıdır.
 */
async function prepareDatabase(sequelize, { log = console.log } = {}) {
    const alter = process.env.SEQUELIZE_ALTER_SYNC === 'true' && process.env.NODE_ENV !== 'production';
    try {
        await sequelize.sync({ alter });
    } catch (err) {
        if (alter && String(err.message || '').includes('Too many keys')) {
            log('[migrate] alter sync atlandı (çok fazla indeks); alter olmadan devam ediliyor.');
            await sequelize.sync({ alter: false });
        } else {
            throw err;
        }
    }
    return runMigrations(sequelize, { log });
}

module.exports = { runMigrations, prepareDatabase, listMigrationFiles };
