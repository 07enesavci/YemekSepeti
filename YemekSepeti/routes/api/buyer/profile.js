/**
 * Alıcı — profil ve şifre
 */
const express = require("express");
const db=require("../../../config/database");
const { requireRole }=require("../../../middleware/auth");
const bcrypt=require("bcryptjs");
const { User } = require("../../../models");
const { validatePassword } = require("../../../lib/passwordPolicy");
const { destroyUserSessions } = require("../../../lib/sessionHelper");
const router = express.Router();

router.get("/profile", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        if (!userId) {
            return res.status(400).json({
                success: false,
                message: "Kullanıcı ID bulunamadı."
            });
        }
        const user = await User.findByPk(userId, {
            attributes: ['id', 'email', 'fullname', 'phone', 'role', 'created_at']
        });
        if (!user) {
            return res.status(404).json({
                success: false,
                message: "Kullanıcı bulunamadı."
            });
        }
        res.json({
            success: true,
            user: {
                id: user.id,
                email: user.email,
                fullname: user.fullname,
                phone: user.phone,
                role: user.role,
                createdAt: user.created_at
            }
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

router.put("/profile", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const { fullname, phone } = req.body;
        if (!fullname || !fullname.trim()) {
            return res.status(400).json({
                success: false,
                message: "Ad soyad gereklidir."
            });
        }
        const updateData = { fullname: fullname.trim() };
        if (phone) {
            updateData.phone = phone.trim();
        }
        await User.update(updateData, { where: { id: userId } });

        // db.query yerine ORM kullan — güvenli ve tip garantili
        const updatedUser = await User.findByPk(userId, {
            attributes: ['id', 'email', 'fullname', 'phone', 'role']
        });
        if (updatedUser) {
            req.session.user.fullname = updatedUser.fullname;
            req.session.user.phone   = updatedUser.phone;
        }
        res.json({
            success: true,
            message: "Profil bilgileri başarıyla güncellendi.",
            user: updatedUser ? { id: updatedUser.id, email: updatedUser.email, fullname: updatedUser.fullname, phone: updatedUser.phone, role: updatedUser.role } : {}
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

router.put("/password", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const { currentPassword, newPassword } = req.body;
        if (typeof currentPassword !== 'string' || typeof newPassword !== 'string' || !currentPassword || !newPassword) {
            return res.status(400).json({
                success: false,
                message: "Mevcut şifre ve yeni şifre gereklidir."
            });
        }
        const pwCheck = validatePassword(newPassword);
        if (!pwCheck.ok) {
            return res.status(400).json({
                success: false,
                message: pwCheck.message
            });
        }
        if (currentPassword === newPassword) {
            return res.status(400).json({
                success: false,
                message: "Yeni şifre mevcut şifreden farklı olmalıdır."
            });
        }
        // User modelinde password defaultScope ile dışlanır; burada şifre karşılaştırması
        // gerektiği için withPassword scope'u açıkça kullanılır.
        const user = await User.scope('withPassword').findByPk(userId, {
            attributes: ['id', 'password']
        });
        if (!user) {
            return res.status(404).json({
                success: false,
                message: "Kullanıcı bulunamadı."
            });
        }
        const isPasswordValid = await bcrypt.compare(currentPassword, user.password);
        if (!isPasswordValid) {
            return res.status(401).json({
                success: false,
                message: "Mevcut şifre yanlış."
            });
        }
        const hashedPassword = await bcrypt.hash(newPassword, 10);
        await user.update({ password: hashedPassword });

        // Şifre değişti — mevcut oturumu güvenlik için geçersiz kıl, yeniden giriş zorunlu
        await destroyUserSessions(userId);
        await new Promise((resolve) => req.session.destroy(() => resolve()));

        res.json({
            success: true,
            message: "Şifre başarıyla değiştirildi. Güvenliğiniz için tekrar giriş yapmanız gerekiyor."
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

module.exports = router;
