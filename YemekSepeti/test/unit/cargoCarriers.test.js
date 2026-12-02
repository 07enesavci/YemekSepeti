const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CARRIERS, isKnownCarrier, listCarriers, buildCargoTracking } = require('../../lib/cargoCarriers');

test('her anlaşmalı firma HTTPS takip linki üretir ve takip numarasını kodlar', () => {
    for (const key of Object.keys(CARRIERS)) {
        const t = buildCargoTracking(key, '  AB 12/3&x  ');
        assert.equal(t.companyName, CARRIERS[key].name);
        assert.equal(t.trackingNumber, 'AB 12/3&x');
        assert.match(t.trackingUrl, /^https:\/\//, key);
        assert.ok(t.trackingUrl.includes(encodeURIComponent('AB 12/3&x')), `${key} numarayı kodlamalı`);
        assert.doesNotMatch(t.trackingUrl, /AB 12\/3&x/, `${key} ham numara URL'e girmemeli`);
    }
});

test('takip numarası yoksa link üretilmez', () => {
    assert.deepEqual(buildCargoTracking('aras', ''), { companyName: 'Aras Kargo', trackingNumber: null, trackingUrl: null });
});

test('bilinmeyen firma serbest metin olarak saklanır, link üretilmez', () => {
    assert.deepEqual(buildCargoTracking('  Yerel Kargo ', '123'), { companyName: 'Yerel Kargo', trackingNumber: '123', trackingUrl: null });
    assert.equal(isKnownCarrier('__proto__'), false);
    assert.equal(isKnownCarrier('toString'), false);
    assert.equal(isKnownCarrier(null), false);
});

test('firma listesi dropdown için anahtar/ad döner', () => {
    const list = listCarriers();
    assert.equal(list.length, Object.keys(CARRIERS).length);
    assert.ok(list.every((c) => typeof c.key === 'string' && typeof c.name === 'string'));
});
