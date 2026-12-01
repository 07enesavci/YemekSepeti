/**
 * Yüklenen dosyaların güvenli silinmesi — TEK yer.
 *
 * Veritabanındaki yol istemciden gelmiş olabilir ("/../.env"). path.join(public, yol) ile silmek sunucudaki
 * HERHANGİ bir dosyayı silmeye izin veriyordu. Burada yol yalnızca public/uploads altında ve beklenen alt
 * klasördeyse silinir.
 */
const fs = require('fs');
const path = require('path');

const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const UPLOADS_DIR = path.join(PUBLIC_DIR, 'uploads');

/** @param {string} [within] public/uploads altındaki zorunlu alt klasör (ör. "sellers/12") */
function removeUploadedFile(webPath, within = '') {
    if (typeof webPath !== 'string' || !webPath.startsWith('/uploads/')) return false;
    const base = path.resolve(UPLOADS_DIR, within);
    const full = path.resolve(PUBLIC_DIR, '.' + webPath);
    if (!full.startsWith(base + path.sep)) return false;
    try {
        fs.unlinkSync(full);
        return true;
    } catch (_) {
        return false;
    }
}

const removeSellerImage = (webPath, sellerId) => removeUploadedFile(webPath, path.join('sellers', String(Number(sellerId))));
const removeMerchantDocument = (webPath) => removeUploadedFile(webPath, 'merchants');

/** Satıcının logo/banner olarak kaydedebileceği adresler: kendi yüklemesi, hazır görsel veya dış http(s) adresi */
function isAllowedSellerImage(url, sellerId) {
    if (typeof url !== 'string' || url.length > 1000 || /["'<>\\\s]/.test(url)) return false;
    if (/^https?:\/\/[^/]+/i.test(url)) return true;
    const own = new RegExp(`^/uploads/sellers/${Number(sellerId)}/[\\w.-]+$`);
    return (own.test(url) || /^\/assets\/[\w./-]+$/.test(url)) && !url.includes('..');
}

module.exports = { removeUploadedFile, removeSellerImage, removeMerchantDocument, isAllowedSellerImage };
