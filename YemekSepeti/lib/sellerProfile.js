/**
 * Satıcı profili: dükkan bilgileri, kargo ayarları, çalışma saatleri, görseller, e-posta değişikliği.
 */
const crypto = require('crypto');
const { Op } = require('sequelize');
const { HttpError } = require('./httpError');
const { sequelize, User, Seller, EmailVerificationCode } = require('../models');
const { getCityCoordinates } = require('../data/turkey-coordinates');
const { normalizeRegions } = require('./cargoGeo');
const { removeSellerImage, isAllowedSellerImage } = require('./uploadFiles');
const { sendVerificationCode } = require('../config/email');
const { numOr } = require('./numbers');

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const flag = (v) => v === true || v === 1 || v === '1';
const money = (v) => {
    const n = parseFloat(v);
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
};
const count = (v) => {
    const n = parseInt(v, 10);
    return Number.isNaN(n) || n < 0 ? 0 : n;
};

/** Satıcının belirlediği tutar: 0 geçerlidir (ücretsiz teslimat / sınır yok); boş, negatif veya üst sınır üstü 400 */
function amount(value, label, max) {
    const n = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
    if (!Number.isFinite(n) || n < 0 || n > max) throw new HttpError(400, `${label} 0 ile ${max} TL arasında olmalıdır.`);
    return Math.round(n * 100) / 100;
}

function text(value, label, max) {
    if (value !== null && typeof value !== 'string') throw new HttpError(400, `Geçersiz ${label}.`);
    if (value && value.length > max) throw new HttpError(400, `${label} en fazla ${max} karakter olabilir.`);
    return value;
}

/** Çalışma saatleri JSON kolonunda saklanır; düz metin { hours: "..." } olarak sarılır */
function workingHoursValue(raw) {
    if (raw === null) return null;
    if (typeof raw === 'object') return raw;
    const t = String(raw).trim();
    if (t === '' || t === 'null' || t === 'undefined') return null;
    if (typeof raw !== 'string') return { hours: t };
    try { return JSON.parse(raw); } catch (_) { return { hours: raw }; }
}

function sellerChanges(body) {
    const c = {};
    if (body.shopName !== undefined) {
        // Kesme işareti/tırnak ("Ahmet'in Yeri") meşru; etiket açabilecek < > engellenir. Çıktı ayrıca escape edilir.
        if (typeof body.shopName !== 'string' || /[<>]/.test(body.shopName)) throw new HttpError(400, 'İşletme adında < ve > karakterleri kullanılamaz.');
        c.shop_name = text(body.shopName, 'İşletme adı', 255);
    }
    if (body.description !== undefined) c.description = text(body.description, 'Açıklama', 5000);
    if (body.location !== undefined) {
        if (typeof body.location !== 'string') throw new HttpError(400, 'Geçersiz konum.');
        c.location = text(body.location, 'Konum', 255);
        const coords = getCityCoordinates(body.location);
        if (coords) Object.assign(c, { latitude: coords.lat, longitude: coords.lng });
    }
    if (body.deliveryFee !== undefined) c.delivery_fee = amount(body.deliveryFee, 'Teslimat ücreti', 1000);
    if (body.minOrderAmount !== undefined) c.min_order_amount = amount(body.minOrderAmount, 'Minimum sipariş tutarı', 10000);
    if (body.deliveryRadiusKm !== undefined) c.delivery_radius_km = count(body.deliveryRadiusKm);
    if (body.pickupEnabled !== undefined) c.pickup_enabled = flag(body.pickupEnabled);
    if (body.uzakMesafeEnabled !== undefined) c.uzak_mesafe_enabled = flag(body.uzakMesafeEnabled);
    if (body.cargoPricingMode !== undefined) c.cargo_pricing_mode = ['free', 'flat', 'by_region', 'by_weight'].includes(body.cargoPricingMode) ? body.cargoPricingMode : 'free';
    if (body.cargoFee !== undefined) c.cargo_fee = money(body.cargoFee);
    if (body.cargoFreeThreshold !== undefined) c.cargo_free_threshold = money(body.cargoFreeThreshold);
    if (body.cargoFeePer100km !== undefined) c.cargo_fee_per_100km = money(body.cargoFeePer100km);
    if (body.cargoMaxDistanceKm !== undefined) c.cargo_max_distance_km = count(body.cargoMaxDistanceKm);
    if (body.cargoRegions !== undefined) {
        // Geçerli il adlarına normalize edilir; boş = tüm Türkiye
        const regions = normalizeRegions(body.cargoRegions);
        c.cargo_regions = regions.length ? regions : null;
    }
    if (body.hasOwnCouriers !== undefined) c.has_own_couriers = flag(body.hasOwnCouriers);
    if (body.workingHours !== undefined) c.opening_hours = workingHoursValue(body.workingHours);
    return c;
}

/** Yeni adres aynı güven seviyesinde sayılmaz: email_verified düşer ve doğrulama kodu gönderilir */
async function sendEmailChangeCode(email) {
    const code = crypto.randomInt(100000, 1000000).toString();
    await EmailVerificationCode.destroy({ where: { email, type: 'email_change' } });
    await EmailVerificationCode.create({ email, code, type: 'email_change', expires_at: new Date(Date.now() + 5 * 60 * 1000), used: false });
    await sendVerificationCode(email, code, 'email_change');
}

