/**
 * Kurye — görev kabul, konum, teslim alma, teslim
 */
const express = require("express");
const { User, Order, Seller, Address, CourierTask, OrderItem, Courier } = require("../../../models");
const { Op } = require("sequelize");
const { sequelize } = require("../../../config/sequelize");
const { numOr, positiveId } = require("../../../lib/numbers");
const { createNotification } = require("../../../lib/notificationHelper");
const { sendInvoiceEmail } = require("../../../config/email");
const router = express.Router();

router.post("/tasks/:id/accept", async (req, res) => {
    try {
        const orderId = positiveId(req.params.id);
        if (!orderId) return res.status(400).json({ success: false, message: 'Geçersiz kimlik.' });
        const courierId = req.session.user.id;
            const orderRecord = await Order.findByPk(orderId, {
                attributes: ['id', 'user_id', 'seller_id', 'courier_id', 'status', 'delivery_fee', 'estimated_delivery_time', 'delivery_type'],
            include: [
                { model: Seller, as: 'seller', attributes: ['shop_name'], required: false },
                { model: Address, as: 'address', attributes: ['district', 'city'], required: false }
            ]
        });

        if (!orderRecord) {
            return res.status(404).json({ success: false, message: "Sipariş bulunamadı." });
        }

        if (orderRecord.delivery_type === 'pickup' || orderRecord.delivery_type === 'cargo') {
            return res.status(400).json({ success: false, message: "Bu sipariş gel al/kargo siparişi olduğu için kurye görevine açılamaz." });
        }

        if (orderRecord.courier_id !== null) {
            return res.status(400).json({ success: false, message: "Bu sipariş zaten bir kuryeye atanmış." });
        }

        if (orderRecord.status !== 'ready') {
            return res.status(400).json({ success: false, message: "Bu sipariş henüz hazır değil." });
        }

        // Pasif kurye görev alamaz (uygun görev listesi de pasifken boş döner; doğrudan istekle aşılamasın)
        const meUser = await User.findByPk(courierId, { attributes: ['courier_status'] });
        if (meUser && meUser.courier_status === 'offline') {
            return res.status(403).json({ success: false, message: "Pasif durumdasınız. Görev almak için durumunuzu aktif yapın." });
        }

        // Bir satıcının kadrosundaki kurye yalnızca o satıcının siparişlerini alabilir (liste de böyle filtrelenir)
        const me = await Courier.findOne({ where: { user_id: courierId }, attributes: ['seller_id'] });
        if (me && me.seller_id && me.seller_id !== orderRecord.seller_id) {
            return res.status(403).json({ success: false, message: "Yalnızca bağlı olduğunuz restoranın siparişlerini alabilirsiniz." });
        }
        // Platform kuryesi, kendi kuryesi olan restoranın siparişini alamaz (havuz listesiyle aynı kural)
        if (!(me && me.seller_id)) {
            const orderSeller = await Seller.findByPk(orderRecord.seller_id, { attributes: ['has_own_couriers'] });
            if (orderSeller && orderSeller.has_own_couriers) {
                return res.status(403).json({ success: false, message: "Bu restoran kendi kuryeleriyle çalışıyor; sipariş ortak havuzda değil." });
            }
        }

        // Aktif görev limiti: kurye aynı anda en fazla 3 sipariş alabilir
        const activeTaskCount = await Order.count({
            where: {
                courier_id: courierId,
                status: { [Op.in]: ['ready', 'on_delivery'] }
            }
        });
        if (activeTaskCount >= 3) {
            return res.status(400).json({
                success: false,
                message: "Aynı anda en fazla 3 aktif görev alabilirsiniz. Mevcut görevleri tamamlayın."
            });
        }

        const t = await sequelize.transaction();
        try {
            const [updatedRows] = await Order.update(
                { courier_id: courierId }, 
                { where: { id: orderId, courier_id: null, status: 'ready' }, transaction: t }
            );

            if (updatedRows === 0) {
                await t.rollback();
                return res.status(400).json({ success: false, message: "Bu sipariş başkası tarafından alınmış veya artık havuzda değil." });
            }

            const pickup = orderRecord.seller?.shop_name || 'Restoran';
            const deliveryLoc = orderRecord.address
                ? `${orderRecord.address.district || ''}, ${orderRecord.address.city || ''}`.replace(/^,\s*|,\s*$/g, '')
                : '';
            // Kurye ödemesi siparişte tahsil edilen teslimat ücretidir (ücretsiz teslimatta 0)
            const estimatedPayout = numOr(orderRecord.delivery_fee, 0);

            await CourierTask.create({
                order_id: orderId,
                courier_id: courierId,
                pickup_location: pickup,
                delivery_location: deliveryLoc,
                estimated_payout: estimatedPayout,
                status: 'assigned'
            }, { transaction: t });

            await t.commit();

            if (global.io) {
                global.io.emit('order_pool_removed', { orderId: orderId });
                if (orderRecord.user_id) {
                    global.io.to(`buyer-${orderRecord.user_id}`).emit('order_status_updated', {
                        orderId: orderId,
                        status: 'ready',
                        message: 'Kurye atandı, teslim almak için restorana gidiyor.'
                    });
                }
                // Admin sipariş sayfası canlı güncellensin
                global.io.to('admin').emit('admin_orders_updated', { reason: 'courier_assigned', orderId: orderId });
            }
        } catch (err) {
            await t.rollback();
            console.error('GÖREV KABUL HATA:', err);
            return res.status(500).json({ success: false, message: 'Görev kabul edilirken hata oluştu.' });
        }

        res.json({ success: true, message: 'Görev başarıyla kabul edildi.' });
    } catch (error) {
        console.error('ACCEPT ENDPOINT HATA:', error);
        res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
});

// Kurye anlık konum güncelleme (alıcı tarafında haritada gösterilir)
router.patch("/tasks/:id/location", async (req, res) => {
    try {
        const orderId = parseInt(req.params.id);
        const courierId = req.session.user.id;
        const { latitude, longitude } = req.body || {};
        if (!courierId || isNaN(orderId)) return res.status(400).json({ success: false, message: "Geçersiz istek." });
        const lat = parseFloat(latitude);
        const lng = parseFloat(longitude);
        if (Number.isNaN(lat) || Number.isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
            return res.status(400).json({ success: false, message: "Geçerli enlem/boylam girin." });
        }
        // Sadece aktif (on_delivery) siparişler için konum güncellenmeli
        const activeOrder = await Order.findOne({
            where: { id: orderId, courier_id: courierId, status: 'on_delivery' },
            attributes: ['id']
        });
        if (!activeOrder) {
            return res.status(400).json({ success: false, message: "Görev tamamlanmış veya aktif değil." });
        }

        const [updated] = await sequelize.query(
            "UPDATE courier_tasks SET courier_latitude = ?, courier_longitude = ?, updated_at = NOW() WHERE order_id = ? AND courier_id = ?",
            { replacements: [lat, lng, orderId, courierId] }
        );
        const affected = (updated && updated.affectedRows) ? updated.affectedRows : 0;
        if (affected === 0) {
            const hasCol = await sequelize.query(
                "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'courier_tasks' AND COLUMN_NAME = 'courier_latitude'",
                { type: require('sequelize').QueryTypes.SELECT }
            ).catch(() => []);
            if (!hasCol || hasCol.length === 0) {
                return res.status(501).json({ success: false, message: "Konum güncellemesi desteklenmiyor (veritabanı güncellemesi gerekebilir)." });
            }
            return res.status(404).json({ success: false, message: "Görev bulunamadı veya size ait değil." });
        }

        try {
            const orderInfo = await Order.findByPk(orderId, { attributes: ['user_id'] });
            if (orderInfo && global.io) {
                global.io.to(`buyer-${orderInfo.user_id}`).emit('courier_location_updated', {
                    orderId: orderId,
                    courierLat: lat,
                    courierLng: lng
                });
            }
        } catch (emErr) { console.error('Emit err', emErr); }

        res.json({ success: true, message: "Konum güncellendi." });
    } catch (error) {
        console.error('LOCATION UPDATE HATA:', error);
        res.status(500).json({ success: false, message: "Konum güncellenirken hata oluştu." });
    }
});

router.put("/tasks/:id/pickup", async (req, res) => {
    try {
        const orderId = positiveId(req.params.id);
        if (!orderId) return res.status(400).json({ success: false, message: 'Geçersiz kimlik.' });
        const courierId = req.session.user.id;
            const orderCheck = await Order.findByPk(orderId, { attributes: ['id', 'courier_id', 'status', 'delivery_type'] });

        if (!orderCheck) return res.status(404).json({ success: false, message: "Sipariş bulunamadı." });
        if (orderCheck.courier_id !== courierId) return res.status(403).json({ success: false, message: "Bu sipariş size ait değil." });
        if (orderCheck.delivery_type === 'pickup') return res.status(400).json({ success: false, message: "Gel al siparişlerde kurye teslim işlemi kullanılmaz." });
        // 'ready' (platform havuzu) veya 'on_delivery' (kendi kurye kabul etti) her iki durumda da pickup yapılabilir
        if (!['on_delivery', 'ready'].includes(orderCheck.status)) {
            return res.status(400).json({ success: false, message: `Bu sipariş alınabilir durumda değil (mevcut durum: ${orderCheck.status}).` });
        }

        // Idempotency: zaten teslim alındıysa tekrar güncelleme
        const existingTask = await CourierTask.findOne({
            where: { order_id: orderId, courier_id: courierId, status: { [Op.ne]: 'cancelled' } },
            attributes: ['id', 'status', 'picked_up_at']
        });
        if (existingTask && existingTask.status === 'picked_up') {
            return res.json({ success: true, message: 'Sipariş zaten teslim alınmış olarak işaretlendi.' });
        }
        // Koşullu: kontrol ile güncelleme arasında iptal edilen sipariş yeniden canlanmamalı
        const [picked] = await Order.update(
            { status: 'on_delivery' },
            { where: { id: orderId, courier_id: courierId, status: { [Op.in]: ['ready', 'on_delivery'] } } }
        );
        if (!picked) return res.status(409).json({ success: false, message: "Siparişin durumu bu sırada değişti. Sayfayı yenileyin." });
        await CourierTask.update(
            { status: 'picked_up', picked_up_at: new Date() },
            { where: { order_id: orderId, courier_id: courierId, status: { [Op.in]: ['assigned', 'on_way'] } } }
        );

        try {
            const orderInfo = await Order.findByPk(orderId, { attributes: ['user_id', 'order_number', 'delivery_type'] });
            if (orderInfo && global.io) {
                global.io.to(`buyer-${orderInfo.user_id}`).emit('order_status_updated', {
                    orderId: orderId,
                    status: 'on_delivery',
                    orderNumber: orderInfo.order_number,
                    deliveryType: orderInfo.delivery_type
                });
                // Admin sipariş sayfası canlı güncellensin
                global.io.to('admin').emit('admin_orders_updated', { reason: 'picked_up', orderId: orderId });
            }
        } catch(e) {}

        res.json({ success: true, message: 'Sipariş başarıyla alındı olarak işaretlendi.' });
    } catch (error) {
        console.error('PICKUP HATA:', error);
        res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
});

router.put("/tasks/:id/complete", async (req, res) => {
    try {
        const orderId = positiveId(req.params.id);
        if (!orderId) return res.status(400).json({ success: false, message: 'Geçersiz kimlik.' });
        const courierId = req.session.user.id;
            const orderCheck = await Order.findByPk(orderId, { attributes: ['id', 'user_id', 'courier_id', 'status', 'delivery_type'] });

        if (!orderCheck) return res.status(404).json({ success: false, message: "Sipariş bulunamadı." });
        if (orderCheck.courier_id !== courierId) return res.status(403).json({ success: false, message: "Bu sipariş size ait değil." });
        if (orderCheck.delivery_type === 'pickup') return res.status(400).json({ success: false, message: "Gel al siparişlerde kurye teslimi tamamlanamaz." });
        // Teslim tamamlamak için önce paket alınmış olmalı (on_delivery durumu zorunlu)
        if (orderCheck.status !== 'on_delivery') {
            return res.status(400).json({ success: false, message: `Siparişi teslim etmeden önce 'Paketi Teslim Al' adımını tamamlayın (mevcut durum: ${orderCheck.status}).` });
        }

        const [completed] = await Order.update({ status: 'delivered', delivered_at: new Date() }, { where: { id: orderId, courier_id: courierId, status: 'on_delivery' } });
        if (!completed) return res.status(409).json({ success: false, message: "Siparişin durumu bu sırada değişti. Sayfayı yenileyin." });
        const taskRow = await CourierTask.findOne({ where: { order_id: orderId, courier_id: courierId, status: { [Op.ne]: 'cancelled' } }, attributes: ['id', 'estimated_payout'] });
        if (taskRow) {
            await CourierTask.update(
                { status: 'delivered', delivered_at: new Date(), actual_payout: taskRow.estimated_payout },
                { where: { id: taskRow.id } }
            );
        }

        if (orderCheck && orderCheck.user_id) {
            createNotification(
                orderCheck.user_id,
                'order',
                'Sipariş teslim edildi',
                `Sipariş #${orderId} teslim edilmiştir. Afiyet olsun!`,
                orderId
            ).catch(() => {});

            // Müşteriye socket bildirimi gönder
            if (global.io) {
                global.io.to(`buyer-${orderCheck.user_id}`).emit('order_status_updated', {
                    orderId: orderId,
                    status: 'delivered',
                    deliveryType: orderCheck.delivery_type,
                    message: 'Siparişiniz teslim edildi. Afiyet olsun!'
                });
                // Admin sipariş sayfası canlı güncellensin
                global.io.to('admin').emit('admin_orders_updated', { reason: 'delivered', orderId: orderId });
            }

            // Faturayı gönder
            (async () => {
                try {
                    const fullOrder = await Order.findByPk(orderId, {
                        include: [
                            { model: User, as: 'buyer', attributes: ['fullname', 'phone', 'email'] },
                            { model: OrderItem, as: 'items', attributes: ['meal_name', 'quantity', 'meal_price', 'subtotal'] },
                            { model: Address, as: 'address', attributes: ['full_address'] },
                            { model: Seller, as: 'seller', attributes: ['shop_name'] }
                        ]
                    });
                    if (fullOrder && fullOrder.buyer && fullOrder.buyer.email) {
                        const orderMailData = {
                            orderNumber: fullOrder.order_number,
                            date: new Date(fullOrder.delivered_at || fullOrder.created_at).toLocaleString('tr-TR'),
                            sellerName: fullOrder.seller?.shop_name || "Ev Lezzetleri",
                            buyerName: fullOrder.buyer.fullname,
                            buyerPhone: fullOrder.buyer.phone || "-",
                            address: fullOrder.address ? fullOrder.address.full_address : "Adres bulunamadı",
                            paymentMethod: fullOrder.payment_method,
                            cashPaymentMethod: fullOrder.cash_payment_method,
                            items: fullOrder.items || [],
                            deliveryFee: fullOrder.delivery_fee,
                            discountAmount: fullOrder.discount_amount,
                            totalAmount: fullOrder.total_amount
                        };
                        await sendInvoiceEmail(fullOrder.buyer.email, orderMailData);
                    }
                } catch (invoiceErr) {
                    console.error('Fatura e-postası gönderilemedi (courier.js):', invoiceErr);
                }
            })();
        }

        res.json({ success: true, message: 'Görev başarıyla tamamlandı.' });
    } catch (error) {
        console.error('COMPLETE HATA:', error);
        res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
});

// Satıcının atadığı görevi kabul / red. Sipariş satırı kilitlenir ve durumlar kilit altında kontrol edilir:
// koşulsuz güncelleme, bu sırada iptal edilip parası iade edilmiş siparişi yeniden "yolda"/"hazır" yapıyordu.
async function respondToAssignment(courierId, taskId, accept) {
    const ref = await CourierTask.findOne({ where: { id: taskId, courier_id: courierId }, attributes: ['order_id'] });
    if (!ref) return { status: 404, message: "Görev bulunamadı." };
    return sequelize.transaction(async (transaction) => {
        const lock = transaction.LOCK.UPDATE;
        // Kilit sırası iptal ile aynı: önce sipariş, sonra görev (deadlock olmasın)
        const order = await Order.findByPk(ref.order_id, { transaction, lock });
        const task = await CourierTask.findByPk(taskId, { transaction, lock });
        if (!task || task.status !== 'assigned') return { status: 200, message: "Görev zaten işlenmiş." };
        if (!order || order.courier_id !== courierId || !['ready', 'on_delivery'].includes(order.status)) {
            await task.update({ status: 'cancelled' }, { transaction });
            return { status: 409, message: "Bu sipariş artık aktif değil." };
        }
        if (accept) {
            // Sipariş 'ready' kalır: kurye restorana gidiyor, paket henüz alınmadı.
            // 'on_delivery'ye "teslim al" (/pickup) adımında geçer.
            await task.update({ status: 'on_way' }, { transaction });
        } else {
            await task.update({ status: 'cancelled' }, { transaction });
            await order.update({ courier_id: null, status: 'ready' }, { transaction });
        }
        return { status: 200, order };
    });
}

router.put("/tasks/:id/accept-assigned", async (req, res) => {
    try {
        const taskId = parseInt(req.params.id, 10);
        if (!taskId) return res.status(400).json({ success: false, message: "Geçersiz görev ID." });
        const { status, message, order } = await respondToAssignment(req.session.user.id, taskId, true);
        if (order && global.io) {
            global.io.to(`buyer-${order.user_id}`).emit('order_status_updated', {
                orderId: order.id,
                status: 'ready',
                orderNumber: order.order_number,
                message: 'Kurye siparişinizi almak için yola çıktı.'
            });
        }
        return res.status(status).json({ success: status === 200, message: message || "Görev kabul edildi." });
    } catch (error) {
        console.error('ACCEPT-ASSIGNED HATA:', error);
        return res.status(500).json({ success: false, message: "Görev kabul edilirken hata oluştu." });
    }
});

router.put("/tasks/:id/reject-assigned", async (req, res) => {
    try {
        const taskId = parseInt(req.params.id, 10);
        if (!taskId) return res.status(400).json({ success: false, message: "Geçersiz görev ID." });
        const { status, message, order } = await respondToAssignment(req.session.user.id, taskId, false);
        if (order && global.io) {
            // Ret zaten kaydedildi: yayın sırasındaki bir hata kuryeye "başarısız" yanıtı döndürmemeli
            try {
                // Havuz duyurusu satıcı tarafıyla aynı (orders/seller.js): kendi kuryesi olan satıcının
                // siparişi yalnızca o satıcının kuryelerine duyurulur, tüm kuryelere değil.
                const sellerForPool = await Seller.findByPk(order.seller_id, { attributes: ['has_own_couriers'] });
                if (!sellerForPool || !sellerForPool.has_own_couriers) {
                    global.io.emit('order_pool_added', { orderId: order.id });
                } else {
                    const ownCouriers = await Courier.findAll({ where: { seller_id: order.seller_id, is_active: true }, attributes: ['user_id'] });
                    ownCouriers.forEach(c => {
                        global.io.to(`courier-${c.user_id}`).emit('order_pool_added', { orderId: order.id });
                    });
                }
                global.io.to(`buyer-${order.user_id}`).emit('order_status_updated', { orderId: order.id, status: 'ready', orderNumber: order.order_number });
            } catch (emitErr) {
                console.error('REJECT-ASSIGNED yayın hatası:', emitErr.message);
            }
        }
        return res.status(status).json({ success: status === 200, message: message || "Görev reddedildi. Sipariş tekrar havuza alındı." });
    } catch (error) {
        console.error('REJECT-ASSIGNED HATA:', error);
        return res.status(500).json({ success: false, message: "Görev reddedilirken hata oluştu." });
    }
});

module.exports = router;
