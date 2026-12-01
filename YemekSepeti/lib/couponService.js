/**
 * Kupon yönetimi: satıcı paneli, admin paneli ve alıcıya açık listeler.
 */
const { Op, col, literal } = require('sequelize');
const { HttpError } = require('./httpError');
const { Coupon, CouponUsage, Seller } = require('../models');
const { parseSellerIds } = require('./couponHelpers');

const DAY = 24 * 3600 * 1000;
const num = (v) => parseFloat(v) || 0;
const numOrNull = (v) => (v ? parseFloat(v) : null);

const base = (c) => ({
    id: c.id,
    code: c.code,
    description: c.description || '',
    discountType: c.discount_type,
    discountValue: num(c.discount_value),
    minOrderAmount: num(c.min_order_amount),
    maxDiscountAmount: numOrNull(c.max_discount_amount),
    applicableSellerIds: parseSellerIds(c.applicable_seller_ids),
    validFrom: c.valid_from,
    validUntil: c.valid_until
});

function duplicateAs400(err) {
    if (err.name === 'SequelizeUniqueConstraintError') throw new HttpError(400, 'Bu kupon kodu zaten kullanılıyor.');
    throw err;
}

// ── Alıcı ────────────────────────────────────────────────────────────────────
async function activeCoupons({ limit } = {}) {
    const now = new Date();
    const rows = await Coupon.findAll({
        where: {
            is_active: true,
            valid_from: { [Op.lte]: now },
            valid_until: { [Op.gte]: now },
            [Op.or]: [{ usage_limit: -1 }, { used_count: { [Op.lt]: col('usage_limit') } }]
        },
        order: [['created_at', 'DESC'], ['id', 'DESC']],
        ...(limit ? { limit } : {})
    });
    return rows.map(base);
}

/** Cüzdan sayfası: kısıtlı kuponlarda satıcı adlarıyla birlikte */
async function activeCouponsWithSellers() {
    const coupons = await activeCoupons();
    const ids = [...new Set(coupons.flatMap((c) => c.applicableSellerIds || []))];
    const sellers = ids.length ? await Seller.findAll({ where: { id: ids, is_active: true }, attributes: ['id', 'shop_name'] }) : [];
    const names = new Map(sellers.map((s) => [s.id, s.shop_name]));
    return coupons.map((c) => ({
        ...c,
        applicableSellers: c.applicableSellerIds && c.applicableSellerIds.filter((id) => names.has(id)).sort((a, b) => a - b).map((id) => ({ id, name: names.get(id) }))
    }));
}

// ── Satıcı ───────────────────────────────────────────────────────────────────
async function sellerCoupons(sellerId, userId) {
    const rows = await Coupon.findAll({
        where: { [Op.or]: [{ applicable_seller_ids: null }, literal(`JSON_CONTAINS(applicable_seller_ids, '[${Number(sellerId)}]')`)] },
        order: [['is_active', 'DESC'], ['created_at', 'DESC'], ['id', 'DESC']]
    });
    return rows.map((c) => {
        const { validFrom, validUntil, ...rest } = base(c);
        return { ...rest, usageLimit: c.usage_limit, usedCount: c.used_count, validFrom, validUntil, isActive: c.is_active ? 1 : 0, createdAt: c.created_at, canEdit: c.created_by === userId };
    });
}

function sellerInput({ code, description, discountType, discountValue, minOrderAmount, maxDiscountAmount }) {
    if (!code || !discountValue) throw new HttpError(400, 'Kupon kodu ve indirim değeri gereklidir.');
    if (typeof code !== 'string' || code.length > 50) throw new HttpError(400, 'Geçersiz kupon kodu.');
    if (description != null && typeof description !== 'string') throw new HttpError(400, 'Geçersiz açıklama.');
    const type = discountType || 'fixed';
    if (!['fixed', 'percentage'].includes(type)) throw new HttpError(400, 'Geçersiz indirim türü.');
    const value = parseFloat(discountValue);
    if (!Number.isFinite(value) || value <= 0) throw new HttpError(400, "İndirim değeri 0'dan büyük olmalıdır.");
    if (type === 'percentage' && value > 100) throw new HttpError(400, "Yüzde indirim 100'ü aşamaz.");
    const optional = (v, message) => {
        if (v === undefined || v === null || v === '') return null;
        const n = parseFloat(v);
        if (!Number.isFinite(n) || n < 0) throw new HttpError(400, message);
        return n;
    };
    const maxDiscount = optional(maxDiscountAmount, 'Maksimum indirim tutarı negatif olamaz.');
    const minOrder = optional(minOrderAmount, 'Minimum sipariş tutarı negatif olamaz.');
    return { code, description: description || null, discount_type: type, discount_value: value, min_order_amount: minOrder || 0, max_discount_amount: maxDiscount || null };
}

const clampDays = (v) => Math.max(1, Math.min(3650, parseInt(v, 10) || 30));
/** MySQL DATETIME saniye tutar: iki tarih arası tam gün kalsın */
const now = () => new Date(Math.floor(Date.now() / 1000) * 1000);

async function createSellerCoupon(sellerId, userId, body) {
    const input = sellerInput(body);
    const from = now();
    await Coupon.create({ ...input, applicable_seller_ids: [sellerId], valid_from: from, valid_until: new Date(from.getTime() + clampDays(body.validDays) * DAY), created_by: userId }).catch(duplicateAs400);
}

