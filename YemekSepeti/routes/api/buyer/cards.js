/**
 * Alıcı — kayıtlı kartlar
 */
const express = require("express");
const { requireRole } = require("../../../middleware/auth");
const { asyncRoute } = require("../../../lib/httpError");
const cards = require("../../../lib/cardService");
const router = express.Router();

const idOf = (req) => parseInt(req.params.id, 10) || 0;

router.get("/payment-cards", requireRole('buyer'), asyncRoute(async (req, res) => {
    res.json({ success: true, data: await cards.listCards(req.session.user.id) });
}));

router.post("/payment-cards", requireRole('buyer'), asyncRoute(async (req, res) => {
    const cardId = await cards.addCard(req.session.user.id, req.body || {});
    res.json({ success: true, message: "Ödeme kartı başarıyla kaydedildi.", cardId });
}));

router.put("/payment-cards/:id", requireRole('buyer'), asyncRoute(async (req, res) => {
    await cards.updateCard(req.session.user.id, idOf(req), req.body || {});
    res.json({ success: true, message: "Kart güncellendi." });
}));

router.delete("/payment-cards/:id", requireRole('buyer'), asyncRoute(async (req, res) => {
    await cards.removeCard(req.session.user.id, idOf(req));
    res.json({ success: true, message: "Kart silindi." });
}));

module.exports = router;
