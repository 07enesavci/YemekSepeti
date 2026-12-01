/**
 * Satıcı — kuponlar
 */
const express = require("express");
const db = require("../../../config/database");
const { Coupon, CouponUsage } = require("../../../models");
const { parseSellerIds } = require("../../../lib/couponHelpers");
const router = express.Router();

router.get("/coupons", async (req, res) => {
    try {
        const userId = req.session.user.id;
        const sellerQuery = await db.query(
            "SELECT id FROM sellers WHERE user_id = ?",
            [userId]
        );

        if (sellerQuery.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Satıcı kaydı bulunamadı."
            });
        }

        const sellerId = sellerQuery[0].id;
        const sql = `
            SELECT 
                id,
                code,
                description,
                discount_type,
                discount_value,
                min_order_amount,
                max_discount_amount,
                applicable_seller_ids,
                usage_limit,
                used_count,
                valid_from,
                valid_until,
                is_active,
                created_by,
                created_at
            FROM coupons
            WHERE (applicable_seller_ids IS NULL OR JSON_CONTAINS(applicable_seller_ids, ?))
            ORDER BY is_active DESC, created_at DESC
        `;

        const coupons = await db.query(sql, [JSON.stringify([sellerId])]);

        const formattedCoupons = coupons.map(c => {
            const applicableSellers = parseSellerIds(c.applicable_seller_ids);

            return {
                id: c.id,
                code: c.code,
                description: c.description || '',
                discountType: c.discount_type,
                discountValue: parseFloat(c.discount_value) || 0,
                minOrderAmount: parseFloat(c.min_order_amount) || 0,
                maxDiscountAmount: c.max_discount_amount ? parseFloat(c.max_discount_amount) : null,
                applicableSellerIds: applicableSellers,
                usageLimit: c.usage_limit,
                usedCount: c.used_count,
                validFrom: c.valid_from,
                validUntil: c.valid_until,
                isActive: c.is_active,
                createdAt: c.created_at,
                canEdit: c.created_by === userId
            };
        });

        res.json({ success: true, coupons: formattedCoupons });
    } catch (error) {
        res.status(500).json({ success: false, message: "Kuponlar yüklenemedi." });
    }
});

router.post("/coupons", async (req, res) => {
    try {
        const userId = req.session.user.id;
        const { code, description, discountType, discountValue, minOrderAmount, maxDiscountAmount, validDays } = req.body;

        if (!code || !discountValue) {
            return res.status(400).json({ success: false, message: "Kupon kodu ve indirim değeri gereklidir." });
        }
        const discountNum = parseFloat(discountValue);
        if (isNaN(discountNum) || discountNum <= 0) {
            return res.status(400).json({ success: false, message: "İndirim değeri 0'dan büyük olmalıdır." });
        }
        if (discountType === 'percentage' && discountNum > 100) {
            return res.status(400).json({ success: false, message: "Yüzde indirim 100'ü aşamaz." });
        }
        if (maxDiscountAmount !== undefined && maxDiscountAmount !== null && maxDiscountAmount !== '') {
            const maxDiscountNum = parseFloat(maxDiscountAmount);
            if (isNaN(maxDiscountNum) || maxDiscountNum < 0) {
                return res.status(400).json({ success: false, message: "Maksimum indirim tutarı negatif olamaz." });
            }
        }

        const sellerQuery = await db.query(
            "SELECT id FROM sellers WHERE user_id = ?",
            [userId]
        );

        if (sellerQuery.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Satıcı kaydı bulunamadı."
            });
        }

        const sellerId = sellerQuery[0].id;
        const applicableSellerIds = JSON.stringify([sellerId]);
        // SQL injection önlemi: validDays parseInt ile sayıya dönüştürülüyor, sonra parametre olarak geçiliyor
        const safeValidDays = Math.max(1, Math.min(3650, parseInt(validDays) || 30));
        const sql = `
            INSERT INTO coupons
            (code, description, discount_type, discount_value, min_order_amount, max_discount_amount,
             applicable_seller_ids, valid_from, valid_until, created_by, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, NOW(), DATE_ADD(NOW(), INTERVAL ? DAY), ?, NOW(), NOW())
        `;

        await db.execute(sql, [
            code,
            description || null,
            discountType || 'fixed',
            discountValue,
            minOrderAmount || 0,
            maxDiscountAmount || null,
            applicableSellerIds,
            safeValidDays,
            userId
        ]);

        res.json({
            success: true,
            message: "Kupon başarıyla oluşturuldu."
        });
    } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({
                success: false,
                message: "Bu kupon kodu zaten kullanılıyor."
            });
        }
        res.status(500).json({
            success: false,
            message: "Kupon oluşturulamadı."
        });
    }
});

