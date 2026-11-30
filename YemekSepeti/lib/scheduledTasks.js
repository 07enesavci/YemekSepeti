const { writeLog, debugLog } = require('../config/logger');
/**
 * Periyodik (cron benzeri) görevler:
 *  1) Satıcı çalışma saatlerine göre otomatik aç/kapa
 *  2) Onaylanmayan siparişleri otomatik iptal + iade
 *
 * Her görev kendi try-catch'i içinde — biri patlasa diğeri devam eder.
 * setInterval ile çalışır (node-cron bağımlılığı eklenmedi).
 */

async function applyScheduleAutoToggle() {
    let Seller, Op;
    try {
        const models = require('../models');
        const sequelize = require('sequelize');
        Seller = models.Seller;
        Op = sequelize.Op;
    } catch (e) {
        return;
    }

    const { evaluateOpeningHours } = require('./openingHours');

    let sellers = [];
    try {
        sellers = await Seller.findAll({
            where: { opening_hours: { [Op.ne]: null } },
            attributes: ['id', 'opening_hours', 'is_open']
        });
    } catch (e) {
        return;
    }

    for (const seller of sellers) {
        try {
            // Saat dilimi (Europe/Istanbul) ve gece yarısını geçen vardiyalar openingHours.js'te ele alınır
            const evaluation = evaluateOpeningHours(seller.opening_hours);
            if (!evaluation) continue; // otomatik aç/kapa kapalı veya yapılandırma yok
            const shouldBeOpen = evaluation.open;

            if (!!seller.is_open !== shouldBeOpen) {
                await Seller.update({ is_open: shouldBeOpen }, { where: { id: seller.id } });
                if (global.io) {
                    global.io.emit('seller_status_updated', {
                        sellerId: seller.id,
                        isOpen: shouldBeOpen,
                        auto: true
                    });
                }
                writeLog('INFO', shouldBeOpen ? 'Dükkan otomatik açıldı' : 'Dükkan otomatik kapatıldı', { sellerId: seller.id });
            }
        } catch (e) {
            console.error('Schedule auto-toggle error for seller', seller.id, e.message);
        }
    }
}

async function applyOrderTimeout() {
    let Order, Seller, CourierTask, User, Op;
    let refundIyzicoPaymentForOrder, createNotification;
    try {
        const models = require('../models');
        const sequelize = require('sequelize');
        Order = models.Order;
        Seller = models.Seller;
        CourierTask = models.CourierTask;
        User = models.User;
        Op = sequelize.Op;
        ({ refundIyzicoPaymentForOrder } = require('./iyzicoRefund'));
        ({ createNotification } = require('./notificationHelper'));
    } catch (e) {
        return;
    }

    const TIMEOUT_MINUTES = parseInt(process.env.ORDER_TIMEOUT_MINUTES || '15', 10);
    if (TIMEOUT_MINUTES <= 0) return; // 0 veya negatif = devre dışı

    const cutoff = new Date(Date.now() - TIMEOUT_MINUTES * 60 * 1000);

    let expiredOrders = [];
    try {
        expiredOrders = await Order.findAll({
            where: {
                status: 'pending',
                created_at: { [Op.lt]: cutoff }
            },
            attributes: [
                'id', 'status', 'courier_id', 'payment_method',
                'iyzico_payment_data', 'iyzico_refunded_at', 'order_number',
                'seller_id', 'user_id', 'total_amount', 'created_at'
            ]
        });
    } catch (e) {
        return;
    }

    for (const order of expiredOrders) {
        try {
            // Liste çekildikten sonra durum değişmiş olabilir (örn. satıcı tam bu sırada onayladı) —
            // iade/iptal öncesi güncel durumu tekrar kontrol et (TOCTOU önlemi).
            const freshStatus = await Order.findByPk(order.id, { attributes: ['status'] });
            if (!freshStatus || freshStatus.status !== 'pending') {
                debugLog('Otomatik iptal atlandı (durum değişmiş)', { order: order.order_number });
                continue;
            }

            // iyzico iadesi (varsa)
            if (order.payment_method === 'iyzico' && order.iyzico_payment_data && !order.iyzico_refunded_at) {
                try {
                    await refundIyzicoPaymentForOrder(order, '127.0.0.1');
                    await Order.update({ iyzico_refunded_at: new Date() }, { where: { id: order.id } });
                } catch (refErr) {
                    console.error('Otomatik iptal iadesi başarısız, sipariş iptal edilmedi:', order.id, refErr.message);
                    continue;
                }
            }

            const { sequelize } = require('../models');
            const { restoreOrderStock } = require('./orderStock');
            const cancelledCount = await sequelize.transaction(async (t) => {
                const [n] = await Order.update(
                    { status: 'cancelled' },
                    { where: { id: order.id, status: 'pending' }, transaction: t }
                );
                if (n) await restoreOrderStock(order.id, t);
                return n;
            });
            if (cancelledCount === 0) {
                // Durum bu arada değişti (örn. satıcı onayladı) — artık pending değil, dokunma.
                debugLog('Otomatik iptal atlandı (durum değişmiş)', { order: order.order_number });
                continue;
            }

            if (order.courier_id) {
                try {
                    await CourierTask.update({ status: 'cancelled' }, { where: { order_id: order.id } });
                } catch (_) {}
            }

            // Cüzdanla ödenmiş siparişte bakiyeyi iade et (iptal kesinleştikten sonra; idempotent)
            if (order.payment_method === 'wallet') {
                try {
                    const { refundWalletForOrder } = require('./walletHelper');
                    await refundWalletForOrder(order.id, { reason: 'Otomatik iptal iadesi' });
                } catch (wErr) {
                    console.error('Otomatik iptal cüzdan iadesi başarısız:', order.id, wErr.message);
                }
            }

            // Socket bildirimleri
            if (global.io) {
                try {
                    const sellerRecord = await Seller.findByPk(order.seller_id, { attributes: ['user_id'] });
                    if (sellerRecord) {
                        global.io.to(`seller-${sellerRecord.user_id}`).emit('order_cancelled', {
                            id: order.id,
                            orderNumber: order.order_number,
                            status: 'cancelled',
                            cancelledBy: 'system',
                            reason: 'timeout',
                            totalAmount: parseFloat(order.total_amount),
                            createdAt: order.created_at
                        });
                    }
                } catch (_) {}

                global.io.to(`buyer-${order.user_id}`).emit('order_status_updated', {
                    orderId: order.id,
                    status: 'cancelled',
                    reason: 'timeout'
                });

                if (order.courier_id) {
                    global.io.to(`courier-${order.courier_id}`).emit('order_cancelled', {
                        id: order.id,
                        orderNumber: order.order_number,
                        status: 'cancelled'
                    });
                }
            }

            // Müşteri bildirimi
            try {
                await createNotification(
                    order.user_id,
                    'order_cancelled',
                    'Siparişiniz iptal edildi',
                    `Restoran ${TIMEOUT_MINUTES} dk içinde onaylamadığı için siparişiniz otomatik iptal edildi.${order.payment_method === 'iyzico' ? ' Ödemeniz iade edildi.' : ''}`,
                    order.id
                );
            } catch (_) {}

            writeLog('INFO', 'Sipariş zaman aşımıyla iptal edildi', { order: order.order_number });
        } catch (e) {
            console.error('Otomatik iptal hatası:', order.id, e.message);
        }
    }
}

