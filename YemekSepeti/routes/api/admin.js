/**
 * Admin paneli API — /api/admin
 *
 * Erişim: yalnızca admin / super_admin / support (admin domaininde). Konu bazlı alt router'lar routes/api/admin/ altında.
 * Yetki matrisi: routes/api/admin/roles.js
 */
const express = require("express");
const { requireAuth, requireRole } = require("../../middleware/auth");
const { STAFF_ROLES } = require("./admin/roles");

const router = express.Router();

router.use(requireAuth);
router.use(requireRole(STAFF_ROLES));

router.use(require("./admin/users"));
router.use(require("./admin/sellers"));
router.use(require("./admin/couriers"));
router.use(require("./admin/coupons"));
router.use(require("./admin/orders"));
router.use(require("./admin/feedback"));
router.use(require("./admin/reports"));
router.use(require("./admin/menu"));
router.use(require("./admin/reviews"));
router.use(require("./admin/settings"));
router.use(require("./admin/withdrawals"));

module.exports = router;
