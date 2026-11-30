/**
 * Test HTTP istemcisi: cookie saklar, Host/Origin başlıklarını (buyer/partner/admin domain) ayarlar.
 */
const http = require('http');

const BASE = new URL(process.env.TEST_BASE_URL || 'http://127.0.0.1:3999');
const HOSTS = { buyer: 'localhost', partner: 'partner.localhost', admin: 'admin.localhost' };

class Client {
    constructor(domain = 'buyer') {
        this.domain = domain;
        this.cookies = {};
    }

    get host() {
        return `${HOSTS[this.domain] || this.domain}:${BASE.port}`;
    }

    cookieHeader() {
        return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    }

    request(method, path, { json, raw, headers = {}, origin = true } = {}) {
        return new Promise((resolve, reject) => {
            const h = { Host: this.host };
            if (origin) h.Origin = `http://${this.host}`;
            Object.assign(h, headers);
            const c = this.cookieHeader();
            if (c) h.Cookie = c;
            let data = null;
            if (raw) {
                data = raw.buf;
                h['Content-Type'] = raw.type;
            } else if (json !== undefined) {
                data = Buffer.from(JSON.stringify(json));
                h['Content-Type'] = 'application/json';
            }
            if (data) h['Content-Length'] = data.length;
            const req = http.request({ host: BASE.hostname, port: BASE.port, method, path, headers: h }, (res) => {
                const chunks = [];
                res.on('data', (d) => chunks.push(d));
                res.on('end', () => {
                    for (const sc of res.headers['set-cookie'] || []) {
                        const [pair] = sc.split(';');
                        const idx = pair.indexOf('=');
                        const name = pair.slice(0, idx).trim();
                        const value = pair.slice(idx + 1).trim();
                        if (/expires=Thu, 01 Jan 1970/i.test(sc) || value === '') delete this.cookies[name];
                        else this.cookies[name] = value;
                    }
                    const buffer = Buffer.concat(chunks);
                    const text = buffer.toString('utf8');
                    let body = null;
                    try { body = JSON.parse(text); } catch (_) {}
                    resolve({ status: res.statusCode, headers: res.headers, body, text, buffer });
                });
            });
            req.on('error', reject);
            if (data) req.write(data);
            req.end();
        });
    }

    get(path, opts) { return this.request('GET', path, opts); }
    post(path, json, opts = {}) { return this.request('POST', path, { ...opts, json }); }
    put(path, json, opts = {}) { return this.request('PUT', path, { ...opts, json }); }
    patch(path, json, opts = {}) { return this.request('PATCH', path, { ...opts, json }); }
    delete(path, json, opts = {}) { return this.request('DELETE', path, { ...opts, json }); }

    async login(email, password = 'Test1234!') {
        const r = await this.post('/api/auth/login', { email, password });
        if (r.status !== 200) throw new Error(`login başarısız (${email}): ${r.status} ${r.text}`);
        return r.body;
    }
}

function multipart(files, fields = {}) {
    const boundary = '----ystest' + Date.now() + Math.random().toString(16).slice(2);
    const parts = [];
    for (const [name, value] of Object.entries(fields)) {
        parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
    }
    for (const f of files) {
        parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`));
        parts.push(Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content));
        parts.push(Buffer.from('\r\n'));
    }
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    return { buf: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
}

module.exports = { Client, multipart, BASE };
