/**
 * 004 — iade defteri ve cüzdandan para çekme.
 *  - iyzico_refunds: her iyzico iade denemesi, sipariş transaction'ından BAĞIMSIZ yazılır. İade başarılı olup
 *    sipariş transaction'ı geri alınsa bile iade unutulmaz (tekrar denemede çift iade olmaz).
 *    Bilerek FOREIGN KEY yok: FK kontrolü, kilitli sipariş satırını bekleyip kilitlenirdi.
 *  - wallet_withdrawals: para çekme talepleri (tutar talep anında bakiyeden düşülür, admin öder/reddeder).
 */
module.exports.up = async function up({ sequelize }) {
    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS iyzico_refunds (
            id INT AUTO_INCREMENT PRIMARY KEY,
            order_id INT NOT NULL,
            payment_transaction_id VARCHAR(64) NOT NULL,
            amount DECIMAL(10,2) NOT NULL,
            status ENUM('pending','succeeded','failed','unknown') NOT NULL DEFAULT 'pending',
            error VARCHAR(255) NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_refund_order (order_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS wallet_withdrawals (
            id INT AUTO_INCREMENT PRIMARY KEY,
            user_id INT NOT NULL,
            amount DECIMAL(10,2) NOT NULL,
            iban VARCHAR(34) NOT NULL,
            account_holder VARCHAR(120) NOT NULL,
            status ENUM('pending','paid','rejected','cancelled') NOT NULL DEFAULT 'pending',
            admin_id INT NULL,
            admin_note VARCHAR(255) NULL,
            bank_reference VARCHAR(100) NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            processed_at DATETIME NULL,
            INDEX idx_withdrawal_user (user_id),
            INDEX idx_withdrawal_status (status),
            CONSTRAINT fk_withdrawal_user FOREIGN KEY (user_id) REFERENCES users(id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
};
