/**
 * Admin — kullanıcı yönetimi
 * (admin.js dosyasından bölündü — erişim kontrolü üst router'da)
 */
const express = require("express");
const bcrypt = require("bcryptjs");
const { kitchenName } = require("../../../lib/turkishSuffix");
const { requireRole } = require("../../../middleware/auth");
const { User, Seller, Courier, Review } = require("../../../models");
const { recalculateSellerRatings } = require("../../../lib/sellerRatingHelper");
const { Op } = require("sequelize");
const router = express.Router();

const { ADMIN_ROLES } = require('./roles');

router.get("/users", async (req, res) => {
    try
    {
        const { role, search, status: statusFilter, page = 1, limit = 100 } = req.query;
        const safeLimit = Math.max(1, Math.min(500, parseInt(limit) || 100));
        const offset = (Math.max(1, parseInt(page)) - 1) * safeLimit;

        const where = { role: { [Op.in]: ['seller', 'courier', 'user', 'buyer'] } };
        if (role && ['seller','courier','buyer','user'].includes(role)) {
            where.role = role === 'buyer' ? { [Op.in]: ['buyer','user'] } : role;
        }
        // Durum filtresi
        if (statusFilter === 'active') {
            where.is_active = true;
        } else if (statusFilter === 'suspended') {
            where.is_active = false;
            where.fullname = { [Op.ne]: 'Silinmiş Kullanıcı' };
        } else if (statusFilter === 'deleted') {
            where.is_active = false;
            where.fullname = 'Silinmiş Kullanıcı';
        }
        if (search && search.trim()) {
            where[Op.or] = [
                { fullname: { [Op.like]: `%${search.trim()}%` } },
                { email: { [Op.like]: `%${search.trim()}%` } }
            ];
        }

        const result = await User.findAndCountAll({
            where,
            attributes: ['id', 'fullname', 'email', 'role', 'is_active', 'created_at'],
            order: [['created_at', 'DESC']],
            limit: safeLimit,
            offset: offset || 0
        });

        const formattedUsers = result.rows.map(u => {
            let status = 'active';
            if (!u.is_active) {
                status = u.fullname === 'Silinmiş Kullanıcı' ? 'deleted' : 'suspended';
            }
            return {
                id: u.id,
                fullname: u.fullname,
                email: u.email,
                role: u.role,
                is_active: u.is_active,
                created_at: u.created_at,
                status
            };
        });

        res.json(formattedUsers);
    }
    catch (error)
    {
        res.status(500).json({ success: false, message: "Veritabanı hatası." });
    }
});



router.post("/users", requireRole(ADMIN_ROLES), async (req, res) => {
    try 
    {
        const { fullname, email, password, role } = req.body;

        if (!fullname || !email || !password || !role)
        {
            return res.status(400).json({ success: false, message: "Tüm alanlar gereklidir." });
        }

        // Güvenlik: Admin/super_admin/support rolleri bu endpoint üzerinden oluşturulamaz
        const ALLOWED_ROLES = ['buyer', 'seller', 'courier'];
        if (!ALLOWED_ROLES.includes(role)) {
            return res.status(400).json({ success: false, message: "Geçersiz rol. Yalnızca buyer, seller veya courier oluşturulabilir." });
        }

        const existingUser = await User.findOne({
            where: { email: email },
            attributes: ['id']
        });

        if (existingUser)
        {
            return res.status(400).json({ success: false, message: "Bu e-posta adresi zaten kayıtlı." });
        }

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);

        const newUser = await User.create({
            fullname: fullname,
            email: email,
            password: hashedPassword,
            role: role,
            is_active: true
        });

        const newUserId = newUser.id;

        if (role === 'seller')
        {
            await Seller.create({
                user_id: newUserId,
                shop_name: kitchenName(fullname),
                location: 'İstanbul',
                is_active: true
            });
        }
        else if (role === 'courier')
        {
            await Courier.create({
                user_id: newUserId,
                vehicle_type: 'Motosiklet',
                plate_number: '34 XYZ 123',
                is_active: true
            });
        }

        if (global.io) global.io.to('admin').emit('admin_users_updated', {});
        res.json({
            success: true,
            user: { id: newUserId, fullname, email, role, status: 'active' }
        });

    } 
    catch (error) 
    {
        res.status(500).json({ success: false, message: "Kullanıcı oluşturulurken hata oluştu." });
    }
});



