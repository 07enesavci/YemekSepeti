/**
 * Satıcının menüsü.
 */
const { HttpError } = require('./httpError');
const { Seller, Meal, UserFavoriteSeller, sequelize } = require('../models');
const { createNotification } = require('./notificationHelper');

const truthy = (v) => v === true || v === 'true' || v === 1;
const round2 = (n) => Math.round(n * 100) / 100;

function price(value, message) {
    const n = parseFloat(value);
    if (!Number.isFinite(n) || n <= 0 || n > 99999999) throw new HttpError(400, message);
    return n;
}

function imageUrl(value) {
    if (typeof value !== 'string' || value.trim() === '') return null;
    const url = value.trim();
    if (/^(javascript|data):/i.test(url) || /["']/.test(url)) throw new HttpError(400, "Geçersiz resim URL'si.");
    // Kolon 500 karakter; uzunu DB hatası (500) yerine anlaşılır 400 döner
    if (url.length > 500) throw new HttpError(400, "Resim URL'si çok uzun. Maksimum 500 karakter.");
    return url;
}

const weight = (value) => {
    const n = parseFloat(value);
    return Number.isFinite(n) && n > 0 ? round2(n) : 0;
};

/** Boş/geçersiz/negatif → -1 (sınırsız) */
const stock = (value) => {
    if (value === undefined || value === null || value === '') return -1;
    const n = parseInt(value, 10);
    return Number.isNaN(n) || n < 0 ? -1 : n;
};

function text(value, label, max, { required = true } = {}) {
    const t = value === undefined || value === null ? '' : String(value).trim();
    if (typeof value === 'object' && value !== null) throw new HttpError(400, `Geçersiz ${label}.`);
    if (required && !t) throw new HttpError(400, `Geçersiz ${label}.`);
    if (t.length > max) throw new HttpError(400, `${label} en fazla ${max} karakter olabilir.`);
    return t || null;
}

async function requireSeller(userId, attributes = ['id']) {
    const seller = await Seller.findOne({ where: { user_id: userId }, attributes });
    if (!seller) throw new HttpError(404, 'Satıcı kaydı bulunamadı.');
    return seller;
}

async function listMenu(userId) {
    const seller = await requireSeller(userId);
    const meals = await Meal.findAll({ where: { seller_id: seller.id }, order: [['category', 'ASC'], ['name', 'ASC']] });
    return meals.map((m) => ({
        id: m.id,
        category: m.category,
        name: m.name,
        description: m.description || '',
        price: parseFloat(m.price) || 0,
        imageUrl: !m.image_url || m.image_url.trim() === '' || m.image_url.includes('placeholder') ? null : m.image_url,
        isAvailable: m.is_available,
        isApproved: m.is_approved,
        isUzakMesafe: !!m.is_uzak_mesafe,
        cargoWeightDesi: parseFloat(m.cargo_weight_desi) || 0,
        stockQuantity: m.stock_quantity != null ? m.stock_quantity : -1
    }));
}

/** Satıcıyı favorileyenlere bildirim — başarısızlığı ürün eklemeyi etkilemez */
async function notifyFollowers(seller, mealName) {
    const favs = await UserFavoriteSeller.findAll({ where: { seller_id: seller.id }, attributes: ['user_id'] });
    for (const fav of favs) {
        await createNotification(
            fav.user_id, 'info', 'Favori restoranınız yeni ürün ekledi',
            `${seller.shop_name || 'Restoran'} "${mealName}" ürününü menüsüne ekledi. Menüyü inceleyebilirsiniz.`,
            seller.id
        );
    }
}

const emitMenuUpdated = (sellerId) => { if (global.io) global.io.emit('menu_updated', { sellerId }); };

async function addMeal(userId, body) {
    const { category, name, description } = body;
    if (!category || !name || body.price === undefined || body.price === null || body.price === '') {
        throw new HttpError(400, 'Kategori, isim ve fiyat gereklidir.');
    }
    const values = {
        category: text(category, 'kategori', 100),
        name: text(name, 'isim', 255),
        description: text(description, 'açıklama', 5000, { required: false }),
        price: price(body.price, "Geçerli bir fiyat giriniz (0'dan büyük olmalıdır)."),
        image_url: imageUrl(body.imageUrl),
        is_available: body.isAvailable === undefined || body.isAvailable === true || String(body.isAvailable).toLowerCase() === 'true',
        is_uzak_mesafe: truthy(body.isUzakMesafe),
        cargo_weight_desi: weight(body.cargoWeightDesi),
        stock_quantity: stock(body.stockQuantity)
    };
    const seller = await requireSeller(userId, ['id', 'shop_name']);
    const meal = await Meal.create({ ...values, seller_id: seller.id, is_approved: false });
    notifyFollowers(seller, values.name).catch((err) => console.error('Favori bildirimi hatası:', err));
    emitMenuUpdated(seller.id);
    return {
        id: meal.id, category, name, description,
        price: values.price, imageUrl: values.image_url, isAvailable: values.is_available, isUzakMesafe: values.is_uzak_mesafe,
        cargoWeightDesi: values.cargo_weight_desi, stockQuantity: values.stock_quantity, isApproved: false
    };
}

async function updateMeal(userId, mealId, body) {
    const seller = await requireSeller(userId);
    const meal = await Meal.findOne({ where: { id: mealId, seller_id: seller.id } });
    if (!meal) throw new HttpError(404, 'Yemek bulunamadı veya size ait değil.');
    const changes = {};
    if (body.category !== undefined) changes.category = text(body.category, 'kategori', 100);
    if (body.name !== undefined) changes.name = text(body.name, 'isim', 255);
    if (body.description !== undefined) changes.description = text(body.description, 'açıklama', 5000, { required: false });
    if (body.price !== undefined) changes.price = price(body.price, "Geçersiz fiyat. Fiyat 0'dan büyük bir sayı olmalıdır.");
    if (body.imageUrl !== undefined) changes.image_url = imageUrl(body.imageUrl);
    if (body.isAvailable !== undefined) changes.is_available = truthy(body.isAvailable);
    if (body.isUzakMesafe !== undefined) changes.is_uzak_mesafe = truthy(body.isUzakMesafe);
    if (body.cargoWeightDesi !== undefined) changes.cargo_weight_desi = weight(body.cargoWeightDesi);
    if (body.stockQuantity !== undefined) changes.stock_quantity = stock(body.stockQuantity);
    if (!Object.keys(changes).length) throw new HttpError(400, 'Güncellenecek alan belirtilmedi.');
    // Yalnızca gönderilen kolonlar yazılır: eşzamanlı siparişin düşürdüğü stok eski değerle ezilmez
    await Meal.update(changes, { where: { id: meal.id } });
    emitMenuUpdated(seller.id);
}

async function deleteMeal(userId, mealId) {
    const seller = await requireSeller(userId);
    const n = await Meal.destroy({ where: { id: mealId, seller_id: seller.id } });
    if (!n) throw new HttpError(404, 'Yemek bulunamadı veya size ait değil.');
    emitMenuUpdated(seller.id);
}

async function bulkPrice(userId, rawPercent) {
    const seller = await requireSeller(userId);
    const percent = parseFloat(rawPercent);
    if (!Number.isFinite(percent) || percent < -50 || percent > 100) {
        throw new HttpError(400, 'Yüzde -50 ile 100 arasında olmalı (örn: 10 = %10 artış).');
    }
    // Çarpan doğrulanmış sayıdan türetilir; ham kullanıcı girdisi SQL'e gömülmez
    const [updatedCount] = await Meal.update(
        { price: sequelize.literal('price * ' + Number(1 + percent / 100)) },
        { where: { seller_id: seller.id, is_approved: true } }
    );
    return { percent, updatedCount };
}

module.exports = { requireSeller, listMenu, addMeal, updateMeal, deleteMeal, bulkPrice };
