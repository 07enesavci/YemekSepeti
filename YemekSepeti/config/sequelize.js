const { Sequelize } = require('sequelize');
require('dotenv').config();

const { getDbSslConfig } = require('./dbSsl');

const sslConfig = getDbSslConfig();

const sequelize = new Sequelize(
    process.env.DB_NAME || 'yemek_sepeti',
    process.env.DB_USER || 'root',
    process.env.DB_PASSWORD || '',
    {
        host: process.env.DB_HOST || 'localhost',
        port: parseInt(process.env.DB_PORT) || 3306,
        dialect: 'mysql',
        dialectOptions: {
            ssl: sslConfig,
            charset: 'utf8mb4',
            // affectedRows = eşleşen satır sayısı (değeri değişmese de). Ham SQL kodu "0 satır → bulunamadı"
            // varsayımıyla yazıldığı için Sequelize'ın varsayılan '-FOUND_ROWS' ayarı geçersiz kılınır.
            flags: 'FOUND_ROWS'
        },
        pool: {
            // Ham SQL (config/database.js) de bu havuzu kullanır — eskiden ayrı bir 10'luk havuz vardı
            max: parseInt(process.env.DB_POOL_MAX || '15', 10),
            min: 0,
            acquire: 30000,
            idle: 10000
        },
        logging: false,
        timezone: '+00:00',
        define: {
            charset: 'utf8mb4',
            collate: 'utf8mb4_unicode_ci',
            timestamps: true,
            underscored: false
        }
    }
);

async function testConnection() {
    try {
        await sequelize.authenticate();
        return true;
    } catch (error) {
        return false;
    }
}

/**
 * APPROVE_ALL_SELLERS_ON_STARTUP=true iken (yalnızca geliştirme) tüm satıcıları onaylı ve açık işaretler.
 * Şema değişikliği değildir; migration'lardan ayrı tutulur.
 */
async function approveAllSellersOnStartupIfEnabled() {
    // Varsayılan: KAPALI. Yalnızca env'de açıkça 'true' yazılırsa çalışır.
    // UYARI: Bu özellik yalnızca geliştirme/test ortamları için tasarlanmıştır.
    // Üretim ortamında APPROVE_ALL_SELLERS_ON_STARTUP=true kullanmayın.
    if (process.env.APPROVE_ALL_SELLERS_ON_STARTUP !== 'true') return;
    if (process.env.NODE_ENV === 'production') {
        console.warn('[SECURITY] APPROVE_ALL_SELLERS_ON_STARTUP=true üretim ortamında tehlikelidir! Devre dışı bırakıldı.');
        return;
    }
    try {
        await sequelize.query(`UPDATE sellers SET is_active = 1`);
        try {
            await sequelize.query(`UPDATE sellers SET is_open = 1`);
        } catch (_) {}
        console.warn('[DEV] Tüm satıcılar otomatik onaylandı (APPROVE_ALL_SELLERS_ON_STARTUP=true)');
    } catch (_) {}
}

module.exports = {
    sequelize,
    testConnection,
    approveAllSellersOnStartupIfEnabled
};
