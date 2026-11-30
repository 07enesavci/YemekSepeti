/**
 * KVKK: hesap silme (anonimleştirme) ve kişisel veri dışa aktarma.
 *
 * Silme neden "anonimleştirme"? Sipariş ve ödeme kayıtları yasal saklama yükümlülüğü (VUK/TTK) nedeniyle
 * tutulmak zorundadır. Bu yüzden sipariş satırları kalır ama kişiyi tanımlayan her şey silinir/bozulur:
 * ad, e-posta, telefon, adresler, kayıtlı kartlar (iyzico kasası dahil), kimlik/belge dosyaları,
 * bildirimler, favoriler, push abonelikleri, oturumlar.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const ACTIVE_ORDER_STATUSES = ['awaiting_payment', 'pending', 'confirmed', 'preparing', 'ready', 'on_delivery'];
const STAFF_ROLES = ['admin', 'super_admin', 'support'];
const UPLOADS_DIR = path.resolve(__dirname, '..', 'public', 'uploads');

class AccountError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

async function safeQuery(sequelize, sql, replacements, transaction) {
    try {
        const [rows] = await sequelize.query(sql, { replacements, transaction });
        return rows;
    } catch (err) {
        // Tablo henüz oluşmamış olabilir (ör. push_subscriptions) — silme işlemini engellemesin
        if (/doesn't exist/i.test(String(err.message))) return [];
        throw err;
    }
}

function removeUploadedFile(webPath) {
    if (!webPath || typeof webPath !== 'string' || !webPath.startsWith('/uploads/')) return;
    const full = path.resolve(UPLOADS_DIR, '.' + webPath.slice('/uploads'.length));
    if (!full.startsWith(UPLOADS_DIR + path.sep)) return; // dizin dışına çıkma koruması
    try { fs.unlinkSync(full); } catch (_) {}
}

/**
 * Hesabı anonimleştirir.
 * @param {number} userId
 * @param {object} opts
 * @param {string} [opts.password]   Kullanıcının kendi silmesinde zorunlu (yeniden doğrulama)
 * @param {boolean} [opts.byAdmin]   Admin silmesi: şifre istenmez
 */
