/**
 * Kurye — uygun/aktif/geçmiş görevler
 */
const express = require("express");
const { User, Order, Seller, Address, CourierTask, OrderItem } = require("../../../models");
const { Op, QueryTypes } = require("sequelize");
const { sequelize } = require("../../../config/sequelize");
const { numOr } = require("../../../lib/numbers");
const router = express.Router();

function getDistance(lat1, lon1, lat2, lon2) {
    if (lat1 == null || lon1 == null || lat2 == null || lon2 == null) return null;
    const R = 6371; 
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = 0.5 - Math.cos(dLat)/2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * (1 - Math.cos(dLon)) / 2;
    return R * 2 * Math.asin(Math.sqrt(a));
}

router.get("/available", async (req, res) => {
    try {
        const courierId = req.session.user.id;

        let courierStatus = 'online';
        let courierLat = null;
        let courierLng = null;
        try {
            const statusRes = await sequelize.query(
                "SELECT courier_status, last_latitude, last_longitude FROM users WHERE id = ?",
                { replacements: [courierId], type: QueryTypes.SELECT }
            );
            if (statusRes.length > 0) {
                if (statusRes[0].courier_status) courierStatus = statusRes[0].courier_status;
                if (statusRes[0].last_latitude) courierLat = parseFloat(statusRes[0].last_latitude);
                if (statusRes[0].last_longitude) courierLng = parseFloat(statusRes[0].last_longitude);
            }
        } catch (statusErr) {
            console.warn('courier attributes okunamadı:', statusErr.message);
        }

        if (courierStatus === 'offline') {
            return res.json({
                success: true,
                tasks: [],
                message: "Pasif durumdasınız. Görev almak için durumunuzu aktif yapın."
            });
        }

        const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);

        // Kendi kuryesi olan satıcıya bağlı kurye → yalnızca o satıcının siparişlerini görür
        let ownSellerIdFilter = null;
        try {
            const { Courier: CourierModel } = require('../../../models');
            const myCourier = await CourierModel.findOne({ where: { user_id: courierId }, attributes: ['seller_id'] });
            if (myCourier && myCourier.seller_id) {
                ownSellerIdFilter = myCourier.seller_id;
            }
        } catch (_) {}

        const orderWhere = {
            courier_id: null,
            status: 'ready',
            delivery_type: { [Op.notIn]: ['pickup', 'cargo'] },
            created_at: { [Op.gte]: twoHoursAgo }
        };
        // Kendi kurye ise yalnızca bağlı olduğu satıcının siparişleri
        if (ownSellerIdFilter) {
            orderWhere.seller_id = ownSellerIdFilter;
        } else {
            // Platform kuryesi: kendi kuryesi olan restoranların siparişleri ortak havuza düşmez
            // (duyuru da yalnızca o restoranın kuryelerine gider; liste ve kabul ucu aynı kuralı izler).
            orderWhere.seller_id = { [Op.notIn]: sequelize.literal('(SELECT id FROM sellers WHERE has_own_couriers = 1)') };
        }

        const tasks = await Order.findAll({
            where: orderWhere,
            include: [
                {
                    model: Seller,
                    as: 'seller',
                    attributes: ['shop_name'],
                    required: false
                },
                {
                    model: Address,
                    as: 'address',
                    attributes: ['district', 'city', 'full_address', 'latitude', 'longitude'],
                    required: false
                },
                {
                    model: User,
                    as: 'buyer',
                    attributes: ['fullname', 'phone'],
                    required: false
                }
            ],
            order: [['created_at', 'DESC']]
        });

        const formattedTasks = [];
        tasks.forEach(task => {
            let taskDistance = null;
            if (courierLat !== null && courierLng !== null && task.address && task.address.latitude && task.address.longitude) {
                taskDistance = getDistance(courierLat, courierLng, parseFloat(task.address.latitude), parseFloat(task.address.longitude));
            }

            if (taskDistance !== null && taskDistance > 15) {
                return;
            }

            const deliveryLocation = task.address
                ? `${task.address.district || ''}, ${task.address.city || ''}`.replace(/^,\s*|,\s*$/g, '')
                : 'Adres bilgisi yok';

            const phoneStr = task.buyer?.phone || '000';
            const customerName = task.buyer
                ? `${task.buyer.fullname || 'Müşteri'} (${phoneStr.substring(0, 3)}***)`
                : 'Müşteri';

            formattedTasks.push({
                id: task.id,
                orderNumber: task.order_number || `SIP-${task.id}`,
                pickup: task.seller?.shop_name || 'Restoran',
                pickupLocation: task.seller?.location || '',
                dropoff: deliveryLocation,
                dropoffFullAddress: task.address?.full_address || deliveryLocation,
                dropoffLat: task.address?.latitude ? parseFloat(task.address.latitude) : null,
                dropoffLng: task.address?.longitude ? parseFloat(task.address.longitude) : null,
                customer: customerName,
                payout: numOr(task.delivery_fee, 0),
                estimatedTime: task.estimated_delivery_time || '30 dakika',
                createdAt: task.created_at,
                distanceKm: taskDistance,
                paymentMethod: task.payment_method || 'credit_card',
                cashPaymentMethod: task.cash_payment_method || null
            });
        });

        res.json({
            success: true,
            tasks: formattedTasks,
            message: formattedTasks.length === 0 ? "Henüz aktif veya yakınınızda (15km) görev bulunmamaktadır." : null
        });
    } catch (error) {
        console.error('AVAILABLE ENDPOINT HATA:', error);
        res.status(500).json({
            success: false,
            message: "Görevler yüklenirken bir hata oluştu."
        });
    }
});

