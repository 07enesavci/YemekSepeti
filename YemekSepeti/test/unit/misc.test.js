const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

describe('passwordPolicy', () => {
    const { validatePassword } = require('../../lib/passwordPolicy');
    test('geçerli şifre', () => assert.equal(validatePassword('Abcdefg1').ok, true));
    test('kısa şifre', () => assert.equal(validatePassword('Ab1').ok, false));
    test('büyük harf yok', () => assert.equal(validatePassword('abcdefg1').ok, false));
    test('rakam yok', () => assert.equal(validatePassword('Abcdefgh').ok, false));
    test('string olmayan girdi', () => {
        assert.equal(validatePassword(undefined).ok, false);
        assert.equal(validatePassword({ length: 99 }).ok, false);
    });
});

describe('cardCrypto (eski şifreli kartlar)', () => {
    test('anahtar varken şifrele/çöz; yanlış anahtarla çözülemez; manipülasyon algılanır', () => {
        process.env.CARD_ENCRYPTION_KEY = 'unit-test-key';
        delete require.cache[require.resolve('../../lib/cardCrypto')];
        const { encryptText, decryptText } = require('../../lib/cardCrypto');
        const enc = encryptText('5528790000000008');
        assert.match(enc, /^v2:/);
        assert.notEqual(enc, encryptText('5528790000000008')); // rastgele IV
        assert.equal(decryptText(enc), '5528790000000008');
        const tampered = enc.slice(0, -2) + (enc.endsWith('00') ? '11' : '00');
        assert.equal(decryptText(tampered), null);
        process.env.CARD_ENCRYPTION_KEY = 'baska-anahtar';
        assert.equal(decryptText(enc), null);
    });
    test('anahtar yoksa hata fırlatır (JWT_SECRET vb. yedeğe düşmez)', () => {
        delete process.env.CARD_ENCRYPTION_KEY;
        const { encryptText } = require('../../lib/cardCrypto');
        assert.throws(() => encryptText('1234'), /CARD_ENCRYPTION_KEY/);
    });
});

describe('excelExport.parseExportDateRange', () => {
    const { parseExportDateRange, localizeStatus, MAX_EXPORT_RANGE_DAYS } = require('../../lib/excelExport');
    test('geçerli aralık', () => {
        const r = parseExportDateRange({ startDate: '2026-01-01', endDate: '2026-01-31' });
        assert.ok(r.start instanceof Date && r.end instanceof Date && !r.error);
    });
    test('aralık verilmezse son 30 gün', () => {
        const r = parseExportDateRange({});
        assert.ok(!r.error);
        assert.ok((r.end - r.start) / 86400000 >= 30);
    });
    test('ters aralık, geçersiz tarih ve çok uzun aralık reddedilir', () => {
        assert.ok(parseExportDateRange({ startDate: '2026-02-01', endDate: '2026-01-01' }).error);
        assert.ok(parseExportDateRange({ startDate: 'dün' }).error);
        assert.ok(parseExportDateRange({ startDate: '2020-01-01', endDate: '2026-01-01' }).error);
        assert.ok(MAX_EXPORT_RANGE_DAYS > 300);
    });
    test('durum yerelleştirme', () => {
        assert.equal(typeof localizeStatus('delivered'), 'string');
        assert.equal(localizeStatus('bilinmeyen'), 'bilinmeyen');
        assert.equal(localizeStatus(null), '');
    });
});

describe('reportBuilders.slug', () => {
    const { slug } = require('../../lib/reportBuilders');
    test('Türkçe karakter ve boşluk sadeleştirme', () => {
        assert.equal(slug('Köfteci Yusuf Çiğ Köfte'), 'Kofteci-Yusuf-Cig-Kofte');
        assert.equal(slug(''), 'rapor');
        assert.equal(slug('../../etc/passwd'), 'etc-passwd');
        assert.ok(slug('x'.repeat(100)).length <= 40);
    });
});

describe('migrator', () => {
    const { listMigrationFiles } = require('../../lib/migrator');
    test('migration dosyaları sıralı ve NNN_ad.js biçiminde', () => {
        const files = listMigrationFiles();
        assert.ok(files.length >= 2);
        assert.deepEqual([...files].sort(), files);
        for (const f of files) {
            assert.match(f, /^\d{3,}_[\w-]+\.js$/);
            const mod = require(`../../migrations/${f}`);
            assert.equal(typeof mod.up, 'function', f);
        }
    });
    test('migration numaraları benzersiz', () => {
        const nums = listMigrationFiles().map((f) => f.split('_')[0]);
        assert.equal(new Set(nums).size, nums.length);
    });
});
