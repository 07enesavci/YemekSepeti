/**
 * Satıcı — dükkan durumu ve profil
 */
const express = require("express");
const { Seller, Order } = require("../../../models");
const { Op } = require("sequelize");
const { asyncRoute } = require("../../../lib/httpError");
const { updateProfile, getProfile } = require("../../../lib/sellerProfile");
const router = express.Router();

router.put("/toggle-shop-status", async (req, res) => {
    try {
        const userId = req.session.user.id;
        const { is_open } = req.body;

        if (typeof is_open !== 'boolean') {
            return res.status(400).json({ success: false, message: "Geçerli bir durum belirtin." });
        }

        const [updatedCount] = await Seller.update(
            { is_open: is_open ? 1 : 0 },
            { where: { user_id: userId } }
        );

        if (updatedCount === 0) {
            return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });
        }

        // Ana sayfa restoran listesi anlık güncellensin
        if (global.io) {
            global.io.emit('seller_status_updated', { userId, isOpen: is_open });
        }

        // Dükkan kapandığında bekleyen siparişler için uyarı bildirimi oluştur
        if (!is_open) {
            try {
                const sellerRecord = await Seller.findOne({ where: { user_id: userId }, attributes: ['id'] });
                if (sellerRecord) {
                    const pendingOrders = await Order.findAll({
                        where: {
                            seller_id: sellerRecord.id,
                            status: { [Op.in]: ['pending', 'confirmed'] }
                        },
                        attributes: ['id', 'user_id', 'order_number']
                    });
                    for (const pendingOrder of pendingOrders) {
                        if (global.io) {
                            global.io.to(`buyer-${pendingOrder.user_id}`).emit('order_status_updated', {
                                orderId: pendingOrder.id,
                                status: pendingOrder.status,
                                message: 'Dikkat: Sipariş verdiğiniz dükkan kapandı. Siparişiniz hakkında bilgi almak için destek ile iletişime geçin.'
                            });
                        }
                    }
                }
            } catch (notifErr) {
                console.error('Dükkan kapanma bildirimi hatası:', notifErr);
            }
        }

        res.json({ success: true, message: "Dükkan durumu güncellendi." });
    } catch (error) {
        res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
});

router.put("/profile", asyncRoute(async (req, res) => {
    const body = req.body || {};
    const { sellerId, emailChanged, sessionPatch } = await updateProfile(req.session.user.id, body);
    Object.assign(req.session.user, sessionPatch);
    if (global.io && body.uzakMesafeEnabled !== undefined) {
        const enabled = body.uzakMesafeEnabled === true || body.uzakMesafeEnabled === 1 || body.uzakMesafeEnabled === '1';
        global.io.emit('uzak_mesafe_toggle', { sellerId, enabled });
    }
    res.json({
        success: true,
        message: emailChanged
            ? "Profil güncellendi. Yeni e-posta adresinizi doğrulamak için gönderilen kodu kontrol edin."
            : "Profil başarıyla güncellendi.",
        emailChangeRequiresVerification: emailChanged
    });
}, "Sunucu hatası."));

router.get("/profile", asyncRoute(async (req, res) => {
    res.json({ success: true, profile: await getProfile(req.session.user.id) });
}, "Sunucu hatası."));

router.options("/profile", (req, res) => {
    res.header("Access-Control-Allow-Methods", "GET, PUT, OPTIONS");
    res.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.sendStatus(200);
});

module.exports = router;
