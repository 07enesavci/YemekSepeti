/**
 * Siparişler — alıcı işlemleri (oluşturma, listeler, tekrar, iptal, detay)
 * (orders.js dosyasından bölündü — erişim kontrolü üst router'da)
 */
const express = require("express");
const db = require("../../../config/database");
const { requireAuth, requireRole } = require("../../../middleware/auth");
const { sequelize } = require("../../../config/database");
const { Seller, Address, Order, OrderItem, User, Coupon, CouponUsage, CourierTask, Review } = require("../../../models");
const { Op } = require("sequelize");
const { refundIyzicoPaymentForOrder } = require("../../../lib/iyzicoRefund");
const iyzicoCards = require("../../../lib/iyzicoCards");
const { ALLOWED_PAYMENT_METHODS, buildIyzicoBasketItems, getStatusText } = require("../../../lib/orderHelpers");
const { refundWalletForOrder } = require("../../../lib/walletHelper");
const { restoreOrderStock } = require("../../../lib/orderStock");
const { evaluateCargo } = require("../../../lib/cargoGeo");
const { isIyzicoConfigured } = require("../../../lib/iyzicoClient");
const { OrderError, quoteOrder, findRecentDuplicate, persistOrder, cancelUnpaidOrder, notifyOrderPlaced, quoteSummary } = require("../../../lib/orderService");
const { isThreeDSEnabled, newConversationId, buildParties, initThreeDS, chargeDirect, paymentDataFrom } = require("../../../lib/iyzicoPayments");
const { orderBasketId } = require("../../../lib/paymentFinalizer");
const { writeLog } = require("../../../config/logger");
const router = express.Router();

/**
 * Sipariş oluştur.
 *  - Fiyat, satıcı, teslimat ücreti ve kupon SUNUCUDA hesaplanır (lib/orderService.quoteOrder).
 *  - iyzico + 3D Secure (varsayılan): sipariş 'awaiting_payment' olarak kaydedilir (stok/kupon ayrılır),
 *    tarayıcı banka doğrulamasına yönlendirilir; sonuç /api/payments/iyzico/3ds/callback'te kesinleşir.
 *  - iyzico 3DS kapalıysa (IYZICO_3DS=false): ödeme hemen alınır, kayıt başarısızsa otomatik iade edilir.
 *  - Kapıda ödeme / cüzdan: doğrudan kaydedilir (cüzdan bakiyesi aynı transaction'da düşülür).
 */
