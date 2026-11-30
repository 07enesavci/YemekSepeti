/**
 * 001 — Eski "ensureX" şema düzeltmelerinin tamamı (idempotent).
 * Bu fonksiyonlar eskiden HER açılışta server.js'den çalışıyordu; artık bir kez çalışıp
 * schema_migrations tablosuna kaydediliyor. Mevcut (eski) veritabanlarında güvenle çalışır:
 * her ALTER, kolon zaten varsa sessizce geçilir.
 */
module.exports.up = async function up({ sequelize }) {
    // payment_cards için model yok; tablo eskiden bir request handler içinde oluşturuluyordu.
    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS payment_cards (
            id INT PRIMARY KEY AUTO_INCREMENT,
            user_id INT NOT NULL,
            card_name VARCHAR(100) NOT NULL,
            card_number VARCHAR(4) NOT NULL,
            card_number_encrypted TEXT NULL,
            card_expiry_month INT NOT NULL,
            card_expiry_year INT NOT NULL,
            is_default BOOLEAN DEFAULT FALSE,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
            INDEX idx_user_id (user_id),
            INDEX idx_is_default (is_default)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await ensureOrderDeliveryTypeColumn();
    await ensureOrderPaymentMethodEnum();
    await ensureOrderCashPaymentMethodColumn();
    await ensureMealIsApprovedColumn();
    await ensureSellerIsOpenColumn();
    await ensureSellerGeoColumns();
    await ensureSellerPickupEnabledColumn();
    await ensurePaymentCardsEncryptionColumns();
    await ensureUserOptionalColumns();
    await ensureSellerOwnCouriersColumn();
    await ensureCourierSellerIdColumn();
    await ensureCourierInviteColumns();
    await ensureOrderIsPoolRequestedColumn();
    await ensureOrderExtraColumns();
    await ensureCouponColumns();
    await ensureReviewSellerReplyColumns();
    await ensureReviewDeletionColumns();
    await ensurePushSubscriptionsTable();
    await ensureUserWalletBalanceColumn();

    // ---- aşağıdaki fonksiyonlar eski config/sequelize.js'ten taşındı ----
    /** MySQL/TiDB ENUM güncellemesi (iyzico ödeme yöntemi). Başarısız olursa sessiz geçilir. */
    async function ensureOrderPaymentMethodEnum() {
        try {
            await sequelize.query(
                `ALTER TABLE orders MODIFY COLUMN payment_method ENUM('credit_card','cash','wallet','iyzico') NOT NULL`
            );
        } catch (e) {
            // Sütun zaten güncel, farklı tip veya yetki — uygulama yine de çalışsın
        }
    }

    /**
     * Eski veritabanlarinda orders.delivery_type kolonu olmadiginda siparis olusturma 500 verir.
     * Pickup akisinin da sorunsuz calismasi icin address_id nullable olacak sekilde korunur.
     */
    async function ensureOrderDeliveryTypeColumn() {
        try {
            await sequelize.query(
                `ALTER TABLE orders MODIFY COLUMN address_id INT DEFAULT NULL`
            );
        } catch (_) {}

        try {
            await sequelize.query(
                `ALTER TABLE orders ADD COLUMN delivery_type ENUM('delivery','pickup','cargo') NOT NULL DEFAULT 'delivery' AFTER address_id`
            );
        } catch (_) {}

        // Kolon zaten varsa yukarıdaki ADD sessizce başarısız olur (kolon mevcut) ve eski ENUM tanımı
        // ('cargo' içermeyen) kalır — modeldeki (models/Order.js) üç değerle senkron tutmak için her
        // başlangıçta ENUM'u genişlet. Aksi halde delivery_type='cargo' ile sipariş oluşturma
        // "Data truncated for column 'delivery_type'" hatasıyla 500 döner (şema sürüklenmesi düzeltmesi).
        try {
            await sequelize.query(
                `ALTER TABLE orders MODIFY COLUMN delivery_type ENUM('delivery','pickup','cargo') NOT NULL DEFAULT 'delivery'`
            );
        } catch (_) {}
    }

    /** Kapıda ödeme alt seçeneği (nakit/kart) */
    async function ensureOrderCashPaymentMethodColumn() {
        try {
            await sequelize.query(
                `ALTER TABLE orders ADD COLUMN cash_payment_method ENUM('cash','card') NULL AFTER payment_method`
            );
        } catch (_) {}
        try {
            await sequelize.query(
                `ALTER TABLE orders MODIFY COLUMN cash_payment_method ENUM('cash','card') NULL`
            );
        } catch (_) {}
    }

    /**
     * meals.is_approved sütununun varlığını ve NOT NULL + DEFAULT 0 olmasını garanti eder.
     * Önce ADD (sütun yoksa); MODIFY yalnızca mevcut sütun için anlamlıdır — eski kodda
     * sadece MODIFY kullanıldığı için sütun hiç yokken hata yutuluyor ve public menü 500 veriyordu.
     */
    async function ensureMealIsApprovedColumn() {
        let added = false;
        try {
            await sequelize.query(
                `ALTER TABLE meals ADD COLUMN is_approved TINYINT(1) NOT NULL DEFAULT 0`
            );
            added = true;
        } catch (e) {
            const msg = String(e.message || '');
            const errno = e.parent && e.parent.errno;
            const dup = msg.includes('Duplicate column') || errno === 1060;
            if (!dup) {
                // Tablo yok vb. — MODIFY da muhtemelen başarısız olur
            }
        }
        if (added) {
            try {
                // Sütun yeni eklendiyse: daha önce eklenmiş satırlar alıcı menüsünde görünsün
                await sequelize.query(`UPDATE meals SET is_approved = 1`);
            } catch (_) {}
        }
        try {
            await sequelize.query(
                `ALTER TABLE meals MODIFY COLUMN is_approved TINYINT(1) NOT NULL DEFAULT 0`
            );
        } catch (_) {}
    }

    async function ensurePaymentCardsEncryptionColumns() {
        try {
            await sequelize.query(`ALTER TABLE payment_cards ADD COLUMN card_number_encrypted TEXT NULL`);
        } catch (_) {}
        // NOT: CVC kolonu (card_cvc_encrypted) artık eklenmez — CVC hiçbir koşulda saklanmaz (bkz. 002).
    }

    /**
     * sellers.is_open (mağaza açık/kapalı) — modelde var; eski DB'lerde sütun yoksa admin all-sellers 500 veriyordu.
     */
    async function ensureSellerIsOpenColumn() {
        try {
            await sequelize.query(
                `ALTER TABLE sellers ADD COLUMN is_open TINYINT(1) NOT NULL DEFAULT 1`
            );
        } catch (_) {}
        try {
            await sequelize.query(
                `ALTER TABLE sellers MODIFY COLUMN is_open TINYINT(1) NOT NULL DEFAULT 1`
            );
        } catch (_) {}
    }

    /**
     * Modelde olan teslimat/konum alanları eski veritabanlarında yoksa INSERT 500 verir (submit-documents-json).
     */
    async function ensureSellerGeoColumns() {
        const alters = [
            `ALTER TABLE sellers ADD COLUMN delivery_radius_km INT NOT NULL DEFAULT 0`,
            `ALTER TABLE sellers ADD COLUMN latitude DECIMAL(10,8) NULL`,
            `ALTER TABLE sellers ADD COLUMN longitude DECIMAL(11,8) NULL`
        ];
        for (const sql of alters) {
            try {
                await sequelize.query(sql);
            } catch (_) {}
        }
    }

    /**
     * APPROVE_ALL_SELLERS_ON_STARTUP=true iken tüm satıcıları onaylı ve açık işaretler (partner girişi / admin liste).
     * Kapatmak için .env: APPROVE_ALL_SELLERS_ON_STARTUP=false
     */
    async function ensureSellerPickupEnabledColumn() {
        try {
            await sequelize.query(
                `ALTER TABLE sellers ADD COLUMN pickup_enabled TINYINT(1) NOT NULL DEFAULT 1`
            );
        } catch (_) {}
        try {
            await sequelize.query(
                `ALTER TABLE sellers MODIFY COLUMN pickup_enabled TINYINT(1) NOT NULL DEFAULT 1`
            );
        } catch (_) {}
    }

    async function ensureSellerOwnCouriersColumn() {
        try {
            await sequelize.query(
                `ALTER TABLE sellers ADD COLUMN has_own_couriers TINYINT(1) NOT NULL DEFAULT 0`
            );
        } catch (_) {}
        try {
            await sequelize.query(
                `ALTER TABLE sellers MODIFY COLUMN has_own_couriers TINYINT(1) NOT NULL DEFAULT 0`
            );
        } catch (_) {}
    }

    async function ensureCourierSellerIdColumn() {
        try {
            await sequelize.query(
                `ALTER TABLE couriers ADD COLUMN seller_id INT NULL DEFAULT NULL`
            );
        } catch (_) {}
        // Index eklenmesi (sütun zaten varsa hata yutulur)
        try {
            await sequelize.query(
                `ALTER TABLE couriers ADD INDEX idx_couriers_seller_id (seller_id)`
            );
        } catch (_) {}
    }

    /**
     * Satıcının kuryeyi kadrosuna eklemesi artık kurye onayına bağlı (invite/accept akışı).
     * Eski DB'lerde bu sütunlar yoksa eklenir.
     */
    async function ensureCourierInviteColumns() {
        try {
            await sequelize.query(
                `ALTER TABLE couriers ADD COLUMN invite_status VARCHAR(20) NOT NULL DEFAULT 'none'`
            );
        } catch (_) {}
        try {
            await sequelize.query(
                `ALTER TABLE couriers ADD COLUMN invited_by_seller_id INT NULL DEFAULT NULL`
            );
        } catch (_) {}
    }

    async function ensureUserOptionalColumns() {
        const alters = [
            `ALTER TABLE users ADD COLUMN courier_status ENUM('online','offline') DEFAULT 'offline'`,
            `ALTER TABLE users ADD COLUMN vehicle_type VARCHAR(50) NULL`,
            `ALTER TABLE users ADD COLUMN last_latitude DECIMAL(10,8) NULL`,
            `ALTER TABLE users ADD COLUMN last_longitude DECIMAL(11,8) NULL`,
            `ALTER TABLE users ADD COLUMN email_verified TINYINT(1) DEFAULT 0`,
            `ALTER TABLE users ADD COLUMN two_factor_enabled TINYINT(1) DEFAULT 0`,
            `ALTER TABLE users ADD COLUMN two_factor_secret VARCHAR(255) NULL`,
            `ALTER TABLE users ADD COLUMN password_reset_token VARCHAR(255) NULL`,
            `ALTER TABLE users ADD COLUMN password_reset_expires DATETIME NULL`
        ];
        for (const sql of alters) {
            try {
                await sequelize.query(sql);
            } catch (_) {}
        }
    }
    async function ensureOrderIsPoolRequestedColumn() {
        try {
            await sequelize.query(
                `ALTER TABLE orders ADD COLUMN is_pool_requested TINYINT(1) DEFAULT 0`
            );
        } catch (_) {}
    }

    async function ensureCouponColumns() {
        const cols = [
            `ALTER TABLE coupons ADD COLUMN max_discount_amount DECIMAL(10,2) NULL`,
            `ALTER TABLE coupons ADD COLUMN applicable_seller_ids JSON NULL`,
            `ALTER TABLE coupons ADD COLUMN usage_limit INT DEFAULT -1`,
            `ALTER TABLE coupons ADD COLUMN used_count INT DEFAULT 0`,
            `ALTER TABLE coupons ADD COLUMN per_user_limit INT DEFAULT 1`,
            `ALTER TABLE coupons ADD COLUMN created_by INT NULL`,
        ];
        for (const sql of cols) {
            try { await sequelize.query(sql); } catch (_) {}
        }
    }

    async function ensureOrderExtraColumns() {
        const cols = [
            `ALTER TABLE orders ADD COLUMN cargo_company VARCHAR(100) NULL`,
            `ALTER TABLE orders ADD COLUMN cargo_tracking_number VARCHAR(100) NULL`,
            `ALTER TABLE orders ADD COLUMN iyzico_payment_data TEXT NULL`,
            `ALTER TABLE orders ADD COLUMN iyzico_refunded_at DATETIME NULL`,
            `ALTER TABLE orders ADD COLUMN partial_refund_amount DECIMAL(10,2) DEFAULT 0.00`,
            `ALTER TABLE orders ADD COLUMN cash_refund_note TEXT NULL`,
        ];
        for (const sql of cols) {
            try { await sequelize.query(sql); } catch (_) {}
        }
    }

    /**
     * Yorum yanıtlama (satıcı cevabı) sütunları. Eski DB'lerde yoksa eklenir.
     */
    async function ensureReviewSellerReplyColumns() {
        try {
            await sequelize.query(`ALTER TABLE reviews ADD COLUMN seller_reply TEXT NULL`);
        } catch (_) {}
        try {
            await sequelize.query(`ALTER TABLE reviews ADD COLUMN seller_reply_at DATETIME NULL`);
        } catch (_) {}
    }

    /**
     * Yorum silme isteği sütunları. Satıcı admin'den yorum silme talep edebilir.
     */
    async function ensureReviewDeletionColumns() {
        try {
            await sequelize.query(`ALTER TABLE reviews ADD COLUMN deletion_requested TINYINT(1) NOT NULL DEFAULT 0`);
        } catch (_) {}
        try {
            await sequelize.query(`ALTER TABLE reviews ADD COLUMN deletion_rejected TINYINT(1) NOT NULL DEFAULT 0`);
        } catch (_) {}
    }

    /**
     * Push notification subscription tablosu. İlk açılışta oluşturulur.
     */
    async function ensurePushSubscriptionsTable() {
        try {
            await sequelize.query(`
                CREATE TABLE IF NOT EXISTS push_subscriptions (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    user_id INT NOT NULL,
                    endpoint VARCHAR(500) NOT NULL,
                    p256dh VARCHAR(255) NOT NULL,
                    auth VARCHAR(255) NOT NULL,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    INDEX idx_push_user (user_id),
                    UNIQUE KEY uniq_push_endpoint (endpoint(255))
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            `);
        } catch (_) {}
    }

    /** users.wallet_balance sütunu yoksa ekle (cüzdan bakiyesi). */
    async function ensureUserWalletBalanceColumn() {
        try {
            await sequelize.query(
                `ALTER TABLE users ADD COLUMN wallet_balance DECIMAL(10,2) NOT NULL DEFAULT 0.00`
            );
        } catch (_) {
            // Sütun zaten mevcut
        }
    }
};
