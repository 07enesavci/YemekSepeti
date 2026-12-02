/**
 * Kapsama boşlukları — sunucu coverage raporunda hiç çalışmadığı görülen handler ve dallar.
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Client, multipart } = require('../helpers/client');
const F = require('../helpers/fixtures');

const PUBLIC = path.resolve(__dirname, '..', '..', 'public');
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
after(() => F.close());

async function sellerClient(opts) {
    const s = await F.createSeller(opts);
    const c = new Client('partner'); await c.login(s.email);
    return { s, c };
}
async function courierClient() {
    const k = await F.createCourier();
    await F.q(`UPDATE users SET courier_status = 'online' WHERE id = ?`, [k.id]); // varsayılan: pasif
    const c = new Client('partner'); await c.login(k.email);
    return { k, c };
}
async function adminClient(role = 'admin') {
    const u = await F.createUser({ role });
    const c = new Client('admin'); await c.login(u.email);
    return { u, c };
}
/** Kuryeye açık (hazır, kuryesiz, adrese teslim) sipariş */
async function readyOrder(seller, { deliveryFee = 10, lat = null, lng = null } = {}) {
    const u = await F.createUser();
    const a = await F.createAddress(u.id);
    if (lat !== null) await F.q('UPDATE addresses SET latitude = ?, longitude = ? WHERE id = ?', [lat, lng, a.id]);
    const r = await F.q(
        `INSERT INTO orders (order_number, user_id, seller_id, address_id, status, delivery_type, payment_method, subtotal, delivery_fee, discount_amount, total_amount, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'ready', 'delivery', 'cash', 100, ?, 0, ?, UTC_TIMESTAMP(), NOW())`,
        ['T' + F.uid(), u.id, seller.sellerId, a.id, deliveryFee, 100 + deliveryFee]
    );
    return { id: r.insertId, userId: u.id };
}

describe('ücretsiz teslimat (0 TL) her yerde 0 kalır', () => {
    let s;
    before(async () => {
        s = await F.createSeller({ deliveryFee: 0 });
        await F.q('UPDATE sellers SET min_order_amount = 0 WHERE id = ?', [s.sellerId]);
    });
    test('satıcı listesi, satıcı detayı ve favoriler 0 gösterir (15/50 TL değil)', async () => {
        const b = new Client(); await b.login((await F.createUser()).email);
        const list = (await b.get('/api/sellers')).body;
        const row = (list.sellers || list.data || []).find((x) => x.id === s.sellerId);
        assert.ok(row, 'satıcı listede');
        assert.equal(row.deliveryFee, 0);
        assert.equal(row.minOrderAmount, 0);
        const one = (await b.get(`/api/sellers/${s.sellerId}`)).body;
        const detail = one.seller || one.data || one;
        assert.equal(detail.deliveryFee, 0);
        assert.equal(detail.minOrderAmount, 0);
        assert.equal((await b.post(`/api/favorites/${s.sellerId}`, {})).status < 300, true);
        const fav = (await b.get('/api/favorites')).body;
        const f = (fav.favorites || fav.data || []).find((x) => x.id === s.sellerId);
        assert.ok(f, 'favori listede');
        assert.equal(f.deliveryFee, 0);
        assert.equal(f.minOrderAmount, 0);
    });
    test('kurye: havuzda 0 TL görünür, kabulde 0 TL ödeme yazılır (25 TL değil)', async () => {
        const o = await readyOrder(s, { deliveryFee: 0 });
        const { c } = await courierClient();
        const avail = await c.get('/api/courier/available');
        assert.equal(avail.status, 200);
        assert.equal(avail.body.tasks.find((t) => t.id === o.id).payout, 0);
        assert.equal((await c.post(`/api/courier/tasks/${o.id}/accept`, {})).status, 200);
        const task = await F.one('SELECT estimated_payout FROM courier_tasks WHERE order_id = ?', [o.id]);
        assert.equal(parseFloat(task.estimated_payout), 0);
    });
    test('ücretli teslimatta kurye ödemesi teslimat ücretine eşittir', async () => {
        const paid = await F.createSeller({ deliveryFee: 22.5 });
        const o = await readyOrder(paid, { deliveryFee: 22.5 });
        const { c } = await courierClient();
        assert.equal((await c.post(`/api/courier/tasks/${o.id}/accept`, {})).status, 200);
        assert.equal(parseFloat((await F.one('SELECT estimated_payout FROM courier_tasks WHERE order_id = ?', [o.id])).estimated_payout), 22.5);
    });
});

