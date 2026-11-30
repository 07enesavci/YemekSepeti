/**
 * Siparişler — satıcı işlemleri (liste, durum, kurye atama, kargoya verme)
 * (orders.js dosyasından bölündü — erişim kontrolü üst router'da)
 */
const express = require("express");
const db = require("../../../config/database");
const { requireRole } = require("../../../middleware/auth");
const { sequelize } = require("../../../config/database");
const { Seller, Address, Order, OrderItem, User, Coupon, CouponUsage, CourierTask, Courier } = require("../../../models");
const { Op } = require("sequelize");
const { createNotification } = require("../../../lib/notificationHelper");
const { refundIyzicoPaymentForOrder } = require("../../../lib/iyzicoRefund");
const { getStatusText } = require("../../../lib/orderHelpers");
const { refundWalletForOrder } = require("../../../lib/walletHelper");
const { debugLog } = require("../../../config/logger");
const { restoreOrderStock } = require("../../../lib/orderStock");
const { sendPickupReadyEmail, sendInvoiceEmail } = require("../../../config/email");
const { buildCargoTracking } = require("../../../lib/cargoCarriers");
const router = express.Router();


router.get("/seller/orders", requireRole('seller'), async (req, res) => {
    try {
        const userId = req.session?.user?.id;
        if (!userId) return res.status(401).json({ success: false, orders: [], message: "Oturum bulunamadı." });
        const { tab = 'new' } = req.query;
        const sellerRecord = await Seller.findOne({ where: { user_id: userId }, attributes: ['id', 'has_own_couriers'] });
        if (!sellerRecord) {
            return res.status(404).json({
                success: false,
                orders: [],
                message: "Satıcı kaydı bulunamadı."
            });
        }
        const shopId = sellerRecord.id;
        const hasOwnCouriers = !!sellerRecord.has_own_couriers;
        let statuses = [];
        if (tab === 'new') {
            statuses = ['pending', 'confirmed'];
        } else if (tab === 'preparing') {
            statuses = ['preparing'];
        } else if (tab === 'ready') {
            // Hazır siparişler — tüm teslimat tipleri (kurye/gel al/kargo bekleyen)
            statuses = ['ready'];
        } else if (tab === 'shipped') {
            statuses = ['on_delivery'];
        } else if (tab === 'history') {
            statuses = ['delivered', 'cancelled'];
        }
        const orderWhere = { seller_id: shopId, status: { [Op.in]: statuses } };

        const ordersRaw = await Order.findAll({
            where: orderWhere,
            include: [
                { model: User, as: 'buyer', attributes: ['fullname'] },
                { model: Address, as: 'address', attributes: ['district', 'city', 'full_address'], required: false },
                { model: OrderItem, as: 'items', attributes: ['quantity', 'meal_name'] },
                { model: User, as: 'courier', attributes: ['fullname'], required: false }
            ],
            order: [['created_at', 'DESC']]
        });
            const formattedOrders = ordersRaw.map(order => {
            const fullname = order.buyer?.fullname || 'Müşteri';
            const isCargo = order.delivery_type === 'cargo';
            const customerName = isCargo ? fullname : `${(fullname.charAt(0) || '')}*** ${(fullname.charAt(fullname.length - 1) || '')}`;
            let deliveryTypeBadge = '';
            if (order.delivery_type === 'pickup') deliveryTypeBadge = '<span class="badge badge-warning" style="background:#f39c12;color:white;padding:2px 6px;border-radius:4px;font-size:0.8rem;">Gel Al</span>';
            else if (isCargo) deliveryTypeBadge = '<span class="badge" style="background:#8e44ad;color:white;padding:2px 6px;border-radius:4px;font-size:0.8rem;">📦 Kargo</span>';
            // Kargo siparişlerde tam adres zorunlu — boş bırakılmamalı
            const cargoAddr = order.address
                ? (order.address.full_address || `${order.address.district || ''}, ${order.address.city || ''}`.replace(/^,\s*|,\s*$/g, '') || 'Adres belirtilmemiş')
                : (order.address_id ? `Adres ID: ${order.address_id}` : 'Adres bilgisi yok');
            const deliveryAddress = order.delivery_type === 'pickup'
                ? 'Gel Al (Mağazadan Teslim)'
                : isCargo
                    ? cargoAddr
                    : (order.address ? `${order.address.district || ''}, ${order.address.city || ''}`.replace(/^,\s*|,\s*$/g, '') || order.address.full_address : `Adres ID: ${order.address_id}`);
            const customerNameWithBadge = deliveryTypeBadge ? `${customerName} ${deliveryTypeBadge}` : customerName;
            const itemsStr = (order.items || []).map(i => `${i.quantity} x ${i.meal_name}`).join(', ') || 'Belirtilmemiş';

            return {
                id: order.id,
                orderNumber: order.order_number,
                status: order.status,
                deliveryType: order.delivery_type,
                statusText: getStatusText(order.status),
                courierId: order.courier_id || null,
                courierName: order.courier?.fullname || null,
                date: new Date(order.created_at).toLocaleString('tr-TR'),
                customer: customerNameWithBadge,
                address: deliveryAddress,
                items: itemsStr,
                total: parseFloat(order.total_amount) || 0,
                subtotal: parseFloat(order.subtotal) || 0,
                deliveryFee: parseFloat(order.delivery_fee) || 0,
                discount: parseFloat(order.discount_amount) || 0,
                couponCode: order.coupon_code || null,
                cargoCompany: order.cargo_company || null,
                cargoTrackingNumber: order.cargo_tracking_number || null,
                cargoTrackingUrl: order.cargo_tracking_url || null,
                paymentMethod: order.payment_method || 'credit_card',
                cashPaymentMethod: order.cash_payment_method || null
            };
        });
        
        
        res.json({
            success: true,
            orders: formattedOrders,
            tab: tab,
            hasOwnCouriers: hasOwnCouriers
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası."
        });
    }
});


