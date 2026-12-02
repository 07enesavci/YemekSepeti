/**
 * Sipariş servis katmanı — POST /api/orders ve 3D Secure geri dönüşü bu fonksiyonları paylaşır.
 *
 *   quoteOrder()        sepeti doğrular, fiyatı SUNUCUDA hesaplar (ürün, teslimat/kargo, kupon)
 *   persistOrder()      tek transaction: kupon limitleri (kilitli), stok düşümü, kalemler, kupon kullanımı, cüzdan
 *   cancelUnpaidOrder() ödemesi tamamlanmamış (3DS) siparişi geri alır: stok + kupon iadesi
 *   notifyOrderPlaced() bildirim, socket yayınları, onay e-postası
 *
 * Hatalar OrderError(status, message) olarak fırlatılır; route bunları doğrudan HTTP yanıtına çevirir.
 */
const { Op } = require('sequelize');
const { isDeadlockError } = require('./orderHelpers');
const { evaluateOpeningHours } = require('./openingHours');
const { evaluateCargo } = require('./cargoGeo');
const { debitWalletForOrder } = require('./walletHelper');
const { restoreOrderStock } = require('./orderStock');
const { debugLog, writeLog } = require('../config/logger');

const DEFAULT_DELIVERY_FEE = 15;
const MAX_QTY = 50;

class OrderError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const models = () => require('../models');

function cartMealId(item) {
    const id = item && (item.urun?.id ?? item.urun?.meal_id ?? item.meal_id ?? item.mealId);
    const n = parseInt(id, 10);
    return Number.isInteger(n) && n > 0 ? n : null;
}

/** Sepeti { mealId, quantity } satırlarına normalize eder; aynı ürün birden çok satırdaysa birleştirir. */
function normalizeCart(cart) {
    if (!Array.isArray(cart) || cart.length === 0) throw new OrderError(400, 'Sepet boş olamaz.');
    if (cart.length > 100) throw new OrderError(400, 'Sepette çok fazla satır var.');
    const merged = new Map();
    for (const item of cart) {
        const raw = item?.adet ?? item?.quantity ?? 1;
        const q = typeof raw === 'number' ? raw : (typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN);
        if (!Number.isInteger(q) || q < 1 || q > MAX_QTY) {
            throw new OrderError(400, `Sepetteki ürün adetleri 1-${MAX_QTY} arasında tam sayı olmalıdır.`);
        }
        const mealId = cartMealId(item);
        if (!mealId) throw new OrderError(400, 'Geçersiz sepet içeriği.');
        merged.set(mealId, (merged.get(mealId) || 0) + q);
    }
    for (const q of merged.values()) {
        if (q > MAX_QTY) throw new OrderError(400, `Bir üründen en fazla ${MAX_QTY} adet sipariş verilebilir.`);
    }
    return [...merged].map(([mealId, quantity]) => ({ mealId, quantity }));
}

async function resolveAddressId(userId, address, deliveryType) {
    const { Address } = models();
    if (deliveryType === 'pickup') return null;
    let addressId = typeof address === 'number' ? address : (typeof address === 'string' ? parseInt(address, 10) : null);
    if (addressId) {
        const owned = await Address.findOne({ where: { id: addressId, user_id: userId }, attributes: ['id'] });
        if (!owned) addressId = null;
    }
    if (!addressId) {
        const def = await Address.findOne({ where: { user_id: userId, is_default: true }, attributes: ['id'] });
        if (!def) throw new OrderError(400, 'Teslimat adresi bulunamadı. Lütfen önce profilinizden bir adres ekleyin.');
        addressId = def.id;
    }
    return addressId;
}

