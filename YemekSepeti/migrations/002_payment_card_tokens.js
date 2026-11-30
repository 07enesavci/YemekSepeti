/**
 * 002 — iyzico kart saklama (PCI-DSS).
 * Kartlar iyzico kasasında tutulur; biz yalnızca cardUserKey + cardToken + son 4 hane saklarız.
 * CVC hiçbir koşulda saklanmaz: eski CVC kolonları (varsa) tamamen kaldırılır.
 */
async function tryQuery(sequelize, sql) {
    try { await sequelize.query(sql); } catch (_) { /* kolon zaten var / yok */ }
}

module.exports.up = async function up({ sequelize }) {
    await tryQuery(sequelize, `ALTER TABLE payment_cards ADD COLUMN iyzico_card_user_key VARCHAR(100) NULL`);
    await tryQuery(sequelize, `ALTER TABLE payment_cards ADD COLUMN iyzico_card_token VARCHAR(100) NULL`);
    await tryQuery(sequelize, `ALTER TABLE payment_cards DROP COLUMN card_cvc`);
    await tryQuery(sequelize, `ALTER TABLE payment_cards DROP COLUMN card_cvc_encrypted`);
};
