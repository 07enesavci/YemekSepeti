/**
 * Kimlik doğrulama API — alt router'lar routes/api/auth/ altında.
 */
const express = require("express");
const router = express.Router();

router.use(require("./auth/session"));
router.use(require("./auth/google"));
router.use(require("./auth/register"));
router.use(require("./auth/documents"));
router.use(require("./auth/password"));
router.use(require("./auth/account"));

module.exports = router;
