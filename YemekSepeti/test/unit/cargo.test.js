const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { computeCargoFee } = require('../../lib/cargoPricing');
const { evaluateCargo, normalizeRegions } = require('../../lib/cargoGeo');
const { isKnownCarrier, listCarriers, buildCargoTracking } = require('../../lib/cargoCarriers');

describe('computeCargoFee', () => {
    test('free modu her zaman 0', () => {
        assert.equal(computeCargoFee({ mode: 'free', cargoFee: 50, subtotal: 10 }), 0);
    });
    test('bilinmeyen mod free sayılır', () => {
        assert.equal(computeCargoFee({ mode: 'xyz', cargoFee: 50, subtotal: 10 }), 0);
    });
    test('flat: sabit ücret, eşik üstü ücretsiz', () => {
        assert.equal(computeCargoFee({ mode: 'flat', cargoFee: 40, freeThreshold: 300, subtotal: 100 }), 40);
        assert.equal(computeCargoFee({ mode: 'flat', cargoFee: 40, freeThreshold: 300, subtotal: 300 }), 0);
    });
    test('by_region: her başlayan 100 km için ek', () => {
        assert.equal(computeCargoFee({ mode: 'by_region', cargoFee: 30, subtotal: 10, distanceKm: 250, feePer100km: 10 }), 60);
        assert.equal(computeCargoFee({ mode: 'by_region', cargoFee: 30, subtotal: 10, distanceKm: 0, feePer100km: 10 }), 30);
    });
    test('by_weight: desi başına ek, 2 ondalık', () => {
        assert.equal(computeCargoFee({ mode: 'by_weight', cargoFee: 20, subtotal: 10, totalDesi: 2.5, feePerDesi: 3.33 }), 28.33);
    });
    test('negatif/bozuk değerler 0 kabul edilir', () => {
        assert.equal(computeCargoFee({ mode: 'flat', cargoFee: -50, subtotal: 'abc' }), 0);
    });
});

describe('cargoGeo', () => {
    test('normalizeRegions: Türkçe büyük/küçük harf, tekrar ve geçersiz iller', () => {
        assert.deepEqual(normalizeRegions(['istanbul', 'İSTANBUL', 'Ankara', 'Atlantis']), ['İstanbul', 'Ankara']);
        assert.deepEqual(normalizeRegions('["İzmir"]'), ['İzmir']);
        assert.deepEqual(normalizeRegions('Bursa, Eskişehir'), ['Bursa', 'Eskişehir']);
        assert.deepEqual(normalizeRegions(null), []);
    });
    test('bölge dışı il reddedilir', () => {
        const r = evaluateCargo({ cargo_pricing_mode: 'flat', cargo_fee: 30, cargo_regions: ['Ankara'], location: 'İstanbul' },
            { city: 'İzmir' }, 100, 0);
        assert.equal(r.eligible, false);
        assert.match(r.message, /Ankara/);
    });
    test('azami mesafe aşılırsa reddedilir', () => {
        const r = evaluateCargo({ cargo_pricing_mode: 'flat', cargo_fee: 30, cargo_max_distance_km: 100, location: 'İstanbul' },
            { city: 'Ankara' }, 100, 0);
        assert.equal(r.eligible, false);
        assert.ok(r.distanceKm > 100);
    });
    test('uygun adreste ücret hesaplanır', () => {
        const r = evaluateCargo({ cargo_pricing_mode: 'flat', cargo_fee: 30, location: 'İstanbul' }, { city: 'Kadıköy, İstanbul' }, 100, 0);
        assert.equal(r.eligible, true);
        assert.equal(r.fee, 30);
    });
});

describe('cargoCarriers', () => {
    test('bilinen firma takip linki üretir, URL encode eder', () => {
        assert.equal(isKnownCarrier('yurtici'), true);
        const t = buildCargoTracking('yurtici', ' AB 12 ');
        assert.equal(t.trackingNumber, 'AB 12');
        assert.match(t.trackingUrl, /code=AB%2012$/);
    });
    test('serbest metin firma için link yok', () => {
        const t = buildCargoTracking('Bilinmeyen Kargo', '123');
        assert.equal(t.trackingUrl, null);
        assert.equal(t.companyName, 'Bilinmeyen Kargo');
    });
    test('prototype anahtarları bilinen firma sayılmaz', () => {
        assert.equal(isKnownCarrier('__proto__'), false);
        assert.equal(isKnownCarrier('toString'), false);
    });
    test('listCarriers {key,name} döner', () => {
        const list = listCarriers();
        assert.ok(list.length > 0);
        assert.ok(list.every((c) => c.key && c.name));
    });
});
