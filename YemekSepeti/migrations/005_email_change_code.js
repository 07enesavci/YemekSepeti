/**
 * 005 — email_verification_codes.type alanına 'email_change' eklendi (sona; tablo yeniden yazılmaz).
 * Satıcının e-posta değişikliği kodu bu değer olmadığı için hiç kaydedilemiyor, hata da yutuluyordu.
 */
module.exports.up = async function up({ sequelize }) {
    await sequelize.query(`ALTER TABLE email_verification_codes MODIFY COLUMN type
        ENUM('registration','two_factor','password_reset','email_change') NOT NULL`);
};
