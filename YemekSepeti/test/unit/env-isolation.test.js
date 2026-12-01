/**
 * Gerçek .env test süreçlerine sızmamalı (scripts/test-env.js .env anahtarlarını boş tanımlar).
 * Sızarsa testler canlı SMTP'den e-posta atabilir, canlı DB SSL ayarı/gizli anahtarlar devreye girer.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

test('.env değerleri test sürecine sızmaz', () => {
    require('dotenv').config(); // uygulama modüllerinin yaptığı gibi
    const realEnv = path.join(__dirname, '..', '..', '.env');
    const testEnv = path.join(__dirname, '..', '..', '.env.test');
    if (!fs.existsSync(realEnv)) return;
    const real = require('dotenv').parse(fs.readFileSync(realEnv));
    const allowed = new Set(fs.existsSync(testEnv) ? Object.keys(require('dotenv').parse(fs.readFileSync(testEnv))) : []);
    const leaked = Object.keys(real).filter((k) => !allowed.has(k) && real[k] && process.env[k] === real[k]);
    assert.deepEqual(leaked, []);
});
