/**
 * Satıcı — kendi kuryeleri
 */
const express = require("express");
const { positiveId } = require('../../../lib/numbers');
const { Seller, Courier, User } = require("../../../models");
const { Op } = require("sequelize");
const router = express.Router();

// ═══════════════════════════════════════════════════════════
// KENDİ KURYE YÖNETİMİ (Zincir Restoran)
// ═══════════════════════════════════════════════════════════

// Satıcının kendi kuryelerini listele
router.get("/own-couriers", async (req, res) => {
    try {
        const userId = req.session.user.id;
        const seller = await Seller.findOne({ where: { user_id: userId }, attributes: ['id', 'has_own_couriers'] });
        if (!seller) return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });
        if (!seller.has_own_couriers) {
            return res.json({ success: true, couriers: [], hasOwnCouriers: false, message: "Kendi kurye özelliği aktif değil." });
        }

        const couriers = await Courier.findAll({
            where: {
                [Op.or]: [
                    { seller_id: seller.id },
                    { invited_by_seller_id: seller.id, invite_status: 'pending' }
                ]
            },
            include: [{ model: User, as: 'user', attributes: ['id', 'fullname', 'email', 'phone', 'courier_status'] }],
            attributes: ['id', 'is_active', 'created_at', 'invite_status', 'seller_id']
        });

        const formatted = couriers.map(c => ({
            id: c.id,
            userId: c.user?.id || null,
            fullname: c.user?.fullname || 'İsimsiz',
            email: c.user?.email || '',
            phone: c.user?.phone || '',
            status: c.user?.courier_status || 'offline',
            isActive: !!c.is_active,
            inviteStatus: c.seller_id === seller.id ? 'accepted' : (c.invite_status || 'pending'),
            addedAt: c.created_at
        }));

        res.json({ success: true, couriers: formatted, hasOwnCouriers: true });
    } catch (error) {
        console.error('GET /own-couriers error:', error);
        res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
});

