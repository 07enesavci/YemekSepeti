/**
 * Sipariş iptali — dört yol da (alıcı, satıcı, admin, zaman aşımı) bunu kullanır.
 * Tek transaction, kilitli satır: durum kontrolü + iade + durum geçişi + stok + kupon + kurye görevi birlikte olur.
 * Böylece "iade edildi ama sipariş onaylandı", çift iade ve çift stok iadesi mümkün değildir.
 */
const { refundOrder } = require('./orderRefund');
const { restoreOrderStock } = require('./orderStock');

class CancelError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

/**
 * @param {object} o
 * @param {number} o.orderId
 * @param {object} [o.where]            sahiplik koşulu ({ user_id } / { seller_id })
 * @param {string[]} o.allowedStatuses  iptal edilebilecek durumlar (kilit altında kontrol edilir)
 * @param {'card'|'wallet'} [o.refundTo]
 * @returns {Promise<{ order: object, refund: object }>}
 */
async function cancelOrder({ orderId, where = {}, allowedStatuses, refundTo = 'card', ip, reason = 'Sipariş iptali iadesi' }) {
    const { sequelize, Order, CourierTask } = require('../models');
    const { releaseCoupon } = require('./orderService');
    const { getStatusText } = require('./orderHelpers');
    return sequelize.transaction(async (t) => {
        const order = await Order.findOne({ where: { id: orderId, ...where }, transaction: t, lock: t.LOCK.UPDATE });
        if (!order) throw new CancelError(404, 'Sipariş bulunamadı veya size ait değil.');
        if (!allowedStatuses.includes(order.status)) {
            throw new CancelError(400, `Bu sipariş "${getStatusText(order.status)}" durumunda olduğu için iptal edilemez.`);
        }
        const refund = await refundOrder({ order, transaction: t, to: refundTo, ip, reason });
        await order.update({ status: 'cancelled' }, { transaction: t });
        await restoreOrderStock(order.id, t);
        await releaseCoupon(order.id, t);
        if (order.courier_id) await CourierTask.update({ status: 'cancelled' }, { where: { order_id: order.id }, transaction: t });
        return { order, refund };
    });
}

module.exports = { cancelOrder, CancelError };