async function validateCoupon({ couponCode, userId, sellerId, subtotal }) {
    if (!couponCode || typeof couponCode !== 'string' || couponCode.trim() === '') return null;
    const { Coupon, CouponUsage } = models();
    const coupon = await Coupon.findOne({ where: { code: couponCode.toUpperCase().trim(), is_active: true } });
    if (!coupon) throw new OrderError(400, 'Geçersiz kupon kodu.');

    const now = new Date();
    const validUntil = new Date(coupon.valid_until);
    validUntil.setHours(23, 59, 59, 999);
    if (now < new Date(coupon.valid_from)) throw new OrderError(400, 'Bu kupon henüz geçerli değil.');
    if (now > validUntil) throw new OrderError(400, 'Bu kupon süresi dolmuş.');
    if (subtotal < parseFloat(coupon.min_order_amount || 0)) {
        throw new OrderError(400, `Bu kupon minimum ${parseFloat(coupon.min_order_amount)} TL sipariş için geçerlidir.`);
    }
    if (coupon.applicable_seller_ids) {
        let ids = coupon.applicable_seller_ids;
        if (typeof ids === 'string') { try { ids = JSON.parse(ids); } catch (_) { ids = []; } }
        if (Array.isArray(ids) && ids.length > 0 && !ids.map(Number).includes(Number(sellerId))) {
            throw new OrderError(400, 'Bu kupon bu satıcı için geçerli değil.');
        }
    }
    if (coupon.usage_limit === 0) throw new OrderError(400, 'Bu kupon artık kullanılamaz.');
    if (coupon.usage_limit > 0) {
        const used = await CouponUsage.count({ where: { coupon_id: coupon.id } });
        if (used >= coupon.usage_limit) throw new OrderError(400, 'Bu kupon kullanım limiti dolmuş.');
    }
    const perUser = coupon.per_user_limit != null ? coupon.per_user_limit : 1;
    if (perUser !== -1) {
        const mine = await CouponUsage.count({ where: { coupon_id: coupon.id, user_id: userId } });
        if (mine >= perUser) {
            throw new OrderError(400, perUser === 1 ? 'Bu kuponu daha önce kullandınız.' : `Bu kuponu en fazla ${perUser} kez kullanabilirsiniz.`);
        }
    }

    let discount = coupon.discount_type === 'percentage'
        ? (subtotal * parseFloat(coupon.discount_value)) / 100
        : parseFloat(coupon.discount_value);
    if (coupon.discount_type === 'percentage' && coupon.max_discount_amount) {
        discount = Math.min(discount, parseFloat(coupon.max_discount_amount));
    }
    discount = round2(Math.max(0, Math.min(discount, subtotal)));
    debugLog('Kupon uygulandı', { code: coupon.code, discount });
    return { id: coupon.id, code: coupon.code, discount };
}

/**
 * Sepeti doğrular ve tutarları sunucuda hesaplar. İstemcinin gönderdiği fiyat/satıcı bilgisi KULLANILMAZ.
 */
