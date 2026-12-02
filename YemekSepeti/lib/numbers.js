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

/**
 * URL'den gelen kimlik: yalnızca pozitif tam sayı kabul edilir, aksi halde null.
 * `parseInt('abc')` NaN döndürür; NaN sorguya giderse MySQL hata verir ve uç 500 döndürüyordu.
 */
function positiveId(value) {
    const s = String(value ?? '').trim();
    if (!/^\d{1,15}$/.test(s)) return null;
    const n = Number(s);
    return n > 0 ? n : null;
}

module.exports = { numOr, positiveId };
