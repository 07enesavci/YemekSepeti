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
    const { writeLog } = require('../config/logger');

    // Aşama 1 (kilitli): durumu doğrula. Kart iadesi (iyzico ağ çağrısı) gerekiyorsa kilit altında YALNIZCA durum
    // "iptal" olarak işaretlenir ve kilit bırakılır; aksi halde (cüzdan/ödemesiz) eski tek transaction akışı çalışır.
    const first = await sequelize.transaction(async (t) => {
        const order = await Order.findOne({ where: { id: orderId, ...where }, transaction: t, lock: t.LOCK.UPDATE });
        if (!order) throw new CancelError(404, 'Sipariş bulunamadı veya size ait değil.');
        if (!allowedStatuses.includes(order.status)) {
            throw new CancelError(400, `Bu sipariş "${getStatusText(order.status)}" durumunda olduğu için iptal edilemez.`);
        }
        const needsCardCall = order.payment_method === 'iyzico' && !!order.iyzico_payment_data && refundTo === 'card';
        if (needsCardCall) {
            const previousStatus = order.status;
            await order.update({ status: 'cancelled' }, { transaction: t });
            return { deferred: true, previousStatus };
        }
        const refund = await refundOrder({ order, transaction: t, to: refundTo, ip, reason });
        await order.update({ status: 'cancelled' }, { transaction: t });
        await restoreOrderStock(order.id, t);
        await releaseCoupon(order.id, t);
        if (order.courier_id) await CourierTask.update({ status: 'cancelled' }, { where: { order_id: order.id }, transaction: t });
        return { deferred: false, order, refund };
    });
    if (!first.deferred) return { order: first.order, refund: first.refund };

    // Aşama 2 (kilitsiz): iyzico iadesi. Sipariş zaten "iptal" olduğundan başka bir iptal/durum değişikliği araya giremez;
    // iade defteri (iyzico_refunds) çift iadeyi engeller. Başarısızsa durum eski haline döner.
    let refund;
    try {
        const fresh = await Order.findByPk(orderId);
        refund = await refundOrder({ order: fresh, to: refundTo, ip, reason });
    } catch (err) {
        try {
            await Order.update({ status: first.previousStatus }, { where: { id: orderId, status: 'cancelled' } });
        } catch (revertErr) {
            writeLog('ERROR', 'İptal geri alınamadı: iade başarısız oldu ama sipariş "iptal" kaldı — elle kontrol edin',
                { orderId, error: revertErr.message });
        }
        throw err;
    }

    // Aşama 3 (kilitli, DB'ye özgü): stok, kupon, kurye görevi. İade yapıldığı için buradaki hata iptali bozmaz, loglanır.
    try {
        await sequelize.transaction(async (t) => {
            const order = await Order.findOne({ where: { id: orderId }, transaction: t, lock: t.LOCK.UPDATE });
            await restoreOrderStock(order.id, t);
            await releaseCoupon(order.id, t);
            if (order.courier_id) await CourierTask.update({ status: 'cancelled' }, { where: { order_id: order.id }, transaction: t });
        });
    } catch (err) {
        writeLog('ERROR', 'İptal sonrası stok/kupon iadesi başarısız — elle düzeltin', { orderId, error: err.message });
    }
    const order = await Order.findByPk(orderId);
    return { order, refund };
}

module.exports = { cancelOrder, CancelError };