// E-posta ile kurye ekle (mevcut kurye hesabını satıcıya bağla)
router.post("/own-couriers", async (req, res) => {
    try {
        const userId = req.session.user.id;
        const { email } = req.body;
        if (typeof email !== 'string' || !email.trim()) {
            return res.status(400).json({ success: false, message: "E-posta adresi gereklidir." });
        }

        const seller = await Seller.findOne({ where: { user_id: userId }, attributes: ['id', 'has_own_couriers', 'shop_name'] });
        if (!seller) return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });
        if (!seller.has_own_couriers) {
            return res.status(400).json({ success: false, message: "Önce profil sayfasından 'Kendi Kuryem Var' seçeneğini aktifleştirin." });
        }

        // Kurye kullanıcısını bul
        const courierUser = await User.findOne({
            where: { email: email.trim().toLowerCase(), role: 'courier' },
            attributes: ['id', 'fullname', 'email']
        });
        if (!courierUser) {
            return res.status(404).json({
                success: false,
                message: "Bu e-posta ile kayıtlı bir kurye hesabı bulunamadı. Kuryenin önce platforma kayıt olması gerekir."
            });
        }

        // Kurye kaydını bul
        // GÜVENLİK: seller_id artık burada DİREKT set EDİLMİYOR — satıcı bir kuryeyi rızası
        // olmadan kadrosuna kilitleyebiliyordu. Bunun yerine bir davet (invite_status='pending')
        // oluşturulur; kurye onaylamadan seller_id set edilmez.
        const courier = await Courier.findOne({ where: { user_id: courierUser.id }, attributes: ['id', 'seller_id', 'is_active', 'invite_status', 'invited_by_seller_id'] });
        if (!courier) {
            // Belge göndermemiş hesap için kurye kaydı AÇILMAZ: eskiden is_active=true açılıyor, admin onayı atlanıyordu.
            return res.status(400).json({
                success: false,
                message: "Bu kurye henüz belgelerini göndermemiş. Başvurusunu tamamladıktan sonra davet edebilirsiniz."
            });
        } else {
            if (courier.seller_id && courier.seller_id !== seller.id) {
                return res.status(400).json({
                    success: false,
                    message: "Bu kurye zaten başka bir restorana bağlı. Bir kurye sadece bir restorana bağlı olabilir."
                });
            }
            if (courier.seller_id === seller.id) {
                // Zaten kabul edilmiş — idempotent başarı döndür (çifte submit koruması)
                return res.json({
                    success: true,
                    message: `${courierUser.fullname || courierUser.email} zaten kurye kadronuzda kayıtlı.`,
                    courier: { id: courier.id, userId: courierUser.id, fullname: courierUser.fullname, email: courierUser.email },
                    alreadyExists: true
                });
            }
            if (courier.invite_status === 'pending' && courier.invited_by_seller_id && courier.invited_by_seller_id !== seller.id) {
                return res.status(400).json({
                    success: false,
                    message: "Bu kurye başka bir restorandan bekleyen bir davete sahip."
                });
            }
            if (courier.invite_status === 'pending' && courier.invited_by_seller_id === seller.id) {
                return res.json({
                    success: true,
                    message: `${courierUser.fullname || courierUser.email}'e davet zaten gönderildi, kuryenin onayı bekleniyor.`,
                    courier: { id: courier.id, userId: courierUser.id, fullname: courierUser.fullname, email: courierUser.email },
                    inviteStatus: 'pending'
                });
            }
            await Courier.update(
                { invite_status: 'pending', invited_by_seller_id: seller.id },
                { where: { id: courier.id } }
            );
        }

        // Kuryeye davet bildirimi gönder — seller_id, kurye kabul edene kadar set edilmiyor
        // (kurye tarafı kabul/red endpoint'i routes/api/courier.js kapsamında, ayrı eklenmelidir).
        const { createNotification } = require("../../../lib/notificationHelper");
        createNotification(
            courierUser.id,
            'info',
            'Restoran Daveti',
            `${seller.shop_name} sizi kurye kadrosuna eklemek istiyor. Kabul etmek için kurye panelinizi kontrol edin.`,
            seller.id
        ).catch(() => {});

        res.json({
            success: true,
            message: `${courierUser.fullname || courierUser.email}'e davet gönderildi. Kuryenin onayı bekleniyor.`,
            inviteStatus: 'pending',
            courier: {
                id: courier.id,
                userId: courierUser.id,
                fullname: courierUser.fullname,
                email: courierUser.email
            }
        });
    } catch (error) {
        console.error('POST /own-couriers error:', error);
        res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
});

// Kuryeyi kadrodan çıkar (seller_id'yi null yapar, kurye platform kuryesi olur)
router.delete("/own-couriers/:id", async (req, res) => {
    try {
        const userId = req.session.user.id;
        const courierId = positiveId(req.params.id);
        if (!courierId) return res.status(400).json({ success: false, message: 'Geçersiz kimlik.' });

        const seller = await Seller.findOne({ where: { user_id: userId }, attributes: ['id', 'shop_name'] });
        if (!seller) return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });

        const courier = await Courier.findOne({
            where: {
                id: courierId,
                [Op.or]: [
                    { seller_id: seller.id },
                    { invited_by_seller_id: seller.id, invite_status: 'pending' }
                ]
            },
            include: [{ model: User, as: 'user', attributes: ['id', 'fullname'] }]
        });
        if (!courier) {
            return res.status(404).json({ success: false, message: "Bu kurye kadronuzda veya bekleyen davetlerinizde bulunamadı." });
        }

        await Courier.update(
            { seller_id: null, invite_status: 'none', invited_by_seller_id: null },
            { where: { id: courierId } }
        );

        // Kuryeye bildirim gönder
        if (courier.user) {
            const { createNotification } = require("../../../lib/notificationHelper");
            createNotification(
                courier.user.id,
                'info',
                'Restoran Bağlantısı Kaldırıldı',
                `${seller.shop_name} restoranının kurye kadrosundan çıkarıldınız. Artık platform kuryesi olarak çalışabilirsiniz.`,
                seller.id
            ).catch(() => {});
        }

        res.json({
            success: true,
            message: `${courier.user?.fullname || 'Kurye'} kadronuzdan çıkarıldı.`
        });
    } catch (error) {
        console.error('DELETE /own-couriers error:', error);
        res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
});

module.exports = router;
