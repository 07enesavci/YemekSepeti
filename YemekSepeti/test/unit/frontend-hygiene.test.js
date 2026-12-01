/**
 * Tarayıcı koduna geri sızmaması gerekenler.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..');
const walk = (dir, ext) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p, ext) : (e.name.endsWith(ext) ? [p] : []);
});
const scripts = walk(path.join(ROOT, 'assets', 'js'), '.js');
const views = walk(path.join(ROOT, 'views'), '.ejs');
const rel = (f) => path.relative(ROOT, f);
const matches = (files, re) => files.flatMap((f) => fs.readFileSync(f, 'utf8').split('\n').map((l, i) => (re.test(l) ? `${rel(f)}:${i + 1}` : null)).filter(Boolean));

test('console.log yok (sipariş/adres verisi tarayıcı konsoluna yazılıyordu)', () => {
    assert.ok(scripts.length > 10 && views.length > 10);
    assert.deepEqual(matches([...scripts, ...views], /console\.(log|debug|info)\(/), []);
});

test('HTML içinde style="" yok (CSP style-src-attr none: tarayıcı uygulamaz)', () => {
    assert.deepEqual(matches([...scripts, ...views], /(^|[^-\w])style=["'\\]/), []);
});

test('<style> blokları nonce taşır', () => {
    assert.deepEqual(matches(views, /<style(?![^>]*nonce)/), []);
});

test('tüm tarayıcı betikleri sözdizimi olarak geçerli', () => {
    for (const f of scripts) assert.doesNotThrow(() => new vm.Script(fs.readFileSync(f, 'utf8'), { filename: rel(f) }), rel(f));
});
