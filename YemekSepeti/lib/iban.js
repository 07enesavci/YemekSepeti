/** TR IBAN doğrulama (uzunluk + mod 97 kontrol basamağı). */
function normalizeIban(raw) {
    return String(raw == null ? '' : raw).replace(/\s/g, '').toUpperCase();
}

function isValidTrIban(raw) {
    if (typeof raw !== 'string') return false;
    const iban = normalizeIban(raw);
    if (!/^TR\d{24}$/.test(iban)) return false;
    const digits = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
    let rem = 0;
    for (const d of digits) rem = (rem * 10 + Number(d)) % 97;
    return rem === 1;
}

const maskIban = (iban) => `${String(iban).slice(0, 4)} **** **** **** **** ${String(iban).slice(-4)}`;

module.exports = { normalizeIban, isValidTrIban, maskIban };