async function anonymizeAccount(userId, { password, byAdmin = false } = {}) {
    const { sequelize, User } = require('../models');
    const user = await User.scope('withPassword').findByPk(userId);
    if (!user) throw new AccountError(404, 'Kullanıcı bulunamadı.');
    if (STAFF_ROLES.includes(user.role)) throw new AccountError(403, 'Yönetici/destek hesapları bu yolla silinemez.');
    if (user.fullname === 'Silinmiş Kullanıcı' && user.is_active === false) throw new AccountError(400, 'Hesap zaten silinmiş.');

    if (!byAdmin) {
        if (!password || !(await bcrypt.compare(String(password), user.password))) {
            throw new AccountError(401, 'Şifre hatalı. Hesap silme için mevcut şifrenizi girin.');
        }
    }

    // Açık işler varken silinemez
    const [[active]] = await sequelize.query(
        `SELECT
            (SELECT COUNT(*) FROM orders WHERE user_id = :id AND status IN (:st)) AS asBuyer,
            (SELECT COUNT(*) FROM orders o JOIN sellers s ON s.id = o.seller_id WHERE s.user_id = :id AND o.status IN (:st)) AS asSeller,
            (SELECT COUNT(*) FROM orders WHERE courier_id = :id AND status IN (:st)) AS asCourier`,
        { replacements: { id: userId, st: ACTIVE_ORDER_STATUSES } }
    );
    const activeCount = Number(active.asBuyer) + Number(active.asSeller) + Number(active.asCourier);
    if (activeCount > 0) {
        throw new AccountError(400, `${activeCount} aktif sipariş var. Siparişler tamamlanmadan hesap silinemez.`);
    }
    const balance = parseFloat(user.wallet_balance || 0);
    if (balance > 0) {
        throw new AccountError(400, `Cüzdanınızda ${balance.toFixed(2)} TL bakiye var. Önce para çekme talebi oluşturun veya bakiyeyi kullanın.`);
    }
    const [[pendingWithdrawal]] = await sequelize.query(
        `SELECT COUNT(*) AS n FROM wallet_withdrawals WHERE user_id = ? AND status = 'pending'`,
        { replacements: [userId] }
    ).catch(() => [[{ n: 0 }]]);
    if (Number(pendingWithdrawal.n) > 0) {
        throw new AccountError(400, 'Bekleyen para çekme talebiniz var. Sonuçlanmadan hesap silinemez.');
    }

    // Silinecek dosya ve iyzico kartlarını önceden topla
    const files = [];
    const sellerRows = await safeQuery(sequelize, 'SELECT tax_plate, id_card, activity_cert, business_license, logo_url, banner_url FROM sellers WHERE user_id = ?', [userId]);
    for (const r of sellerRows) files.push(...Object.values(r));
    const courierRows = await safeQuery(sequelize, 'SELECT id_card, driver_license FROM couriers WHERE user_id = ?', [userId]);
    for (const r of courierRows) files.push(...Object.values(r));
    const cards = await safeQuery(sequelize, 'SELECT iyzico_card_user_key, iyzico_card_token FROM payment_cards WHERE user_id = ?', [userId]);
    const oldEmail = user.email;

    const t = await sequelize.transaction();
    try {
        await user.update({
            email: `silindi-${userId}-${crypto.randomBytes(4).toString('hex')}@deleted.invalid`,
            fullname: 'Silinmiş Kullanıcı',
            phone: null,
            password: await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10),
            is_active: false
        }, { transaction: t });
        await safeQuery(sequelize, 'UPDATE users SET last_latitude = NULL, last_longitude = NULL, vehicle_type = NULL WHERE id = ?', [userId], t);

        // Siparişlere bağlı adresler sipariş geçmişi için kalır ama içerik silinir; diğerleri tamamen silinir
        await safeQuery(sequelize,
            `UPDATE addresses SET title = 'Silindi', full_address = 'Silindi', postal_code = NULL, latitude = NULL, longitude = NULL
             WHERE user_id = ? AND id IN (SELECT address_id FROM (SELECT DISTINCT address_id FROM orders WHERE address_id IS NOT NULL) x)`,
            [userId], t);
        await safeQuery(sequelize,
            `DELETE FROM addresses WHERE user_id = ? AND id NOT IN (SELECT address_id FROM (SELECT DISTINCT address_id FROM orders WHERE address_id IS NOT NULL) x)`,
            [userId], t);

        for (const sql of [
            `UPDATE wallet_withdrawals SET iban = CONCAT('TR**', RIGHT(iban, 4)), account_holder = 'Silindi' WHERE user_id = ?`,
            'DELETE FROM payment_cards WHERE user_id = ?',
            'DELETE FROM user_favorite_sellers WHERE user_id = ?',
            'DELETE FROM push_subscriptions WHERE user_id = ?',
            'DELETE FROM notifications WHERE user_id = ?',
            'DELETE FROM cart_items WHERE user_id = ?'
        ]) {
            await safeQuery(sequelize, sql, [userId], t);
        }
        await safeQuery(sequelize, 'DELETE FROM email_verification_codes WHERE email = ?', [oldEmail], t);

        // Satıcı / kurye: kapat, belge yollarını temizle
        await safeQuery(sequelize,
            `UPDATE sellers SET is_active = 0, is_open = 0, tax_plate = NULL, id_card = NULL, activity_cert = NULL,
                    business_license = NULL, logo_url = NULL, banner_url = NULL WHERE user_id = ?`, [userId], t);
        await safeQuery(sequelize, 'UPDATE couriers SET is_active = 0, id_card = NULL, driver_license = NULL WHERE user_id = ?', [userId], t);

        await t.commit();
    } catch (err) {
        await t.rollback();
        throw err;
    }

    // DB dışı temizlik (commit sonrası, en iyi çaba)
    files.forEach(removeUploadedFile);
    if (cards.length) {
        const iyzicoCards = require('./iyzicoCards');
        for (const c of cards) {
            if (c.iyzico_card_token) {
                iyzicoCards.deleteCard({ cardUserKey: c.iyzico_card_user_key, cardToken: c.iyzico_card_token }).catch(() => {});
            }
        }
    }
    const { destroyUserSessions } = require('./sessionHelper');
    await destroyUserSessions(userId);
    if (global.io) global.io.in(`user-${userId}`).disconnectSockets(true);
    try {
        const { Review } = require('../models');
        const reviews = await Review.findAll({ where: { user_id: userId }, attributes: ['seller_id'] });
        if (reviews.length) {
            const { recalculateSellerRatings } = require('./sellerRatingHelper');
            await recalculateSellerRatings(reviews.map((r) => r.seller_id));
        }
    } catch (_) {}
    return { ok: true };
}

