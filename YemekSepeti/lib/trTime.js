/**
 * Türkiye günü (UTC+3, yaz saati yok). Veritabanı ve sunucu saati UTC olduğu için "bugün" CURDATE() ile
 * hesaplanırsa gece 00:00–03:00 arası siparişler önceki güne yazılır.
 */
const OFFSET = 3 * 3600 * 1000;
const DAY = 24 * 3600 * 1000;

/** n gün önceki Türkiye gününün anahtarı: YYYY-MM-DD */
const dayKey = (daysAgo = 0, at = Date.now()) => new Date(at + OFFSET - daysAgo * DAY).toISOString().slice(0, 10);

/** n gün önceki Türkiye gününün başladığı an */
const startOfDay = (daysAgo = 0, at = Date.now()) => new Date(new Date(`${dayKey(daysAgo, at)}T00:00:00Z`).getTime() - OFFSET);

/** day | week | month → başlangıç anı; diğerleri null (tüm zamanlar) */
function periodStart(period, at = Date.now()) {
    if (period === 'day') return startOfDay(0, at);
    if (period === 'week') return new Date(at - 7 * DAY);
    if (period === 'month') return new Date(at - 30 * DAY);
    return null;
}

module.exports = { dayKey, startOfDay, periodStart };
