/**
 * Admin — yorum silme talepleri
 * (admin.js dosyasından bölündü — erişim kontrolü üst router'da)
 */
const express = require("express");
const { positiveId } = require('../../../lib/numbers');
const { Review } = require("../../../models");
const { recalculateSellerRatings } = require("../../../lib/sellerRatingHelper");
const { sequelize } = require("../../../models");
const router = express.Router();

// --- ADMİN MENÜ KONTROL BİTİŞ ---

// --- YORUM SİLME İSTEKLERİ ---
router.get("/review-deletion-requests", async (req, res) => {
    try {
        const [rows] = await sequelize.query(`
            SELECT r.id, r.rating, r.comment, r.created_at, r.seller_id,
                   u.fullname AS user_name, s.shop_name AS seller_name
            FROM reviews r
            LEFT JOIN users u ON r.user_id = u.id
            LEFT JOIN sellers s ON r.seller_id = s.id
            WHERE r.deletion_requested = 1 AND r.is_visible = 1
            ORDER BY r.created_at DESC
        `);
        res.json({ success: true, requests: rows });
    } catch (err) {
        console.error("Admin review deletion requests error:", err);
        res.status(500).json({ success: false, message: "Veriler alınamadı." });
    }
});


router.post("/reviews/:id/approve-deletion", async (req, res) => {
    try {
        const reviewId = positiveId(req.params.id);
        if (!reviewId) return res.status(400).json({ success: false, message: 'Geçersiz kimlik.' });
        const review = await Review.findOne({ where: { id: reviewId, deletion_requested: 1, is_visible: true } });
        if (!review) return res.status(404).json({ success: false, message: "Yorum bulunamadı veya istek aktif değil." });
        await review.update({ is_visible: false, deletion_requested: 0 });
        await recalculateSellerRatings([review.seller_id]);
        res.json({ success: true, message: "Yorum silindi." });
    } catch (err) {
        console.error("Admin approve deletion error:", err);
        res.status(500).json({ success: false, message: "İşlem başarısız." });
    }
});


router.post("/reviews/:id/reject-deletion", async (req, res) => {
    try {
        const reviewId = positiveId(req.params.id);
        if (!reviewId) return res.status(400).json({ success: false, message: 'Geçersiz kimlik.' });
        const review = await Review.findOne({ where: { id: reviewId, deletion_requested: 1, is_visible: true } });
        if (!review) return res.status(404).json({ success: false, message: "Yorum bulunamadı veya istek aktif değil." });
        await review.update({ deletion_requested: 0, deletion_rejected: 1 });
        res.json({ success: true, message: "Silme isteği reddedildi." });
    } catch (err) {
        console.error("Admin reject deletion error:", err);
        res.status(500).json({ success: false, message: "İşlem başarısız." });
    }
});

module.exports = router;
