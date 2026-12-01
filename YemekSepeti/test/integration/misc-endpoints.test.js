/**
 * Push aboneliği, yakın il, yorum yapılabilir siparişler, satıcı profilinde dosya güvenliği ve küçük uçlar.
 */
const { test, describe, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Client } = require('../helpers/client');
const { external } = require('../helpers/externalMock');
const F = require('../helpers/fixtures');

after(() => F.close());
beforeEach(() => external.reset());
const ROOT = path.resolve(__dirname, '..', '..');

async function buyer() {
    const u = await F.createUser();
    const c = new Client(); await c.login(u.email);
    return { u, c };
}
async function seller() {
    const s = await F.createSeller();
    const c = new Client('partner'); await c.login(s.email);
    return { s, c };
}
async function deliveredOrder(userId, sellerId, status = 'delivered') {
    return (await F.q(
        `INSERT INTO orders (order_number, user_id, seller_id, status, delivery_type, payment_method, subtotal, delivery_fee, discount_amount, total_amount, delivered_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pickup', 'cash', 100, 0, 0, 100, NOW(), NOW(), NOW())`, ['M' + F.uid(), userId, sellerId, status])).insertId;
}

describe('push aboneliği', () => {
    const sub = (endpoint = `https://fcm.googleapis.com/fcm/send/${F.uid()}`) => ({ endpoint, keys: { p256dh: 'p', auth: 'a' } });
    const count = async (id) => (await F.q('SELECT id FROM push_subscriptions WHERE user_id = ?', [id])).length;
    test('abone ol → yalnızca kendi aboneliğini kaldırabilir', async () => {
        const a = await buyer(); const b = await buyer();
        const s = sub();
        assert.equal((await a.c.post('/api/push/subscribe', s)).status, 200);
        await b.c.post('/api/push/unsubscribe', { endpoint: s.endpoint });
        assert.equal(await count(a.u.id), 1, 'başkasının aboneliği silindi');
        assert.equal((await a.c.post('/api/push/unsubscribe', { endpoint: s.endpoint })).status, 200);
        assert.equal(await count(a.u.id), 0);
        assert.equal((await a.c.post('/api/push/unsubscribe', {})).status, 400);
        assert.equal((await a.c.post('/api/push/unsubscribe', { endpoint: ['x', 'y'] })).status, 400);
    });
    test('SSRF: yalnızca bilinen push servisleri kabul edilir', async () => {
        const { u, c } = await buyer();
        for (const e of ['http://fcm.googleapis.com/x', 'https://localhost/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://169.254.169.254/latest',
            'https://0.0.0.0/x', 'https://10.1.1.1/x', 'https://2130706433/x', 'https://evil.example/x', 'https://fcm.googleapis.com.evil.example/x', 'https://user@fcm.googleapis.com:8443/x']) {
            assert.equal((await c.post('/api/push/subscribe', sub(e))).status, 400, e);
        }
        for (const e of ['https://updates.push.services.mozilla.com/wpush/v2/a', 'https://wns2-par02p.notify.windows.com/w/?token=a', 'https://web.push.apple.com/a']) {
            assert.equal((await c.post('/api/push/subscribe', sub(e + F.uid()))).status, 200, e);
        }
        assert.equal(await count(u.id), 3);
    });
    test('test bildirimi ve anonim erişim', async () => {
        const { c } = await buyer();
        const r = await c.post('/api/push/test', {});
        assert.equal(r.status, 200, r.text);
        assert.equal(r.body.result.sent, 0);
        for (const p of ['subscribe', 'unsubscribe', 'test']) assert.equal((await new Client().post(`/api/push/${p}`, sub())).status, 401, p);
        assert.ok((await new Client().get('/api/push/public-key')).body.publicKey);
    });
});

