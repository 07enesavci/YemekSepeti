const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { stampAssets, versionOf } = require('../../lib/assetVersion');

const real = '/assets/js/api.js';
const v = Math.floor(fs.statSync(path.resolve(__dirname, '..', '..', 'assets', 'js', 'api.js')).mtimeMs).toString(36);

test('asset adresine dosya sürümü eklenir; eski elle yazılmış ?v= değiştirilir', () => {
    assert.equal(stampAssets(`<script src="${real}"></script>`), `<script src="${real}?v=${v}"></script>`);
    assert.equal(stampAssets(`<script src="${real}?v=20260324-rtfix3"></script>`), `<script src="${real}?v=${v}"></script>`);
    assert.equal(stampAssets(`<link href='${real}' rel="stylesheet">`), `<link href='${real}?v=${v}' rel="stylesheet">`);
});

test('olmayan dosya, dış adres, uploads ve dizin dışına çıkan yollar değişmez', () => {
    for (const html of ['<img src="/assets/yok/dosya.png">', '<script src="https://cdn.example.com/assets/x.js"></script>',
        '<img src="/uploads/sellers/1/a.png">', '<a href="/assets/../server.js">x</a>', '<a href="/assets/../../.env">x</a>']) {
        assert.equal(stampAssets(html), html);
    }
    assert.equal(versionOf('/assets/../package.json'), '');
});