router.get("/tasks/active", async (req, res) => {
    try {
        const courierId = req.session.user.id;
        if (!courierId) return res.status(401).json({ success: false, message: "Oturum bulunamadı." });

        const tasksRaw = await Order.findAll({
            where: {
                courier_id: courierId,
                delivery_type: { [Op.notIn]: ['pickup', 'cargo'] },
                status: { [Op.in]: ['ready', 'on_delivery'] }
            },
            include: [
                { model: Seller, as: 'seller', attributes: ['shop_name'], required: false },
                { model: Address, as: 'address', attributes: ['district', 'city', 'full_address', 'latitude', 'longitude'], required: false },
                { model: User, as: 'buyer', attributes: ['fullname', 'phone'], required: false },
                { model: CourierTask, as: 'courierTask', attributes: ['picked_up_at', 'delivered_at'], required: false }
            ],
            order: [['created_at', 'DESC']]
        });

        const formattedTasks = (tasksRaw || []).map(task => {
            const seller = task.seller || {};
            const address = task.address || {};
            const buyer = task.buyer || {};
            const ct = task.courierTask || {};
            const dropoffStr = [address.district, address.city].filter(Boolean).join(', ') || 'Adres bilgisi yok';
            return {
                id: task.id,
                orderNumber: task.order_number || `SIP-${task.id}`,
                pickup: seller.shop_name || 'Restoran',
                pickupLocation: seller.location || '',
                dropoff: dropoffStr,
                dropoffFullAddress: address.full_address || dropoffStr,
                dropoffLat: address.latitude != null ? parseFloat(address.latitude) : null,
                dropoffLng: address.longitude != null ? parseFloat(address.longitude) : null,
                customer: buyer.fullname ? `${buyer.fullname} (${(buyer.phone || '000').toString().substring(0, 3)}***)` : 'Müşteri',
                payout: numOr(task.delivery_fee, 0),
                paymentMethod: task.payment_method || 'credit_card',
                cashPaymentMethod: task.cash_payment_method || null,
                status: task.status,
                estimatedTime: task.estimated_delivery_time,
                pickedUpAt: ct.picked_up_at || null,
                deliveredAt: ct.delivered_at || null,
                createdAt: task.created_at
            };
        });

        res.json({ success: true, tasks: formattedTasks });
    } catch (error) {
        console.error('ACTIVE TASKS HATA:', error);
        res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
});

router.get("/tasks/history", async (req, res) => {
    try {
        const courierId = req.session.user.id;
        const page = Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), 100000);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
        const offset = (page - 1) * limit;

        if (!courierId) return res.status(400).json({ success: false, message: "Kurye ID bulunamadı." });

        const result = await Order.findAndCountAll({
            where: { courier_id: courierId, status: 'delivered' },
            include: [
                { model: Seller, as: 'seller', attributes: ['shop_name'], required: false },
                { model: Address, as: 'address', attributes: ['district', 'city'], required: false },
                { model: User, as: 'buyer', attributes: ['fullname', 'phone'], required: false },
                { model: CourierTask, as: 'courierTask', attributes: ['delivered_at', 'actual_payout'], required: false }
            ],
            attributes: ['id', 'order_number', 'total_amount', 'delivery_fee', 'status', 'created_at'],
            order: [['created_at', 'DESC']],
            limit,
            offset,
            distinct: true
        });

        // Sıralama DB'de ORDER BY ile yapılıyor — JS sort kaldırıldı (sayfalama bozuluyordu)
        const tasks = result.rows || [];

        const formattedTasks = tasks.map(task => {
            const deliveryLocation = task.address
                ? `${task.address.district || ''}, ${task.address.city || ''}`.replace(/^,\s*|,\s*$/g, '').trim() || 'Adres bilgisi yok'
                : 'Adres bilgisi yok';
            const phoneStr = task.buyer?.phone || '000';
            const customerName = task.buyer
                ? `${task.buyer.fullname || 'Müşteri'} (${phoneStr.substring(0, 3)}***)`
                : 'Müşteri';

            return {
                id: task.id,
                orderNumber: task.order_number || `SIP-${task.id}`,
                pickup: task.seller?.shop_name || 'Restoran',
                dropoff: deliveryLocation,
                customer: customerName,
                payout: numOr(task.courierTask?.actual_payout ?? task.delivery_fee, 0),
                status: task.status || 'delivered',
                deliveredAt: task.courierTask?.delivered_at || task.created_at,
                createdAt: task.created_at
            };
        });

        res.json({
            success: true,
            tasks: formattedTasks,
            pagination: {
                page,
                limit,
                total: result.count,
                totalPages: Math.ceil(result.count / limit)
            },
            message: formattedTasks.length === 0 ? "Henüz teslimat geçmişi bulunmamaktadır." : null
        });
    } catch (error) {
        console.error('HISTORY HATA:', error);
        res.status(500).json({
            success: false,
            message: "Geçmiş görevler yüklenirken bir hata oluştu."
        });
    }
});

