/**
 * Admin — sipariş listesi ve durum yönetimi
 * (admin.js dosyasından bölündü — erişim kontrolü üst router'da)
 */
const express = require("express");
const { requireRole } = require("../../../middleware/auth");
const { User, Seller, Order, OrderItem, Address } = require("../../../models");
const { Op } = require("sequelize");
const router = express.Router();

// --- TÜM KURYELER BİTİŞ ---

// --- ADMİN SİPARİŞ YÖNETİMİ ---
// Gruplu durum filtreleri — admin panelindeki "Beklemede / Hazır / Kuryede" sekmeleri.
// Sipariş yaşam döngüsü: pending → confirmed → preparing → ready → on_delivery → delivered
const ORDER_STATUS_GROUPS = {
    beklemede: ['pending', 'confirmed', 'preparing'], // henüz hazırlanıyor / bekliyor
    hazir: ['ready'],                                  // hazır, alınmayı bekliyor
    kuryede: ['on_delivery'],                          // kuryede / yolda
    teslim: ['delivered'],                             // teslim edildi
    iptal: ['cancelled']                               // iptal edildi
};

router.get("/orders", requireRole(['admin','super_admin','support']), async (req, res) => {
    try {
        const { status, group, search } = req.query;
        // Negatif/sıfır sayfa veya limit negatif OFFSET/LIMIT üretip 500 döndürüyordu
        const pageNum = Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), 100000);
        const limitNum = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
        const offset = (pageNum - 1) * limitNum;

        const where = {};
        // Öncelik gruplu filtrede (beklemede/hazir/kuryede/teslim/iptal); yoksa tekil status
        if (group && ORDER_STATUS_GROUPS[group]) {
            where.status = { [Op.in]: ORDER_STATUS_GROUPS[group] };
        } else if (status && status !== 'all') {
            where.status = status;
        }
        if (search && search.trim()) {
            where[Op.or] = [
                { order_number: { [Op.like]: `%${search}%` } }
            ];
        }

        const result = await Order.findAndCountAll({
            where,
            include: [
                { model: User, as: 'buyer', attributes: ['fullname', 'email', 'phone'], required: false },
                { model: Seller, as: 'seller', attributes: ['shop_name'], required: false },
                { model: User, as: 'courier', attributes: ['fullname', 'phone'], required: false },
                { model: Address, as: 'address', attributes: ['title', 'full_address', 'district', 'city'], required: false },
                { model: OrderItem, as: 'items', attributes: ['meal_name', 'quantity', 'meal_price'], required: false }
            ],
            order: [['created_at', 'DESC']],
            distinct: true,
            limit: limitNum,
            offset
        });

        res.json({
            success: true,
            data: result.rows.map(o => ({
                id: o.id,
                orderNumber: o.order_number,
                status: o.status,
                totalAmount: parseFloat(o.total_amount) || 0,
                deliveryFee: parseFloat(o.delivery_fee) || 0,
                paymentMethod: o.payment_method,
                deliveryType: o.delivery_type,
                cargoCompany: o.cargo_company || null,
                cargoTrackingNumber: o.cargo_tracking_number || null,
                cargoTrackingUrl: o.cargo_tracking_url || null,
                createdAt: o.created_at,
                deliveredAt: o.delivered_at,
                courierId: o.courier_id,
                buyer: o.buyer ? { fullname: o.buyer.fullname, email: o.buyer.email, phone: o.buyer.phone } : null,
                seller: o.seller ? { shopName: o.seller.shop_name } : null,
                courier: o.courier ? { fullname: o.courier.fullname, phone: o.courier.phone } : null,
                address: o.address ? {
                    title: o.address.title,
                    fullAddress: o.address.full_address,
                    district: o.address.district,
                    city: o.address.city
                } : null,
                items: Array.isArray(o.items) ? o.items.map(it => ({
                    name: it.meal_name,
                    quantity: it.quantity,
                    price: parseFloat(it.meal_price) || 0
                })) : []
            })),
            total: result.count,
            page: pageNum,
            totalPages: Math.ceil(result.count / limitNum)
        });
    } catch (err) {
        console.error("Admin orders error:", err);
        res.status(500).json({ success: false, message: "Siparişler yüklenemedi." });
    }
});


