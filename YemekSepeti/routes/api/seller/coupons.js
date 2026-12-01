/**
 * Satıcı — kuponlar
 */
const express = require("express");
const { asyncRoute } = require("../../../lib/httpError");
const { requireSeller } = require("../../../lib/menuService");
const coupons = require("../../../lib/couponService");
const router = express.Router();

const idOf = (req) => parseInt(req.params.id, 10) || 0;

router.get("/coupons", asyncRoute(async (req, res) => {
    const userId = req.session.user.id;
    const seller = await requireSeller(userId);
    res.json({ success: true, coupons: await coupons.sellerCoupons(seller.id, userId) });
}, "Kuponlar yüklenemedi."));

router.post("/coupons", asyncRoute(async (req, res) => {
    const userId = req.session.user.id;
    const seller = await requireSeller(userId);
    await coupons.createSellerCoupon(seller.id, userId, req.body || {});
    res.json({ success: true, message: "Kupon başarıyla oluşturuldu." });
}, "Kupon oluşturulamadı."));

router.delete("/coupons/:id", asyncRoute(async (req, res) => {
    const used = await coupons.deleteSellerCoupon(idOf(req), req.session.user.id);
    res.json({
        success: true,
        message: used > 0
            ? `Bu kupon ${used} kez kullanıldığı için muhasebe kaydı korunarak pasifleştirildi.`
            : "Kupon başarıyla silindi."
    });
}, "Kupon silinirken bir hata oluştu."));

router.put("/coupons/:id", asyncRoute(async (req, res) => {
    await coupons.updateSellerCoupon(idOf(req), req.session.user.id, req.body || {});
    res.json({ success: true, message: "Kupon başarıyla güncellendi." });
}, "Kupon güncellenemedi."));

module.exports = router;