async function quoteOrder({ userId, cart, address, deliveryType, couponCode }) {
    const { Meal, Seller, Address } = models();
    const lines = normalizeCart(cart);
    let finalDeliveryType = deliveryType === 'pickup' ? 'pickup' : deliveryType === 'cargo' ? 'cargo' : 'delivery';

    const meals = await Meal.findAll({
        where: { id: { [Op.in]: lines.map((l) => l.mealId) }, is_available: true, is_approved: true },
        attributes: ['id', 'name', 'price', 'is_uzak_mesafe', 'seller_id', 'stock_quantity', 'cargo_weight_desi']
    });
    const byId = new Map(meals.map((m) => [m.id, m]));
    const missing = lines.filter((l) => !byId.has(l.mealId)).map((l) => l.mealId);
    if (missing.length) {
        throw new OrderError(400, `Bazı ürünler bulunamadı veya satışta değil. Ürün ID'leri: ${missing.join(', ')}`);
    }
    if (new Set(meals.map((m) => !!m.is_uzak_mesafe)).size > 1) {
        throw new OrderError(400, 'Kargo ürünleri (Uzak Mesafe) ile normal ürünler aynı siparişte bulunamaz. Lütfen sepetinizi düzenleyin.');
    }
    if (new Set(meals.map((m) => m.seller_id)).size > 1) {
        throw new OrderError(400, 'Farklı restoranlardan ürünler aynı siparişte bulunamaz. Lütfen sepetinizi düzenleyin.');
    }
    // Satıcı her zaman ürünlerin GERÇEK sahibidir (sepetteki sellerId'ye güvenilmez)
    const sellerId = meals[0].seller_id;
    const isCargoOrder = !!meals[0].is_uzak_mesafe;
    if (isCargoOrder) finalDeliveryType = 'cargo';

    if (!address && finalDeliveryType === 'delivery') throw new OrderError(400, 'Adres bilgisi gereklidir.');
    const addressId = await resolveAddressId(userId, address, finalDeliveryType);

    const seller = await Seller.findByPk(sellerId, {
        attributes: ['id', 'delivery_fee', 'min_order_amount', 'is_active', 'is_open', 'pickup_enabled', 'opening_hours', 'location', 'latitude', 'longitude',
            'cargo_pricing_mode', 'cargo_fee', 'cargo_free_threshold', 'cargo_fee_per_100km', 'cargo_regions', 'cargo_max_distance_km', 'cargo_fee_per_desi']
    });
    if (!seller) throw new OrderError(400, 'Satıcı bilgisi bulunamadı.');
    if (seller.is_active === false || seller.is_active === 0) throw new OrderError(400, 'Bu dükkan şu an sipariş kabul etmiyor.');
    if (seller.is_open === false || seller.is_open === 0) {
        throw new OrderError(400, 'Üzgünüz, bu dükkan şu an kapalı olduğu için sipariş alamıyor.');
    }
    const hours = evaluateOpeningHours(seller.opening_hours);
    if (hours && !hours.open) {
        const w = hours.window;
        throw new OrderError(400, w && w.enabled && w.openText && w.closeText
            ? `Bu dükkan şu an kapalı. Çalışma saatleri: ${w.openText} - ${w.closeText}`
            : 'Bu dükkan şu an kapalı.');
    }
    if (finalDeliveryType === 'pickup' && (seller.pickup_enabled === false || seller.pickup_enabled === 0)) {
        throw new OrderError(400, 'Bu restoran mağazadan teslim (Gel Al) siparişi kabul etmiyor.');
    }

    let subtotal = 0;
    let totalDesi = 0;
    const items = lines.map(({ mealId, quantity }) => {
        const m = byId.get(mealId);
        const stock = m.stock_quantity;
        if (stock !== -1 && stock != null && stock < quantity) {
            throw new OrderError(400, `${m.name || 'Ürün'} için yeterli stok yok (mevcut: ${stock}).`);
        }
        const price = parseFloat(m.price);
        subtotal += price * quantity;
        totalDesi += (parseFloat(m.cargo_weight_desi) || 0) * quantity;
        return { mealId, name: m.name, price, quantity, limitedStock: stock !== -1 && stock != null };
    });
    subtotal = round2(subtotal);
    totalDesi = round2(totalDesi);

    // Minimum sipariş: yalnızca adrese teslimde, indirim ve teslimat ücreti hariç ürün ara toplamına uygulanır.
    // Eskiden yalnızca vitrinde gösteriliyordu; istemci atlatılarak altında sipariş verilebiliyordu.
    if (finalDeliveryType === 'delivery') {
        const minOrder = parseFloat(seller.min_order_amount);
        if (Number.isFinite(minOrder) && minOrder > 0 && subtotal < minOrder) {
            throw new OrderError(400, `Bu restoranın minimum sipariş tutarı ${minOrder.toFixed(2)} TL. Sepetinizdeki ürün tutarı ${subtotal.toFixed(2)} TL.`);
        }
    }

    let deliveryFee;
    if (finalDeliveryType === 'pickup') {
        deliveryFee = 0;
    } else if (finalDeliveryType === 'cargo') {
        let dest = {};
        if (addressId) {
            const a = await Address.findByPk(addressId, { attributes: ['city', 'district', 'latitude', 'longitude'] });
            if (a) dest = { city: a.city, lat: a.latitude, lng: a.longitude };
        }
        const cargo = evaluateCargo(seller, dest, subtotal, totalDesi);
        if (!cargo.eligible) throw new OrderError(400, cargo.message || 'Bu adrese kargo gönderilemiyor.');
        deliveryFee = round2(cargo.fee);
    } else {
        // 0 TL teslimat ücreti geçerli bir değerdir (eskiden `|| 15` yüzünden ücretsiz teslimat yapan satıcıdan 15 TL alınıyordu)
        const fee = seller.delivery_fee == null ? DEFAULT_DELIVERY_FEE : parseFloat(seller.delivery_fee);
        deliveryFee = round2(Number.isFinite(fee) && fee >= 0 ? fee : DEFAULT_DELIVERY_FEE);
    }

    const coupon = await validateCoupon({ couponCode, userId, sellerId, subtotal });
    const discountAmount = coupon ? coupon.discount : 0;
    const total = round2(subtotal + deliveryFee - discountAmount);

    return { userId, sellerId, addressId, deliveryType: finalDeliveryType, items, subtotal, deliveryFee, discountAmount, coupon, total };
}

