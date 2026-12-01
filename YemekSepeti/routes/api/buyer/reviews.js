/**
 * Alıcı — yorumlar
 */
const express = require("express");
const db=require("../../../config/database");
const { requireRole }=require("../../../middleware/auth");
const { Order, Review, Seller } = require("../../../models");
const { recalculateSellerRatings } = require("../../../lib/sellerRatingHelper");
const router = express.Router();

router.get("/orders/:orderId/review", requireRole('buyer'), async (req, res) => {
    try {
        const orderId = parseInt(req.params.orderId);
        const userId = req.session.user.id;
        const order = await db.query(
            "SELECT id, user_id, seller_id, status FROM orders WHERE id = ? AND user_id = ?",
            [orderId, userId]
        );
        if (order.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Sipariş bulunamadı."
            });
        }
        if (order[0].status !== 'delivered') {
            return res.status(400).json({
                success: false,
                message: "Sadece teslim edilmiş siparişler için yorum yapılabilir.",
                canReview: false
            });
        }
        const review = await db.query(
            "SELECT id, rating, comment, created_at FROM reviews WHERE order_id = ?",
            [orderId]
        );
        let reviewObj = null;
        if (review.length > 0) {
            reviewObj = {
                id: review[0].id,
                rating: review[0].rating,
                comment: review[0].comment,
                createdAt: review[0].created_at
            };
        }
        res.json({
            success: true,
            canReview: review.length === 0,
            review: reviewObj,
            order: {
                id: order[0].id,
                sellerId: order[0].seller_id
            }
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası."
        });
    }
});

router.post("/orders/:orderId/review", requireRole('buyer'), async (req, res) => {
    try {
        const orderId = parseInt(req.params.orderId);
        const userId = req.session.user.id;
        const { rating, comment } = req.body;

        if (comment != null && typeof comment !== 'string') {
            return res.status(400).json({ success: false, message: "Geçersiz yorum." });
        }
        const parsedRating = parseInt(rating, 10);
        if (!parsedRating || parsedRating < 1 || parsedRating > 5) {
            return res.status(400).json({
                success: false,
                message: "Yıldız değeri 1-5 arası olmalıdır."
            });
        }

        const order = await Order.findOne({
            where: { id: orderId, user_id: userId, status: 'delivered' }
        });
        if (!order) {
            return res.status(404).json({
                success: false,
                message: "Sipariş bulunamadı veya henüz teslim edilmedi."
            });
        }

        const existingReview = await Review.findOne({ where: { order_id: orderId } });
        if (existingReview) {
            return res.status(400).json({
                success: false,
                message: "Bu sipariş için zaten yorum yapılmış."
            });
        }

        const review = await Review.create({
            order_id: orderId,
            user_id: userId,
            seller_id: order.seller_id,
            rating: parsedRating,
            comment: (comment || '').trim() || null,
            is_visible: true
        });

        const seller = await Seller.findByPk(order.seller_id);
        if (seller) {
            // Puanlama hesaplaması artık tek bir merkezi yerden yapılıyor (routes/api/reviews.js ile aynı
            // mantık) — burada elle SQL ortalama hesaplamak, ikisinin zamanla birbirinden sapması riskini
            // taşıyordu (örn. lib/sellerRatingHelper.js pasif kullanıcıların yorumlarını hariç tutuyor, bu
            // eski kod tutmuyordu).
            await recalculateSellerRatings([seller.id]);
        }

        res.json({
            success: true,
            message: "Yorum başarıyla eklendi.",
            review: { id: review.id, rating: review.rating, comment: review.comment }
        });
    } catch (error) {
        if (error.name === 'SequelizeUniqueConstraintError') {
            return res.status(400).json({ success: false, message: "Bu sipariş için zaten yorum yapılmış." });
        }
        console.error('Buyer review create error:', error);
        res.status(500).json({
            success: false,
            message: "Yorum eklenemedi."
        });
    }
});

router.get("/reviews/delivered-orders", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const sql = `
            SELECT 
                o.id,
                o.order_number,
                o.total_amount,
                o.delivered_at,
                s.shop_name as sellerName,
                s.id as sellerId,
                CASE WHEN r.id IS NOT NULL THEN 1 ELSE 0 END as hasReview
            FROM orders o
            INNER JOIN sellers s ON o.seller_id = s.id
            LEFT JOIN reviews r ON o.id = r.order_id
            WHERE o.user_id = ?
            AND o.status = 'delivered'
            ORDER BY o.delivered_at DESC
            LIMIT 20
        `;
        const orders = await db.query(sql, [userId]);
        res.json({
            success: true,
            orders: orders.map(o => ({
                id: o.id,
                orderNumber: o.order_number,
                totalAmount: parseFloat(o.total_amount),
                deliveredAt: o.delivered_at,
                sellerName: o.sellerName,
                sellerId: o.sellerId,
                hasReview: o.hasReview === 1
            }))
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Siparişler yüklenemedi."
        });
    }
});

module.exports = router;
