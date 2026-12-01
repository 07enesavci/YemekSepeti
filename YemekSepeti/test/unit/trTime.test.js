const { test } = require('node:test');
const assert = require('node:assert/strict');
const { dayKey, startOfDay, periodStart } = require('../../lib/trTime');

test('gece yarısı sınırı Türkiye saatine göre', () => {
    const before = Date.parse('2026-01-31T20:59:59Z'); // TR 23:59:59
    const after = Date.parse('2026-01-31T21:00:00Z');  // TR 00:00:00 (1 Şubat)
    assert.equal(dayKey(0, before), '2026-01-31');
    assert.equal(dayKey(0, after), '2026-02-01');
    assert.equal(startOfDay(0, before).toISOString(), '2026-01-30T21:00:00.000Z');
    assert.equal(startOfDay(0, after).toISOString(), '2026-01-31T21:00:00.000Z');
    assert.equal(dayKey(1, after), '2026-01-31');
});

test('dönem başlangıçları', () => {
    const at = Date.parse('2026-03-10T12:00:00Z');
    assert.equal(periodStart('day', at).toISOString(), '2026-03-09T21:00:00.000Z');
    assert.equal(periodStart('week', at).toISOString(), '2026-03-03T12:00:00.000Z');
    assert.equal(periodStart('month', at).toISOString(), '2026-02-08T12:00:00.000Z');
    assert.equal(periodStart('all', at), null);
});