router.delete("/coupons/:id", async (req, res) => {
    try {
        const couponId = parseInt(req.params.id);
        const userId = req.session.user.id;

        const coupon = await Coupon.findOne({
            where: { id: couponId, created_by: userId }
        });

        if (!coupon) {
            return res.status(404).json({
                success: false,
                message: "Kupon bulunamadı veya bu kuponu silme yetkiniz yok."
            });
        }

        // Kullanılmış kuponlar silinemez — pasifleştir
        const usageCount = await CouponUsage.count({ where: { coupon_id: couponId } });
        if (usageCount > 0) {
            await coupon.update({ is_active: false });
            return res.json({
                success: true,
                message: `Bu kupon ${usageCount} kez kullanıldığı için muhasebe kaydı korunarak pasifleştirildi.`
            });
        }

        await coupon.destroy();

        res.json({
            success: true,
            message: "Kupon başarıyla silindi."
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Kupon silinirken bir hata oluştu."
        });
    }
});

router.put("/coupons/:id", async (req, res) => {
    try {
        const couponId = parseInt(req.params.id);
        const userId = req.session.user.id;
        const { code, description, discountType, discountValue, minOrderAmount, maxDiscountAmount, validDays, isActive } = req.body;

        if (!code || !discountValue) {
            return res.status(400).json({ success: false, message: "Kupon kodu ve indirim değeri gereklidir." });
        }
        const discountNumUpd = parseFloat(discountValue);
        if (isNaN(discountNumUpd) || discountNumUpd <= 0) {
            return res.status(400).json({ success: false, message: "İndirim değeri 0'dan büyük olmalıdır." });
        }
        if (discountType === 'percentage' && discountNumUpd > 100) {
            return res.status(400).json({ success: false, message: "Yüzde indirim 100'ü aşamaz." });
        }
        if (maxDiscountAmount !== undefined && maxDiscountAmount !== null && maxDiscountAmount !== '') {
            const maxDiscountNumUpd = parseFloat(maxDiscountAmount);
            if (isNaN(maxDiscountNumUpd) || maxDiscountNumUpd < 0) {
                return res.status(400).json({ success: false, message: "Maksimum indirim tutarı negatif olamaz." });
            }
        }

        const checkCouponQuery = await db.query(
            "SELECT id, valid_from FROM coupons WHERE id = ? AND created_by = ?",
            [couponId, userId]
        );

        if (checkCouponQuery.length === 0) {
            return res.status(404).json({ success: false, message: "Kupon bulunamadı veya bu kuponu düzenleme yetkiniz yok." });
        }

        // SQL injection önlemi: validDays parametre olarak geçiliyor
        const safeValidDays2 = validDays ? Math.max(1, Math.min(3650, parseInt(validDays) || 30)) : null;
        const sql = safeValidDays2
            ? `UPDATE coupons SET code=?, description=?, discount_type=?, discount_value=?, min_order_amount=?, max_discount_amount=?, is_active=?, valid_until=DATE_ADD(valid_from, INTERVAL ? DAY), updated_at=NOW() WHERE id=? AND created_by=?`
            : `UPDATE coupons SET code=?, description=?, discount_type=?, discount_value=?, min_order_amount=?, max_discount_amount=?, is_active=?, updated_at=NOW() WHERE id=? AND created_by=?`;

        const execParams = [
            code,
            description || null,
            discountType || 'fixed',
            discountValue,
            minOrderAmount || 0,
            maxDiscountAmount || null,
            isActive !== undefined ? (isActive ? 1 : 0) : 1
        ];
        if (safeValidDays2) execParams.push(safeValidDays2);
        execParams.push(couponId, userId);
        await db.execute(sql, execParams);

        res.json({ success: true, message: "Kupon başarıyla güncellendi." });
    } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({ success: false, message: "Bu kupon kodu zaten kullanılıyor." });
        }
        res.status(500).json({ success: false, message: "Kupon güncellenemedi." });
    }
});

module.exports = router;