/** Son 30 sn içinde aynı tutarda verilmiş (ödemesi tamamlanmış) sipariş — çift tıklama koruması. */
async function findRecentDuplicate(quote) {
    const { Order } = models();
    return Order.findOne({
        where: {
            user_id: quote.userId,
            seller_id: quote.sellerId,
            total_amount: quote.total.toFixed(2),
            status: { [Op.notIn]: ['awaiting_payment', 'payment_failed', 'cancelled'] },
            created_at: { [Op.gte]: new Date(Date.now() - 30 * 1000) }
        },
        order: [['created_at', 'DESC']],
        attributes: ['id', 'order_number']
    });
}

function newOrderNumber() {
    const ts = Date.now().toString().slice(-6);
    const rnd = Math.floor(Math.random() * 1000).toString().padStart(3, '0');
    return `ORD-${new Date().getFullYear()}-${ts}${rnd}`;
}

/**
 * Siparişi tek transaction'da kaydeder. Deadlock'ta 3 kez dener.
 * @returns {Promise<object>} Order kaydı
 */
async function persistOrder(quote, { paymentMethod, cashPaymentMethod = null, iyzicoPaymentData = null, status = 'pending' }) {
    const { sequelize, Order, OrderItem, Coupon, CouponUsage, Meal } = models();
    const MAX_ATTEMPTS = 3;
    let lastErr = null;

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const t = await sequelize.transaction();
        try {
            if (quote.coupon && quote.discountAmount > 0) {
                const row = await Coupon.findByPk(quote.coupon.id, { transaction: t, lock: t.LOCK.UPDATE });
                if (!row) throw new OrderError(400, 'Kupon bulunamadı.');
                if (row.usage_limit === 0) throw new OrderError(400, 'Bu kupon artık kullanılamaz.');
                if (row.usage_limit > 0) {
                    const used = await CouponUsage.count({ where: { coupon_id: row.id }, transaction: t });
                    if (used >= row.usage_limit) throw new OrderError(400, 'Bu kupon kullanım limiti dolmuş.');
                }
                const perUser = row.per_user_limit != null ? row.per_user_limit : 1;
                if (perUser !== -1) {
                    const mine = await CouponUsage.count({ where: { coupon_id: row.id, user_id: quote.userId }, transaction: t });
                    if (mine >= perUser) {
                        throw new OrderError(400, perUser === 1 ? 'Bu kuponu daha önce kullandınız.' : `Bu kuponu en fazla ${perUser} kez kullanabilirsiniz.`);
                    }
                }
            }

            const orderNumber = newOrderNumber();
            const order = await Order.create({
                order_number: orderNumber,
                user_id: quote.userId,
                seller_id: quote.sellerId,
                address_id: quote.addressId,
                delivery_type: quote.deliveryType,
                payment_method: paymentMethod,
                cash_payment_method: paymentMethod === 'cash' ? (cashPaymentMethod === 'card' ? 'card' : 'cash') : null,
                subtotal: quote.subtotal.toFixed(2),
                delivery_fee: quote.deliveryFee.toFixed(2),
                discount_amount: quote.discountAmount.toFixed(2),
                coupon_code: quote.coupon ? quote.coupon.code : null,
                total_amount: quote.total.toFixed(2),
                status,
                iyzico_payment_data: iyzicoPaymentData
            }, { transaction: t });

            for (const it of quote.items) {
                if (!it.limitedStock) continue;
                // Atomik: eşzamanlı siparişler stoğu eksiye düşüremez
                const [n] = await Meal.update(
                    { stock_quantity: sequelize.literal(`stock_quantity - ${Number(it.quantity)}`) },
                    { where: { id: it.mealId, stock_quantity: { [Op.gte]: it.quantity } }, transaction: t }
                );
                if (n === 0) throw new OrderError(400, `${it.name} için stok kalmadı. Lütfen sepetinizi güncelleyin.`);
            }
            await OrderItem.bulkCreate(quote.items.map((it) => ({
                order_id: order.id,
                meal_id: it.mealId,
                meal_name: it.name,
                meal_price: it.price.toFixed(2),
                quantity: it.quantity,
                subtotal: (it.price * it.quantity).toFixed(2)
            })), { transaction: t });

            if (quote.coupon && quote.discountAmount > 0) {
                await CouponUsage.create({
                    coupon_id: quote.coupon.id, order_id: order.id, user_id: quote.userId,
                    discount_amount: quote.discountAmount.toFixed(2)
                }, { transaction: t });
                await Coupon.increment('used_count', { by: 1, where: { id: quote.coupon.id }, transaction: t });
            }

            if (paymentMethod === 'wallet') {
                try {
                    await debitWalletForOrder({ userId: quote.userId, amount: quote.total, orderId: order.id, orderNumber, transaction: t });
                } catch (wErr) {
                    if (wErr.code === 'WALLET_INSUFFICIENT') throw new OrderError(400, wErr.message);
                    throw wErr;
                }
            }

            await t.commit();
            return order;
        } catch (err) {
            await t.rollback();
            lastErr = err;
            if (!(err instanceof OrderError) && isDeadlockError(err) && attempt < MAX_ATTEMPTS - 1) {
                await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
                continue;
            }
            throw err;
        }
    }
    throw lastErr;
}

