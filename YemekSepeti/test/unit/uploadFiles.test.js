const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { removeUploadedFile, removeSellerImage, removeMerchantDocument, isAllowedSellerImage } = require('../../lib/uploadFiles');
const { parseSellerIds } = require('../../lib/couponHelpers');

const ROOT = path.resolve(__dirname, '..', '..');
const UP = path.join(ROOT, 'public', 'uploads');
const name = () => `t-${process.pid}-${Math.random().toString(16).slice(2)}.png`;
function touch(...parts) {
    const f = path.join(...parts);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, 'x');
    return f;
}

describe('dosya silme sınırları', () => {
    test('uploads dışına çıkılamaz', () => {
        const n = name();
        const victim = touch(ROOT, 'public', n);
        for (const p of [`/${n}`, `/uploads/../${n}`, `/uploads/sellers/../../${n}`, `/uploads\\..\\${n}`, `/uploads/..\\${n}`, victim]) {
            assert.equal(removeUploadedFile(p), false, p);
            assert.equal(removeSellerImage(p, 1), false, p);
            assert.equal(removeMerchantDocument(p), false, p);
        }
        assert.ok(fs.existsSync(victim));
        fs.unlinkSync(victim);
    });
    test('satıcı yalnızca kendi klasöründen siler (9000001 ≠ 90000012)', () => {
        const n = name();
        const other = touch(UP, 'sellers', '90000012', n);
        const doc = touch(UP, 'merchants', n);
        assert.equal(removeSellerImage(`/uploads/sellers/90000012/${n}`, 9000001), false);
        assert.equal(removeSellerImage(`/uploads/sellers/9000001/../90000012/${n}`, 9000001), false);
        assert.equal(removeSellerImage(`/uploads/merchants/${n}`, 9000001), false);
        assert.equal(removeMerchantDocument(`/uploads/sellers/90000012/${n}`), false);
        assert.ok(fs.existsSync(other) && fs.existsSync(doc));
        assert.equal(removeSellerImage(`/uploads/sellers/90000012/${n}`, 90000012), true);
        assert.equal(removeMerchantDocument(`/uploads/merchants/${n}`), true);
        fs.rmdirSync(path.join(UP, 'sellers', '90000012'));
    });
    test('boş/metin olmayan değerler sessizce geçilir', () => {
        for (const v of [null, undefined, '', 5, {}, ['/uploads/x'], '/uploads/yok.png', 'http://x/y.png']) assert.equal(removeUploadedFile(v), false);
    });
});

describe('satıcı görsel adresi', () => {
    test('izin verilenler ve reddedilenler', () => {
        for (const u of ['/uploads/sellers/5/logo_1.png', 'https://cdn.x/y.png', '/assets/images/a.png']) assert.equal(isAllowedSellerImage(u, 5), true, u);
        for (const u of ['/uploads/sellers/6/a.png', '/uploads/sellers/5/../6/a.png', '/uploads/merchants/a.png', '/../.env', '//evil/x', 'javascript:alert(1)',
            'data:image/png;base64,x', 'https://x/"onerror=', 'https://x/<b>', '/assets/../.env', '/uploads/sellers/5/a b.png', 5, null, ['https://x']]) {
            assert.equal(isAllowedSellerImage(u, 5), false, String(u));
        }
    });
});

test('kupon satıcı listesi: dizi, metin ve null', () => {
    assert.deepEqual(parseSellerIds([5]), [5]);
    assert.deepEqual(parseSellerIds('[5,6]'), [5, 6]);
    assert.deepEqual(parseSellerIds('["7"]'), [7]);
    assert.deepEqual(parseSellerIds('5'), [5]);
    for (const v of [null, undefined, '', 'bozuk', 'null']) assert.equal(parseSellerIds(v), null);
});