describe('kurye görev mesafesi', () => {
    test('konumu bilinen kurye yakın görevin mesafesini görür, 15 km dışını görmez', async () => {
        const s = await F.createSeller();
        const near = await readyOrder(s, { lat: 40.990, lng: 29.030 });   // Kadıköy
        const far = await readyOrder(s, { lat: 39.925, lng: 32.866 });    // Ankara
        const { c } = await courierClient();
        assert.equal((await c.put('/api/courier/location', { latitude: 40.991, longitude: 29.025 })).status, 200);
        const tasks = (await c.get('/api/courier/available')).body.tasks;
        const n = tasks.find((t) => t.id === near.id);
        assert.ok(n, 'yakın görev listede');
        assert.ok(n.distanceKm >= 0 && n.distanceKm < 2, `mesafe ${n.distanceKm}`);
        assert.equal(tasks.find((t) => t.id === far.id), undefined, '15 km dışı gösterilmez');
        assert.equal((await c.put('/api/courier/location', { latitude: 200, longitude: 0 })).status, 400);
    });
});

describe('yorum yanıtı silme', () => {
    async function reviewWithReply(seller) {
        const u = await F.createUser();
        const a = await F.createAddress(u.id);
        const o = await F.q(
            `INSERT INTO orders (order_number, user_id, seller_id, address_id, status, delivery_type, payment_method, subtotal, delivery_fee, discount_amount, total_amount, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'delivered', 'delivery', 'cash', 90, 10, 0, 100, NOW(), NOW())`, ['T' + F.uid(), u.id, seller.sellerId, a.id]);
        const r = await F.q(`INSERT INTO reviews (order_id, user_id, seller_id, rating, comment, seller_reply, seller_reply_at, is_visible, created_at, updated_at)
                             VALUES (?, ?, ?, 4, 'iyi', 'teşekkürler', NOW(), 1, NOW(), NOW())`, [o.insertId, u.id, seller.sellerId]);
        return r.insertId;
    }
    test('satıcı kendi yanıtını siler; başka satıcı, alıcı ve geçersiz id reddedilir', async () => {
        const { s, c } = await sellerClient();
        const id = await reviewWithReply(s);
        const { c: other } = await sellerClient();
        assert.equal((await other.delete(`/api/reviews/${id}/reply`)).status, 403);
        assert.equal((await c.delete('/api/reviews/0/reply')).status, 400);
        assert.equal((await c.delete('/api/reviews/99999999/reply')).status, 404);
        const b = new Client(); await b.login((await F.createUser()).email);
        assert.equal((await b.delete(`/api/reviews/${id}/reply`)).status, 403);
        assert.equal((await F.one('SELECT seller_reply FROM reviews WHERE id = ?', [id])).seller_reply, 'teşekkürler');
        const r = await c.delete(`/api/reviews/${id}/reply`);
        assert.equal(r.status, 200, r.text);
        const row = await F.one('SELECT seller_reply, seller_reply_at FROM reviews WHERE id = ?', [id]);
        assert.deepEqual([row.seller_reply, row.seller_reply_at], [null, null]);
    });
});