router.post("/", requireRole('buyer'), async (req, res) => {
    const { cart, address, paymentMethod, couponCode, iyzicoCard, iyzicoSavedCardId, iyzicoSavedCardCvc, deliveryType, cashPaymentMethod } = req.body || {};
    const userId = req.session.user.id;

    if (!ALLOWED_PAYMENT_METHODS.includes(paymentMethod)) {
        return res.status(400).json({ success: false, message: "Geçersiz ödeme yöntemi. Lütfen kart, kapıda ödeme veya cüzdan seçin." });
    }

    try {
        const quote = await quoteOrder({ userId, cart, address, deliveryType, couponCode });

        const duplicate = await findRecentDuplicate(quote);
        if (duplicate) {
            return res.json({
                success: true,
                message: "Bu sipariş zaten oluşturuldu.",
                orderId: duplicate.id,
                orderNumber: duplicate.order_number,
                order: { id: duplicate.id, orderNumber: duplicate.order_number }
            });
        }

        let order;
        if (paymentMethod === 'iyzico') {
            if (!isIyzicoConfigured()) {
                return res.status(503).json({ success: false, message: "Online ödeme şu an kullanılamıyor. Lütfen başka bir ödeme yöntemi seçin." });
            }
            if (quote.total <= 0) {
                return res.status(400).json({ success: false, message: "Ödenecek tutar 0 TL; kart ile ödeme gerekmiyor. Lütfen kapıda ödeme seçin." });
            }
            const paymentCard = await resolvePaymentCard({ userId, iyzicoCard, iyzicoSavedCardId, iyzicoSavedCardCvc });
            const parties = await buildParties(userId, quote.addressId, req.ip);
            const basketItems = buildIyzicoBasketItems({
                cart: quote.items.map((it) => ({ meal_id: it.mealId, quantity: it.quantity })),
                mealPriceMap: Object.fromEntries(quote.items.map((it) => [it.mealId, it.price])),
                mealNameMap: Object.fromEntries(quote.items.map((it) => [it.mealId, it.name])),
                deliveryFee: quote.deliveryFee,
                discountAmount: quote.discountAmount,
                subtotal: quote.subtotal
            });

            if (isThreeDSEnabled()) {
                order = await persistOrder(quote, { paymentMethod: 'iyzico', status: 'awaiting_payment' });
                const conversationId = newConversationId('ORDER', order.id);
                try {
                    await order.update({ payment_conversation_id: conversationId });
                    const init = await initThreeDS({
                        conversationId, price: quote.total, basketId: orderBasketId(order.id), basketItems, paymentCard, parties
                    });
                    req.session.threeDS = { ...(req.session.threeDS || {}), [`order:${order.id}`]: init.html };
                    return req.session.save(() => res.json({
                        success: true,
                        requires3ds: true,
                        orderId: order.id,
                        orderNumber: order.order_number,
                        redirectUrl: `/api/payments/iyzico/3ds/start/order/${order.id}`
                    }));
                } catch (initErr) {
                    await cancelUnpaidOrder(order.id, '3ds_init_failed');
                    return res.status(400).json({ success: false, message: initErr.message || "3D Secure başlatılamadı." });
                }
            }

            let result;
            try {
                result = await chargeDirect({
                    conversationId: newConversationId('ORDER', `U${userId}`), price: quote.total,
                    basketId: `BASKET-${userId}-${Date.now()}`, basketItems, paymentCard, parties
                });
            } catch (payErr) {
                return res.status(400).json({ success: false, message: payErr.message || "iyzico ödeme başarısız." });
            }
            const paymentData = paymentDataFrom(result);
            try {
                order = await persistOrder(quote, { paymentMethod: 'iyzico', iyzicoPaymentData: paymentData });
            } catch (persistErr) {
                // Ödeme alındı ama sipariş kaydedilemedi → müşterinin parası otomatik iade edilir
                try {
                    await refundIyzicoPaymentForOrder({ id: 0, order_number: `FAILED-${userId}-${Date.now()}`, iyzico_payment_data: paymentData }, req.ip || '127.0.0.1');
                } catch (refundErr) {
                    writeLog('ERROR', 'KRİTİK: ödeme alındı, sipariş kaydedilemedi, iade de başarısız', { userId, total: quote.total, error: refundErr.message });
                    return res.status(500).json({ success: false, message: "Ödemeniz alındı ancak siparişiniz kaydedilemedi. İade için lütfen destek ekibimizle iletişime geçin." });
                }
                const msg = persistErr instanceof OrderError ? persistErr.message : "Siparişiniz kaydedilemedi.";
                return res.status(persistErr instanceof OrderError ? persistErr.status : 500).json({ success: false, message: `${msg} Ödemeniz iade edildi.` });
            }
        } else {
            order = await persistOrder(quote, { paymentMethod, cashPaymentMethod });
        }

        notifyOrderPlaced(order.id).catch(() => {});
        return res.json({ success: true, ...quoteSummary(quote, order), message: "Sipariş başarıyla oluşturuldu." });
    } catch (err) {
        if (err instanceof OrderError) {
            return res.status(err.status).json({ success: false, message: err.message });
        }
        writeLog('ERROR', 'Sipariş oluşturma hatası', { userId, error: err.message, stack: err.stack });
        return res.status(500).json({ success: false, message: "Sipariş oluşturulurken bir hata oluştu. Lütfen tekrar deneyin." });
    }
});

