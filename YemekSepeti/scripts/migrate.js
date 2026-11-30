/**
 * Veritabanı şemasını hazırlar: model tabloları + bekleyen migration'lar.
 * Kullanım: npm run migrate
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const { sequelize } = require('../models');
const { prepareDatabase } = require('../lib/migrator');

prepareDatabase(sequelize)
    .then((ran) => {
        console.log(ran.length ? `✅ Çalıştırılan migration'lar: ${ran.join(', ')}` : '✅ Bekleyen migration yok.');
        return sequelize.close();
    })
    .catch((err) => {
        console.error('❌ Migration hatası:', err.message);
        process.exitCode = 1;
        return sequelize.close();
    });
