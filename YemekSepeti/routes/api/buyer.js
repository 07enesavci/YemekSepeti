/**
 * Alıcı API — alt router'lar routes/api/buyer/ altında.
 */
const express = require("express");
const router = express.Router();

router.use(require("./buyer/profile"));
router.use(require("./buyer/addresses"));
router.use(require("./buyer/wallet"));
router.use(require("./buyer/cards"));
router.use(require("./buyer/reviews"));

module.exports = router;