/** iyzico paymentCard: yeni kart (CVC ile) veya kayıtlı kart (token; eski şifreli kartlar CVC ile). */
async function resolvePaymentCard({ userId, iyzicoCard, iyzicoSavedCardId, iyzicoSavedCardCvc }) {
    if (iyzicoCard) {
        const c = iyzicoCard;
        if (!c.cardHolderName || !c.cardNumber || !c.expireMonth || !c.expireYear || !c.cvc) {
            throw new OrderError(400, "iyzico kart bilgileri eksik.");
        }
        return {
            cardHolderName: String(c.cardHolderName),
            cardNumber: String(c.cardNumber).replace(/\s/g, ""),
            expireMonth: String(c.expireMonth).padStart(2, '0'),
            expireYear: String(c.expireYear).slice(-2),
            cvc: String(c.cvc),
            registerCard: '0'
        };
    }
    if (iyzicoSavedCardId) {
        const built = await iyzicoCards.buildPaymentCardFromSaved({ db, savedCardId: iyzicoSavedCardId, userId, cvc: iyzicoSavedCardCvc });
        if (built.error) throw new OrderError(400, built.error);
        return built.paymentCard;
    }
    throw new OrderError(400, "iyzico kart bilgileri eksik.");
}

router.get("/active/:userId", requireAuth, async (req, res) => {
    try {
        const requestedId = parseInt(req.params.userId);
        const sessionUserId = req.session?.user?.id;
        const sessionRole = req.session?.user?.role;
        // Yalnızca kendi siparişleri veya admin görebilir
        if (!['admin','super_admin','support'].includes(sessionRole) && requestedId !== sessionUserId) {
            return res.status(403).json({ success: false, message: "Bu siparişleri görüntüleme yetkiniz yok." });
        }
        const userId = requestedId;

        try {
            const activeOrdersData = await Order.findAll({
                where: {
                    user_id: userId,
                    status: { [Op.in]: ['pending', 'confirmed', 'preparing', 'ready', 'on_delivery'] }
                },
                include: [
                    {
                        model: Seller,
                        as: 'seller',
                        attributes: ['shop_name']
                    },
                    {
                        model: OrderItem,
                        as: 'items',
                        attributes: ['meal_name']
                    }
                ],
                order: [['created_at', 'DESC']]
            });
            const activeOrders = activeOrdersData.map(order => ({
                id: order.id,
                orderNumber: order.order_number,
                status: order.status,
                statusText: getStatusText(order.status),
                date: new Date(order.created_at).toLocaleString('tr-TR'),
                seller: order.seller?.shop_name || "Ev Lezzetleri",
                total: parseFloat(order.total_amount) || 0,
                items: order.items.map(item => item.meal_name).join(', ') || "Belirtilmemiş",
                canCancel: ['pending', 'confirmed'].includes(order.status),
                canDetail: true,
                type: 'active'
            }));

            res.json({
                success: true,
                data: activeOrders
            });

        } catch (dbError) {
            res.status(500).json({ 
                success: false, 
                message: "Veritabanı hatası. Siparişler yüklenemedi." 
            });
        }

    } catch (error) {
        res.status(500).json({ 
            success: false, 
            message: "Sunucu hatası." 
        });
    }
});

router.get("/past/:userId", requireAuth, async (req, res) => {
    try {
        const requestedId = parseInt(req.params.userId);
        const sessionUserId = req.session?.user?.id;
        const sessionRole = req.session?.user?.role;
        if (!['admin','super_admin','support'].includes(sessionRole) && requestedId !== sessionUserId) {
            return res.status(403).json({ success: false, message: "Bu siparişleri görüntüleme yetkiniz yok." });
        }
        const userId = requestedId;

        try {
            const pastOrdersData = await Order.findAll({
                where: {
                    user_id: userId,
                    status: { [Op.in]: ['delivered', 'cancelled'] }
                },
                include: [
                    {
                        model: Seller,
                        as: 'seller',
                        attributes: ['shop_name']
                    },
                    {
                        model: OrderItem,
                        as: 'items',
                        attributes: ['meal_name']
                    }
                ],
                order: [['created_at', 'DESC']]
            });

            const pastOrders = pastOrdersData.map(order => ({
                id: order.id,
                orderNumber: order.order_number,
                status: order.status,
                statusText: getStatusText(order.status),
                date: new Date(order.created_at).toLocaleString('tr-TR'),
                seller: order.seller?.shop_name || "Ev Lezzetleri",
                total: parseFloat(order.total_amount) || 0,
                items: order.items.map(item => item.meal_name).join(', ') || "Belirtilmemiş",
                canRepeat: order.status === 'delivered',
                canRate: order.status === 'delivered',
                type: 'past'
            }));

            res.json({
                success: true,
                data: pastOrders
            });

        } catch (dbError) {
            res.status(500).json({ 
                success: false, 
                message: "Veritabanı hatası. Siparişler yüklenemedi." 
            });
        }

    } catch (error) {
        res.status(500).json({ 
            success: false, 
            message: "Sunucu hatası." 
        });
    }
});

