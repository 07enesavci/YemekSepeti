/**
 * Satıcının kendi kuryesini ataması ve kuryenin atanan görevi kabul/red etmesi.
 */
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('../helpers/client');
const F = require('../helpers/fixtures');

after(() => F.close());

/** Kendi kuryesi olan satıcı + 'ready' durumda teslimat siparişi */
async function setup({ status = 'ready', deliveryType = 'delivery' } = {}) {
    const s = await F.createSeller();
    await F.q('UPDATE sellers SET has_own_couriers = 1 WHERE id = ?', [s.sellerId]);
    const k = await F.createCourier();
    await F.q(`UPDATE couriers SET seller_id = ?, invite_status = 'accepted' WHERE id = ?`, [s.sellerId, k.courierId]);
    const meal = await F.createMeal(s.sellerId);
    const u = await F.createUser();
    const addr = await F.createAddress(u.id);
    const buyer = new Client(); await buyer.login(u.email);
    const r = await buyer.post('/api/orders', { cart: F.cartOf([meal]), deliveryType: deliveryType === 'pickup' ? 'pickup' : 'delivery', address: addr.id, paymentMethod: 'cash' });
    const id = r.body.orderId;
    assert.ok(id, r.text);
    await F.q('UPDATE orders SET status = ?, delivery_type = ? WHERE id = ?', [status, deliveryType, id]);
    const seller = new Client('partner'); await seller.login(s.email);
    const courier = new Client('partner'); await courier.login(k.email);
    const assign = (c = seller, courierId = k.courierId) => c.post(`/api/orders/seller/assign-own-courier/${id}`, { courierId });
    const task = () => F.one('SELECT * FROM courier_tasks WHERE order_id = ? ORDER BY id DESC LIMIT 1', [id]);
    const order = () => F.one('SELECT status, courier_id FROM orders WHERE id = ?', [id]);
    return { s, k, id, buyer, seller, courier, assign, task, order };
}
const act = (c, taskId, what) => c.put(`/api/courier/tasks/${taskId}/${what}-assigned`, {});

describe('kendi kuryesini atama', () => {
    test('atama görev kaydı oluşturur ve siparişi kuryeye bağlar', async () => {
        const x = await setup();
        const r = await x.assign();
        assert.equal(r.status, 200, r.text);
        assert.equal((await x.order()).courier_id, x.k.id);
        const t = await x.task();
        assert.ok(t, 'courier_tasks kaydı oluşmadı');
        assert.equal(t.status, 'assigned');
        assert.equal(t.courier_id, x.k.id);
        assert.equal(Number(t.estimated_payout), 10);
    });
    test('hazır olmayan, gel-al ve kargo siparişine atanamaz', async () => {
        for (const o of [{ status: 'preparing' }, { deliveryType: 'pickup' }, { deliveryType: 'cargo' }]) {
            const x = await setup(o);
            assert.equal((await x.assign()).status, 400, JSON.stringify(o));
            assert.equal(await x.task(), null);
        }
    });
    test('kadroda olmayan veya pasif kurye atanamaz; başka satıcının siparişine atanamaz', async () => {
        const x = await setup();
        const stranger = await F.createCourier();
        assert.equal((await x.assign(x.seller, stranger.courierId)).status, 404);
        await F.q('UPDATE couriers SET is_active = 0 WHERE id = ?', [x.k.courierId]);
        assert.equal((await x.assign()).status, 404, 'onaysız/pasif kurye');
        await F.q('UPDATE couriers SET is_active = 1 WHERE id = ?', [x.k.courierId]);
        const y = await setup();
        assert.equal((await x.assign(y.seller, y.k.courierId)).status, 404);
        assert.equal((await x.order()).courier_id, null);
    });
    test('eşzamanlı iki atamadan yalnızca biri başarılı', async () => {
        const x = await setup();
        const rs = await Promise.all([x.assign(), x.assign()]);
        assert.deepEqual(rs.map((r) => r.status).sort(), [200, 400]);
        assert.equal((await F.q('SELECT id FROM courier_tasks WHERE order_id = ?', [x.id])).length, 1);
    });
    test('özellik kapalıysa veya kurye seçilmediyse 400', async () => {
        const x = await setup();
        assert.equal((await x.seller.post(`/api/orders/seller/assign-own-courier/${x.id}`, {})).status, 400);
        await F.q('UPDATE sellers SET has_own_couriers = 0 WHERE id = ?', [x.s.sellerId]);
        assert.equal((await x.assign()).status, 400);
    });
});