/** Kuponu siparişten geri alır (iptal). Aynı transaction içinde çağrılmalı. */
async function releaseCoupon(orderId, transaction) {
    const { CouponUsage, Coupon } = models();
    const usage = await CouponUsage.findOne({ where: { order_id: orderId }, transaction });
    if (!usage) return;
    await CouponUsage.destroy({ where: { order_id: orderId }, transaction });
    await Coupon.decrement('used_count', { by: 1, where: { id: usage.coupon_id, used_count: { [Op.gt]: 0 } }, transaction });
}

/**
 * Ödemesi tamamlanmamış (awaiting_payment) siparişi iptal eder: durum + stok + kupon tek transaction'da.
 * Durum zaten değişmişse (ör. ödeme bu arada tamamlandı) hiçbir şey yapmaz.
 * @returns {Promise<boolean>} iptal edildi mi
 */
async function cancelUnpaidOrder(orderId, reason = 'payment_failed', { onlyUnclaimed = false } = {}) {
    const { sequelize, Order } = models();
    return sequelize.transaction(async (t) => {
        const [n] = await Order.update(
            { status: 'payment_failed', iyzico_payment_data: null },
            // onlyUnclaimed: ödeme tamamlama çağrısı başlamışsa (claim) dokunma
            { where: { id: orderId, status: 'awaiting_payment', ...(onlyUnclaimed ? { iyzico_payment_data: null } : {}) }, transaction: t }
        );
        if (!n) return false;
        await restoreOrderStock(orderId, t);
        await releaseCoupon(orderId, t);
        writeLog('INFO', 'Ödenmemiş sipariş iptal edildi', { orderId, reason });
        return true;
    });
}