router.put("/orders/:id/status", requireRole(['admin','super_admin']), async (req, res) => {
    try {
        const orderId = parseInt(req.params.id);
        const { status } = req.body;
        const VALID = ['pending','confirmed','preparing','ready','on_delivery','delivered','cancelled'];
        if (!status || !VALID.includes(status)) {
            return res.status(400).json({ success: false, message: "Geçersiz durum." });
        }
        const order = await Order.findByPk(orderId);
        if (!order) return res.status(404).json({ success: false, message: "Sipariş bulunamadı." });
        // Ödemesi tamamlanmamış sipariş elle ilerletilemez (ödemesiz sipariş olurdu); sonucu ödeme akışı belirler
        if (['awaiting_payment', 'payment_failed'].includes(order.status)) {
            return res.status(400).json({ success: false, message: "Ödemesi tamamlanmamış siparişin durumu değiştirilemez." });
        }

        // İptal edilmiş (iadesi yapılmış) sipariş yeniden açılamaz: ödemesiz sipariş olurdu
        if (order.status === 'cancelled') {
            return res.status(400).json({ success: false, message: "İptal edilmiş siparişin durumu değiştirilemez." });
        }

        if (status === 'cancelled') {
            const { cancelOrder } = require('../../../lib/orderCancellation');
            try {
                await cancelOrder({
                    orderId, ip: req.ip, reason: 'Admin iptali iadesi', refundTo: req.body.refundTo === 'wallet' ? 'wallet' : 'card',
                    allowedStatuses: ['pending', 'confirmed', 'preparing', 'ready', 'on_delivery', 'delivered']
                });
            } catch (cancelErr) {
                if (cancelErr.status) return res.status(cancelErr.status).json({ success: false, message: cancelErr.message });
                throw cancelErr;
            }
            if (order.courier_id && global.io) {
                global.io.to(`courier-${order.courier_id}`).emit('order_cancelled', {
                    id: order.id, orderNumber: order.order_number, status: 'cancelled'
                });
            }
        } else {
            const updateData = { status };
            if (status === 'delivered') updateData.delivered_at = new Date();
            const [changed] = await Order.update(updateData, { where: { id: order.id, status: order.status } });
            if (!changed) {
                return res.status(409).json({ success: false, message: "Siparişin durumu bu sırada değişti. Sayfayı yenileyin." });
            }
        }

        const { writeLog } = require('../../../config/logger');
        writeLog('INFO', 'Admin sipariş durumu değiştirdi', {
            orderId, status, adminId: req.session?.user?.id
        });

        if (global.io) {
            // Alıcıya bildir
            global.io.to(`buyer-${order.user_id}`).emit('order_status_updated', {
                orderId, status, message: `Siparişinizin durumu güncellendi.`
            });
            // Satıcıya bildir (panelinin güncellenmesi için seller_id → user_id)
            try {
                const sellerRow = order.seller_id ? await Seller.findByPk(order.seller_id, { attributes: ['user_id'] }) : null;
                if (sellerRow && sellerRow.user_id) {
                    const evt = status === 'cancelled' ? 'order_cancelled' : 'order_status_updated';
                    global.io.to(`seller-${sellerRow.user_id}`).emit(evt, {
                        id: order.id, orderId, orderNumber: order.order_number, status
                    });
                }
            } catch (sellerNotifyErr) {
                console.error('Admin → satıcı bildirim hatası:', sellerNotifyErr.message);
            }
            // Diğer admin panelleri de canlı güncellensin
            global.io.to('admin').emit('admin_orders_updated', { reason: 'admin_status', orderId, status });
        }

        res.json({ success: true, message: "Sipariş durumu güncellendi." });
    } catch (err) {
        console.error("Admin order status error:", err);
        res.status(500).json({ success: false, message: "Durum güncellenemedi." });
    }
});

module.exports = router;
