/**
 * Geçersiz URL parametreleri ve sorgu değerleri hiçbir rolde 500 döndürmemeli.
 *
 * Canlı testte /api/reviews/seller/abc 500 veriyordu (parseInt → NaN sorguya gidiyordu). Bu test tüm route'ları
 * routes/ altındaki tanımlardan çıkarır ve her parametreyi bozuk değerlerle, yetkili rolün oturumuyla dener.
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Client } = require('../helpers/client');
const F = require('../helpers/fixtures');

after(() => F.close());

const ROUTES_DIR = path.resolve(__dirname, '..', '..', 'routes');
const MOUNTS = ['/api/auth', '/api/address', '/api/sellers', '/api/seller', '/api/orders', '/api/admin', '/api/cart', '/api/courier',
    '/api/buyer', '/api/upload', '/api/notifications', '/api/favorites', '/api/reviews', '/api/push', '/api/feedback', '/api/payments'];

function collect() {
    const out = [];
    const scan = (file, prefix) => {
        const src = fs.readFileSync(file, 'utf8');
        for (const m of src.matchAll(/router\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g)) out.push([m[1].toUpperCase(), prefix + m[2]]);
        for (const m of src.matchAll(/router\.use\(\s*(?:['"]([^'"]+)['"]\s*,\s*)?require\(['"]\.\/([^'"]+)['"]\)/g)) {
            const sub = path.join(path.dirname(file), m[2].endsWith('.js') ? m[2] : `${m[2]}.js`);
            if (fs.existsSync(sub)) scan(sub, prefix + (m[1] || ''));
        }
    };
    for (const mount of MOUNTS) scan(path.join(ROUTES_DIR, `${mount}.js`), mount);
    return [...new Map(out.map((r) => [r.join(' '), r])).values()];
}

const BAD = ['abc', '-1', '0', '1.5', '99999999999999999999', '%00', '1%20OR%201=1'];
// Yan etkili veya parametresiz anlamsız olanlar: 3DS başlatma dış servise gider
const SKIP = new Set(['GET /api/payments/iyzico/3ds/start/:kind/:id']);

function roleClients() {
    const clients = {};
    return {
        clients,
        async init() {
            const buyer = await F.createUser();
            clients.buyer = new Client(); await clients.buyer.login(buyer.email);
            const s = await F.createSeller();
            clients.seller = new Client('partner'); await clients.seller.login(s.email);
            const k = await F.createCourier();
            await F.q(`UPDATE users SET courier_status = 'online' WHERE id = ?`, [k.id]);
            clients.courier = new Client('partner'); await clients.courier.login(k.email);
            const a = await F.createUser({ role: 'admin' });
            clients.admin = new Client('admin'); await clients.admin.login(a.email);
        }
    };
}

function clientFor(p, clients) {
    if (p.startsWith('/api/admin') || p.startsWith('/api/upload/admin')) return clients.admin;
    if (p.startsWith('/api/seller/') || p.startsWith('/api/orders/seller') || p.startsWith('/api/upload/') || p.startsWith('/api/reviews/mine') || /\/api\/reviews\/:id\/reply/.test(p)) return clients.seller;
    if (p.startsWith('/api/courier')) return clients.courier;
    return clients.buyer;
}

describe('geçersiz parametreler 500 döndürmez', () => {
    const rc = roleClients();
    before(() => rc.init());
    const routes = collect().filter(([m, p]) => /:\w+/.test(p) && !SKIP.has(`${m} ${p}`));

    test('route envanteri bulundu', () => assert.ok(routes.length > 40, `yalnızca ${routes.length} route`));

    test('bozuk kimlik 400 döner (route gerçekten yüklü; 404 = yüklenmemiş)', async () => {
        for (const [role, p] of [['buyer', '/api/cart/product/abc'], ['buyer', '/api/reviews/seller/abc'], ['admin', '/api/admin/feedback/abc'], ['courier', '/api/courier/tasks/abc/accept']]) {
            const r = await rc.clients[role].request(p.includes('feedback') ? 'PUT' : p.endsWith('accept') ? 'POST' : 'GET', p, { json: {} });
            assert.equal(r.status, 400, `${p} → ${r.status}`);
        }
    });

    test('her parametreli route × her bozuk değer × yetkili rol', async () => {
        const bad = [];
        for (const [m, p] of routes) {
            const c = clientFor(p, rc.clients);
            for (const v of BAD) {
                const url = p.replace(/:\w+/g, v);
                const r = await c.request(m, url, m === 'GET' ? {} : { json: {} });
                if (r.status >= 500) bad.push(`${m} ${url} → ${r.status} ${String(r.text).slice(0, 80)}`);
            }
        }
        assert.deepEqual(bad, []);
    });

    test('sayfalama/limit sorgu değerleri: negatif, sıfır, metin, çok büyük', async () => {
        const bad = [];
        const lists = [['buyer', '/api/notifications'], ['buyer', '/api/reviews/seller/1'], ['seller', '/api/reviews/mine'],
            ['courier', '/api/courier/tasks/history'], ['admin', '/api/admin/users'], ['admin', '/api/admin/orders'], ['admin', '/api/admin/all-sellers'],
            ['seller', '/api/orders/seller/orders'], ['seller', '/api/seller/reports/low-stock'], ['buyer', '/api/sellers']];
        for (const [role, p] of lists) {
            for (const qs of ['limit=-5', 'limit=0', 'limit=abc', 'limit=99999999', 'offset=-10', 'page=-1', 'page=0', 'page=abc', 'page=99999999999',
                'threshold=-3', 'limit=1&limit=2', 'status=%00', 'search=%25%27%22']) {
                const r = await rc.clients[role].get(`${p}?${qs}`);
                if (r.status >= 500) bad.push(`${role} ${p}?${qs} → ${r.status} ${String(r.text).slice(0, 80)}`);
            }
        }
        assert.deepEqual(bad, []);
    });
});
