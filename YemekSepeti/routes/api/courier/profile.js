/**
 * Kurye — profil ve konum
 */
const express = require("express");
const db = require("../../../config/database");
const { requireRole } = require("../../../middleware/auth");
const { User, Order, CourierTask } = require("../../../models");
const { QueryTypes } = require("sequelize");
const { sequelize } = require("../../../config/database");
const router = express.Router();

// /reports/shops → satır 920'deki requireRole korumalı route kullanılır (bu eski duplicate kaldırıldı)

router.put("/profile", async (req, res) => {
    try {
        const courierId = req.session.user.id;
        const { fullname, phone, status, vehicleType } = req.body;

        const validStatuses = ['online', 'offline'];
        const validVehicleTypes = ['motorcycle', 'car', 'bicycle'];

        let updateFields = [];
        let updateValues = [];

        if (fullname) { updateFields.push("fullname = ?"); updateValues.push(fullname); }
        if (phone) { updateFields.push("phone = ?"); updateValues.push(phone); }
        if (status && validStatuses.includes(status)) { updateFields.push("courier_status = ?"); updateValues.push(status); }
        if (vehicleType && validVehicleTypes.includes(vehicleType)) { updateFields.push("vehicle_type = ?"); updateValues.push(vehicleType); }

        if (updateFields.length === 0) {
            return res.status(400).json({ success: false, message: "Güncellenecek alan belirtilmedi." });
        }

        updateValues.push(courierId);

        // courier_status / vehicle_type kolonları migration 001'de garanti edilir
        await db.execute(`UPDATE users SET ${updateFields.join(', ')} WHERE id = ?`, updateValues);

        if (req.session.user) {
            if (fullname) req.session.user.fullname = fullname;
            if (phone) req.session.user.phone = phone;
            if (status) req.session.user.courierStatus = status;
            if (vehicleType) req.session.user.vehicleType = vehicleType;
        }

        const statusText = status === 'online' ? 'Aktif (Görev Alabilir)' : status === 'offline' ? 'Pasif (Görev Alamaz)' : null;
        res.json({
            success: true,
            message: statusText ? `Durumunuz başarıyla "${statusText}" olarak ayarlandı.` : "Profil başarıyla güncellendi."
        });
    } catch (error) {
        console.error('PROFILE PUT HATA:', error);
        res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
});

router.get("/profile", async (req, res) => {
    try {
        const courierId = req.session.user.id;
        if (!courierId) return res.status(400).json({ success: false, message: "Kurye ID bulunamadı." });

        const user = await User.findByPk(courierId, { attributes: ['id', 'email', 'fullname', 'phone', 'role'] });
        if (!user) return res.status(404).json({ success: false, message: "Kurye bulunamadı." });

        let courierStatus = 'online';
        let vehicleType = 'motorcycle';

        try {
            const statusRes = await sequelize.query(
                "SELECT courier_status, vehicle_type FROM users WHERE id = ?",
                { replacements: [courierId], type: QueryTypes.SELECT }
            );
            if (statusRes.length > 0) {
                courierStatus = statusRes[0].courier_status || 'online';
                vehicleType = statusRes[0].vehicle_type || 'motorcycle';
            }
        } catch (statusError) {
            console.warn('courier_status/vehicle_type okunamadı:', statusError.message);
        }

        let totalDeliveries = 0;
        let totalEarnings = 0;
        try {
            totalDeliveries = await Order.count({ where: { courier_id: courierId, status: 'delivered' } });
            totalEarnings = await CourierTask.sum('actual_payout', { where: { courier_id: courierId, status: 'delivered' } }) || 0;
        } catch (statsError) {
            console.warn('İstatistik okunamadı:', statsError.message);
        }

        if (req.session.user) {
            req.session.user.courierStatus = courierStatus;
            req.session.user.vehicleType = vehicleType;
        }

        res.json({
            success: true,
            courier: {
                id: user.id,
                email: user.email,
                fullname: user.fullname,
                phone: user.phone,
                role: user.role,
                status: courierStatus,
                vehicleType: vehicleType,
                totalDeliveries: totalDeliveries,
                totalEarnings: totalEarnings
            }
        });
    } catch (error) {
        console.error('PROFILE GET HATA:', error);
        res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
});

router.options("/profile", (req, res) => {
    res.header("Access-Control-Allow-Methods", "GET, PUT, OPTIONS");
    res.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.sendStatus(200);
});

router.put("/location", async (req, res) => {
    try {
        const courierId = req.session.user.id;
        if (!courierId) return res.status(401).json({ success: false, message: "Oturum bulunamadı." });

        const lat = parseFloat(req.body && req.body.latitude);
        const lng = parseFloat(req.body && req.body.longitude);
        if (Number.isNaN(lat) || Number.isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
            return res.status(400).json({ success: false, message: "Geçerli enlem/boylam girin." });
        }
        // Kolonlar migration 001'de garanti edilir (request içinde ALTER TABLE yapılmaz)
        await db.execute(`UPDATE users SET last_latitude = ?, last_longitude = ? WHERE id = ?`, [lat, lng, courierId]);
        res.json({ success: true });
    } catch (error) {
        console.error('IDLE LOCATION UPDATE HATA:', error);
        res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
});

module.exports = router;
