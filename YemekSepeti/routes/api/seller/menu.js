/**
 * Satıcı — menü ve toplu fiyat
 */
const express = require("express");
const { asyncRoute } = require("../../../lib/httpError");
const menu = require("../../../lib/menuService");
const router = express.Router();

const idOf = (req) => parseInt(req.params.id, 10) || 0;

router.get("/menu", asyncRoute(async (req, res) => {
    res.json({ success: true, menu: await menu.listMenu(req.session.user.id) });
}, "Sunucu hatası."));

router.post("/menu", asyncRoute(async (req, res) => {
    const meal = await menu.addMeal(req.session.user.id, req.body || {});
    res.status(201).json({ success: true, message: "Yemek başarıyla eklendi.", meal });
}, "Sunucu hatası."));

router.put("/menu/:id", asyncRoute(async (req, res) => {
    await menu.updateMeal(req.session.user.id, idOf(req), req.body || {});
    res.json({ success: true, message: "Yemek başarıyla güncellendi." });
}, "Sunucu hatası."));

router.delete("/menu/:id", asyncRoute(async (req, res) => {
    await menu.deleteMeal(req.session.user.id, idOf(req));
    res.json({ success: true, message: "Yemek başarıyla silindi." });
}, "Sunucu hatası."));

// Tüm menüye yüzde artış/indirim
router.post("/menu/bulk-price", asyncRoute(async (req, res) => {
    const result = await menu.bulkPrice(req.session.user.id, (req.body || {}).percent);
    res.json({ success: true, message: "Fiyatlar güncellendi.", ...result });
}, "Toplu fiyat güncellenemedi."));

module.exports = router;