// Geçmiş bir siparişi tekrar sepete eklemek için
router.post("/:orderId/repeat", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const orderId = parseInt(req.params.orderId);

        if (!orderId || Number.isNaN(orderId)) {
            return res.status(400).json({
                success: false,
                message: "Geçersiz sipariş ID."
            });
        }

        const order = await Order.findOne({
            where: { id: orderId, user_id: userId },
            include: [
                {
                    model: OrderItem,
                    as: 'items',
                    attributes: ['meal_id', 'quantity']
                }
            ]
        });

        if (!order) {
            return res.status(404).json({
                success: false,
                message: "Sipariş bulunamadı."
            });
        }

        if (order.status !== 'delivered') {
            return res.status(400).json({
                success: false,
                message: "Sadece teslim edilmiş siparişler tekrar edilebilir."
            });
        }

        const items = (order.items || [])
            .filter(i => i.meal_id && i.quantity > 0)
            .map(i => ({
                mealId: i.meal_id,
                quantity: i.quantity
            }));

        if (items.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Bu siparişte tekrar eklenebilecek ürün bulunamadı."
            });
        }

        return res.json({
            success: true,
            orderId: order.id,
            items
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Sipariş tekrarlanırken bir hata oluştu."
        });
    }
});

router.get("/reviewable", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const sellerId = parseInt(req.query.seller_id);
        if (!sellerId) return res.json({ success: true, orders: [] });
        const delivered = await Order.findAll({
            where: { user_id: userId, seller_id: sellerId, status: 'delivered' },
            attributes: ['id', 'order_number', 'created_at'],
            order: [['created_at', 'DESC']]
        });
        const reviewed = await Review.findAll({
            where: { user_id: userId, seller_id: sellerId },
            attributes: ['order_id'],
            raw: true
        });
        const reviewedIds = new Set(reviewed.map(r => r.order_id));
        const list = delivered.filter(o => !reviewedIds.has(o.id)).map(o => ({
            order_id: o.id,
            order_number: o.order_number,
            date: new Date(o.created_at).toLocaleDateString('tr-TR')
        }));
        res.json({ success: true, orders: list });
    } catch (e) {
        res.status(500).json({ success: false, orders: [] });
    }
});

// Kargo teklifi — checkout için uygunluk + ücret önizlemesi (alıcı)
router.get("/cargo-quote", requireRole('buyer'), async (req, res) => {
    try {
        const sellerId = parseInt(req.query.sellerId);
        const addressId = req.query.addressId ? parseInt(req.query.addressId) : null;
        const subtotal = parseFloat(req.query.subtotal) || 0;
        const totalDesi = parseFloat(req.query.totalDesi) || 0;
        if (!sellerId) {
            return res.status(400).json({ success: false, message: "Satıcı bilgisi gerekli." });
        }

        const seller = await Seller.findByPk(sellerId, {
            attributes: ['location', 'latitude', 'longitude', 'cargo_pricing_mode', 'cargo_fee',
                'cargo_free_threshold', 'cargo_fee_per_100km', 'cargo_regions', 'cargo_max_distance_km', 'cargo_fee_per_desi']
        });
        if (!seller) {
            return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });
        }

        let dest = {};
        if (addressId) {
            const addr = await Address.findOne({
                where: { id: addressId, user_id: req.session.user.id },
                attributes: ['city', 'district', 'latitude', 'longitude']
            });
            if (addr) dest = { city: addr.city, lat: addr.latitude, lng: addr.longitude };
        }

        const result = evaluateCargo(seller, dest, subtotal, totalDesi);
        res.json({ success: true, ...result });
    } catch (error) {
        console.error('cargo-quote error:', error?.message);
        res.status(500).json({ success: false, message: "Kargo teklifi hesaplanamadı." });
    }
});

