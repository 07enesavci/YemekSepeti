const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { getDomainType, roleAllowedOnDomain, requireRole, enforceRoleDomain } = require('../../middleware/auth');
const { getClientIp, csrfProtection } = require('../../middleware/security');

function mockRes() {
    const res = { statusCode: 200, body: null, redirectedTo: null, headers: {} };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (b) => { res.body = b; return res; };
    res.redirect = (a, b) => { res.redirectedTo = b || a; return res; };
    res.locals = {};
    return res;
}
const reqFor = (host, extra = {}) => ({ headers: { host, ...(extra.headers || {}) }, ...extra });

describe('getDomainType / roleAllowedOnDomain', () => {
    test('tam eşleşme ile domain tipi', () => {
        assert.equal(getDomainType(reqFor('admin.localhost:3000')), 'admin');
        assert.equal(getDomainType(reqFor('partner.localhost')), 'partner');
        assert.equal(getDomainType(reqFor('localhost:3000')), 'buyer');
        assert.equal(getDomainType(reqFor('evlezzetleri.site')), 'buyer');
    });
    test('sahte alt/üst domain admin sayılmaz', () => {
        assert.equal(getDomainType(reqFor('admin.evil.com')), 'unknown');
        assert.equal(getDomainType(reqFor('admin.localhost.evil.com')), 'unknown');
        assert.equal(getDomainType(reqFor('')), 'unknown');
    });
    test('rol-domain matrisi', () => {
        assert.equal(roleAllowedOnDomain('buyer', 'buyer'), true);
        assert.equal(roleAllowedOnDomain('admin', 'buyer'), false);
        assert.equal(roleAllowedOnDomain('seller', 'partner'), true);
        assert.equal(roleAllowedOnDomain('courier', 'partner'), true);
        assert.equal(roleAllowedOnDomain('buyer', 'partner'), false);
        assert.equal(roleAllowedOnDomain('support', 'admin'), true);
        assert.equal(roleAllowedOnDomain('seller', 'admin'), false);
        assert.equal(roleAllowedOnDomain('admin', 'unknown'), false);
    });
});

describe('requireRole', () => {
    test('oturumsuz API isteği 401', () => {
        const res = mockRes();
        let nextCalled = false;
        requireRole('buyer')({ originalUrl: '/api/x', method: 'GET', session: {} }, res, () => { nextCalled = true; });
        assert.equal(res.statusCode, 401);
        assert.equal(nextCalled, false);
    });
    test('oturumsuz sayfa isteği login\'e yönlenir (redirect parametresi encode edilir)', () => {
        const res = mockRes();
        requireRole('buyer')({ originalUrl: '/buyer/cart?x=1&y=2', method: 'GET', session: {} }, res, () => {});
        assert.equal(res.redirectedTo, '/login?redirect=' + encodeURIComponent('/buyer/cart?x=1&y=2'));
    });
    test('yanlış rol 403', () => {
        const res = mockRes();
        requireRole('admin')({ originalUrl: '/api/admin', method: 'GET', session: { isAuthenticated: true, user: { role: 'buyer' } } }, res, () => {});
        assert.equal(res.statusCode, 403);
    });
    test('doğru rol geçer ve req.user set edilir', () => {
        const req = { originalUrl: '/api/x', method: 'POST', session: { isAuthenticated: true, user: { id: 5, role: 'seller' } } };
        let ok = false;
        requireRole(['seller', 'courier'])(req, mockRes(), () => { ok = true; });
        assert.equal(ok, true);
        assert.equal(req.user.id, 5);
    });
});

describe('enforceRoleDomain', () => {
    test('alıcı admin domaininde API çağıramaz', () => {
        const res = mockRes();
        enforceRoleDomain({ ...reqFor('admin.localhost'), originalUrl: '/api/admin/users', session: { user: { role: 'buyer' } } }, res, () => {});
        assert.equal(res.statusCode, 403);
    });
    test('üretimde HTTPS\'e yönlendirir (http downgrade yok)', () => {
        const prev = process.env.NODE_ENV;
        process.env.NODE_ENV = 'production';
        process.env.ADMIN_DOMAIN = 'admin.ornek.com';
        const res = mockRes();
        enforceRoleDomain({ ...reqFor('localhost'), originalUrl: '/', secure: false, session: { user: { role: 'admin' } } }, res, () => {});
        assert.equal(res.redirectedTo, 'https://admin.ornek.com/admin/users');
        process.env.NODE_ENV = prev;
        delete process.env.ADMIN_DOMAIN;
    });
});

describe('getClientIp', () => {
    test('varsayılan: req.ip (X-Forwarded-For\'a körü körüne güvenilmez)', () => {
        delete process.env.RATE_LIMIT_IP_HEADER;
        assert.equal(getClientIp({ ip: '10.0.0.1', headers: { 'x-forwarded-for': '1.2.3.4' }, socket: {} }), '10.0.0.1');
    });
    test('RATE_LIMIT_IP_HEADER tanımlıysa o başlık kullanılır', () => {
        process.env.RATE_LIMIT_IP_HEADER = 'CF-Connecting-IP';
        assert.equal(getClientIp({ ip: '10.0.0.1', headers: { 'cf-connecting-ip': '9.9.9.9' }, socket: {} }), '9.9.9.9');
        assert.equal(getClientIp({ ip: '10.0.0.1', headers: {}, socket: {} }), '10.0.0.1');
        delete process.env.RATE_LIMIT_IP_HEADER;
    });
});

describe('csrfProtection', () => {
    const run = (req) => { const res = mockRes(); let passed = false; csrfProtection(req, res, () => { passed = true; }); return { passed, res }; };
    test('GET serbest ve token üretir', () => {
        const req = { method: 'GET', headers: {}, session: {} };
        assert.equal(run(req).passed, true);
        assert.match(req.session.csrfToken, /^[a-f0-9]{64}$/);
    });
    test('geçerli token ile POST geçer', () => {
        assert.equal(run({ method: 'POST', headers: { 'x-csrf-token': 'abc' }, session: { csrfToken: 'abc' } }).passed, true);
    });
    test('farklı site Origin ile POST reddedilir (oturum olsa bile)', () => {
        const r = run({ method: 'POST', headers: { host: 'evlezzetleri.site', origin: 'https://evil.com' }, session: { user: { id: 1 } } });
        assert.equal(r.passed, false);
        assert.equal(r.res.statusCode, 403);
    });
    test('aynı site alt domain Origin kabul', () => {
        assert.equal(run({ method: 'POST', headers: { host: 'admin.evlezzetleri.site', origin: 'https://evlezzetleri.site' }, session: {} }).passed, true);
    });
    test('Origin/Referer yok + oturum yok → reddedilir', () => {
        assert.equal(run({ method: 'POST', headers: { host: 'x.com' }, session: {} }).passed, false);
    });
    test('bozuk Origin reddedilir', () => {
        assert.equal(run({ method: 'POST', headers: { host: 'x.com', origin: 'null' }, session: { user: {} } }).passed, false);
    });
});