describe('yakın il', () => {
    const near = (q) => new Client().get(`/api/address/near-city?${q}`);
    test('servis yanıtı kullanılır', async () => {
        await external.set('reverse', { address: { province: 'İstanbul', town: 'Kadıköy', suburb: 'Moda', road: 'Sahil Yolu' } });
        const r = await near('lat=40.98&lng=29.02');
        assert.equal(r.status, 200, r.text);
        assert.deepEqual([r.body.il, r.body.ilce, r.body.mahalle, r.body.cadde], ['İstanbul', 'Kadıköy', 'Moda', 'Sahil Yolu']);
    });
    test('servis çökükse en yakın il merkezine düşer', async () => {
        const r = await near('lat=39.92&lng=32.85');
        assert.equal(r.status, 200, r.text);
        assert.equal(r.body.il, 'Ankara');
    });
    test('geçersiz koordinat 400, dış servise gidilmez', async () => {
        for (const q of ['lat=abc&lng=1', '', 'lat=999&lng=29', 'lat=41&lng=-999', 'lat=Infinity&lng=1']) {
            assert.equal((await near(q)).status, 400, q);
        }
        assert.equal((await external.calls()).length, 0);
    });
});

describe('yorum yapılabilir siparişler', () => {
    test('reviewable: yalnızca kendi, teslim edilmiş ve yorumsuz siparişler', async () => {
        const { u, c } = await buyer(); const other = await buyer(); const { s } = await seller();
        const fresh = await deliveredOrder(u.id, s.sellerId);
        const reviewed = await deliveredOrder(u.id, s.sellerId);
        await deliveredOrder(u.id, s.sellerId, 'cancelled');
        await deliveredOrder(other.u.id, s.sellerId);
        assert.equal((await c.post(`/api/buyer/orders/${reviewed}/review`, { rating: 5, comment: 'iyi' })).status, 200);
        const r = await c.get(`/api/orders/reviewable?seller_id=${s.sellerId}`);
        assert.deepEqual(r.body.orders.map((o) => o.order_id), [fresh]);
        assert.deepEqual((await c.get('/api/orders/reviewable')).body.orders, []);
        const d = await c.get('/api/buyer/reviews/delivered-orders');
        assert.equal(d.status, 200, d.text);
        assert.deepEqual(Object.fromEntries(d.body.orders.map((o) => [o.id, o.hasReview])), { [fresh]: false, [reviewed]: true });
    });
    test('yorum metni olmayan tipte ise 400; aynı siparişe eşzamanlı iki yorum yazılamaz', async () => {
        const { u, c } = await buyer(); const { s } = await seller();
        const id = await deliveredOrder(u.id, s.sellerId);
        assert.equal((await c.post(`/api/buyer/orders/${id}/review`, { rating: 5, comment: { a: 1 } })).status, 400);
        await Promise.all([1, 2, 3].map(() => c.post(`/api/buyer/orders/${id}/review`, { rating: 5, comment: 'x' })));
        assert.equal((await F.q('SELECT id FROM reviews WHERE order_id = ?', [id])).length, 1);
    });
    test('anonim erişemez', async () => {
        assert.equal((await new Client().get('/api/orders/reviewable?seller_id=1')).status, 401);
        assert.equal((await new Client().get('/api/buyer/reviews/delivered-orders')).status, 401);
    });
});

