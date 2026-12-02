const { test } = require('node:test');
const assert = require('node:assert/strict');
const { numOr, positiveId } = require('../../lib/numbers');

test('positiveId: yalnızca pozitif tam sayı', () => {
    for (const [v, want] of [['1', 1], ['42', 42], [7, 7], [' 9 ', 9], ['007', 7]]) assert.equal(positiveId(v), want, String(v));
    for (const v of ['0', '-1', 'abc', '1.5', '1e3', '', null, undefined, '1 OR 1=1', '\0', '99999999999999999999', [], {}, NaN]) {
        assert.equal(positiveId(v), null, JSON.stringify(v));
    }
});

test('numOr: 0 geçerli, boş/geçersiz varsayılana düşer', () => {
    assert.equal(numOr(0, 15), 0);
    assert.equal(numOr('12.5', 15), 12.5);
    for (const v of [null, undefined, '', 'abc']) assert.equal(numOr(v, 15), 15);
});
