const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { evaluateOpeningHours, localDayAndMinutes } = require('../../lib/openingHours');

// 2026-11-30 Pazartesi. İstanbul = UTC+3.
const at = (isoUtc) => new Date(isoUtc);
const night = { days: { mon: { enabled: true, open: '18:00', close: '02:00' }, tue: { enabled: true, open: '09:00', close: '17:00' } }, autoToggle: true };

describe('openingHours', () => {
    test('saat dilimi İstanbul: 16:00 UTC = Pazartesi 19:00', () => {
        assert.deepEqual(localDayAndMinutes(at('2026-11-30T16:00:00Z')), { day: 1, minutes: 19 * 60 });
    });

    test('normal vardiya içinde açık, dışında kapalı', () => {
        assert.equal(evaluateOpeningHours(night, at('2026-12-01T07:00:00Z')).open, true);  // Salı 10:00
        assert.equal(evaluateOpeningHours(night, at('2026-12-01T15:00:00Z')).open, false); // Salı 18:00
    });

    test('kapanış saati dahil değil (17:00 kapalı)', () => {
        assert.equal(evaluateOpeningHours(night, at('2026-12-01T14:00:00Z')).open, false); // Salı 17:00
    });

    test('gece yarısını geçen vardiya: başlangıç ve ertesi güne taşan kısım', () => {
        assert.equal(evaluateOpeningHours(night, at('2026-11-30T16:00:00Z')).open, true);  // Pzt 19:00
        assert.equal(evaluateOpeningHours(night, at('2026-11-30T22:00:00Z')).open, true);  // Salı 01:00 (dünden taşan)
        assert.equal(evaluateOpeningHours(night, at('2026-12-01T00:00:00Z')).open, false); // Salı 03:00
    });

    test('kapalı gün', () => {
        const s = { days: { mon: { enabled: false, open: '09:00', close: '22:00' } }, autoToggle: true };
        assert.equal(evaluateOpeningHours(s, at('2026-11-30T09:00:00Z')).open, false);
    });

    test('açılış = kapanış → 24 saat açık', () => {
        const s = { days: { mon: { enabled: true, open: '00:00', close: '00:00' } } };
        assert.equal(evaluateOpeningHours(s, at('2026-11-30T23:30:00Z')).open, false); // Salı (tanımsız) → mon taşma yok
        assert.equal(evaluateOpeningHours(s, at('2026-11-30T12:00:00Z')).open, true);
    });

    test('autoToggle=false → null (manuel kontrol)', () => {
        assert.equal(evaluateOpeningHours({ ...night, autoToggle: false }), null);
    });

    test('eski format (monday: {open, close, closed}) desteklenir', () => {
        const legacy = { monday: { open: '09:00', close: '22:00' }, tuesday: { closed: true } };
        assert.equal(evaluateOpeningHours(legacy, at('2026-11-30T16:00:00Z')).open, true);
        assert.equal(evaluateOpeningHours(legacy, at('2026-12-01T10:00:00Z')).open, false);
    });

    test('JSON string kabul edilir; bozuk/boş veri → null', () => {
        assert.equal(evaluateOpeningHours(JSON.stringify(night), at('2026-11-30T16:00:00Z')).open, true);
        assert.equal(evaluateOpeningHours('{bozuk'), null);
        assert.equal(evaluateOpeningHours(null), null);
        assert.equal(evaluateOpeningHours({ hours: '09-22' }), null);
    });

    test('geçersiz saat formatı yok sayılır', () => {
        const s = { days: { mon: { enabled: true, open: 'sabah', close: '22:00' } } };
        assert.equal(evaluateOpeningHours(s, at('2026-11-30T10:00:00Z')), null);
    });
});
