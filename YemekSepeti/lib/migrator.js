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

async function acquireLock(sequelize) {
    try {
        const [[row]] = await sequelize.query(`SELECT GET_LOCK('${LOCK_NAME}', 60) AS got`);
        return row && Number(row.got) === 1;
    } catch (_) {
        return null; // GET_LOCK desteklenmiyor
    }
}

async function releaseLock(sequelize) {
    try { await sequelize.query(`SELECT RELEASE_LOCK('${LOCK_NAME}')`); } catch (_) {}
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

    const locked = await acquireLock(sequelize);
    if (locked === false) throw new Error('Migration kilidi alınamadı (başka bir süreç çalıştırıyor olabilir).');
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
            await mod.up({ sequelize, queryInterface: sequelize.getQueryInterface() });
            await sequelize.query('INSERT INTO schema_migrations (name) VALUES (?)', { replacements: [name] });
            ran.push(name);
        }
        return ran;
    } finally {
        if (locked) await releaseLock(sequelize);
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