router.put("/:id/cancel", requireRole('buyer'), async (req, res) => {
    try {
        const orderId = parseInt(req.params.id);
        const userId = req.session.user.id;

        if (isNaN(orderId) || orderId <= 0) {
            return res.status(400).json({
                success: false,
                message: "Geçersiz sipariş ID'si."
            });
        }

        let order = await Order.findOne({
            where: {
                id: orderId,
                user_id: userId
            },
            attributes: ['id', 'status', 'courier_id', 'payment_method', 'iyzico_payment_data', 'iyzico_refunded_at', 'order_number', 'coupon_code']
        });

        if (!order) {
            return res.status(404).json({
                success: false,
                message: "Sipariş bulunamadı veya size ait değil."
            });
        }

        // Sadece belirli durumlardaki siparişler iptal edilebilir
        const cancellableStatuses = ['pending', 'confirmed'];
        if (!cancellableStatuses.includes(order.status)) {
            return res.status(400).json({
                success: false,
                message: `Bu sipariş ${getStatusText(order.status)} durumunda olduğu için tarafınızca iptal edilemez. Lütfen destek talebi oluşturun.`
            });
        }

        const cancelTx = await sequelize.transaction();
        try {
            // Satırı kilitle ve durum/iade bilgisini TEKRAR kontrol et — eşzamanlı iki iptal
            // isteğinin ikisinin de iade tetiklemesini (çift iade) önler.
            order = await Order.findOne({
                where: { id: orderId, user_id: userId },
                attributes: ['id', 'status', 'courier_id', 'payment_method', 'iyzico_payment_data', 'iyzico_refunded_at', 'order_number', 'coupon_code'],
                transaction: cancelTx,
                lock: cancelTx.LOCK.UPDATE
            });
            if (!order || !cancellableStatuses.includes(order.status)) {
                await cancelTx.rollback();
                return res.status(400).json({
                    success: false,
                    message: `Bu sipariş ${getStatusText(order ? order.status : 'bilinmeyen')} durumunda olduğu için tarafınızca iptal edilemez. Lütfen destek talebi oluşturun.`
                });
            }

            if (order.payment_method === 'wallet') {
                await refundWalletForOrder(orderId, { transaction: cancelTx, reason: 'Sipariş iptali iadesi' });
            }
            if (order.payment_method === 'iyzico' && order.iyzico_payment_data && !order.iyzico_refunded_at) {
                try {
                    await refundIyzicoPaymentForOrder(order, req.ip);
                } catch (refErr) {
                    await cancelTx.rollback();
                    console.error('iyzico iade hatası:', refErr);
                    return res.status(502).json({
                        success: false,
                        message: "Ödeme iadesi tamamlanamadı. Sipariş iptal edilmedi. " + (refErr.message || '')
                    });
                }
                await Order.update(
                    { iyzico_refunded_at: new Date() },
                    { where: { id: orderId, user_id: userId }, transaction: cancelTx }
                );
            }

            await Order.update(
                { status: 'cancelled' },
                { where: { id: orderId, user_id: userId }, transaction: cancelTx }
            );
            await restoreOrderStock(orderId, cancelTx);

            // Kupon kurtarma — iptal edilen siparişteki kupon kullanım hakkını geri ver
            if (order.coupon_code) {
                try {
                    const usageRow = await CouponUsage.findOne({ where: { order_id: orderId }, transaction: cancelTx });
                    if (usageRow) {
                        await CouponUsage.destroy({ where: { order_id: orderId }, transaction: cancelTx });
                        await Coupon.decrement('used_count', {
                            by: 1,
                            where: { id: usageRow.coupon_id, used_count: { [Op.gt]: 0 } },
                            transaction: cancelTx
                        });
                    }
                } catch (couponErr) {
                    console.error('Kupon kurtarma hatası (alıcı iptal):', couponErr);
                }
            }

            if (order.courier_id) {
                await CourierTask.update({ status: 'cancelled' }, { where: { order_id: orderId }, transaction: cancelTx });
            }

            await cancelTx.commit();
        } catch (err) {
            try { await cancelTx.rollback(); } catch (_) {}
            console.error('Sipariş iptal hatası (alıcı):', err);
            return res.status(500).json({ success: false, message: "Sipariş iptal edilirken bir hata oluştu." });
        }

        if (order.courier_id && global.io) {
            global.io.to(`courier-${order.courier_id}`).emit('order_cancelled', { id: orderId, orderNumber: order.order_number, status: 'cancelled' });
        }

        // Socket.IO ile satıcıya iptal bildirimini gönder
        if (global.io) {
            try {
                const cancelledOrder = await Order.findByPk(orderId, {
                    attributes: ['id', 'order_number', 'total_amount', 'created_at', 'seller_id'],
                    include: []
                });

                if (cancelledOrder && cancelledOrder.seller_id) {
                    const sellerUser = await Seller.findByPk(cancelledOrder.seller_id, { attributes: ['user_id'] });
                    if (sellerUser) {
                        const buyerUser = await User.findByPk(userId, { attributes: ['fullname'] });
                        global.io.to(`seller-${sellerUser.user_id}`).emit('order_cancelled', {
                            id: cancelledOrder.id,
                            orderNumber: cancelledOrder.order_number,
                            status: 'cancelled',
                            buyerName: buyerUser?.fullname || 'Bilinmeyen',
                            totalAmount: parseFloat(cancelledOrder.total_amount),
                            cancelledBy: 'buyer',
                            createdAt: cancelledOrder.created_at
                        });
                    }
                }
            } catch (socketError) {
                console.error('Socket.IO emit hatası:', socketError);
            }
            // Admin sipariş sayfası canlı güncellensin
            global.io.to('admin').emit('admin_orders_updated', { reason: 'cancelled', orderId: orderId });
        }

        res.json({
            success: true,
            message: "Sipariş başarıyla iptal edildi."
        });

    } catch (error) {
        console.error('Sipariş iptal hatası:', error);
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Sipariş iptal edilemedi."
        });
    }
});

