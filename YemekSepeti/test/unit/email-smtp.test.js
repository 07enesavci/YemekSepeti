/**
 * Gerçek SMTP yolu (nodemailer) — yerel sahte SMTP sunucusuna gönderir.
 * nodemailer sürüm güncellemesinde config/email.js'in hâlâ çalıştığını doğrular.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');

const received = [];
let server;
before(async () => {
    server = net.createServer((sock) => {
        let buf = '', inData = false, msg = { rcpt: [] };
        const send = (l) => sock.write(l + '\r\n');
        send('220 test ESMTP');
        sock.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            let i;
            while ((i = buf.indexOf('\r\n')) >= 0) {
                if (inData) {
                    const end = buf.indexOf('\r\n.\r\n');
                    if (end < 0) return;
                    msg.data = buf.slice(0, end);
                    buf = buf.slice(end + 5);
                    inData = false;
                    received.push(msg);
                    msg = { rcpt: [] };
                    send('250 OK queued');
                    continue;
                }
                const line = buf.slice(0, i); buf = buf.slice(i + 2);
                const cmd = line.slice(0, 4).toUpperCase();
                if (cmd === 'EHLO') send('250-test\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME');
                else if (cmd === 'AUTH') { msg.auth = Buffer.from(line.split(' ')[2] || '', 'base64').toString(); send('235 OK'); }
                else if (cmd === 'MAIL') { msg.from = line; send('250 OK'); }
                else if (cmd === 'RCPT') { msg.rcpt.push(line); send('250 OK'); }
                else if (cmd === 'DATA') { inData = true; send('354 go'); }
                else if (cmd === 'QUIT') { send('221 bye'); sock.end(); }
                else send('250 OK');
            }
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    Object.assign(process.env, {
        EMAIL_HOST: '127.0.0.1', EMAIL_PORT: String(server.address().port), EMAIL_SECURE: 'false',
        EMAIL_USER: 'smtp-user', EMAIL_PASS: 'smtp-pass', EMAIL_FROM: 'no-reply@test.local', EMAIL_FROM_NAME: 'Ev Lezzetleri'
    });
    // delete DEĞİL: config/email.js'deki dotenv.config() silinen anahtarı gerçek .env'den (ör. gmail) geri yükler
    process.env.EMAIL_SERVICE = '';
});
after(() => server.close());

test('doğrulama kodu SMTP ile gider: kimlik doğrulama, alıcı, Türkçe içerik', async () => {
    const { sendVerificationCode } = require('../../config/email');
    const r = await sendVerificationCode('alici@test.local', '482913', 'registration');
    assert.equal(r.success, true, r.error);
    assert.equal(received.length, 1);
    const m = received[0];
    assert.equal(m.auth, '\0smtp-user\0smtp-pass');
    assert.match(m.rcpt[0], /alici@test\.local/);
    assert.match(m.from, /no-reply@test\.local/);
    assert.match(m.data, /482913/);
    assert.match(m.data, /^From: Ev Lezzetleri <no-reply@test\.local>/m);
    assert.match(m.data, /Content-Type: text\/html; charset=utf-8/i);
});

test('başlık enjeksiyonu: konu/alıcıdaki satır sonu yeni başlık açmaz', async () => {
    const { sendEmail } = require('../../config/email');
    const before = received.length;
    await sendEmail('kurban@test.local\r\nBcc: saldirgan@evil.test', 'Konu\r\nBcc: saldirgan@evil.test', '<p>x</p>');
    for (const m of received.slice(before)) {
        assert.ok(!m.rcpt.some((r) => /evil/.test(r)), 'Bcc enjekte edildi');
        assert.doesNotMatch(m.data, /^Bcc:/mi);
    }
});

test('HTML enjeksiyonu: satıcı/kullanıcı verisi e-posta şablonunda etiket olarak yorumlanmaz', async () => {
    const { sendPickupReadyEmail, sendFeedbackConfirmationEmail } = require('../../config/email');
    const evil = '<a href="https://evil.test/giris">Hesabınızı doğrulayın</a>';
    const before = received.length;
    await sendPickupReadyEmail('alici@test.local', 'ORD-1', evil);
    await sendFeedbackConfirmationEmail('alici@test.local', 42, evil);
    const sent = received.slice(before);
    assert.equal(sent.length, 2);
    for (const m of sent) {
        // quoted-printable satır kırmalarını (=\r\n) birleştirip içeriğe bak
        const body = m.data.replace(/=\r\n/g, '').replace(/=3D/g, '=');
        assert.doesNotMatch(body, /<a href="https:\/\/evil\.test/, 'satıcı verisi link olarak gömüldü');
        assert.match(body, /&lt;a href=&quot;https:\/\/evil\.test/);
    }
});
