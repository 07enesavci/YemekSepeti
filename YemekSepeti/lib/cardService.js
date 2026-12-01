/**
 * Alıcının kayıtlı kartları (iyzico kart kasası).
 */
const { Op } = require('sequelize');
const { HttpError } = require('./httpError');
const { sequelize, User, PaymentCard } = require('../models');
const iyzicoCards = require('./iyzicoCards');

async function listCards(userId) {
    const cards = await PaymentCard.findAll({
        where: { user_id: userId },
        // Şifreli eski kart numarası hiçbir zaman listeye okunmaz
        attributes: { exclude: ['card_number_encrypted', 'iyzico_card_user_key'] },
        order: [['is_default', 'DESC'], ['created_at', 'DESC'], ['id', 'DESC']]
    });
    return cards.map((card) => {
        const lastFour = card.card_number ? String(card.card_number).slice(-4) : '****';
        return {
            id: card.id,
            cardName: card.card_name || 'Kart',
            cardNumber: '**** **** **** ' + lastFour,
            cardLastFour: lastFour,
            expiryMonth: card.card_expiry_month,
            expiryYear: card.card_expiry_year,
            isDefault: !!card.is_default,
            // Token'lı (iyzico kasasında) kartlarda ödeme için CVC gerekmez
            isTokenized: !!card.iyzico_card_token
        };
    });
}

const clearDefault = (userId, transaction) => PaymentCard.update({ is_default: false }, { where: { user_id: userId }, transaction });

async function addCard(userId, { cardName, cardNumber, expiryMonth, expiryYear, isDefault }) {
    if (!cardName || !cardNumber || !expiryMonth || !expiryYear) throw new HttpError(400, 'Tüm kart bilgileri gereklidir.');
    const number = String(cardNumber).replace(/\s/g, '');
    if (!/^\d{13,19}$/.test(number)) throw new HttpError(400, 'Geçersiz kart numarası.');
    const month = parseInt(expiryMonth, 10);
    const year = parseInt(expiryYear, 10);
    if (!(month >= 1 && month <= 12) || !(year >= 0 && year <= 2100)) throw new HttpError(400, 'Geçersiz son kullanma tarihi.');
    if (!iyzicoCards.isConfigured()) throw new HttpError(503, 'Kart kaydetme şu an kullanılamıyor (ödeme sistemi yapılandırması eksik).');

    // GÜVENLİK (PCI-DSS): kart numarası DB'ye yazılmaz (şifreli de olsa); iyzico kasasına kaydedilir. CVC hiç saklanmaz.
    const name = String(cardName).trim();
    const user = await User.findByPk(userId, { attributes: ['email'] });
    const existing = await PaymentCard.findOne({ where: { user_id: userId, iyzico_card_user_key: { [Op.ne]: null } }, attributes: ['iyzico_card_user_key'] });
    let stored;
    try {
        stored = await iyzicoCards.storeCard({
            userId,
            email: user ? user.email : null,
            cardUserKey: existing ? existing.iyzico_card_user_key : null,
            card: { cardAlias: name, cardHolderName: name, cardNumber: number, expireMonth: month, expireYear: year }
        });
    } catch (err) {
        throw new HttpError(400, err.message || 'Kart kaydedilemedi. Bilgileri kontrol edin.');
    }
    return sequelize.transaction(async (transaction) => {
        if (isDefault) await clearDefault(userId, transaction);
        const row = await PaymentCard.create({
            user_id: userId,
            card_name: name,
            card_number: stored.lastFourDigits,
            iyzico_card_user_key: stored.cardUserKey,
            iyzico_card_token: stored.cardToken,
            card_expiry_month: month,
            card_expiry_year: year,
            is_default: !!isDefault
        }, { transaction });
        return row.id;
    });
}

async function updateCard(userId, cardId, { cardName, expiryMonth, expiryYear, isDefault }) {
    if (!cardId) throw new HttpError(400, 'Geçersiz kart ID.');
    if (typeof cardName !== 'string' || !cardName.trim() || !expiryMonth || !expiryYear) throw new HttpError(400, 'Kart adı ve son kullanma tarihi gereklidir.');
    const month = parseInt(expiryMonth, 10);
    const year = parseInt(expiryYear, 10);
    if (!(month >= 1 && month <= 12) || !(year >= 2000 && year <= 2100)) throw new HttpError(400, 'Geçersiz son kullanma tarihi.');
    await sequelize.transaction(async (transaction) => {
        const card = await PaymentCard.findOne({ where: { id: cardId, user_id: userId }, transaction });
        if (!card) throw new HttpError(404, 'Kart bulunamadı veya size ait değil.');
        if (isDefault) await clearDefault(userId, transaction);
        // clearDefault satırı DB'de değiştirdi; instance eski değeri bildiği için koşulsuz UPDATE kullanılır
        await PaymentCard.update(
            { card_name: cardName.trim(), card_expiry_month: month, card_expiry_year: year, is_default: !!isDefault, updated_at: new Date() },
            { where: { id: card.id }, transaction }
        );
    });
}

async function removeCard(userId, cardId) {
    if (!cardId) throw new HttpError(400, 'Geçersiz kart ID.');
    const card = await PaymentCard.findOne({ where: { id: cardId, user_id: userId } });
    if (!card) throw new HttpError(404, 'Kart bulunamadı veya size ait değil.');
    await card.destroy();
    if (card.iyzico_card_token) {
        iyzicoCards.deleteCard({ cardUserKey: card.iyzico_card_user_key, cardToken: card.iyzico_card_token })
            .catch((e) => console.error('[payment-cards] iyzico kart silme hatası:', e.message));
    }
}

module.exports = { listCards, addCard, updateCard, removeCard };