router.put("/users/:id/suspend", requireRole(ADMIN_ROLES), async (req, res) => {
    try 
    {
        const userId = parseInt(req.params.id);
        
        if (isNaN(userId) || userId <= 0)
        {
            return res.status(400).json({ success: false, message: "Geçersiz kullanıcı ID'si." });
        }

        const user = await User.findByPk(userId);

        if (!user)
        {
            return res.status(404).json({ success: false, message: "Kullanıcı bulunamadı." });
        }

        // Admin/super_admin hesapları support tarafından askıya alınamaz
        const requestingRole = req.session?.user?.role;
        const PROTECTED_ROLES = ['admin', 'super_admin', 'support'];
        if (PROTECTED_ROLES.includes(user.role) && requestingRole !== 'super_admin') {
            return res.status(403).json({ success: false, message: "Sistem kullanıcıları askıya alınamaz." });
        }

        const currentStatus = user.is_active;

        await user.update({
            is_active: !currentStatus
        });

        await user.reload();

        // Askıya alınan kullanıcının açık oturumlarını hemen sonlandır
        if (!user.is_active) {
            const { destroyUserSessions } = require('../../../lib/sessionHelper');
            await destroyUserSessions(userId);
            if (global.io) global.io.in(`user-${userId}`).disconnectSockets(true);
        }
        
        // Recalculate seller ratings as the user's active status changed
        const userReviews = await Review.findAll({ where: { user_id: userId }, attributes: ['seller_id'] });
        if (userReviews.length > 0) {
            const sellerIds = userReviews.map(r => r.seller_id);
            await recalculateSellerRatings(sellerIds);
        }

        let newStatus;
        if (user.is_active) 
        {
            newStatus = 'active';
        }
        else 
        {
            newStatus = 'suspended';
        }
        if (global.io) global.io.to('admin').emit('admin_users_updated', {});
        res.json({ success: true, status: newStatus });
    } 
    catch (error) 
    {
        res.status(500).json({ success: false, message: "İşlem başarısız." });
    }
});


// Kullanıcı silme kalıcı/geri döndürülemez bir işlemdir — support rolü için kapsam dışı.
router.delete("/users/:id", requireRole(['admin','super_admin']), async (req, res) => {
    try
    {
        const userId = parseInt(req.params.id);
        
        if (isNaN(userId) || userId <= 0) 
        {
            return res.status(400).json({ success: false, message: "Geçersiz kullanıcı ID'si." });
        }

        const user = await User.findByPk(userId);

        if (!user)
        {
            return res.status(404).json({ success: false, message: "Kullanıcı bulunamadı." });
        }

        // Admin/super_admin/support hesapları silinemez; admin kendi hesabını silemez
        const requestingUserId = req.session?.user?.id;
        if (['admin', 'super_admin', 'support'].includes(user.role)) {
            return res.status(403).json({ success: false, message: "Sistem kullanıcı hesapları bu panel üzerinden silinemez." });
        }
        if (requestingUserId === userId) {
            return res.status(403).json({ success: false, message: "Kendi hesabınızı silemezsiniz." });
        }

        // KVKK: kullanıcının kendi silmesiyle aynı anonimleştirme (aktif sipariş / bakiye kontrolleri dahil)
        const { anonymizeAccount } = require('../../../lib/accountPrivacy');
        try {
            await anonymizeAccount(userId, { byAdmin: true });
        } catch (anonErr) {
            if (anonErr.status) return res.status(anonErr.status).json({ success: false, message: anonErr.message });
            throw anonErr;
        }

        if (global.io) global.io.to('admin').emit('admin_users_updated', {});
        res.json({ success: true, message: "Kullanıcı silindi." });
    } 
    catch (error) 
    {
        res.status(500).json({ success: false, message: "Kullanıcı silinemedi." });
    }
});

module.exports = router;