describe('satıcı görsel yüklemeleri (başarılı yol)', () => {
    test('banner yüklenir, profile yazılır; eski banner diskten silinir', async () => {
        const { s, c } = await sellerClient();
        const up = () => c.request('POST', '/api/upload/seller/banner', { raw: multipart([{ name: 'banner', filename: 'b.png', type: 'image/png', content: PNG }]) });
        const first = await up();
        assert.equal(first.status, 200, first.text);
        assert.match(first.body.url, new RegExp(`^/uploads/sellers/${s.sellerId}/banner_`));
        const firstPath = path.join(PUBLIC, first.body.url.slice(1));
        assert.ok(fs.existsSync(firstPath));
        assert.equal((await F.one('SELECT banner_url FROM sellers WHERE id = ?', [s.sellerId])).banner_url, first.body.url);
        const second = await up();
        assert.equal(second.status, 200);
        assert.equal(fs.existsSync(firstPath), false, 'eski banner silinmeli');
        try { fs.unlinkSync(path.join(PUBLIC, second.body.url.slice(1))); } catch (_) {}
    });
    test('yemek görseli yüklenir ve satıcının klasörüne yazılır', async () => {
        const { s, c } = await sellerClient();
        const r = await c.request('POST', '/api/upload/meal/image', { raw: multipart([{ name: 'image', filename: 'm.png', type: 'image/png', content: PNG }]) });
        assert.equal(r.status, 200, r.text);
        assert.match(r.body.url, new RegExp(`^/uploads/sellers/${s.sellerId}/`));
        const p = path.join(PUBLIC, r.body.url.slice(1));
        assert.ok(fs.existsSync(p));
        try { fs.unlinkSync(p); } catch (_) {}
        assert.equal((await c.request('POST', '/api/upload/meal/image', { raw: multipart([], { x: '1' }) })).status, 400, 'dosyasız istek');
    });
    test('onaysız satıcı yükleyemez', async () => {
        const { c } = await sellerClient({ isActive: false });
        const r = await c.request('POST', '/api/upload/meal/image', { raw: multipart([{ name: 'image', filename: 'm.png', type: 'image/png', content: PNG }]) });
        assert.equal(r.status, 403);
    });
});

describe('satıcı kupon güncelleme', () => {
    const body = (code, extra = {}) => ({ code, discountType: 'fixed', discountValue: 15, minOrderAmount: 0, validDays: 7, ...extra });
    test('güncelleme, pasifleştirme, yetki ve kod çakışması', async () => {
        const { c } = await sellerClient();
        const code = 'U' + F.uid().toUpperCase();
        assert.ok([200, 201].includes((await c.post('/api/seller/coupons', body(code))).status));
        const id = (await F.one('SELECT id FROM coupons WHERE code = ?', [code])).id;

        const r = await c.put(`/api/seller/coupons/${id}`, body(code, { discountType: 'percentage', discountValue: 25, isActive: false, validDays: 30 }));
        assert.equal(r.status, 200, r.text);
        const row = await F.one('SELECT discount_type, discount_value, is_active, DATEDIFF(valid_until, valid_from) AS days FROM coupons WHERE id = ?', [id]);
        assert.deepEqual([row.discount_type, parseFloat(row.discount_value), row.is_active, row.days], ['percentage', 25, 0, 30]);

        assert.equal((await c.put(`/api/seller/coupons/${id}`, body(code, { discountType: 'percentage', discountValue: 150 }))).status, 400);
        const taken = await F.createCoupon();
        assert.equal((await c.put(`/api/seller/coupons/${id}`, body(taken.code))).status, 400, 'başka kuponun kodu');

        const { c: other } = await sellerClient();
        assert.equal((await other.put(`/api/seller/coupons/${id}`, body(code))).status, 404);
        assert.equal((await c.put('/api/seller/coupons/99999999', body(code))).status, 404);
    });
});

describe('satıcı kuryesini kadrodan çıkarır', () => {
    test('kendi kuryesi ve bekleyen davet çıkarılır; başka satıcının kuryesi bulunamaz', async () => {
        const { s, c } = await sellerClient();
        await F.q('UPDATE sellers SET has_own_couriers = 1 WHERE id = ?', [s.sellerId]);
        const k = await F.createCourier();
        await F.q('UPDATE couriers SET seller_id = ? WHERE id = ?', [s.sellerId, k.courierId]);
        const { c: other } = await sellerClient();
        assert.equal((await other.delete(`/api/seller/own-couriers/${k.courierId}`)).status, 404);
        const r = await c.delete(`/api/seller/own-couriers/${k.courierId}`);
        assert.equal(r.status, 200, r.text);
        assert.equal((await F.one('SELECT seller_id FROM couriers WHERE id = ?', [k.courierId])).seller_id, null);
        assert.equal((await c.delete(`/api/seller/own-couriers/${k.courierId}`)).status, 404, 'artık kadroda değil');
    });
});

