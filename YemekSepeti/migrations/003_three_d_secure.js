/**
 * 003 — iyzico 3D Secure.
 *  (Yeni ENUM değerleri SONA eklenir: TiDB/MySQL'de tablo yeniden yazılmadan, kayıpsız değişiklik.)
 *  - orders.status: 'awaiting_payment' (3DS doğrulaması bekleniyor) ve 'payment_failed' eklendi.
 *    Bu iki durum satıcı/kurye/alıcı listelerinde görünmez (listeler açık durum filtreleri kullanır).
 *  - orders.payment_conversation_id: 3DS geri dönüşünü siparişle eşlemek için.
 *  - wallet_topups: 3DS ile cüzdan yükleme talepleri.
 */
async function tryQuery(sequelize, sql) {
    try { await sequelize.query(sql); } catch (_) { /* zaten var */ }
}

module.exports.up = async function up({ sequelize }) {
    await sequelize.query(`ALTER TABLE orders MODIFY COLUMN status
        ENUM('pending','confirmed','preparing','ready','on_delivery','delivered','cancelled','awaiting_payment','payment_failed')
        NOT NULL DEFAULT 'pending'`);
    await tryQuery(sequelize, `ALTER TABLE orders ADD COLUMN payment_conversation_id VARCHAR(64) NULL`);
    await tryQuery(sequelize, `ALTER TABLE orders ADD INDEX idx_orders_payment_conversation (payment_conversation_id)`);
    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS wallet_topups (
            id INT AUTO_INCREMENT PRIMARY KEY,
            user_id INT NOT NULL,
            amount DECIMAL(10,2) NOT NULL,
            conversation_id VARCHAR(64) NOT NULL,
            status ENUM('pending','succeeded','failed','expired') NOT NULL DEFAULT 'pending',
            payment_id VARCHAR(64) NULL,
            failure_reason VARCHAR(255) NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            completed_at DATETIME NULL,
            UNIQUE KEY uniq_topup_conversation (conversation_id),
            INDEX idx_topup_user (user_id),
            CONSTRAINT fk_topup_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
};
