/**
 * Sayısal DB alanlarını okuma yardımcıları.
 *
 * `parseFloat(x) || varsayılan` kalıbı 0'ı da "boş" sayar: ücretsiz teslimat (0 TL) satıcı listesinde
 * 15 TL görünüyor, ücretsiz teslimatlı siparişte kuryeye tahsil edilmemiş 25 TL ödeme yazılıyordu.
 */

/** Değer boş/geçersizse varsayılanı, aksi halde sayıyı döndürür (0 geçerli bir değerdir). */
function numOr(value, fallback) {
    if (value === null || value === undefined || value === '') return fallback;
    const n = parseFloat(value);
    return Number.isFinite(n) ? n : fallback;
}

module.exports = { numOr };