router.get("/:id", requireAuth, async (req, res) => {
    try {
        const orderId = parseInt(req.params.id);
        const userId = req.session?.user?.id || req.user?.id || null;
        if (isNaN(orderId) || orderId <= 0) {
            return res.status(400).json({
                success: false,
                message: "Geçersiz sipariş ID'si."
            });
        }

        let connection;
        try {
            connection = await db.pool.getConnection();

            const orderQuery = `
                SELECT 
                    o.id,
                    o.order_number,
                    o.status,
                    o.created_at as date,
                    o.total_amount as total,
                    o.subtotal,
                    o.delivery_fee,
                    o.discount_amount,
                    o.payment_method,
                    o.cash_payment_method,
                    o.delivery_type,
                    o.cargo_company,
                    o.cargo_tracking_number,
                    o.cargo_tracking_url,
                    o.address_id,
                    o.user_id,
                    o.seller_id,
                    s.shop_name as seller_name,
                    s.location as seller_location,
                    u_seller.phone as seller_phone,
                    u.fullname as customer_name,
                    u.email as customer_email,
                    u.phone as customer_phone,
                    a.district,
                    a.city,
                    a.full_address,
                    a.postal_code,
                    a.latitude as address_latitude,
                    a.longitude as address_longitude,
                    ct.courier_latitude,
                    ct.courier_longitude
                FROM orders o
                LEFT JOIN sellers s ON o.seller_id = s.id
                LEFT JOIN users u ON o.user_id = u.id
                LEFT JOIN users u_seller ON s.user_id = u_seller.id
                LEFT JOIN addresses a ON o.address_id = a.id
                LEFT JOIN courier_tasks ct ON ct.order_id = o.id
                WHERE o.id = ?
            `;

            const [orderRows] = await connection.execute(orderQuery, [orderId]);

            if (orderRows.length === 0) {
                return res.status(404).json({ 
                    success: false, 
                    message: "Sipariş bulunamadı."
                });
            }

            const order = orderRows[0];

            const orderUserId = order.user_id || null;
            const orderSellerId = order.seller_id || null;
            const userRole = req.session?.user?.role || req.user?.role;
            
            let isSeller = false;
            if (userRole === 'seller' && orderSellerId) {
                const [sellerCheck] = await connection.execute(
                    "SELECT user_id FROM sellers WHERE id = ? AND user_id = ?",
                    [orderSellerId, userId]
                );
                isSeller = sellerCheck && sellerCheck.length > 0;
            }
            
            if (userId && orderUserId !== userId && !isSeller && userRole !== 'admin') {
                return res.status(403).json({ 
                    success: false, 
                    message: "Bu siparişi görüntüleme yetkiniz yok." 
                });
            }

            const itemsQuery = `
                SELECT 
                    oi.id,
                    oi.meal_id,
                    oi.meal_name,
                    oi.meal_price,
                    oi.quantity,
                    oi.subtotal
                FROM order_items oi
                WHERE oi.order_id = ?
                ORDER BY oi.id
            `;

            const [itemsRows] = await connection.execute(itemsQuery, [orderId]);

            const normalizedStatus = order.status;

            const orderDetail = {
                id: order.id,
                orderNumber: order.order_number,
                status: normalizedStatus,
                statusText: getStatusText(normalizedStatus),
                date: new Date(order.date).toLocaleString('tr-TR'),
                total: parseFloat(order.total) || 0,
                subtotal: parseFloat(order.subtotal) || 0,
                deliveryFee: parseFloat(order.delivery_fee) || 0,
                discount: parseFloat(order.discount_amount) || 0,
                deliveryType: order.delivery_type || 'delivery',
                paymentMethod: order.payment_method || 'credit_card',
                cashPaymentMethod: order.cash_payment_method || null,
                seller: {
                    id: order.seller_id,
                    name: order.seller_name || "Ev Lezzetleri",
                    phone: order.seller_phone,
                    location: order.seller_location || null
                },
                customer: {
                    name: order.customer_name,
                    email: order.customer_email,
                    phone: order.customer_phone
                },
                address: {
                    district: order.district,
                    city: order.city,
                    addressLine: order.full_address,
                    postalCode: order.postal_code,
                    full: order.full_address || (order.district && order.city 
                        ? `${order.district}, ${order.city} ${order.postal_code ? `(${order.postal_code})` : ''}`
                        : 'Adres bilgisi yok'),
                    latitude: order.address_latitude != null ? parseFloat(order.address_latitude) : null,
                    longitude: order.address_longitude != null ? parseFloat(order.address_longitude) : null
                },
                courierLatitude: order.courier_latitude != null ? parseFloat(order.courier_latitude) : null,
                courierLongitude: order.courier_longitude != null ? parseFloat(order.courier_longitude) : null,
                cargoCompany: order.cargo_company || null,
                cargoTrackingNumber: order.cargo_tracking_number || null,
                cargoTrackingUrl: order.cargo_tracking_url || null,
                items: (itemsRows || []).map(item => ({
                    id: item.id,
                    mealId: item.meal_id,
                    mealName: item.meal_name,
                    mealPrice: parseFloat(item.meal_price) || 0,
                    quantity: item.quantity,
                    subtotal: parseFloat(item.subtotal) || 0
                }))
            };

            res.json({
                success: true,
                data: orderDetail
            });

        } catch (dbError) {
            res.status(500).json({ 
                success: false, 
                message: "Veritabanı hatası. Sipariş detayı yüklenemedi.",
                error: process.env.NODE_ENV === 'development' ? dbError.message : undefined
            });
        } finally {
            if (connection) {
                connection.release();
            }
        }

    } catch (error) {
        res.status(500).json({ 
            success: false, 
            message: "Sunucu hatası." 
        });
    }
});

module.exports = router;
