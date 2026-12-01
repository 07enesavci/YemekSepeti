/**
 * Alıcı — adresler
 */
const express = require("express");
const { requireRole } = require("../../../middleware/auth");
const { asyncRoute } = require("../../../lib/httpError");
const addresses = require("../../../lib/addressService");
const router = express.Router();

const idOf = (req) => parseInt(req.params.id, 10) || 0;

router.get("/addresses", requireRole('buyer'), asyncRoute(async (req, res) => {
    res.json({ success: true, data: await addresses.listAddresses(req.session.user.id) });
}));

router.post("/addresses", requireRole('buyer'), asyncRoute(async (req, res) => {
    const addressId = await addresses.createAddress(req.session.user.id, req.body || {});
    res.json({ success: true, message: "Yeni adres başarıyla kaydedildi.", addressId });
}));

router.put("/addresses/:id", requireRole('buyer'), asyncRoute(async (req, res) => {
    await addresses.updateAddress(req.session.user.id, idOf(req), req.body || {});
    res.json({ success: true, message: "Adres başarıyla güncellendi." });
}));

router.delete("/addresses/:id", requireRole('buyer'), asyncRoute(async (req, res) => {
    await addresses.deleteAddress(req.session.user.id, idOf(req));
    res.json({ success: true, message: "Adres başarıyla silindi." });
}));

module.exports = router;
