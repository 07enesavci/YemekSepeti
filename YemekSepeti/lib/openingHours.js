/**
 * Satıcı çalışma saatleri — tek kaynak (sipariş kontrolü + otomatik aç/kapa).
 *
 * Saklanan format (satıcı panelinden): { days: { mon: { enabled, open: "09:00", close: "22:00" }, ... }, autoToggle }
 * Eski format da desteklenir:          { monday: { open, close, closed }, ... }
 *
 * Saatler sunucunun saat diliminde DEĞİL, APP_TIMEZONE'da (varsayılan Europe/Istanbul) değerlendirilir;
 * bulut sunucular genelde UTC çalıştığından eskiden dükkanlar 3 saat kaymış açılıp kapanıyordu.
 * Gece yarısını geçen vardiyalar (ör. 18:00 - 02:00) desteklenir.
 */

const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const LEGACY_DAY_KEYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const WEEKDAY_SHORT = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function getTimeZone() {
    return process.env.APP_TIMEZONE || 'Europe/Istanbul';
}

/** Verilen anın APP_TIMEZONE'daki gün indeksi (0=Pazar) ve gün içi dakikası. */
function localDayAndMinutes(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: getTimeZone(),
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
    }).formatToParts(date);
    const get = (type) => (parts.find((p) => p.type === type) || {}).value;
    const day = WEEKDAY_SHORT[get('weekday')];
    const hour = parseInt(get('hour'), 10) % 24;
    const minute = parseInt(get('minute'), 10);
    return { day, minutes: hour * 60 + minute };
}

function toMinutes(hhmm) {
    if (typeof hhmm !== 'string' || !/^\d{1,2}:\d{2}$/.test(hhmm.trim())) return null;
    const [h, m] = hhmm.trim().split(':').map(Number);
    if (h > 24 || m > 59) return null;
    return (h % 24) * 60 + m;
}

function parseSchedule(raw) {
    if (!raw) return null;
    let s = raw;
    if (typeof s === 'string') {
        try { s = JSON.parse(s); } catch (_) { return null; }
    }
    return s && typeof s === 'object' ? s : null;
}

/** Bir günün penceresi: { enabled, open, close } (dakika) veya yapılandırılmamışsa null. */
function getDayWindow(schedule, dayIndex) {
    if (schedule.days && typeof schedule.days === 'object') {
        const cfg = schedule.days[DAY_KEYS[dayIndex]];
        if (!cfg) return null;
        const open = toMinutes(cfg.open || '09:00');
        const close = toMinutes(cfg.close || '21:00');
        if (open == null || close == null) return null;
        return { enabled: !!cfg.enabled, open, close, openText: cfg.open, closeText: cfg.close };
    }
    const legacy = schedule[LEGACY_DAY_KEYS[dayIndex]];
    if (!legacy) return null;
    if (legacy.closed) return { enabled: false, open: 0, close: 0 };
    const open = toMinutes(legacy.open);
    const close = toMinutes(legacy.close);
    if (open == null || close == null) return null;
    return { enabled: true, open, close, openText: legacy.open, closeText: legacy.close };
}

/**
 * Dükkan verilen anda çalışma saatleri içinde mi?
 * @returns {{ open: boolean, window: object|null } | null} Yapılandırma yoksa / otomatik değilse null
 *          (bu durumda yalnızca satıcının manuel is_open ayarı geçerlidir).
 */
function evaluateOpeningHours(rawSchedule, date = new Date()) {
    const schedule = parseSchedule(rawSchedule);
    if (!schedule) return null;
    if (schedule.days && schedule.autoToggle === false) return null;

    const { day, minutes } = localDayAndMinutes(date);
    const today = getDayWindow(schedule, day);
    const yesterday = getDayWindow(schedule, (day + 6) % 7);
    if (!today && !yesterday) return null;

    let open = false;
    if (today && today.enabled) {
        if (today.open === today.close) open = true;                       // 24 saat açık
        else if (today.close > today.open) open = minutes >= today.open && minutes < today.close;
        else open = minutes >= today.open;                                  // gece yarısını geçen vardiyanın ilk kısmı
    }
    // Dünkü gece vardiyasının bugüne taşan kısmı (ör. dün 18:00-02:00, şimdi 01:00)
    if (!open && yesterday && yesterday.enabled && yesterday.close < yesterday.open && minutes < yesterday.close) {
        open = true;
    }
    return { open, window: today };
}

module.exports = { evaluateOpeningHours, localDayAndMinutes, DAY_KEYS };