router.put("/seller/orders/:id/status", requireRole('seller'), async (req, res) => {
    try {
        const orderId = parseInt(req.params.id);
        const sellerId = req.session.user.id;
        const { status } = req.body;
        
        if (!status) {
            return res.status(400).json({
                success: false,
                message: "Durum belirtilmedi."
            });
        }
        // Satıcının geçiş yapabileceği statüler
        // delivered: pickup ve cargo siparişlerinde satıcı işaretler
        const sellerAllowedStatuses = ['confirmed', 'preparing', 'ready', 'delivered', 'cancelled'];
        if (!sellerAllowedStatuses.includes(status)) {
            return res.status(400).json({
                success: false,
                message: "Bu durum değişikliğini yapamazsınız."
            });
        }

        const sellerRecord = await Seller.findOne({ where: { user_id: sellerId }, attributes: ['id'] });
        if (!sellerRecord) {
            return res.status(404).json({
                success: false,
                message: "Satıcı kaydı bulunamadı."
            });
        }

        const shopId = sellerRecord.id;

        const orderCheck = await Order.findOne({
            where: { id: orderId, seller_id: shopId },
            attributes: ['id', 'status', 'coupon_code']
        });

        if (!orderCheck) {
            return res.status(404).json({
                success: false,
                message: "Sipariş bulunamadı veya size ait değil."
            });
        }

        // Statü geçiş matrisi — mantıksız geçişleri engelle
        // Delivery tipi: pickup ve cargo'da satıcı 'delivered' yapabilir, normal teslimat kurye akışına aittir
        const currentStatus = orderCheck.status;
        const orderForType = await Order.findByPk(orderId, { attributes: ['delivery_type'] });
        const delivType = orderForType ? orderForType.delivery_type : 'delivery';

        const allowedTransitions = {
            pending:   ['confirmed', 'cancelled'],
            confirmed: ['preparing', 'cancelled'],
            preparing: ['ready', 'cancelled'],
            // ready → delivered: yalnızca pickup ve cargo siparişlerinde satıcı yapabilir
            ready: delivType === 'pickup' || delivType === 'cargo'
                ? ['delivered', 'cancelled']
                : ['cancelled'],
            // on_delivery → delivered: cargo'da kargo firması teslim ettiğinde satıcı işaretler
            on_delivery: delivType === 'cargo' ? ['delivered', 'cancelled'] : ['cancelled']
        };
        const allowed = allowedTransitions[currentStatus];
        if (!allowed || !allowed.includes(status)) {
            return res.status(400).json({
                success: false,
                message: `"${currentStatus}" durumundan "${status}" durumuna geçiş yapılamaz.`
            });
        }
        let fullOrder = null;
        if (status === 'cancelled') {
            const t = await sequelize.transaction();
            try {
                // Satırı kilitle ve iade durumunu TEKRAR kontrol et — eşzamanlı iki iptal isteğinin
                // ikisinin de iade tetiklemesini (çift iade) önler.
                fullOrder = await Order.findByPk(orderId, {
                    attributes: ['id', 'courier_id', 'payment_method', 'iyzico_payment_data', 'iyzico_refunded_at', 'order_number', 'seller_id', 'coupon_code'],
                    transaction: t,
                    lock: t.LOCK.UPDATE
                });
                if (fullOrder && fullOrder.seller_id === shopId) {
                    if (fullOrder.courier_id) {
                        await CourierTask.update({ status: 'cancelled' }, { where: { order_id: orderId }, transaction: t });
                    }
                    if (fullOrder.payment_method === 'wallet') {
                        await refundWalletForOrder(orderId, { transaction: t, reason: 'Satıcı iptali iadesi' });
                    }
                    if (fullOrder.payment_method === 'iyzico' && fullOrder.iyzico_payment_data && !fullOrder.iyzico_refunded_at) {
                        try {
                            await refundIyzicoPaymentForOrder(fullOrder, req.ip);
                        } catch (refErr) {
                            await t.rollback();
                            console.error('iyzico iade hatası (satıcı iptal):', refErr);
                            return res.status(502).json({
                                success: false,
                                message: "Ödeme iadesi tamamlanamadı. Sipariş iptal edilmedi. " + (refErr.message || '')
                            });
                        }
                        await Order.update(
                            { iyzico_refunded_at: new Date() },
                            { where: { id: orderId }, transaction: t }
                        );
                    }
                    // Kupon kurtarma — satıcı iptali sonrası kuponu geri ver
                    if (fullOrder.coupon_code) {
                        try {
                            const usageRow = await CouponUsage.findOne({ where: { order_id: orderId }, transaction: t });
                            if (usageRow) {
                                await CouponUsage.destroy({ where: { order_id: orderId }, transaction: t });
                                await Coupon.decrement('used_count', {
                                    by: 1,
                                    where: { id: usageRow.coupon_id, used_count: { [Op.gt]: 0 } },
                                    transaction: t
                                });
                            }
                        } catch (couponErr) {
                            console.error('Kupon kurtarma hatası (satıcı iptal):', couponErr);
                        }
                    }
                }
                await Order.update({ status: 'cancelled' }, { where: { id: orderId, seller_id: shopId }, transaction: t });
                await restoreOrderStock(orderId, t);
                await t.commit();

                if (fullOrder && fullOrder.seller_id === shopId && fullOrder.courier_id && global.io) {
                    global.io.to(`courier-${fullOrder.courier_id}`).emit('order_cancelled', {
                        id: fullOrder.id,
                        orderNumber: fullOrder.order_number,
                        status: 'cancelled',
                        message: 'Sipariş iptal edildi.'
                    });
                }
            } catch (err) {
                try { await t.rollback(); } catch (_) {}
                console.error('Sipariş iptal hatası (satıcı):', err);
                return res.status(500).json({ success: false, message: "Sipariş iptal edilirken bir hata oluştu." });
            }
        }
        const updateData = { status };
        if (status === 'delivered') {
            updateData.delivered_at = new Date();
        }
        if (status !== 'cancelled') {
            await Order.update(updateData, { where: { id: orderId, seller_id: shopId } });
        }
        const updatedOrder = await Order.findByPk(orderId, { attributes: ['user_id', 'order_number', 'courier_id', 'delivery_type'] });
        const isPickupOrder = updatedOrder && updatedOrder.delivery_type === 'pickup';
        
        if (status === 'ready' && updatedOrder && updatedOrder.courier_id === null && !isPickupOrder && global.io) {
            // Kendi kuryesi olan satıcılar için havuza atma — satıcı kendi atayacak veya kuryeler kendisi seçecek
            const sellerForPool = await Seller.findByPk(shopId, { attributes: ['has_own_couriers'] });
            if (!sellerForPool || !sellerForPool.has_own_couriers) {
                global.io.emit('order_pool_added', { orderId: orderId });
            } else {
                // Sadece kendi kuryelerine havuza eklendi bilgisini gönder (Uygun Siparişler'de görmeleri için)
                const ownCouriers = await Courier.findAll({ where: { seller_id: shopId, is_active: true } });
                ownCouriers.forEach(c => {
                    global.io.to(`courier-${c.user_id}`).emit('order_pool_added', { orderId: orderId });
                });
            }
        }
        const statusTitles = isPickupOrder ? {
            confirmed: 'Sipariş onaylandı',
            preparing: 'Sipariş hazırlanıyor',
            ready: 'Siparişiniz hazır',
            delivered: 'Sipariş teslim alındı',
            cancelled: 'Sipariş iptal edildi'
        } : {
            confirmed: 'Sipariş onaylandı',
            preparing: 'Sipariş hazırlanıyor',
            ready: 'Sipariş hazır',
            on_delivery: 'Sipariş yolda',
            delivered: 'Sipariş teslim edildi',
            cancelled: 'Sipariş iptal edildi'
        };
        if (updatedOrder && statusTitles[status]) {
            const isPickupStatusReady = isPickupOrder && status === 'ready';
            const notificationTitle = isPickupStatusReady ? 'Siparişiniz Teslim Alınabilir' : statusTitles[status];
            const notificationMessage = isPickupStatusReady
                ? `Sipariş #${orderId} hazır. Lütfen restorandan teslim alın.`
                : `Sipariş #${orderId} durumu: ${statusTitles[status]}.`;
            
            createNotification(updatedOrder.user_id, 'order', notificationTitle, notificationMessage, orderId).catch(() => {});
            
            // "Gel Al" siparişi hazır olduğunda e-posta gönder
            if (isPickupStatusReady) {
                (async () => {
                    try {
                        const buyerUser = await User.findByPk(updatedOrder.user_id, { attributes: ['email'] });
                        const shop = await Seller.findByPk(shopId, { attributes: ['shop_name'] });
                        if (buyerUser && buyerUser.email && shop) {
                            await sendPickupReadyEmail(buyerUser.email, updatedOrder.order_number, shop.shop_name);
                        }
                    } catch (emailErr) {
                        console.error('Gel Al hazır e-postası gönderilemedi:', emailErr);
                    }
                })();
            }

            if (status === 'delivered') {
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
                        console.error('Fatura e-postası gönderilemedi (orders.js):', invoiceErr);
                    }
                })();
            }

            if (global.io) {
                global.io.to(`buyer-${updatedOrder.user_id}`).emit('order_status_updated', {
                    orderId: orderId,
                    status: status,
                    orderNumber: updatedOrder.order_number,
                    deliveryType: updatedOrder.delivery_type,
                    message: notificationMessage
                });
                // Admin sipariş sayfası canlı güncellensin
                global.io.to('admin').emit('admin_orders_updated', { reason: 'status', orderId: orderId, status: status });
            }
        }
        // Socket.IO ile iptal bildirimini gönder
        if (status === 'cancelled' && global.io) {
            try {
                const cancelledOrder = await Order.findByPk(orderId, {
                    attributes: ['id', 'order_number', 'total_amount', 'created_at', 'user_id']
                });
                
                if (cancelledOrder) {
                    const sellerUser = await Seller.findByPk(shopId, { attributes: ['user_id'] });
                    if (sellerUser) {
                        const buyerUser = await User.findByPk(cancelledOrder.user_id, { attributes: ['fullname'] });
                        global.io.to(`seller-${sellerUser.user_id}`).emit('order_cancelled', {
                            id: cancelledOrder.id,
                            orderNumber: cancelledOrder.order_number,
                            status: 'cancelled',
                            buyerName: buyerUser?.fullname || 'Bilinmeyen',
                            totalAmount: parseFloat(cancelledOrder.total_amount),
                            cancelledBy: 'seller',
                            createdAt: cancelledOrder.created_at
                        });
                        debugLog('Sipariş satıcı tarafından iptal edildi', { order: cancelledOrder.order_number });
                    }
                }
            } catch (socketError) {
                console.error('Socket.IO emit hatası:', socketError);
            }
        }
        
        res.json({
            success: true,
            message: "Sipariş durumu güncellendi."
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası."
        });
    }
});


