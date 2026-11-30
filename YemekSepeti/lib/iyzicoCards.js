/**
 * iyzico Kart Saklama (Card Storage) entegrasyonu.
 *
 * PCI-DSS: Kart numarası artık bizim veritabanımızda (şifreli de olsa) SAKLANMAZ. Kart iyzico'nun kasasına
 * kaydedilir; biz yalnızca cardUserKey + cardToken + son 4 hane tutarız. Ödemede token kullanılır,
 * CVC gerekmez ve hiçbir zaman saklanmaz.
 *
 * Eski kayıtlar (card_number_encrypted) geriye dönük uyumluluk için okunmaya devam eder (CVC ile).
 */
const Iyzipay = require('iyzipay');
require('dotenv').config();

let client = null;
function getClient() {
    if (!process.env.IYZICO_API_KEY || !process.env.IYZICO_SECRET_KEY) return null;
    if (!client) {
        client = new Iyzipay({
            apiKey: process.env.IYZICO_API_KEY,
            secretKey: process.env.IYZICO_SECRET_KEY,
            uri: process.env.IYZICO_BASE_URL || 'https://sandbox-api.iyzipay.com'
        });
    }
    return client;
}

function isConfigured() {
    return !!getClient();
}

function call(fn, request) {
    return new Promise((resolve, reject) => {
        fn(request, (err, result) => {
            if (err) return reject(err);
            if (!result || result.status !== 'success') {
                const e = new Error((result && result.errorMessage) || 'iyzico işlemi başarısız.');
                e.iyzico = result;
                return reject(e);
            }
            resolve(result);
        });
    });
}

/**
 * Kartı iyzico'da saklar.
 * @param {object} p
 * @param {number} p.userId
 * @param {string} p.email
 * @param {string|null} p.cardUserKey Kullanıcının daha önce iyzico'da kartı varsa onun anahtarı
 * @param {{ cardAlias, cardHolderName, cardNumber, expireMonth, expireYear }} p.card
 * @returns {Promise<{ cardUserKey, cardToken, lastFourDigits, cardAssociation }>}
 */
async function storeCard({ userId, email, cardUserKey, card }) {
    const iyzipay = getClient();
    if (!iyzipay) throw new Error('Ödeme sistemi yapılandırması eksik.');
    const request = {
        locale: Iyzipay.LOCALE.TR,
        conversationId: `CARD-${userId}-${Date.now()}`,
        email: email || undefined,
        externalId: String(userId),
        card: {
            cardAlias: String(card.cardAlias || 'Kart').slice(0, 100),
            cardHolderName: card.cardHolderName,
            cardNumber: String(card.cardNumber).replace(/\s/g, ''),
            expireMonth: String(card.expireMonth).padStart(2, '0'),
            expireYear: String(card.expireYear).length === 2 ? '20' + String(card.expireYear) : String(card.expireYear)
        }
    };
    if (cardUserKey) request.cardUserKey = cardUserKey;
    const result = await call(iyzipay.card.create.bind(iyzipay.card), request);
    return {
        cardUserKey: result.cardUserKey,
        cardToken: result.cardToken,
        lastFourDigits: result.lastFourDigits || String(card.cardNumber).replace(/\s/g, '').slice(-4),
        cardAssociation: result.cardAssociation || null
    };
}

async function deleteCard({ cardUserKey, cardToken }) {
    const iyzipay = getClient();
    if (!iyzipay || !cardUserKey || !cardToken) return;
    await call(iyzipay.card.delete.bind(iyzipay.card), {
        locale: Iyzipay.LOCALE.TR,
        conversationId: `CARD-DEL-${Date.now()}`,
        cardUserKey,
        cardToken
    });
}

/**
 * Kayıtlı karttan iyzico payment.create için `paymentCard` nesnesi üretir.
 * Token'lı kartlarda CVC gerekmez. Eski şifreli kartlarda CVC zorunludur.
 * @returns {{ paymentCard?: object, error?: string }}
 */
async function buildPaymentCardFromSaved({ db, savedCardId, userId, cvc }) {
    const [rows] = await db.pool.query(
        `SELECT * FROM payment_cards WHERE id = ? AND user_id = ? LIMIT 1`,
        [parseInt(savedCardId, 10), userId]
    );
    const saved = rows && rows[0];
    if (!saved) return { error: 'Kayıtlı kart bulunamadı.' };

    if (saved.iyzico_card_user_key && saved.iyzico_card_token) {
        return {
            paymentCard: {
                cardUserKey: saved.iyzico_card_user_key,
                cardToken: saved.iyzico_card_token
            }
        };
    }

    // Geriye dönük uyumluluk: eski şifreli kart
    const { decryptText } = require('./cardCrypto');
    let cardNumber = null;
    try { cardNumber = decryptText(saved.card_number_encrypted); } catch (_) { cardNumber = null; }
    if (!cardNumber) return { error: 'Kayıtlı kart kullanılamıyor. Lütfen kartı silip yeniden ekleyin.' };
    const cleanCvc = String(cvc || '').replace(/\D/g, '').slice(0, 4);
    if (!cleanCvc) return { error: 'Bu kayıtlı kart için CVC gerekli. (Kartı silip yeniden eklerseniz CVC gerekmez.)' };
    return {
        paymentCard: {
            cardHolderName: saved.card_name,
            cardNumber,
            expireMonth: String(saved.card_expiry_month).padStart(2, '0'),
            expireYear: String(saved.card_expiry_year).slice(-2),
            cvc: cleanCvc,
            registerCard: '0'
        }
    };
}

module.exports = { isConfigured, storeCard, deleteCard, buildPaymentCardFromSaved };