describe('kurye: atanan görevi kabul / red', () => {
    test('kabul → teslim al → teslim et uçtan uca', async () => {
        const x = await setup();
        await x.assign();
        const t = await x.task();
        assert.equal((await act(x.courier, t.id, 'accept')).status, 200);
        assert.equal((await x.task()).status, 'on_way');
        assert.equal((await x.courier.put(`/api/courier/tasks/${x.id}/pickup`, {})).status, 200);
        assert.equal((await x.courier.put(`/api/courier/tasks/${x.id}/complete`, {})).status, 200);
        assert.equal((await x.order()).status, 'delivered');
        assert.equal((await x.task()).status, 'delivered');
    });
    test('red siparişi havuza döndürür; aynı kurye yeniden atanabilir', async () => {
        const x = await setup();
        await x.assign();
        assert.equal((await act(x.courier, (await x.task()).id, 'reject')).status, 200);
        assert.deepEqual({ ...(await x.order()) }, { status: 'ready', courier_id: null });
        assert.equal((await x.task()).status, 'cancelled');
        assert.equal((await x.assign()).status, 200, 'red sonrası yeniden atama');
        assert.equal((await x.task()).status, 'assigned');
    });
    test('başkasının görevi kabul/red edilemez', async () => {
        const x = await setup();
        await x.assign();
        const t = await x.task();
        const other = new Client('partner'); await other.login((await F.createCourier()).email);
        assert.equal((await act(other, t.id, 'accept')).status, 404);
        assert.equal((await act(other, t.id, 'reject')).status, 404);
        assert.equal((await act(x.courier, 'abc', 'accept')).status, 400);
        assert.equal((await x.task()).status, 'assigned');
    });
    for (const what of ['accept', 'reject']) {
        test(`${what}: iptal edilmiş sipariş yeniden CANLANMAZ`, async () => {
            const x = await setup();
            await x.assign();
            const t = await x.task();
            // iptal, görev kaydı henüz 'assigned' iken araya girdi
            await F.q(`UPDATE orders SET status = 'cancelled' WHERE id = ?`, [x.id]);
            await act(x.courier, t.id, what);
            assert.equal((await x.order()).status, 'cancelled');
        });
    }
    test('kabul edilmiş görev sonradan reddedilemez', async () => {
        const x = await setup();
        await x.assign();
        const t = await x.task();
        await act(x.courier, t.id, 'accept');
        await act(x.courier, t.id, 'reject');
        assert.equal((await x.order()).courier_id, x.k.id);
        assert.equal((await x.task()).status, 'on_way');
    });
    test('satıcı iptali görevi de kapatır', async () => {
        const x = await setup();
        await x.assign();
        assert.equal((await x.seller.put(`/api/orders/seller/orders/${x.id}/status`, { status: 'cancelled' })).status, 200);
        assert.equal((await x.task()).status, 'cancelled');
        await act(x.courier, (await x.task()).id, 'accept');
        assert.equal((await x.order()).status, 'cancelled');
    });
});

describe('havuz ve teslim alma', () => {
    test('bir satıcıya bağlı kurye başka satıcının siparişini havuzdan alamaz', async () => {
        const x = await setup();
        const y = await setup();
        await F.q('UPDATE sellers SET has_own_couriers = 0 WHERE id = ?', [y.s.sellerId]);
        assert.equal((await x.courier.post(`/api/courier/tasks/${y.id}/accept`, {})).status, 403);
        assert.equal((await y.order()).courier_id, null);
    });
    test('red edilmiş sipariş restoranın başka kuryesi tarafından alınabilir; platform kuryesi alamaz', async () => {
        const x = await setup();
        await x.assign();
        await act(x.courier, (await x.task()).id, 'reject');
        // Kendi kuryesi olan restoranın siparişi ortak havuza düşmez: platform kuryesi göremez/kabul edemez
        const platform = new Client('partner'); await platform.login((await F.createCourier()).email);
        const denied = await platform.post(`/api/courier/tasks/${x.id}/accept`, {});
        assert.equal(denied.status, 403, denied.text);
        assert.equal((await x.order()).courier_id, null);
        const list = await platform.get('/api/courier/available');
        assert.ok(!(list.body.tasks || []).some((t) => t.id === x.id), 'platform kuryesinin havuzunda görünmemeli');
        // Aynı restoranın başka kuryesi alabilir
        const k2 = await F.createCourier();
        await F.q(`UPDATE couriers SET seller_id = ?, invite_status = 'accepted' WHERE id = ?`, [x.s.sellerId, k2.courierId]);
        const own = new Client('partner'); await own.login(k2.email);
        const r = await own.post(`/api/courier/tasks/${x.id}/accept`, {});
        assert.equal(r.status, 200, r.text);
    });
    test('geçmiş: bozuk sayfalama parametreleri 500 vermez ve üst sınır uygulanır', async () => {
        const x = await setup();
        for (const q of ['page=-5&limit=10', 'page=abc&limit=xyz', 'page=1&limit=-1', 'page=1&limit=99999999']) {
            const r = await x.courier.get(`/api/courier/tasks/history?${q}`);
            assert.equal(r.status, 200, q);
            assert.ok(r.body.pagination.limit >= 1 && r.body.pagination.limit <= 100, q);
        }
    });
    test('kargoya verme: iptal edilmiş sipariş kargoya verilemez, metin olmayan firma 400', async () => {
        const x = await setup({ deliveryType: 'cargo' });
        const ship = (b) => x.seller.post(`/api/orders/seller/cargo-ship/${x.id}`, b);
        assert.equal((await ship({ cargoCompany: ['x'] })).status, 400);
        await F.q(`UPDATE orders SET status = 'cancelled' WHERE id = ?`, [x.id]);
        assert.equal((await ship({ cargoCompany: 'Yurtiçi Kargo', cargoTrackingNumber: '123' })).status, 400);
        assert.equal((await x.order()).status, 'cancelled');
    });
});