router.post("/seller/assign-courier/:id", requireRole('seller'), async (req, res) => {
    try {
        const orderId = parseInt(req.params.id);
        const userId = req.session.user.id;
        const sellerRecord = await Seller.findOne({ where: { user_id: userId }, attributes: ['id'] });
        
        if (!sellerRecord) {
            return res.status(404).json({ success: false, message: "Satıcı kaydı bulunamadı." });
        }
        
        const shopId = sellerRecord.id;
        const order = await Order.findOne({ where: { id: orderId, seller_id: shopId }, attributes: ['id', 'courier_id', 'status', 'delivery_type'] });

        if (!order) {
            return res.status(404).json({ success: false, message: "Sipariş bulunamadı veya size ait değil." });
        }
        
        if (order.status !== 'ready') {
            return res.status(400).json({ success: false, message: "Sipariş hazır durumunda değil. Önce siparişi hazır durumuna getirin." });
        }

        if (order.delivery_type === 'pickup') {
            return res.status(400).json({ success: false, message: "Gel Al siparişlerde kuryeye bildirim gönderilmez. Müşteriye hazır bildirimi gönderilir." });
        }

        if (order.delivery_type === 'cargo') {
            return res.status(400).json({ success: false, message: "Uzak mesafe kargo siparişleri kurye ile taşınmaz. Anlaşmalı kargo firmanızla 'Kargoya Ver' işlemini kullanın." });
        }

        if (order.courier_id !== null) {
            return res.status(400).json({ success: false, message: "Bu sipariş zaten bir kuryeye atanmış." });
        }

        await Order.update(
            { is_pool_requested: true },
            { where: { id: orderId } }
        );
        
        if (global.io) {
            // Tüm aktif kuryeler bu olayı dinler (Yeni iş havuzu)
            global.io.emit('order_pool_added', { orderId: orderId });
            debugLog('Kurye havuzu bildirimi', { orderId });
        }
        
        res.json({
            success: true,
            message: "Sipariş havuzda yayınlanmaktadır. Çevredeki kuryelerin siparişi teslim alması bekleniyor.",
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: error.message || "Sunucu hatası."
        });
    }
});


