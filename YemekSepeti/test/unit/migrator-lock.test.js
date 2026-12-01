const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runMigrations, listMigrationFiles } = require('../../lib/migrator');

test('migration kilidi alındığı bağlantıda bırakılır ve bağlantı havuza döner (hata olsa da)', async () => {
    for (const fail of [false, true]) {
        const log = [];
        let n = 0;
        const sequelize = {
            connectionManager: {
                getConnection: async () => { const id = ++n; return { id, promise: () => ({ query: async (q) => { log.push(`${id}:${q.match(/GET_LOCK|RELEASE_LOCK/)[0]}`); return [[{ got: 1 }]]; } }) }; },
                releaseConnection: (c) => log.push(`${c.id}:geri`)
            },
            query: async (q) => {
                if (/SELECT name/.test(q)) { if (fail) throw new Error('db'); return [listMigrationFiles().map((f) => ({ name: f.replace('.js', '') }))]; }
                return [[]];
            },
            getQueryInterface: () => ({})
        };
        const p = runMigrations(sequelize, { log: () => {} });
        if (fail) await assert.rejects(p, /db/); else assert.deepEqual(await p, []);
        assert.deepEqual(log, ['1:GET_LOCK', '1:RELEASE_LOCK', '1:geri']);
    }
});

test('kilit alınamazsa migration çalışmaz ve bağlantı sızmaz', async () => {
    let back = 0;
    const sequelize = {
        connectionManager: { getConnection: async () => ({ promise: () => ({ query: async () => [[{ got: 0 }]] }) }), releaseConnection: () => { back++; } },
        query: async () => [[]], getQueryInterface: () => ({})
    };
    await assert.rejects(runMigrations(sequelize, { log: () => {} }), /kilidi alınamadı/);
    assert.equal(back, 1);
});

test('migration içinde yutulan geçici hata (kilit zaman aşımı) çalıştı sayılmaz', async () => {
    const inserted = [];
    const sequelize = {
        connectionManager: { getConnection: async () => ({ promise: () => ({ query: async () => [[{ got: 1 }]] }) }), releaseConnection: () => {} },
        query: async (q, o) => {
            if (/ALTER TABLE orders ADD COLUMN cargo_company/.test(q)) { const e = new Error('lock'); e.parent = { code: 'ER_LOCK_WAIT_TIMEOUT' }; throw e; }
            if (/INSERT INTO schema_migrations/.test(q)) inserted.push(o.replacements[0]);
            return [[]];
        },
        getQueryInterface: () => ({})
    };
    await assert.rejects(runMigrations(sequelize, { log: () => {} }), /lock/);
    assert.deepEqual(inserted, []);
});

test('kolon zaten var hatası migration zincirini durdurmaz', async () => {
    const inserted = [];
    const sequelize = {
        connectionManager: { getConnection: async () => ({ promise: () => ({ query: async () => [[{ got: 1 }]] }) }), releaseConnection: () => {} },
        query: async (q, o) => {
            if (/ADD COLUMN/.test(q)) { const e = new Error('Duplicate column'); e.parent = { code: 'ER_DUP_FIELDNAME', errno: 1060 }; throw e; }
            if (/INSERT INTO schema_migrations/.test(q)) inserted.push(o.replacements[0]);
            return [[]];
        },
        getQueryInterface: () => ({})
    };
    await runMigrations(sequelize, { log: () => {} });
    assert.equal(inserted.length, listMigrationFiles().length);
});
