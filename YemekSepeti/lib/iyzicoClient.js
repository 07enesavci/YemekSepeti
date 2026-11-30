/**
 * Tek, tembel (lazy) iyzico istemcisi.
 *
 * Eskiden her route dosyası modül yüklenirken `new Iyzipay(...)` çağırıyordu; IYZICO_API_KEY boşsa SDK
 * hata fırlattığı için /api/orders ve /api/buyer route'ları HİÇ yüklenmiyor, sipariş/profil tamamen
 * çalışmaz hale geliyordu. Artık istemci yalnızca gerçekten ödeme yapılırken oluşturulur.
 */
const Iyzipay = require('iyzipay');

let client = null;
let clientKey = null;

function isIyzicoConfigured() {
    return !!(process.env.IYZICO_API_KEY && process.env.IYZICO_SECRET_KEY);
}

function getIyzipay() {
    if (!isIyzicoConfigured()) {
        const err = new Error('Ödeme sistemi yapılandırması eksik.');
        err.code = 'IYZICO_NOT_CONFIGURED';
        throw err;
    }
    const key = `${process.env.IYZICO_API_KEY}|${process.env.IYZICO_BASE_URL || ''}`;
    if (!client || clientKey !== key) {
        client = new Iyzipay({
            apiKey: process.env.IYZICO_API_KEY,
            secretKey: process.env.IYZICO_SECRET_KEY,
            uri: process.env.IYZICO_BASE_URL || 'https://sandbox-api.iyzipay.com'
        });
        clientKey = key;
    }
    return client;
}

/** SDK'nın callback API'sini promise'e çevirir; status !== success ise hata fırlatır. */
function iyzicoCall(resourceName, method, request) {
    const iyzipay = getIyzipay();
    const resource = iyzipay[resourceName];
    return new Promise((resolve, reject) => {
        resource[method](request, (err, result) => {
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

module.exports = { Iyzipay, getIyzipay, isIyzicoConfigured, iyzicoCall };
