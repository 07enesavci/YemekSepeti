/**
 * Alıcı — yorumlar
 */
const express = require("express");
const { requireRole }=require("../../../middleware/auth");
const { Order, Review, Seller } = require("../../../models");
const { recalculateSellerRatings } = require("../../../lib/sellerRatingHelper");
const { HttpError, asyncRoute } = require("../../../lib/httpError");
const router = express.Router();

router.get("/orders/:orderId/review", requireRole('buyer'), asyncRoute(async (req, res) => {
    const order = await Order.findOne({ where: { id: parseInt(req.params.orderId, 10) || 0, user_id: req.session.user.id }, attributes: ['id', 'seller_id', 'status'] });
    if (!order) throw new HttpError(404, "Sipariş bulunamadı.");
    if (order.status !== 'delivered') {
        return res.status(400).json({ success: false, message: "Sadece teslim edilmiş siparişler için yorum yapılabilir.", canReview: false });
    }
    const review = await Review.findOne({ where: { order_id: order.id }, attributes: ['id', 'rating', 'comment', 'created_at'] });
    res.json({
        success: true,
        canReview: !review,
        review: review ? { id: review.id, rating: review.rating, comment: review.comment, createdAt: review.created_at } : null,
        order: { id: order.id, sellerId: order.seller_id }
    });
}, "Sunucu hatası."));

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

router.get("/reviews/delivered-orders", requireRole('buyer'), asyncRoute(async (req, res) => {
    const orders = await Order.findAll({
        where: { user_id: req.session.user.id, status: 'delivered' },
        include: [
            { model: Seller, as: 'seller', attributes: ['id', 'shop_name'], required: true },
            { model: Review, as: 'review', attributes: ['id'], required: false }
        ],
        order: [['delivered_at', 'DESC'], ['id', 'DESC']],
        limit: 20
    });
    res.json({
        success: true,
        orders: orders.map((o) => ({
            id: o.id,
            orderNumber: o.order_number,
            totalAmount: parseFloat(o.total_amount),
            deliveredAt: o.delivered_at,
            sellerName: o.seller.shop_name,
            sellerId: o.seller.id,
            hasReview: !!o.review
        }))
    });
}, "Siparişler yüklenemedi."));

module.exports = router;
