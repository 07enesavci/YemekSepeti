/**
 * Oturum çerezinin alt alan adları arasında paylaşılacağı kök alan adı.
 * - COOKIE_DOMAIN tanımlıysa o kullanılır (ör. "evlezzetleri.com.tr" veya ".evlezzetleri.com.tr").
 * - Yoksa BUYER_DOMAIN'den çıkarılır; "com.tr", "org.tr" gibi iki parçalı uzantılar tanınır.
 * - localhost / IP için undefined döner (host-only çerez).
 */
const TWO_PART_SUFFIXES = new Set([
    'com.tr', 'org.tr', 'net.tr', 'gen.tr', 'biz.tr', 'info.tr', 'web.tr', 'edu.tr', 'gov.tr',
    'co.uk', 'org.uk', 'com.au', 'com.br'
]);

/** "partner.evlezzetleri.com.tr" → "evlezzetleri.com.tr" ; "a.example.com" → "example.com" */
function rootDomainOf(hostname) {
    const parts = String(hostname || '').replace(/:\d+$/, '').toLowerCase().split('.');
    if (parts.length < 2) return parts.join('.');
    const keep = TWO_PART_SUFFIXES.has(parts.slice(-2).join('.')) ? 3 : 2;
    return parts.slice(-keep).join('.');
}

function getCookieDomain() {
    const explicit = (process.env.COOKIE_DOMAIN || '').trim().toLowerCase();
    if (explicit) return explicit.startsWith('.') ? explicit : '.' + explicit;

    const host = (process.env.BUYER_DOMAIN || '').trim().toLowerCase().replace(/:\d+$/, '');
    if (!host || host === 'localhost' || /^[\d.]+$/.test(host)) return undefined;
    const parts = host.split('.');
    if (parts.length < 2) return undefined;
    const keep = TWO_PART_SUFFIXES.has(parts.slice(-2).join('.')) ? 3 : 2;
    return '.' + parts.slice(-keep).join('.');
}

module.exports = { getCookieDomain, rootDomainOf };
