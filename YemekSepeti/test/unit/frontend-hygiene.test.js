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

test('dış script/stil dosyaları sabit sürümlü ve SRI (integrity) taşır', () => {
    const tags = views.flatMap((f) => (fs.readFileSync(f, 'utf8').match(/<(?:script|link)\b(?:<%.*?%>|[^>])*?(?:src|href)="https?:\/\/(?:<%.*?%>|[^>])*?>/g) || []).map((t) => [rel(f), t]));
    const bad = tags.filter(([, t]) => {
        if (/<link\b/.test(t) && !/rel="stylesheet"/.test(t)) return false; // preconnect
        if (/fonts\.googleapis\.com\/css2/.test(t)) return false;              // tarayıcıya göre değişir, SRI alamaz
        const url = t.match(/(?:src|href)="([^"]+)"/)[1];
        return !/integrity="sha(256|384|512)-[\w+/=]{40,}"/.test(t) || !/crossorigin="anonymous"/.test(t) || !/@\d+\.\d+\.\d+\//.test(url);
    });
    assert.ok(tags.length >= 10);
    assert.deepEqual(bad.map(([f, t]) => `${f}: ${t.slice(0, 120)}`), []);
});

test('tüm tarayıcı betikleri sözdizimi olarak geçerli', () => {
    for (const f of scripts) assert.doesNotThrow(() => new vm.Script(fs.readFileSync(f, 'utf8'), { filename: rel(f) }), rel(f));
});
