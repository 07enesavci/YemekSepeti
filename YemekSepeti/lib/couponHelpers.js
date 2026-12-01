/**
 * coupons.applicable_seller_ids alanı JSON kolonudur: sürücü/şemaya göre dizi veya metin olarak gelir.
 * Doğrudan JSON.parse([5]) "5" sayısını verip listeyi bozuyordu.
 * @returns {number[]|null} null = tüm satıcılarda geçerli
 */
function parseSellerIds(raw) {
    let value = raw;
    if (typeof value === 'string') {
        try { value = JSON.parse(value); } catch (_) { return null; }
    }
    if (value == null) return null;
    return (Array.isArray(value) ? value : [value]).map(Number).filter(Number.isInteger);
}

module.exports = { parseSellerIds };
