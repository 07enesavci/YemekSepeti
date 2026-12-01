/**
 * Kurye — profil ve konum
 */
const express = require("express");
const { User, Order, CourierTask } = require("../../../models");
const router = express.Router();

router.put("/profile", async (req, res) => {
    try {
        const courierId = req.session.user.id;
        const { fullname, phone, status, vehicleType } = req.body;

        const validStatuses = ['online', 'offline'];
        const validVehicleTypes = ['motorcycle', 'car', 'bicycle'];

        for (const [value, max] of [[fullname, 255], [phone, 20]]) {
            if (value && (typeof value !== 'string' || value.length > max)) return res.status(400).json({ success: false, message: "Geçersiz profil bilgisi." });
        }
        const changes = {};
        if (fullname) changes.fullname = fullname;
        if (phone) changes.phone = phone;
        if (validStatuses.includes(status)) changes.courier_status = status;
        if (validVehicleTypes.includes(vehicleType)) changes.vehicle_type = vehicleType;

        if (Object.keys(changes).length === 0) {
            return res.status(400).json({ success: false, message: "Güncellenecek alan belirtilmedi." });
        }

        await User.update(changes, { where: { id: courierId } });

        if (changes.fullname) req.session.user.fullname = changes.fullname;
        if (changes.phone) req.session.user.phone = changes.phone;
        if (changes.courier_status) req.session.user.courierStatus = changes.courier_status;
        if (changes.vehicle_type) req.session.user.vehicleType = changes.vehicle_type;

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

        const user = await User.findByPk(courierId, { attributes: ['id', 'email', 'fullname', 'phone', 'role', 'courier_status', 'vehicle_type'] });
        if (!user) return res.status(404).json({ success: false, message: "Kurye bulunamadı." });

        const courierStatus = user.courier_status || 'online';
        const vehicleType = user.vehicle_type || 'motorcycle';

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
        await User.update({ last_latitude: lat, last_longitude: lng }, { where: { id: courierId } });
        res.json({ success: true });
    } catch (error) {
        console.error('IDLE LOCATION UPDATE HATA:', error);
        res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
});

module.exports = router;
