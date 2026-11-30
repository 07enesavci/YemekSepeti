/**
 * iyzico ödeme akışları: doğrudan (non-3DS) ödeme ve 3D Secure başlatma/tamamlama.
 *
 * 3D Secure (varsayılan AÇIK; yalnızca IYZICO_3DS=false ile kapatılır):
 *   1) initThreeDS → iyzico bankanın doğrulama sayfasının HTML'ini döner (base64)
 *   2) Tarayıcı bu sayfayla bankaya gider, doğrulama sonrası iyzico callbackUrl'e POST eder
 *   3) completeThreeDS → sunucudan sunucuya iyzico'ya "ödemeyi tamamla" çağrısı (otoriter sonuç)
 */
const crypto = require('crypto');
const { Iyzipay, iyzicoCall } = require('./iyzicoClient');

const round2 = (n) => Math.round(Number(n) * 100) / 100;

function isThreeDSEnabled() {
    return process.env.IYZICO_3DS !== 'false';
}

/** iyzico'nun tarayıcıyı geri göndereceği adresin kökü (Host başlığına GÜVENİLMEZ). */
function publicBaseUrl() {
    const configured = (process.env.BASE_URL || '').trim().replace(/\/+$/, '');
    if (configured) return configured;
    const buyer = (process.env.BUYER_DOMAIN || '').trim();
    if (buyer && !buyer.includes('localhost')) return `https://${buyer}`;
    return `http://${buyer || 'localhost'}:${process.env.PORT || 3000}`;
}

function callbackUrl() {
    return `${publicBaseUrl()}/api/payments/iyzico/3ds/callback`;
}

function newConversationId(kind, refId) {
    return `${kind}-${refId}-${crypto.randomBytes(6).toString('hex')}`;
}

/** Alıcı / teslimat / fatura bilgileri (iyzico zorunlu alanları). */
async function buildParties(userId, addressId, ip) {
    const { User, Address } = require('../models');
    const user = await User.findByPk(userId, { attributes: ['fullname', 'phone', 'email', 'created_at'] });
    const addr = addressId ? await Address.findByPk(addressId) : null;
    const fullname = ((user && user.fullname) || 'Musteri').trim();
    const [firstName, ...rest] = fullname.split(' ');
    const surname = rest.length ? rest.join(' ') : 'Musteri';
    const phone = user && user.phone ? String(user.phone) : '05555555555';
    const gsmNumber = phone.startsWith('+') ? phone : `+9${phone.replace(/\D/g, '')}`;
    const city = (addr && addr.city) || 'Istanbul';
    const line = (addr && (addr.full_address || addr.detail)) || 'Turkiye';
    const zip = (addr && addr.postal_code) || '34000';
    const fmt = (d) => new Date(d || Date.now()).toISOString().replace('T', ' ').slice(0, 19);
    return {
        buyer: {
            id: String(userId),
            name: firstName || 'Musteri',
            surname,
            gsmNumber,
            email: (user && user.email) || 'musteri@example.com',
            // TC kimlik no toplanmıyor; iyzico bu alan için 11 haneli yer tutucu kabul eder
            identityNumber: '11111111111',
            lastLoginDate: fmt(),
            registrationDate: fmt(user && user.created_at),
            registrationAddress: line,
            ip: ip || '85.34.78.112',
            city,
            country: 'Turkey',
            zipCode: zip
        },
        shippingAddress: { contactName: fullname, city, country: 'Turkey', address: line, zipCode: zip },
        billingAddress: { contactName: fullname, city, country: 'Turkey', address: line, zipCode: zip }
    };
}

function baseRequest({ conversationId, price, basketId, basketItems, paymentCard, parties }) {
    const total = round2(price).toFixed(2);
    return {
        locale: Iyzipay.LOCALE.TR,
        conversationId,
        price: total,
        paidPrice: total,
        currency: Iyzipay.CURRENCY.TRY,
        installment: '1',
        basketId,
        paymentChannel: Iyzipay.PAYMENT_CHANNEL.WEB,
        paymentGroup: Iyzipay.PAYMENT_GROUP.PRODUCT,
        paymentCard,
        ...parties,
        basketItems
    };
}

/** Ödeme sonucundan saklanacak (iade için gerekli) veri. */
function paymentDataFrom(result) {
    return JSON.stringify({
        paymentId: result.paymentId,
        conversationId: result.conversationId,
        itemTransactions: (result.itemTransactions || []).map((t) => ({
            paymentTransactionId: t.paymentTransactionId,
            paidPrice: t.paidPrice != null ? String(t.paidPrice) : String(t.price)
        }))
    });
}

/** Doğrudan (3DS'siz) ödeme. Başarısızsa hata fırlatır. */
async function chargeDirect(opts) {
    return iyzicoCall('payment', 'create', baseRequest(opts));
}

/** 3DS başlat → { html (base64), paymentId } */
async function initThreeDS(opts) {
    const request = { ...baseRequest(opts), callbackUrl: callbackUrl() };
    const result = await iyzicoCall('threedsInitialize', 'create', request);
    if (!result.threeDSHtmlContent) throw new Error('3D Secure sayfası alınamadı.');
    return { html: result.threeDSHtmlContent, paymentId: result.paymentId };
}

/** 3DS sonrası ödemeyi tamamla (sunucudan sunucuya, otoriter). */
async function completeThreeDS({ paymentId, conversationData, conversationId }) {
    const request = { locale: Iyzipay.LOCALE.TR, conversationId, paymentId: String(paymentId) };
    if (conversationData) request.conversationData = String(conversationData);
    return iyzicoCall('threedsPayment', 'create', request);
}

/** Ödemenin iyzico'daki güncel durumu (mutabakat). */
async function retrievePayment({ paymentId, conversationId }) {
    return iyzicoCall('payment', 'retrieve', {
        locale: Iyzipay.LOCALE.TR, conversationId, paymentId: String(paymentId), paymentConversationId: conversationId
    });
}

module.exports = {
    isThreeDSEnabled, publicBaseUrl, callbackUrl, newConversationId, buildParties,
    paymentDataFrom, chargeDirect, initThreeDS, completeThreeDS, retrievePayment, round2
};