/** @returns {Promise<{ sellerId: number, emailChanged: boolean, sessionPatch: object }>} */
async function updateProfile(userId, body) {
    const seller = await Seller.findOne({ where: { user_id: userId } });
    if (!seller) throw new HttpError(404, 'Satıcı kaydı bulunamadı.');

    // Önce TÜM alanlar doğrulanır: eskiden e-posta/ad yazıldıktan sonra başka alan reddedilince yarım güncelleme kalıyordu
    const userPatch = {};
    if (body.email !== undefined) {
        if (typeof body.email !== 'string' || !EMAIL.test(body.email)) throw new HttpError(400, 'Geçerli bir e-posta adresi giriniz.');
        const current = await User.findByPk(userId, { attributes: ['email'] });
        if (!current || current.email.toLowerCase() !== body.email.toLowerCase()) {
            const taken = await User.count({ where: { email: body.email, id: { [Op.ne]: userId } } });
            if (taken) throw new HttpError(400, 'Bu e-posta adresi zaten kullanılıyor.');
            Object.assign(userPatch, { email: body.email, email_verified: false });
        }
    }
    if (body.fullname !== undefined) {
        if (typeof body.fullname !== 'string' || body.fullname.trim() === '') throw new HttpError(400, 'Ad soyad boş olamaz.');
        userPatch.fullname = text(body.fullname.trim(), 'Ad soyad', 255);
    }
    const changes = sellerChanges(body);
    const removed = [];
    for (const [value, column, label] of [[body.logoUrl, 'logo_url', 'logo'], [body.bannerUrl, 'banner_url', 'banner']]) {
        if (value === undefined) continue;
        if (value === null) removed.push(seller[column]);
        else if (value !== seller[column] && !isAllowedSellerImage(value, seller.id)) throw new HttpError(400, `Geçersiz ${label} URL'si.`);
        changes[column] = value;
    }
    if (!Object.keys(changes).length && body.email === undefined && body.fullname === undefined) throw new HttpError(400, 'Güncellenecek alan belirtilmedi.');

    await sequelize.transaction(async (transaction) => {
        if (Object.keys(userPatch).length) await User.update(userPatch, { where: { id: userId }, transaction });
        if (Object.keys(changes).length) await Seller.update(changes, { where: { id: seller.id }, transaction });
    }).catch((err) => {
        if (err.name === 'SequelizeUniqueConstraintError') throw new HttpError(400, 'Bu e-posta adresi zaten kullanılıyor.');
        throw err;
    });
    removed.forEach((url) => removeSellerImage(url, seller.id));
    if (userPatch.email) await sendEmailChangeCode(userPatch.email).catch((err) => console.error('E-posta değişikliği kodu gönderilemedi:', err.message));

    const { email, fullname } = userPatch;
    return { sellerId: seller.id, emailChanged: !!email, sessionPatch: { ...(email ? { email } : {}), ...(fullname ? { fullname } : {}) } };
}

const parseJson = (v, fallback) => {
    if (typeof v !== 'string') return v;
    try { return JSON.parse(v); } catch (_) { return fallback; }
};

async function getProfile(userId) {
    const s = await Seller.findOne({ where: { user_id: userId }, include: [{ model: User, as: 'user', attributes: ['email', 'fullname'] }] });
    if (!s) throw new HttpError(404, 'Satıcı kaydı bulunamadı.');
    const regions = parseJson(s.cargo_regions, []);
    const hours = s.opening_hours;
    return {
        shopName: s.shop_name || '',
        description: s.description || '',
        location: s.location || '',
        workingHours: hours === null || hours === undefined || hours === '' ? '' : parseJson(hours, hours),
        logoUrl: s.logo_url || null,
        bannerUrl: s.banner_url || null,
        deliveryFee: numOr(s.delivery_fee, 15),
        minOrderAmount: numOr(s.min_order_amount, 0),
        deliveryRadiusKm: parseInt(s.delivery_radius_km, 10) || 0,
        pickupEnabled: !!s.pickup_enabled,
        uzakMesafeEnabled: s.uzak_mesafe_enabled ? 1 : 0,
        cargoPricingMode: s.cargo_pricing_mode || 'free',
        cargoFee: parseFloat(s.cargo_fee) || 0,
        cargoFreeThreshold: parseFloat(s.cargo_free_threshold) || 0,
        cargoFeePer100km: parseFloat(s.cargo_fee_per_100km) || 0,
        cargoRegions: Array.isArray(regions) ? regions : [],
        cargoMaxDistanceKm: parseInt(s.cargo_max_distance_km, 10) || 0,
        hasOwnCouriers: !!s.has_own_couriers,
        latitude: s.latitude,
        longitude: s.longitude,
        email: s.user ? s.user.email : '',
        fullname: s.user ? s.user.fullname : ''
    };
}

module.exports = { updateProfile, getProfile };