/**
 * Kullanıcının kişisel verilerini dışa aktarır (KVKK m.11 — bilgi talep hakkı).
 * Kart numarası, şifre hash'i, belge dosyaları gibi gizli alanlar DÂHİL EDİLMEZ.
 */
async function exportUserData(userId) {
    const { sequelize } = require('../models');
    const q = (sql, params = [userId]) => safeQuery(sequelize, sql, params);

    const [user] = await q(`SELECT id, email, fullname, phone, role, wallet_balance, email_verified, created_at, updated_at FROM users WHERE id = ?`);
    if (!user) throw new AccountError(404, 'Kullanıcı bulunamadı.');

    const orders = await q(`SELECT id, order_number, status, delivery_type, payment_method, subtotal, delivery_fee, discount_amount,
                                   total_amount, coupon_code, created_at FROM orders WHERE user_id = ? ORDER BY created_at DESC`);
    const orderIds = orders.map((o) => o.id);
    const items = orderIds.length
        ? await q(`SELECT order_id, meal_name, meal_price, quantity, subtotal FROM order_items WHERE order_id IN (?)`, [orderIds])
        : [];
    for (const o of orders) o.items = items.filter((i) => i.order_id === o.id).map(({ order_id, ...rest }) => rest);

    const data = {
        exportedAt: new Date().toISOString(),
        note: 'Bu dosya KVKK kapsamında hakkınızda tuttuğumuz kişisel verileri içerir. Kart numaraları ve şifreler saklanmadığı/gizli olduğu için yer almaz.',
        profile: user,
        addresses: await q(`SELECT title, full_address, district, city, is_default, created_at FROM addresses WHERE user_id = ?`),
        paymentCards: await q(`SELECT card_name, card_number AS last_four, card_expiry_month, card_expiry_year, created_at FROM payment_cards WHERE user_id = ?`),
        orders,
        reviews: await q(`SELECT seller_id, order_id, rating, comment, created_at FROM reviews WHERE user_id = ?`),
        walletTransactions: await q(`SELECT transaction_type, amount, balance_after, description, related_order_id, created_at FROM wallet_transactions WHERE user_id = ? ORDER BY created_at DESC`),
        withdrawals: await q(`SELECT amount, iban, status, created_at, processed_at FROM wallet_withdrawals WHERE user_id = ? ORDER BY created_at DESC`),
        favorites: await q(`SELECT seller_id, created_at FROM user_favorite_sellers WHERE user_id = ?`),
        feedback: await q(`SELECT type, subject, message, status, created_at FROM feedbacks WHERE user_id = ?`),
        notifications: await q(`SELECT type, title, message, is_read, created_at FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 500`)
    };
    if (user.role === 'seller') {
        data.seller = (await q(`SELECT id, shop_name, location, description, is_active, created_at FROM sellers WHERE user_id = ?`))[0] || null;
    }
    if (user.role === 'courier') {
        data.courier = (await q(`SELECT id, is_active, created_at FROM couriers WHERE user_id = ?`))[0] || null;
        data.deliveries = await q(`SELECT order_id, status, estimated_payout, created_at FROM courier_tasks WHERE courier_id = ? ORDER BY created_at DESC`);
    }
    return data;
}

module.exports = { anonymizeAccount, exportUserData, AccountError };