let _tasksStarted = false;
let _intervals = [];

/**
 * Süresi dolan 3D Secure ödemeleri (PAYMENT_TIMEOUT_MINUTES, vars. 20 dk).
 * Ödeme denenmişse iyzico'ya sorulur: alınmışsa sipariş/bakiye tamamlanır, alınmamışsa iptal edilip stok/kupon iade
 * edilir, sonuç hâlâ belirsizse bir sonraki tura bırakılır (bkz. lib/paymentFinalizer.js).
 */
async function cleanupAbandonedPayments() {
    const minutes = parseInt(process.env.PAYMENT_TIMEOUT_MINUTES || '20', 10);
    const summary = { paid: 0, failed: 0, unknown: 0 };
    if (!(minutes > 0)) return summary;
    const { Order, sequelize } = require('../models');
    const { Op } = require('sequelize');
    const { reconcileOrder, reconcileTopup } = require('./paymentFinalizer');
    const cutoff = new Date(Date.now() - minutes * 60 * 1000);
    const run = async (label, id, fn) => {
        try {
            const outcome = await fn();
            if (summary[outcome] !== undefined) summary[outcome]++;
        } catch (err) {
            writeLog('ERROR', 'Ödeme mutabakatı hatası', { label, id, error: err.message });
        }
    };
    const orders = await Order.findAll({ where: { status: 'awaiting_payment', created_at: { [Op.lt]: cutoff } }, limit: 200 });
    for (const o of orders) await run('order', o.id, () => reconcileOrder(o));
    const [topups] = await sequelize.query(
        `SELECT * FROM wallet_topups WHERE status = 'pending' AND created_at < ? LIMIT 200`, { replacements: [cutoff] }
    );
    for (const t of topups) await run('topup', t.id, () => reconcileTopup(t));
    if (summary.paid || summary.failed || summary.unknown) writeLog('INFO', 'Ödeme mutabakatı', summary);
    return summary;
}

function startScheduledTasks() {
    if (_tasksStarted) return;
    _tasksStarted = true;

    // Her 60 saniyede bir tüm görevleri çalıştır
    const tick = async () => {
        try { await applyScheduleAutoToggle(); } catch (_) {}
        try { await applyOrderTimeout(); } catch (_) {}
        try { await cleanupAbandonedPayments(); } catch (_) {}
    };

    // İlk çalıştırma: server start sonrası 10 sn bekle (DB hazır olsun)
    setTimeout(tick, 10000);
    _intervals.push(setInterval(tick, 60 * 1000));

    writeLog('INFO', 'Zamanlanmış görevler başlatıldı');
}

function stopScheduledTasks() {
    _intervals.forEach(i => clearInterval(i));
    _intervals = [];
    _tasksStarted = false;
}

module.exports = {
    startScheduledTasks,
    stopScheduledTasks,
    applyScheduleAutoToggle,
    applyOrderTimeout,
    cleanupAbandonedPayments
};