describe('admin: menü ürünü durum değiştirme', () => {
    test('aktif/pasif geçişi; support da yapabilir; olmayan ürün 404', async () => {
        const s = await F.createSeller();
        const meal = await F.createMeal(s.sellerId, { available: true });
        const { c } = await adminClient();
        const r1 = await c.patch(`/api/admin/menu-items/${meal.id}/toggle`, {});
        assert.equal(r1.status, 200, r1.text);
        assert.equal(r1.body.is_available, false);
        assert.equal((await F.one('SELECT is_available FROM meals WHERE id = ?', [meal.id])).is_available, 0);
        const { c: sup } = await adminClient('support');
        assert.equal((await sup.patch(`/api/admin/menu-items/${meal.id}/toggle`, {})).body.is_available, true);
        assert.equal((await c.patch('/api/admin/menu-items/99999999/toggle', {})).status, 404);
    });
});

describe('admin raporları', () => {
    test('özet sayıları siparişleri yansıtır', async () => {
        const { c } = await adminClient();
        const before = (await c.get('/api/admin/reports/summary')).body.summary;
        const s = await F.createSeller();
        const u = await F.createUser();
        const a = await F.createAddress(u.id);
        await F.q(`INSERT INTO orders (order_number, user_id, seller_id, address_id, status, delivery_type, payment_method, subtotal, delivery_fee, discount_amount, total_amount, created_at, updated_at)
                   VALUES (?, ?, ?, ?, 'delivered', 'delivery', 'cash', 40, 10, 0, 50, NOW(), NOW())`, ['T' + F.uid(), u.id, s.sellerId, a.id]);
        const r = await c.get('/api/admin/reports/summary');
        assert.equal(r.status, 200, r.text);
        const after = r.body.summary;
        assert.equal(after.totalOrders, before.totalOrders + 1);
        assert.equal(after.deliveredOrders, before.deliveredOrders + 1);
        assert.equal(Math.round((after.totalRevenue - before.totalRevenue) * 100), 5000);
        for (const k of ['ordersToday', 'ordersThisWeek', 'activeSellers', 'activeCouriers', 'totalUsers']) assert.equal(typeof after[k], 'number', k);
    });
    test('Excel dışa aktarma: geçerli dosya, ters aralık 400, support 403', async () => {
        const { c } = await adminClient();
        const x = await c.get('/api/admin/reports/export');
        assert.equal(x.status, 200, x.text);
        assert.equal(x.buffer.slice(0, 2).toString(), 'PK');
        assert.match(x.headers['content-disposition'] || '', /attachment/);
        assert.equal((await c.get('/api/admin/reports/export?startDate=2026-05-10&endDate=2026-05-01')).status, 400);
        const { c: sup } = await adminClient('support');
        assert.equal((await sup.get('/api/admin/reports/export')).status, 403);
    });
});

