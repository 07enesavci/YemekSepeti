/**
 * Satıcı ve kurye istatistikleri (satıcı paneli + admin paneli).
 */
const { Op, fn, col, literal } = require('sequelize');
const { sequelize, User, Order, OrderItem } = require('../models');
const { startOfDay, periodStart } = require('./trTime');

/** Ödemesi tamamlanmamış kart siparişleri panellerde hiç görünmez */
const UNPAID = ['awaiting_payment', 'payment_failed'];
const int = (v) => parseInt(v, 10) || 0;
const num = (v) => parseFloat(v) || 0;
const countIf = (status) => literal(`COUNT(CASE WHEN status IN (${status.map((s) => sequelize.escape(s)).join(', ')}) THEN 1 END)`);
const sumDelivered = (expr) => literal(`COALESCE(SUM(CASE WHEN status = 'delivered' THEN ${expr} ELSE 0 END), 0)`);

// Kupon maliyetini kuponu veren üstlenir: satıcının KENDİ kuponunun indirimi satıcı kazancından düşer;
// admin/platform kuponunun indirimini platform karşılar (satıcı indirimsiz tutarı kazanır).
// Bağ coupon_usages.order_id üzerinden kurulur (kupon kodu sonradan değişse de doğru kalır).
// Yalnızca Order.findOne/findAll içinde (tablo takma adı `Order`) kullanılır.
const SELLER_FUNDED_DISCOUNT = `(CASE WHEN EXISTS (
    SELECT 1 FROM coupon_usages cu
    JOIN coupons c ON c.id = cu.coupon_id
    JOIN sellers s ON s.id = \`Order\`.\`seller_id\`
    WHERE cu.order_id = \`Order\`.\`id\` AND c.created_by = s.user_id
) THEN \`Order\`.\`discount_amount\` ELSE 0 END)`;
const SELLER_NET = `(subtotal - ${SELLER_FUNDED_DISCOUNT})`;

async function sellerEarnings(sellerId, period) {
    const since = periodStart(period);
    const row = await Order.findOne({
        where: { seller_id: sellerId, status: { [Op.notIn]: UNPAID }, ...(since ? { created_at: { [Op.gte]: since } } : {}) },
        attributes: [
            [fn('COUNT', col('id')), 'total'],
            [sumDelivered('subtotal'), 'revenue'],
            [sumDelivered('delivery_fee'), 'fees'],
            // Kazanç sayfasında satıcıdan düşülen kalem olarak gösterilir: yalnızca satıcının kendi kuponları
            [sumDelivered(SELLER_FUNDED_DISCOUNT), 'discounts'],
            // Net kazanç: ürün toplamı - satıcının kendi kuponlarının indirimi
            // (teslimat ücreti kuryenin/platformun payıdır, dahil edilmez; platform kuponu satıcıdan düşmez)
            [sumDelivered(SELLER_NET), 'earnings'],
            [countIf(['delivered']), 'completed'],
            [countIf(['cancelled']), 'cancelled']
        ],
        raw: true
    });
    return {
        totalOrders: int(row.total), totalRevenue: num(row.revenue), totalDeliveryFees: num(row.fees), totalDiscounts: num(row.discounts),
        totalEarnings: num(row.earnings), completedOrders: int(row.completed), cancelledOrders: int(row.cancelled)
    };
}

// "Enes Avcı" → "E*** A." (ad ve soyad ayrı maskelenir; tek parça isim "E***")
const maskName = (name) => {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '';
    const first = `${parts[0].charAt(0)}***`;
    return parts.length > 1 ? `${first} ${parts[parts.length - 1].charAt(0)}.` : first;
};

async function sellerDashboard(seller) {
    const today = await Order.findOne({
        where: { seller_id: seller.id, created_at: { [Op.gte]: startOfDay() } },
        attributes: [[countIf(['pending', 'confirmed']), 'fresh'], [countIf(['delivered']), 'completed'], [sumDelivered(SELLER_NET), 'earnings']],
        raw: true
    });
    const recent = await Order.findAll({
        where: { seller_id: seller.id, status: { [Op.notIn]: UNPAID } },
        include: [
            { model: User, as: 'buyer', attributes: ['fullname'], required: true },
            { model: OrderItem, as: 'items', attributes: ['quantity', 'meal_name'], required: false }
        ],
        order: [['created_at', 'DESC'], ['id', 'DESC']],
        limit: 5
    });
    return {
        stats: { newOrders: int(today.fresh), completedOrders: int(today.completed), todayEarnings: num(today.earnings), shopRating: num(seller.rating) },
        recentOrders: recent.map((o) => ({
            id: o.id,
            orderNumber: o.order_number,
            customer: maskName(o.buyer.fullname),
            items: o.items.map((i) => `${i.quantity} x ${i.meal_name}`).join(', ') || 'Belirtilmemiş',
            total: num(o.total_amount),
            discount: num(o.discount_amount),
            couponCode: o.coupon_code || null,
            status: o.status,
            date: new Date(o.created_at).toLocaleString('tr-TR')
        }))
    };
}

/** Admin: satıcının özeti ve sipariş geçmişi */
async function adminSellerStats(sellerId, { startDate, endDate } = {}) {
    const range = startDate && endDate ? { created_at: { [Op.between]: [new Date(`${startDate}T00:00:00Z`), new Date(`${endDate}T23:59:59Z`)] } } : {};
    const row = await Order.findOne({
        where: { seller_id: sellerId, ...range },
        attributes: [
            [countIf(['delivered']), 'delivered'],
            [countIf(['cancelled']), 'cancelled'],
            [literal(`COUNT(CASE WHEN status NOT IN ('delivered', 'cancelled', 'awaiting_payment', 'payment_failed') THEN 1 END)`), 'active'],
            [sumDelivered('total_amount'), 'revenue']
        ],
        raw: true
    });
    const orders = await Order.findAll({
        where: { seller_id: sellerId, ...range },
        attributes: ['id', 'order_number', 'total_amount', 'status', 'created_at', 'payment_method', 'delivery_type'],
        include: [{ model: User, as: 'buyer', attributes: ['fullname'], required: false }, { model: User, as: 'courier', attributes: ['fullname'], required: false }],
        order: [['created_at', 'DESC'], ['id', 'DESC']]
    });
    return {
        stats: { totalDelivered: int(row.delivered), totalCancelled: int(row.cancelled), totalActive: int(row.active), totalRevenue: num(row.revenue) },
        recentOrders: orders.map((o) => {
            const { buyer, courier, ...rest } = o.toJSON();
            return { ...rest, customer_name: buyer ? buyer.fullname : null, courier_name: courier ? courier.fullname : null };
        })
    };
}

/** Admin: kuryenin özeti ve son 50 teslimatı (courierUserId = users.id) */
async function adminCourierStats(courierUserId) {
    const row = await Order.findOne({
        where: { courier_id: courierUserId },
        attributes: [[countIf(['delivered']), 'delivered'], [countIf(['cancelled']), 'cancelled'], [sumDelivered('delivery_fee'), 'earnings']],
        raw: true
    });
    const recentOrders = await Order.findAll({
        where: { courier_id: courierUserId },
        attributes: ['id', 'order_number', 'total_amount', 'delivery_fee', 'status', 'created_at'],
        order: [['created_at', 'DESC'], ['id', 'DESC']],
        limit: 50
    });
    return { stats: { totalDelivered: int(row.delivered), totalCancelled: int(row.cancelled), totalEstimatedEarnings: num(row.earnings) }, recentOrders };
}

module.exports = { sellerEarnings, sellerDashboard, adminSellerStats, adminCourierStats, UNPAID };