describe('satıcı profili: dosya güvenliği', () => {
    for (const key of ['logoUrl', 'bannerUrl']) {
        test(`${key} ile uploads dışındaki dosya silinemez`, async () => {
            const { c } = await seller();
            const victim = path.join(ROOT, 'logs', `kurban-${F.uid()}.txt`);
            fs.writeFileSync(victim, 'x');
            for (const p of [`/../logs/${path.basename(victim)}`, `/uploads/../../logs/${path.basename(victim)}`, `/uploads\\..\\..\\logs\\${path.basename(victim)}`]) {
                await c.put('/api/seller/profile', { [key]: p });
                await c.put('/api/seller/profile', { [key]: null });
                assert.ok(fs.existsSync(victim), `${p} sunucudan dosya sildi`);
            }
            fs.unlinkSync(victim);
        });
        test(`${key} ile başka satıcının görseli veya kimlik belgesi silinemez`, async () => {
            const { c } = await seller(); const other = await seller();
            for (const rel of [`/uploads/sellers/${other.s.sellerId}/logo-${F.uid()}.png`, `/uploads/merchants/idCard-${F.uid()}.png`]) {
                const file = path.join(ROOT, 'public', rel);
                fs.mkdirSync(path.dirname(file), { recursive: true });
                fs.writeFileSync(file, 'x');
                await c.put('/api/seller/profile', { [key]: rel });
                await c.put('/api/seller/profile', { [key]: null });
                assert.ok(fs.existsSync(file), rel);
                fs.unlinkSync(file);
            }
        });
    }
    test('kendi görselini kaldırınca dosya silinir', async () => {
        const { s, c } = await seller();
        const rel = `/uploads/sellers/${s.sellerId}/logo-${F.uid()}.png`;
        fs.mkdirSync(path.dirname(path.join(ROOT, 'public', rel)), { recursive: true });
        fs.writeFileSync(path.join(ROOT, 'public', rel), 'x');
        await F.q('UPDATE sellers SET logo_url = ? WHERE id = ?', [rel, s.sellerId]);
        assert.equal((await c.put('/api/seller/profile', { logoUrl: null })).status, 200);
        assert.equal(fs.existsSync(path.join(ROOT, 'public', rel)), false);
    });
    test('yemek görseli ve profil görseli: izin verilmeyen yol 400', async () => {
        const { c } = await seller();
        assert.equal((await c.put('/api/seller/profile', { logoUrl: 'https://cdn.example/x.png' })).status, 200);
        for (const u of ['/../x', '/uploads/merchants/a.png', '//evil/x.png', 'javascript:alert(1)', '/uploads/sellers/1/../../x']) {
            assert.equal((await c.put('/api/seller/profile', { logoUrl: u })).status, 400, u);
        }
    });
});

describe('satıcı paneli: ödenmemiş siparişler görünmez', () => {
    test('dashboard son siparişler ve kazanç sayısı', async () => {
        const { s, c } = await seller(); const { u } = await buyer();
        await deliveredOrder(u.id, s.sellerId, 'awaiting_payment');
        await deliveredOrder(u.id, s.sellerId, 'payment_failed');
        const ok = await deliveredOrder(u.id, s.sellerId);
        assert.deepEqual((await c.get('/api/seller/dashboard')).body.recentOrders.map((o) => o.id), [ok]);
        assert.equal((await c.get('/api/seller/earnings?period=month')).body.stats.totalOrders, 1);
    });
});

describe('satıcı: davet ve e-posta', () => {
    test('belge göndermemiş kurye hesabı davetle ONAYLI kurye olmaz', async () => {
        const { s, c } = await seller();
        await F.q('UPDATE sellers SET has_own_couriers = 1 WHERE id = ?', [s.sellerId]);
        const k = await F.createUser({ role: 'courier' });
        assert.equal((await c.post('/api/seller/own-couriers', { email: k.email })).status, 400);
        assert.equal(await F.one('SELECT id FROM couriers WHERE user_id = ?', [k.id]), null, 'admin onayı atlandı / belge yükleme engellendi');
        const kc = new Client('partner'); await kc.login(k.email);
        assert.equal((await kc.get('/api/courier/profile')).status, 403);
    });
    test('metin olmayan e-posta 400', async () => {
        const { s, c } = await seller();
        await F.q('UPDATE sellers SET has_own_couriers = 1 WHERE id = ?', [s.sellerId]);
        assert.equal((await c.post('/api/seller/own-couriers', { email: ['a@b.co'] })).status, 400);
        assert.equal((await c.put('/api/seller/profile', { email: ['a@b.co'] })).status, 400);
    });
    test('kupon listesi: kısıtlı kuponun satıcı kimlikleri dizi döner', async () => {
        const { s, c } = await seller();
        const cp = await F.createCoupon({ sellerIds: [s.sellerId] });
        const r = await c.get('/api/seller/coupons');
        assert.deepEqual(r.body.coupons.find((x) => x.id === cp.id).applicableSellerIds, [s.sellerId]);
        const b = await buyer();
        const w = await b.c.get('/api/buyer/wallet');
        assert.deepEqual(w.body.data.coupons.find((x) => x.id === cp.id).applicableSellers.map((x) => x.id), [s.sellerId]);
    });
});
