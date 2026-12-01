/**
 * Satıcı API — alt router'lar routes/api/seller/ altında.
 */
const express = require("express");
const { requireRole, requireSellerApproved } = require("../../middleware/auth");
const router = express.Router();

router.use(requireRole('seller'), requireSellerApproved);

router.use(require("./seller/menu"));
router.use(require("./seller/shop"));
router.use(require("./seller/stats"));
router.use(require("./seller/coupons"));
router.use(require("./seller/ownCouriers"));

module.exports = router;
