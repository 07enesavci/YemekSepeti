/**
 * Alıcı — adresler
 */
const express = require("express");
const db=require("../../../config/database");
const { requireRole }=require("../../../middleware/auth");
const router = express.Router();

router.get("/addresses", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const query = `
            SELECT 
                id,
                title,
                district,
                city,
                full_address,
                is_default,
                created_at
            FROM addresses
            WHERE user_id = ?
            ORDER BY is_default DESC, created_at DESC
        `;
        const addresses = await db.query(query, [userId]);
        const formattedAddresses = addresses.map(addr => {
            const fullDetail = addr.full_address || `${addr.district || ''}, ${addr.city || ''}`.replace(/^,\s*|,\s*$/g, '');
            let shortDetail;
            if (fullDetail.length > 50) {
                shortDetail = fullDetail.substring(0, 50) + '...';
            } else {
                shortDetail = fullDetail;
            }
            return {
                id: addr.id,
                title: addr.title || "Adres",
                detail: shortDetail,
                isDefault: addr.is_default === 1 || addr.is_default === true,
                district: addr.district,
                city: addr.city,
                fullDetail: fullDetail
            };
        });
        res.json({
            success: true,
            data: formattedAddresses
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

router.post("/addresses", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const { title, district, city, detail, isDefault, latitude, longitude } = req.body;
        if (!title || !district || !city || !detail) {
            return res.status(400).json({
                success: false,
                message: "Tüm adres alanları gereklidir."
            });
        }
        if (isDefault) {
            await db.execute(
                "UPDATE addresses SET is_default = 0 WHERE user_id = ?",
                [userId]
            );
        }
        const fullAddress = `${detail.trim()}, ${district.trim()}, ${city.trim()}`;
        let defaultFlag = isDefault ? 1 : 0;
        const latValue = latitude !== undefined && latitude !== null && latitude !== '' ? parseFloat(latitude) : null;
        const lngValue = longitude !== undefined && longitude !== null && longitude !== '' ? parseFloat(longitude) : null;

        if (latValue !== null && Number.isNaN(latValue)) {
            return res.status(400).json({ success: false, message: "Geçersiz enlem bilgisi." });
        }

        if (lngValue !== null && Number.isNaN(lngValue)) {
            return res.status(400).json({ success: false, message: "Geçersiz boylam bilgisi." });
        }

        const now = new Date();
        const result = await db.execute(
            `INSERT INTO addresses (user_id, title, district, city, full_address, latitude, longitude, is_default, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [userId, title.trim(), district.trim(), city.trim(), fullAddress, latValue, lngValue, defaultFlag, now, now]
        );
        res.json({
            success: true,
            message: "Yeni adres başarıyla kaydedildi.",
            addressId: result.insertId
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

router.put("/addresses/:id", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const addressId = parseInt(req.params.id);
        const { title, district, city, detail, isDefault, latitude, longitude } = req.body;
        const addressCheck = await db.query(
            "SELECT id FROM addresses WHERE id = ? AND user_id = ?",
            [addressId, userId]
        );
        if (addressCheck.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Adres bulunamadı veya size ait değil."
            });
        }
        if (isDefault) {
            await db.execute(
                "UPDATE addresses SET is_default = 0 WHERE user_id = ? AND id != ?",
                [userId, addressId]
            );
        }
        let updateFields = [];
        let updateValues = [];
        if (title) {
            updateFields.push("title = ?");
            updateValues.push(title.trim());
        }
        if (district) {
            updateFields.push("district = ?");
            updateValues.push(district.trim());
        }
        if (city) {
            updateFields.push("city = ?");
            updateValues.push(city.trim());
        }
        if (detail) {
            const fullAddress = `${detail.trim()}, ${district || ''}, ${city || ''}`.replace(/^,\s*|,\s*$/g, '');
            updateFields.push("full_address = ?");
            updateValues.push(fullAddress);
        }
        if (isDefault !== undefined) {
            updateFields.push("is_default = ?");
            updateValues.push(isDefault ? 1 : 0);
        }
        // Koordinat güncelleme (harita konum seçiminde)
        if (latitude !== undefined && latitude !== null && latitude !== '') {
            const latVal = parseFloat(latitude);
            if (!isNaN(latVal) && latVal >= -90 && latVal <= 90) {
                updateFields.push("latitude = ?");
                updateValues.push(latVal);
            }
        }
        if (longitude !== undefined && longitude !== null && longitude !== '') {
            const lngVal = parseFloat(longitude);
            if (!isNaN(lngVal) && lngVal >= -180 && lngVal <= 180) {
                updateFields.push("longitude = ?");
                updateValues.push(lngVal);
            }
        }
        if (updateFields.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Güncellenecek alan bulunamadı."
            });
        }
        updateValues.push(addressId);
        await db.execute(
            `UPDATE addresses SET ${updateFields.join(', ')} WHERE id = ?`,
            updateValues
        );
        res.json({
            success: true,
            message: "Adres başarıyla güncellendi."
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

router.delete("/addresses/:id", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const addressId = parseInt(req.params.id);
        const addressCheck = await db.query(
            "SELECT id FROM addresses WHERE id = ? AND user_id = ?",
            [addressId, userId]
        );
        if (addressCheck.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Adres bulunamadı veya size ait değil."
            });
        }
        await db.execute(
            "DELETE FROM addresses WHERE id = ? AND user_id = ?",
            [addressId, userId]
        );
        res.json({
            success: true,
            message: "Adres başarıyla silindi."
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

module.exports = router;
