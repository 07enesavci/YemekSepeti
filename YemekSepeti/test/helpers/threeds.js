/** 3DS akışını bankanın yaptığı gibi tamamlar: doğrulama sayfasını açar, formu callback'e çerezsiz POST eder. */
const { Client } = require('./client');

async function completeThreeDS(client, response, overrides = {}) {
    if (!response.body || !response.body.requires3ds) throw new Error('requires3ds bekleniyordu: ' + response.text);
    const page = await client.get(response.body.redirectUrl);
    const fields = Object.fromEntries([...page.text.matchAll(/name="(\w+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    const buf = Buffer.from(new URLSearchParams({ ...fields, ...overrides }).toString());
    return new Client().request('POST', '/api/payments/iyzico/3ds/callback', {
        raw: { buf, type: 'application/x-www-form-urlencoded' }, headers: { Origin: 'https://banka.example' }
    });
}

module.exports = { completeThreeDS };
