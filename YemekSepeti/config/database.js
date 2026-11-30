/**
 * Ham SQL erişimi — TEK bağlantı havuzu.
 *
 * Eskiden burada ayrı bir mysql2 havuzu (10 bağlantı) vardı; Sequelize de kendi havuzunu (10) açıyordu.
 * Aynı veritabanına iki bağımsız havuz → 20 bağlantıya kadar çıkış, iki farklı SSL/timezone ayarı ve
 * birbirinden habersiz transaction'lar. Artık ham sorgular da Sequelize'ın havuzundan bağlantı ödünç alır.
 *
 * API geriye dönük uyumludur:
 *   db.query(sql, params)      → satırlar
 *   db.execute(sql, params)    → ResultSetHeader (insertId, affectedRows)
 *   db.pool.query/execute      → [rows, fields]
 *   db.pool.getConnection()    → promise bağlantı (+ release())
 *
 * Yeni kodda ham SQL yerine Sequelize modelleri veya sequelize.query({ replacements }) tercih edilmelidir.
 */
require('dotenv').config();
const { sequelize, testConnection: sequelizeTestConnection } = require('./sequelize');

async function acquire() {
    const raw = await sequelize.connectionManager.getConnection({ type: 'write' });
    const conn = raw.promise();
    conn.release = () => sequelize.connectionManager.releaseConnection(raw);
    return conn;
}

async function withConnection(fn) {
    const conn = await acquire();
    try {
        return await fn(conn);
    } finally {
        conn.release();
    }
}

const pool = {
    query: (sql, params = []) => withConnection((c) => c.query(sql, params)),
    execute: (sql, params = []) => withConnection((c) => c.execute(sql, params)),
    getConnection: acquire
};

async function testConnection() {
    try {
        await withConnection((c) => c.query('SELECT 1'));
        return true;
    } catch (_) {
        return false;
    }
}

async function query(sql, params = []) {
    const [rows] = await pool.execute(sql, params);
    return rows;
}

async function execute(sql, params = []) {
    const [result] = await pool.execute(sql, params);
    return result;
}

module.exports = {
    pool,
    testConnection,
    query,
    execute,
    sequelize,
    sequelizeTestConnection,
    get models() {
        return require('../models');
    }
};
