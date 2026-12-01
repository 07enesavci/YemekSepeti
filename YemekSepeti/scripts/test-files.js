/**
 * Test dosyalarını listeler. `node --test` glob desenini yalnızca Node 21+ destekler; Node 18/20'de (CI, sunucu)
 * desen dosya adı sanılıp test HİÇ çalışmıyordu. Bu yüzden liste burada çıkarılır.
 * Doğrudan çalıştırılırsa (npm run test:unit) birim testlerini koşar.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

function listTests(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(dir, e.name);
        return e.isDirectory() ? listTests(p) : (e.name.endsWith('.test.js') ? [p] : []);
    }).sort();
}

module.exports = { listTests: (sub = 'test') => listTests(path.join(ROOT, sub)) };

if (require.main === module) {
    const files = listTests(path.join(ROOT, 'test', 'unit'));
    const env = require('./test-env').isolateRealEnv({ ...process.env });
    process.exit(spawnSync(process.execPath, ['--test', '--test-reporter=spec', ...files], { cwd: ROOT, stdio: 'inherit', env }).status);
}
