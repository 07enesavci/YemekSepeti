/**
 * Admin — kupon yönetimi (erişim kontrolü üst router'da)
 * Kupon CRUD finansal etkilidir — support rolü yalnızca listeler.
 */
const express = require("express");
const { requireRole } = require("../../../middleware/auth");
const { createCouponValidation, idParam, handleValidationErrors } = require("../../../middleware/validate");
const { asyncRoute } = require("../../../lib/httpError");
const coupons = require("../../../lib/couponService");
const { ADMIN_ROLES } = require("./roles");
const router = express.Router();

const idOf = (req) => parseInt(req.params.id, 10) || 0;
const notifyPanels = () => { if (global.io) global.io.to('admin').emit('admin_coupons_updated', {}); };

router.get("/coupons", asyncRoute(async (req, res) => {
    res.json(await coupons.adminCoupons(req.query));
}, "Veritabanı hatası."));

router.post("/coupons", requireRole(ADMIN_ROLES), createCouponValidation, handleValidationErrors, asyncRoute(async (req, res) => {
    await coupons.createAdminCoupon(req.session.user.id, req.body || {});
    notifyPanels();
    res.json({ success: true, message: "Kupon başarıyla oluşturuldu." });
}, "Kupon oluşturulamadı."));

router.put("/coupons/:id", requireRole(ADMIN_ROLES), idParam, handleValidationErrors, asyncRoute(async (req, res) => {
    await coupons.updateAdminCoupon(idOf(req), req.body || {});
    notifyPanels();
    res.json({ success: true, message: "Kupon güncellendi." });
}, "Kupon güncellenemedi."));

router.delete("/coupons/:id", requireRole(ADMIN_ROLES), idParam, handleValidationErrors, asyncRoute(async (req, res) => {
    await coupons.deleteAdminCoupon(idOf(req));
    notifyPanels();
    res.json({ success: true, message: "Kupon silindi." });
}, "İşlem başarısız."));

module.exports = router;