// ═══════════════════════════════════════════════════════════
// KENDİ KURYESİNE SİPARİŞ ATA (Zincir Restoran)
// ═══════════════════════════════════════════════════════════
router.post("/seller/assign-own-courier/:id", requireRole('seller'), async (req, res) => {
    try {
        const orderId = parseInt(req.params.id);
        const userId = req.session.user.id;
        const { courierId } = req.body;

        if (!courierId) {
            return res.status(400).json({ success: false, message: "Kurye seçimi gereklidir." });
        }

        const sellerRecord = await Seller.findOne({
            where: { user_id: userId },
            attributes: ['id', 'has_own_couriers', 'shop_name']
        });
        if (!sellerRecord) {
            return res.status(404).json({ success: false, message: "Satıcı kaydı bulunamadı." });
        }
        if (!sellerRecord.has_own_couriers) {
            return res.status(400).json({ success: false, message: "Kendi kurye özelliği aktif değil." });
        }

        const shopId = sellerRecord.id;

        // Siparişi kontrol et
        const order = await Order.findOne({
            where: { id: orderId, seller_id: shopId },
            attributes: ['id', 'courier_id', 'status', 'delivery_type', 'order_number']
        });
        if (!order) {
            return res.status(404).json({ success: false, message: "Sipariş bulunamadı veya size ait değil." });
        }
        if (order.status !== 'ready') {
            return res.status(400).json({ success: false, message: "Kurye yalnızca sipariş 'hazır' durumundayken atanabilir. Önce siparişi hazır durumuna getirin." });
        }
        if (order.courier_id !== null) {
            return res.status(400).json({ success: false, message: "Bu sipariş zaten bir kuryeye atanmış." });
        }
        if (order.delivery_type === 'pickup') {
            return res.status(400).json({ success: false, message: "Gel Al siparişlerde kurye atanamaz." });
        }

        // Kargo siparişleri kendi kuryeyle teslim edilemez — kargo firmasına verilmeli
        if (order.delivery_type === 'cargo') {
            return res.status(400).json({
                success: false,
                message: "Kargo siparişleri 'Kendi Kuryem' ile gönderilemez. 'Kargoya Verildi' butonunu kullanın."
            });
        }

        // Kuryenin bu satıcıya ait olduğunu kontrol et
        const courier = await Courier.findOne({
            where: { id: parseInt(courierId), seller_id: shopId },
            include: [{ model: User, as: 'user', attributes: ['id', 'fullname'] }]
        });
        if (!courier) {
            return res.status(404).json({ success: false, message: "Bu kurye kadronuzda bulunamadı." });
        }

        // Siparişe kurye ata — durum 'on_delivery' olarak güncellenir (kurye yola çıkıyor).
        // WHERE'e courier_id:null eklenerek atomik hale getirildi (TOCTOU önlemi — iki eşzamanlı
        // atama isteğinden sadece biri başarılı olur).
        const [assignedRows] = await Order.update(
            { courier_id: courier.user.id, status: 'on_delivery' },
            { where: { id: orderId, courier_id: null, status: 'ready' } }
        );
        if (assignedRows === 0) {
            return res.status(400).json({ success: false, message: "Bu sipariş zaten bir kuryeye atanmış." });
        }

        // CourierTask oluştur ve ID'yi al (socket'e CourierTask.id gönderilmeli)
        let newTaskId = null;
        try {
            const newTask = await CourierTask.create({
                order_id: orderId,
                courier_id: courier.user.id,
                status: 'assigned'
            });
            newTaskId = newTask.id;
        } catch (taskErr) {
            console.error('CourierTask oluşturma hatası:', taskErr);
        }

        // Socket.IO ile kuryeye bildir
        // taskId = CourierTask.id (accept-assigned endpoint'i CourierTask.id bekler)
        if (global.io) {
            global.io.to(`courier-${courier.user.id}`).emit('courier_task_assigned', {
                taskId: newTaskId || orderId,  // CourierTask.id gönderilir
                orderId: orderId,
                orderNumber: order.order_number,
                message: `${sellerRecord.shop_name} size sipariş #${order.order_number} atadı.`
            });

            // Alıcıya bildir
            const buyerOrder = await Order.findByPk(orderId, { attributes: ['user_id', 'delivery_type'] });
            if (buyerOrder) {
                global.io.to(`buyer-${buyerOrder.user_id}`).emit('order_status_updated', {
                    orderId: orderId,
                    status: 'on_delivery',
                    deliveryType: buyerOrder.delivery_type,
                    message: `Siparişiniz kuryeye atandı. Kurye: ${courier.user.fullname}`
                });
            }

            // Satıcıya bildir (diğer sekmeler için)
            global.io.to(`seller-${userId}`).emit('order_status_updated', {
                orderId: orderId,
                status: 'on_delivery',
                deliveryType: order.delivery_type
            });
            // Admin sipariş sayfası canlı güncellensin
            global.io.to('admin').emit('admin_orders_updated', { reason: 'status', orderId: orderId, status: 'on_delivery' });
        }

        res.json({
            success: true,
            message: `Sipariş #${order.order_number} kuryeye ${courier.user.fullname} atandı.`,
            courierName: courier.user.fullname
        });
    } catch (error) {
        console.error('assign-own-courier error:', error);
        res.status(500).json({ success: false, message: error.message || "Sunucu hatası." });
    }
});