describe('satıcı listesi filtreleri', () => {
    let a, b, c;
    before(async () => {
        a = await F.createSeller();
        b = await F.createSeller();
        const tag = F.uid();
        await F.q(`UPDATE sellers SET shop_name = ?, rating = 4.8, min_order_amount = 30, uzak_mesafe_enabled = 1, location = 'Çankaya, Ankara' WHERE id = ?`, [`Filtre ${tag} Mantı`, a.sellerId]);
        await F.q(`UPDATE sellers SET shop_name = ?, rating = 2.0, min_order_amount = 300, uzak_mesafe_enabled = 0, location = 'Kadıköy, İstanbul' WHERE id = ?`, [`Filtre ${tag} Döner`, b.sellerId]);
        a.tag = tag;
        c = new Client();
    });
    const ids = async (qs) => {
        const r = await c.get(`/api/sellers?${qs}`);
        assert.equal(r.status, 200, `${qs} → ${r.status} ${r.text}`);
        return (r.body.sellers || r.body.data || []).map((x) => x.id);
    };
    test('arama, puan, minimum sipariş, uzak mesafe ve konum', async () => {
        const both = await ids(`q=${encodeURIComponent('Filtre ' + a.tag)}`);
        assert.ok(both.includes(a.sellerId) && both.includes(b.sellerId));
        const manti = await ids(`q=${encodeURIComponent(a.tag + ' mantı')}`);
        assert.ok(manti.includes(a.sellerId) && !manti.includes(b.sellerId));
        const rated = await ids('rating=4.5');
        assert.ok(rated.includes(a.sellerId) && !rated.includes(b.sellerId));
        const cheap = await ids('min_order=50');
        assert.ok(cheap.includes(a.sellerId) && !cheap.includes(b.sellerId));
        const uzak = await ids('uzak_mesafe=true');
        assert.ok(uzak.includes(a.sellerId) && !uzak.includes(b.sellerId));
        const ank = await ids(`location=${encodeURIComponent('ankara')}`);
        assert.ok(ank.includes(a.sellerId) && !ank.includes(b.sellerId));
    });
    test('alıcı konumu verilince yakından uzağa sıralanır', async () => {
        const list = await ids(`q=${encodeURIComponent('Filtre ' + a.tag)}&userLat=39.92&userLng=32.85`);
        assert.ok(list.indexOf(a.sellerId) < list.indexOf(b.sellerId), 'Ankara satıcısı önce');
    });
    test('tekrarlanan veya bozuk parametreler 500 vermez', async () => {
        await ids('location=a&location=b');
        await ids('q=x&q=y');
        await ids('rating=abc&min_order=-5');
    });
});

describe('teslimat bağlamı: il/ilçe eşleştirme', () => {
    const ctx = (body) => new Client().post('/api/address/delivery-context', { mahalle: 'Merkez Mah.', ...body });
    test('büyük/küçük harf, birleşik ve önekli ilçe adları eşleşir', async () => {
        for (const [il, ilce] of [['istanbul', 'kadıköy'], ['İstanbul', 'Kadıköy / Moda'], ['İstanbul', 'Moda, Kadıköy'],
            ['İstanbul', 'İstanbul Kadıköy'], ['Ankara', 'Çankaya İlçesi'], ['Kadıköy', 'İstanbul']]) {
            const r = await ctx({ il, ilce });
            assert.equal(r.status, 200, `${il} / ${ilce} → ${r.text}`);
        }
    });
    test('eşleşmeyen ilçe reddedilir; GPS varsa il merkezine düşer', async () => {
        assert.equal((await ctx({ il: 'Ankara', ilce: 'Kadıköy' })).status, 400);
        assert.equal((await ctx({ il: 'Yokil', ilce: 'Yokilçe' })).status, 400);
        const r = await ctx({ il: 'Ankara', ilce: 'Bilinmeyen', lat: 39.92, lng: 32.85 });
        assert.equal(r.status, 200, r.text);
        assert.equal((await ctx({ il: 'Ankara', ilce: '' })).status, 400, 'zorunlu alan');
    });
});

describe('CORS preflight', () => {
    test('izinli origin için tüm kullanılan metotlar (PATCH dahil) bildirilir; yabancı origin yansıtılmaz', async () => {
        const c = new Client('admin');
        const r = await c.request('OPTIONS', '/api/admin/menu-items/1/toggle', {
            headers: { 'Access-Control-Request-Method': 'PATCH', 'Access-Control-Request-Headers': 'content-type,x-csrf-token' }
        });
        assert.equal(r.status, 200);
        for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) assert.match(r.headers['access-control-allow-methods'], new RegExp(`\\b${m}\\b`));
        assert.equal(r.headers['access-control-allow-origin'], `http://${c.host}`);
        const evil = await c.request('OPTIONS', '/api/auth/me', { origin: false, headers: { Origin: 'https://evil.example' } });
        assert.equal(evil.headers['access-control-allow-origin'], undefined);
    });
});