// Geçmiş veya aktif bir siparişin detayı (sadece bu kuryeye ait)
router.get("/tasks/:id", async (req, res) => {
    try {
        const orderId = parseInt(req.params.id);
        const courierId = req.session.user.id;
        if (!courierId || isNaN(orderId)) return res.status(400).json({ success: false, message: "Geçersiz istek." });

        const order = await Order.findOne({
            where: { id: orderId, courier_id: courierId },
            include: [
                { model: Seller, as: 'seller', attributes: ['id', 'shop_name', 'location'], required: false },
                { model: Address, as: 'address', attributes: ['district', 'city', 'full_address', 'latitude', 'longitude'], required: false },
                { model: User, as: 'buyer', attributes: ['fullname', 'phone'], required: false },
                { model: CourierTask, as: 'courierTask', attributes: ['delivered_at', 'actual_payout', 'picked_up_at'], required: false },
                { model: OrderItem, as: 'items', attributes: ['meal_name', 'quantity', 'meal_price', 'subtotal'], required: false }
            ],
            attributes: ['id', 'order_number', 'status', 'subtotal', 'delivery_fee', 'discount_amount', 'total_amount', 'created_at', 'payment_method']
        });

        if (!order) return res.status(404).json({ success: false, message: "Sipariş bulunamadı veya bu size ait değil." });

        const phoneStr = order.buyer?.phone || '';
        const customerPhone = phoneStr.length >= 3 ? phoneStr.substring(0, 3) + '***' + phoneStr.slice(-2) : '***';
        const detail = {
            id: order.id,
            orderNumber: order.order_number || `SIP-${order.id}`,
            status: order.status,
            createdAt: order.created_at,
            pickup: order.seller ? { name: order.seller.shop_name, address: order.seller.location } : null,
            dropoff: order.address ? {
                district: order.address.district,
                city: order.address.city,
                fullAddress: order.address.full_address,
                latitude: order.address.latitude,
                longitude: order.address.longitude
            } : null,
            customer: order.buyer ? { fullname: order.buyer.fullname, phone: customerPhone } : null,
            items: (order.items || []).map(i => ({
                meal_name: i.meal_name,
                quantity: i.quantity,
                meal_price: parseFloat(i.meal_price) || 0,
                subtotal: parseFloat(i.subtotal) || 0
            })),
            subtotal: parseFloat(order.subtotal) || 0,
            deliveryFee: parseFloat(order.delivery_fee) || 0,
            discountAmount: parseFloat(order.discount_amount) || 0,
            totalAmount: parseFloat(order.total_amount) || 0,
            paymentMethod: order.payment_method,
            deliveredAt: order.courierTask?.delivered_at || null,
            pickedUpAt: order.courierTask?.picked_up_at || null,
            payout: parseFloat(order.courierTask?.actual_payout || order.delivery_fee) || 0
        };

        res.json({ success: true, task: detail });
    } catch (error) {
        console.error('TASK DETAIL HATA:', error);
        res.status(500).json({ success: false, message: "Detay yüklenirken hata oluştu." });
    }
});

module.exports = router;