/** Yeni (ödemesi tamamlanmış) sipariş için bildirim, socket yayınları ve onay e-postası. Hata fırlatmaz. */
async function notifyOrderPlaced(orderId) {
    const { Order, OrderItem, User, Address, Seller } = models();
    const { createNotification } = require('./notificationHelper');
    try {
        const order = await Order.findByPk(orderId, {
            include: [
                { model: User, as: 'buyer', attributes: ['fullname', 'phone', 'email'] },
                { model: OrderItem, as: 'items', attributes: ['meal_name', 'quantity', 'meal_price', 'subtotal'] },
                { model: Address, as: 'address', attributes: ['full_address', 'district', 'city'], required: false },
                { model: Seller, as: 'seller', attributes: ['shop_name', 'user_id'], required: false }
            ]
        });
        if (!order) return;

        createNotification(order.user_id, 'order', 'Siparişiniz alındı', `Sipariş #${order.order_number} oluşturuldu.`, order.id).catch(() => {});

        if (global.io) {
            if (order.seller && order.seller.user_id) {
                global.io.to(`seller-${order.seller.user_id}`).emit('new_order', {
                    id: order.id,
                    orderNumber: order.order_number,
                    status: order.status,
                    buyerName: order.buyer?.fullname || 'Müşteri',
                    buyerPhone: order.buyer?.phone || '',
                    totalAmount: order.total_amount,
                    subtotal: order.subtotal,
                    deliveryFee: order.delivery_fee,
                    discountAmount: order.discount_amount,
                    couponCode: order.coupon_code,
                    items: order.items || [],
                    createdAt: new Date(order.created_at).toLocaleString('tr-TR')
                });
            }
            global.io.to(`buyer-${order.user_id}`).emit('order_placed', {
                id: order.id, orderNumber: order.order_number, totalAmount: order.total_amount, message: 'Siparişiniz alındı.'
            });
            global.io.to('admin').emit('admin_orders_updated', { reason: 'new_order' });
        }

        // Onay e-postası socket'ten bağımsız gönderilir (eskiden yalnızca Socket.IO açıkken gidiyordu)
        if (order.buyer && order.buyer.email) {
            const { sendOrderReceivedEmail } = require('../config/email');
            await sendOrderReceivedEmail(order.buyer.email, {
                orderNumber: order.order_number,
                date: new Date(order.created_at).toLocaleString('tr-TR'),
                sellerName: order.seller?.shop_name || 'Ev Lezzetleri',
                buyerName: order.buyer.fullname,
                buyerPhone: order.buyer.phone || '-',
                address: order.address ? order.address.full_address : (order.delivery_type === 'pickup' ? 'Gel Al' : '-'),
                paymentMethod: order.payment_method,
                cashPaymentMethod: order.cash_payment_method,
                items: order.items || [],
                deliveryFee: order.delivery_fee,
                discountAmount: order.discount_amount,
                totalAmount: order.total_amount
            }).catch((e) => writeLog('WARN', 'Sipariş onay e-postası gönderilemedi', { error: e.message }));
        }
    } catch (err) {
        writeLog('ERROR', 'Sipariş bildirimi hatası', { orderId, error: err.message });
    }
}

function quoteSummary(quote, order) {
    return {
        orderId: order.id,
        orderNumber: order.order_number,
        sellerId: quote.sellerId,
        subtotal: quote.subtotal.toFixed(2),
        deliveryFee: quote.deliveryFee.toFixed(2),
        discountAmount: quote.discountAmount.toFixed(2),
        couponCode: quote.coupon ? quote.coupon.code : null,
        total: quote.total.toFixed(2)
    };
}

module.exports = {
    OrderError,
    quoteOrder,
    findRecentDuplicate,
    persistOrder,
    releaseCoupon,
    cancelUnpaidOrder,
    notifyOrderPlaced,
    quoteSummary,
    normalizeCart
};
