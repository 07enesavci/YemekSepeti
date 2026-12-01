/**
 * Alıcı — kayıtlı kartlar
 */
const express = require("express");
const db=require("../../../config/database");
const { requireRole }=require("../../../middleware/auth");
const { User } = require("../../../models");
const iyzicoCards = require("../../../lib/iyzicoCards");
const router = express.Router();

router.get("/payment-cards", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        try {
            const query = `
                SELECT
                    id,
                    card_name,
                    card_number,
                    iyzico_card_token,
                    card_expiry_month,
                    card_expiry_year,
                    is_default,
                    created_at
                FROM payment_cards
                WHERE user_id = ?
                ORDER BY is_default DESC, created_at DESC
            `;

            const cards = await db.query(query, [userId]);

            const formattedCards = cards.map(card => {
                // Tam kart numarası okunmaz/çözülmez — yalnızca son 4 hane (card_number kolonu) kullanılır
                const lastFour = card.card_number ? String(card.card_number).slice(-4) : "****";
                const maskedNumber = "**** **** **** " + lastFour;
                return {
                    id: card.id,
                    cardName: card.card_name || "Kart",
                    cardNumber: maskedNumber,
                    cardLastFour: lastFour,
                    expiryMonth: card.card_expiry_month,
                    expiryYear: card.card_expiry_year,
                    isDefault: card.is_default === 1 || card.is_default === true,
                    // Token'lı (iyzico kasasında) kartlarda ödeme için CVC gerekmez
                    isTokenized: !!card.iyzico_card_token
                };
            });
            res.json({
                success: true,
                data: formattedCards
            });
        } catch (tableError) {
            if (tableError.message.includes("doesn't exist") || tableError.message.includes("Unknown column")) {
                res.json({
                    success: true,
                    data: []
                });
            } else {
                throw tableError;
            }
        }
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

router.post("/payment-cards", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const { cardName, cardNumber, expiryMonth, expiryYear, cvc, isDefault } = req.body;
        if (!cardName || !cardNumber || !expiryMonth || !expiryYear) {
            return res.status(400).json({
                success: false,
                message: "Tüm kart bilgileri gereklidir."
            });
        }
        const cleanCardNumber = String(cardNumber).replace(/\s/g, '');
        if (!/^\d{13,19}$/.test(cleanCardNumber)) {
            return res.status(400).json({
                success: false,
                message: "Geçersiz kart numarası."
            });
        }
        const em = parseInt(expiryMonth, 10);
        const ey = parseInt(expiryYear, 10);
        if (!(em >= 1 && em <= 12) || !(ey >= 0 && ey <= 2100)) {
            return res.status(400).json({ success: false, message: "Geçersiz son kullanma tarihi." });
        }
        if (!iyzicoCards.isConfigured()) {
            return res.status(503).json({ success: false, message: "Kart kaydetme şu an kullanılamıyor (ödeme sistemi yapılandırması eksik)." });
        }

        // GÜVENLİK (PCI-DSS): Kart numarası bizim DB'mizde saklanmaz (şifreli de olsa).
        // Kart iyzico kasasına kaydedilir; biz yalnızca token + son 4 hane tutarız. CVC hiçbir zaman saklanmaz.
        const buyerUser = await User.findByPk(userId, { attributes: ['email'] });
        const [keyRows] = await db.pool.query(
            "SELECT iyzico_card_user_key FROM payment_cards WHERE user_id = ? AND iyzico_card_user_key IS NOT NULL LIMIT 1",
            [userId]
        );
        let stored;
        try {
            stored = await iyzicoCards.storeCard({
                userId,
                email: buyerUser ? buyerUser.email : null,
                cardUserKey: keyRows && keyRows[0] ? keyRows[0].iyzico_card_user_key : null,
                card: {
                    cardAlias: String(cardName).trim(),
                    cardHolderName: String(cardName).trim(),
                    cardNumber: cleanCardNumber,
                    expireMonth: em,
                    expireYear: ey
                }
            });
        } catch (iyzErr) {
            return res.status(400).json({ success: false, message: iyzErr.message || "Kart kaydedilemedi. Bilgileri kontrol edin." });
        }

        if (isDefault) {
            await db.execute("UPDATE payment_cards SET is_default = 0 WHERE user_id = ?", [userId]);
        }
        const result = await db.execute(
            `INSERT INTO payment_cards (user_id, card_name, card_number, iyzico_card_user_key, iyzico_card_token, card_expiry_month, card_expiry_year, is_default)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [userId, String(cardName).trim(), stored.lastFourDigits, stored.cardUserKey, stored.cardToken, em, ey, isDefault ? 1 : 0]
        );
        res.json({
            success: true,
            message: "Ödeme kartı başarıyla kaydedildi.",
            cardId: result.insertId
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

router.put("/payment-cards/:id", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const cardId = parseInt(req.params.id, 10);
        if (!cardId || Number.isNaN(cardId)) {
            return res.status(400).json({ success: false, message: "Geçersiz kart ID." });
        }
        const { cardName, expiryMonth, expiryYear, isDefault } = req.body;
        if (!cardName || !expiryMonth || !expiryYear) {
            return res.status(400).json({
                success: false,
                message: "Kart adı ve son kullanma tarihi gereklidir."
            });
        }
        const em = parseInt(expiryMonth, 10);
        const ey = parseInt(expiryYear, 10);
        if (em < 1 || em > 12 || ey < 2000 || ey > 2100) {
            return res.status(400).json({ success: false, message: "Geçersiz son kullanma tarihi." });
        }
        const def = isDefault ? 1 : 0;
        if (def) {
            await db.execute(
                "UPDATE payment_cards SET is_default = 0 WHERE user_id = ?",
                [userId]
            );
        }
        const upd = await db.execute(
            `UPDATE payment_cards SET card_name = ?, card_expiry_month = ?, card_expiry_year = ?, is_default = ?
             WHERE id = ? AND user_id = ?`,
            [cardName.trim(), em, ey, def, cardId, userId]
        );
        if (!upd || upd.affectedRows === 0) {
            return res.status(404).json({
                success: false,
                message: "Kart bulunamadı veya size ait değil."
            });
        }
        res.json({ success: true, message: "Kart güncellendi." });
    } catch (error) {
        if (error.message && (error.message.includes("doesn't exist") || error.message.includes("Unknown column"))) {
            return res.status(404).json({ success: false, message: "Kart kaydı bulunamadı." });
        }
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

router.delete("/payment-cards/:id", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const cardId = parseInt(req.params.id, 10);
        if (!cardId || Number.isNaN(cardId)) {
            return res.status(400).json({ success: false, message: "Geçersiz kart ID." });
        }
        const [cardRows] = await db.pool.query(
            "SELECT iyzico_card_user_key, iyzico_card_token FROM payment_cards WHERE id = ? AND user_id = ? LIMIT 1",
            [cardId, userId]
        );
        const del = await db.execute(
            "DELETE FROM payment_cards WHERE id = ? AND user_id = ?",
            [cardId, userId]
        );
        if (del && del.affectedRows > 0 && cardRows && cardRows[0] && cardRows[0].iyzico_card_token) {
            iyzicoCards.deleteCard({
                cardUserKey: cardRows[0].iyzico_card_user_key,
                cardToken: cardRows[0].iyzico_card_token
            }).catch((e) => console.error('[payment-cards] iyzico kart silme hatası:', e.message));
        }
        if (!del || del.affectedRows === 0) {
            return res.status(404).json({
                success: false,
                message: "Kart bulunamadı veya size ait değil."
            });
        }
        res.json({ success: true, message: "Kart silindi." });
    } catch (error) {
        if (error.message && (error.message.includes("doesn't exist") || error.message.includes("Unknown column"))) {
            return res.status(404).json({ success: false, message: "Kart kaydı bulunamadı." });
        }
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Lütfen daha sonra tekrar deneyin."
        });
    }
});

module.exports = router;
