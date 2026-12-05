const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { forwardHeaders } = require('../encoders')._test;

// Encoder simulado como el de firmware «Server: box»: sólo acepta «Authorization» con mayúscula
let upstream, front, lastRaw;
const listen = (s) => new Promise(ok => s.listen(0, '127.0.0.1', () => ok(s.address().port)));

before(async () => {
    upstream = http.createServer((req, res) => {
        lastRaw = req.rawHeaders;
        const i = req.rawHeaders.indexOf('Authorization');
        const ok = i >= 0 && req.rawHeaders[i + 1] === 'Basic ' + Buffer.from('admin:admin').toString('base64');
        res.writeHead(ok ? 200 : 401, ok ? {} : { 'WWW-Authenticate': 'Digest qop="auth", realm="pbox", nonce="tick"' });
        res.end();
    });
    const enc = { host: '127.0.0.1', web_port: await listen(upstream), https: 0 };
    // Proxy mínimo con las mismas cabeceras que el del panel
    front = http.createServer((req, res) => {
        const { headers } = forwardHeaders(req, enc);
        const p = http.request({ host: enc.host, port: enc.web_port, method: req.method, path: req.url, headers }, (pr) => {
            res.writeHead(pr.statusCode, pr.headers); pr.pipe(res);
        });
        req.pipe(p);
    });
    await listen(front);
});
after(() => { upstream.close(); front.close(); });

const get = (headers) => new Promise((ok, ko) => {
    http.get({ host: '127.0.0.1', port: front.address().port, path: '/', headers }, (r) => { r.resume(); ok(r.statusCode); }).on('error', ko);
});

test('Proxy: «Authorization» sale con mayúscula y el encoder deja entrar', async () => {
    assert.strictEqual(await get({ Authorization: 'Basic ' + Buffer.from('admin:admin').toString('base64') }), 200);
    assert.ok(!lastRaw.includes('authorization'));
});

test('Proxy: quita la cookie del panel, reescribe Host/Origin/Referer sin duplicarlas', async () => {
    const status = await get({
        Authorization: 'Basic ' + Buffer.from('admin:admin').toString('base64'),
        Cookie: 'tsst_sid=secreto; lang=es',
        Origin: 'https://panel.example:2010',
        Referer: 'https://panel.example:2010/index.html?a=1'
    });
    assert.strictEqual(status, 200);
    const h = {};
    for (let i = 0; i < lastRaw.length; i += 2) {
        const k = lastRaw[i].toLowerCase();
        assert.ok(!(k in h), `cabecera duplicada: ${lastRaw[i]}`);
        h[k] = lastRaw[i + 1];
    }
    assert.strictEqual(h.cookie, 'lang=es');
    assert.match(h.host, /^127\.0\.0\.1:\d+$/);
    assert.match(h.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.match(h.referer, /^http:\/\/127\.0\.0\.1:\d+\/index\.html\?a=1$/);
});

test('Proxy: sin cookies propias del equipo no se envía Cookie', async () => {
    await get({ Cookie: 'tsst_sid=secreto' });
    assert.ok(!lastRaw.some(n => n.toLowerCase() === 'cookie'));
});
