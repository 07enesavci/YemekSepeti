/**
 * Sahte dış servisler (Google OAuth, Nominatim). Testler internete çıkmasın diye uygulama NODE_ENV=test iken
 * buraya yönlenir (bkz. lib/externalUrls.js).
 *   POST /__mock/set { key: 'token'|'userinfo'|'reverse', status, body }  → sonraki yanıtları belirler
 *   GET  /__mock/calls
 */
const http = require('http');

const ROUTES = { '/google/token': 'token', '/google/userinfo': 'userinfo', '/osm/reverse': 'reverse' };
const defaults = () => ({
    token: { status: 200, body: { access_token: 'tok' } },
    userinfo: { status: 200, body: {} },
    reverse: { status: 503, body: {} }
});

function createExternalMock() {
    let state = defaults();
    let calls = [];
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            const path = req.url.split('?')[0];
            const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
            if (path === '/__mock/reset') { state = defaults(); calls = []; return send(200, {}); }
            if (path === '/__mock/calls') return send(200, calls);
            if (path === '/__mock/set') {
                const b = JSON.parse(raw);
                state[b.key] = { status: b.status || 200, body: b.body || {} };
                return send(200, {});
            }
            calls.push({ method: req.method, url: req.url, body: raw });
            const r = state[ROUTES[path]];
            return r ? send(r.status, r.body) : send(404, {});
        });
    });
    return {
        start: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))),
        stop: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); })
    };
}

/** Test sürecinden kontrol */
const base = () => process.env.TEST_EXTERNAL_MOCK_URL;
const external = {
    set: (key, body, status = 200) => fetch(`${base()}/__mock/set`, { method: 'POST', body: JSON.stringify({ key, body, status }) }),
    reset: () => fetch(`${base()}/__mock/reset`, { method: 'POST' }),
    calls: async () => (await fetch(`${base()}/__mock/calls`)).json()
};

module.exports = { createExternalMock, external };
