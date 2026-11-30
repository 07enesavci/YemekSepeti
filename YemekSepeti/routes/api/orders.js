/**
 * Sipariş API'si — /api/orders
 *
 * Alt router'lar routes/api/orders/ altında. Montaj sırası önemli: '/seller/...' ve '/:id/partial-refund'
 * gibi özel yollar, alıcı router'ındaki genel '/:id' yolundan ÖNCE eşleşmeli.
 * Erişim kontrolü her route'ta (requireRole / requireAuth).
 */
const express = require("express");
const router = express.Router();

router.use(require("./orders/seller"));
router.use(require("./orders/refunds"));
router.use(require("./orders/buyer"));

module.exports = router;