router.post("/seller/cargo-ship/:id", requireRole('seller'), async (req, res) => {
    try {
        const orderId = parseInt(req.params.id);
        const userId = req.session.user.id;
        const { cargoCompany, cargoTrackingNumber } = req.body;

        if (!cargoCompany || !cargoCompany.trim()) {
            return res.status(400).json({ success: false, message: "Kargo firması zorunludur." });
        }

        const sellerRecord = await Seller.findOne({ where: { user_id: userId }, attributes: ['id'] });
        if (!sellerRecord) {
            return res.status(404).json({ success: false, message: "Satıcı kaydı bulunamadı." });
        }

        const shopId = sellerRecord.id;
        const order = await Order.findOne({
            where: { id: orderId, seller_id: shopId, delivery_type: 'cargo' },
            attributes: ['id', 'status', 'delivery_type']
        });

        if (!order) {
            return res.status(404).json({ success: false, message: "Kargo siparişi bulunamadı." });
        }

        if (!['confirmed', 'preparing', 'ready'].includes(order.status)) {
            return res.status(400).json({ success: false, message: "Sipariş kargoya verilemez durumda." });
        }

        // Bilinen firma ise takip linki üretilir; serbest metin firma da kabul edilir
        const tracking = buildCargoTracking(cargoCompany, cargoTrackingNumber);
        if (!tracking.companyName) {
            return res.status(400).json({ success: false, message: "Kargo firması zorunludur." });
        }

        await db.execute(
            `UPDATE orders SET cargo_company=?, cargo_tracking_number=?, cargo_tracking_url=?, status='on_delivery' WHERE id=?`,
            [tracking.companyName, tracking.trackingNumber, tracking.trackingUrl, orderId]
        );

        if (global.io) {
            // Satıcıya güncelleme - sipariş listesi yenilensin
            const cargoOrder = await Order.findByPk(orderId, { attributes: ['user_id', 'order_number'] });
            if (cargoOrder) {
                global.io.to(`buyer-${cargoOrder.user_id}`).emit('order_status_updated', {
                    orderId,
                    status: 'on_delivery',
                    cargoCompany: tracking.companyName,
                    cargoTrackingNumber: tracking.trackingNumber,
                    cargoTrackingUrl: tracking.trackingUrl,
                    message: `Siparişiniz ${tracking.companyName} ile kargoya verildi. Takip no: ` + (tracking.trackingNumber || 'Belirtilmedi')
                });
            }
            // Admin sipariş sayfası canlı güncellensin
            global.io.to('admin').emit('admin_orders_updated', { reason: 'status', orderId: orderId, status: 'on_delivery' });
        }

        res.json({ success: true, message: "Sipariş kargoya verildi." });
    } catch (error) {
        console.error('cargo-ship error:', error?.message);
        res.status(500).json({ success: false, message: "Sunucu hatası. Kargo işlemi tamamlanamadı." });
    }
});

module.exports = router;
