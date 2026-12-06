/**
 * Test verisi üreticileri. Doğrudan test veritabanına yazar (uygulama ile aynı DB).
 * Her çağrı benzersiz e-posta üretir; testler birbirinin verisine dokunmaz.
 */
const path = require('path');
const crypto = require('crypto');
const mysql = require(path.join(__dirname, '..', '..', 'node_modules', 'mysql2', 'promise'));
const bcrypt = require(path.join(__dirname, '..', '..', 'node_modules', 'bcryptjs'));

const PASSWORD = 'Test1234!';
let pool = null;
let hashCache = null;

function db() {
    if (!pool) {
        pool = mysql.createPool({
            host: process.env.DB_HOST,
            port: parseInt(process.env.DB_PORT || '3306', 10),
            user: process.env.DB_USER,
            password: process.env.DB_PASSWORD,
            database: process.env.DB_NAME,
            connectionLimit: 3,
            timezone: '+00:00'
        });
        // timezone seçeneği yalnızca JS Date dönüşümünü etkiler; SQL'deki NOW()/DATE_ADD oturum saat dilimini
        // kullanır. Uygulama UTC çalıştığından fixture bağlantısı da UTC olmalı (UTC olmayan MySQL'de
        // "süresi dolmuş token" gibi testler yanlış saatle kırılıyordu).
        pool.pool.on('connection', (conn) => { conn.query("SET time_zone = '+00:00'"); });
    }
    return pool;
}

async function q(sql, params = []) {
    const [rows] = await db().query(sql, params);
    return rows;
}

async function one(sql, params = []) {
    const rows = await q(sql, params);
    return rows[0] || null;
}

function uid() {
    return crypto.randomBytes(5).toString('hex');
}

async function passwordHash() {
    if (!hashCache) hashCache = await bcrypt.hash(PASSWORD, 4);
    return hashCache;
}

async function createUser({ role = 'buyer', email, fullname, isActive = true, walletBalance = 0 } = {}) {
    const mail = email || `${role}-${uid()}@test.local`;
    const r = await q(
        `INSERT INTO users (email, password, fullname, role, is_active, email_verified, wallet_balance, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, NOW(), NOW())`,
        [mail, await passwordHash(), fullname || `Test ${role}`, role, isActive ? 1 : 0, walletBalance]
    );
    return { id: r.insertId, email: mail, password: PASSWORD, role };
}

async function createSeller({ isActive = true, isOpen = true, pickup = true, deliveryFee = 10, openingHours = null } = {}) {
    const user = await createUser({ role: 'seller' });
    const r = await q(
        `INSERT INTO sellers (user_id, shop_name, location, is_active, is_open, pickup_enabled, delivery_fee, opening_hours, created_at, updated_at)
         VALUES (?, ?, 'Kadıköy, İstanbul', ?, ?, ?, ?, ?, NOW(), NOW())`,
        [user.id, `Dükkan ${uid()}`, isActive ? 1 : 0, isOpen ? 1 : 0, pickup ? 1 : 0, deliveryFee,
            openingHours ? JSON.stringify(openingHours) : null]
    );
    return { ...user, sellerId: r.insertId, userId: user.id };
}

async function createMeal(sellerId, { price = 100, stock = -1, approved = true, available = true, uzakMesafe = false, name } = {}) {
    const r = await q(
        `INSERT INTO meals (seller_id, name, description, price, category, is_available, is_approved, stock_quantity, is_uzak_mesafe, created_at, updated_at)
         VALUES (?, ?, 'test', ?, 'Ana Yemek', ?, ?, ?, ?, NOW(), NOW())`,
        [sellerId, name || `Yemek ${uid()}`, price, available ? 1 : 0, approved ? 1 : 0, stock, uzakMesafe ? 1 : 0]
    );
    return { id: r.insertId, price, sellerId };
}

async function createCourier({ isActive = true, online = true } = {}) {
    const user = await createUser({ role: 'courier' });
    // Varsayılan courier_status 'offline' (pasif); pasif kurye görev alamaz. Testler aksi belirtilmedikçe aktif kurye kullanır.
    if (online) await q(`UPDATE users SET courier_status = 'online' WHERE id = ?`, [user.id]);
    const r = await q(
        `INSERT INTO couriers (user_id, is_active, created_at, updated_at) VALUES (?, ?, NOW(), NOW())`,
        [user.id, isActive ? 1 : 0]
    );
    return { ...user, courierId: r.insertId, userId: user.id };
}

async function createAddress(userId, overrides = {}) {
    const r = await q(
        `INSERT INTO addresses (user_id, title, full_address, district, city, is_default, created_at, updated_at)
         VALUES (?, 'Ev', 'Test Mah. 1', 'Kadıköy', 'İstanbul', 1, NOW(), NOW())`,
        [userId]
    );
    return { id: r.insertId, ...overrides };
}

async function createCoupon({ code, discountType = 'fixed', value = 20, minOrder = 0, usageLimit = -1, perUserLimit = 1, sellerIds = null } = {}) {
    const c = code || `T${uid().toUpperCase()}`;
    const r = await q(
        `INSERT INTO coupons (code, description, discount_type, discount_value, min_order_amount, valid_from, valid_until,
                              is_active, usage_limit, used_count, per_user_limit, applicable_seller_ids, created_at, updated_at)
         VALUES (?, 'test', ?, ?, ?, DATE_SUB(NOW(), INTERVAL 1 DAY), DATE_ADD(NOW(), INTERVAL 10 DAY), 1, ?, 0, ?, ?, NOW(), NOW())`,
        [c, discountType, value, minOrder, usageLimit, perUserLimit, sellerIds ? JSON.stringify(sellerIds) : null]
    );
    return { id: r.insertId, code: c };
}

const cartOf = (...items) => items.map(([meal, qty = 1, fakeSellerId]) => ({
    mealId: meal.id,
    quantity: qty,
    urun: { id: meal.id, sellerId: fakeSellerId || meal.sellerId },
    sellerId: fakeSellerId || meal.sellerId
}));

async function walletBalance(userId) {
    const row = await one('SELECT wallet_balance FROM users WHERE id = ?', [userId]);
    return row ? parseFloat(row.wallet_balance) : null;
}

async function close() {
    if (pool) { await pool.end(); pool = null; }
}

module.exports = {
    PASSWORD, q, one, uid, createUser, createSeller, createMeal, createCourier, createAddress,
    createCoupon, cartOf, walletBalance, close
};