async function updateSellerCoupon(couponId, userId, body) {
    const input = sellerInput(body);
    const coupon = await Coupon.findOne({ where: { id: couponId, created_by: userId } });
    if (!coupon) throw new HttpError(404, 'Kupon bulunamadı veya bu kuponu düzenleme yetkiniz yok.');
    await coupon.update({
        ...input,
        is_active: body.isActive !== undefined ? !!body.isActive : true,
        ...(body.validDays ? { valid_until: new Date(new Date(coupon.valid_from).getTime() + clampDays(body.validDays) * DAY) } : {})
    }).catch(duplicateAs400);
}

/** Kullanılmış kupon silinmez (muhasebe kaydı), pasifleştirilir. @returns {number} kullanım sayısı */
async function deleteSellerCoupon(couponId, userId) {
    const coupon = await Coupon.findOne({ where: { id: couponId, created_by: userId } });
    if (!coupon) throw new HttpError(404, 'Kupon bulunamadı veya bu kuponu silme yetkiniz yok.');
    const used = await CouponUsage.count({ where: { coupon_id: couponId } });
    if (used > 0) await coupon.update({ is_active: false });
    else await coupon.destroy();
    return used;
}

// ── Admin ────────────────────────────────────────────────────────────────────
async function adminCoupons({ page, limit, search, filter }) {
    const size = Math.max(1, Math.min(200, parseInt(limit, 10) || 50));
    const where = {};
    if (filter === 'active') Object.assign(where, { is_active: true, valid_until: { [Op.gte]: new Date() } });
    else if (filter === 'inactive') where.is_active = false;
    else if (filter === 'expired') where.valid_until = { [Op.lt]: new Date() };
    if (typeof search === 'string' && search.trim()) {
        const like = { [Op.like]: `%${search.trim()}%` };
        where[Op.or] = [{ code: like }, { description: like }];
    }
    const rows = await Coupon.findAll({ where, order: [['created_at', 'DESC'], ['id', 'DESC']], limit: size, offset: (Math.max(1, parseInt(page, 10) || 1) - 1) * size });
    return rows.map((c) => {
        const ids = parseSellerIds(c.applicable_seller_ids);
        const min = num(c.min_order_amount);
        const max = c.max_discount_amount != null ? parseFloat(c.max_discount_amount) : null;
        const limitOf = c.usage_limit != null ? c.usage_limit : -1;
        return {
            id: c.id, code: c.code, description: c.description,
            discount_type: c.discount_type, discountType: c.discount_type,
            discount_value: c.discount_value, discountValue: num(c.discount_value), amount: num(c.discount_value),
            min_order_amount: min, minOrderAmount: min,
            max_discount_amount: max, maxDiscountAmount: max,
            applicable_seller_ids: ids, sellerIds: ids,
            usage_limit: limitOf, usageLimit: limitOf,
            used_count: c.used_count || 0, usedCount: c.used_count || 0,
            valid_from: c.valid_from, valid_until: c.valid_until, validFrom: c.valid_from, validUntil: c.valid_until,
            is_active: c.is_active ? 1 : 0,
            created_at: c.created_at
        };
    });
}

function adminInput({ code, description, discountType, discountValue, amount, minOrderAmount, maxDiscountAmount, sellerIds }) {
    const opt = (v) => (v != null && v !== '' && Number.isFinite(parseFloat(v)) ? parseFloat(v) : null);
    return {
        code: String(code).trim(),
        description: description ? String(description).trim() : null,
        discount_type: discountType === 'percentage' ? 'percentage' : 'fixed',
        discount_value: parseFloat(discountValue ?? amount),
        min_order_amount: opt(minOrderAmount) || 0,
        max_discount_amount: opt(maxDiscountAmount),
        applicable_seller_ids: Array.isArray(sellerIds) && sellerIds.length ? sellerIds.map(Number).filter(Number.isInteger) : null
    };
}

async function createAdminCoupon(userId, body) {
    const from = now();
    const days = Math.max(1, parseInt(body.validDays, 10) || 30);
    await Coupon.create({ ...adminInput(body), valid_from: from, valid_until: new Date(from.getTime() + days * DAY), created_by: userId }).catch(duplicateAs400);
}

async function updateAdminCoupon(couponId, body) {
    if (!body.code || !(body.discountValue != null || body.amount != null)) throw new HttpError(400, 'Kupon kodu ve indirim değeri gerekli.');
    const input = adminInput(body);
    if (!(input.discount_value > 0)) throw new HttpError(400, 'Geçerli indirim değeri girin.');
    if (input.discount_type === 'percentage' && input.discount_value > 100) throw new HttpError(400, "Yüzde indirim 100'ü aşamaz.");
    if (input.min_order_amount < 0 || input.max_discount_amount < 0) throw new HttpError(400, 'Tutarlar negatif olamaz.');
    const coupon = await Coupon.findByPk(couponId);
    if (!coupon) throw new HttpError(404, 'Kupon bulunamadı.');
    const taken = await Coupon.count({ where: { code: input.code, id: { [Op.ne]: couponId } } });
    if (taken) throw new HttpError(400, 'Bu kupon kodu başka bir kuponda kullanılıyor.');
    await coupon.update(input).catch(duplicateAs400);
}

async function deleteAdminCoupon(couponId) {
    if (!(await Coupon.destroy({ where: { id: couponId } }))) throw new HttpError(404, 'Kupon bulunamadı.');
}

module.exports = {
    activeCoupons, activeCouponsWithSellers,
    sellerCoupons, createSellerCoupon, updateSellerCoupon, deleteSellerCoupon,
    adminCoupons, createAdminCoupon, updateAdminCoupon, deleteAdminCoupon
};
