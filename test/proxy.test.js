const test = require('node:test'), assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const crypto = require('node:crypto');
const { parseProxy, cleanList, firefoxProxyPrefs, fetchViaProxy, proxyFetch } = require('../src/proxy');

// ---- a self-signed cert for the local HTTPS target ----
function derLen(n) { if (n < 128) return Buffer.from([n]); const b = []; while (n > 0) { b.unshift(n & 0xff); n >>= 8; } return Buffer.from([0x80 | b.length, ...b]); }
function der(tag, c) { return Buffer.concat([Buffer.from([tag]), derLen(c.length), c]); }
function derInt(n) { let h = n.toString(16); if (h.length % 2) h = '0' + h; let b = Buffer.from(h, 'hex'); if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]); return der(0x02, b); }
function derOid(oid) { const p = oid.split('.').map(Number); const out = [p[0] * 40 + p[1]]; for (let i = 2; i < p.length; i++) { let v = p[i]; const bytes = [v & 0x7f]; v >>= 7; while (v > 0) { bytes.unshift((v & 0x7f) | 0x80); v >>= 7; } out.push(...bytes); } return der(0x06, Buffer.from(out)); }
function derBit(b) { return der(0x03, Buffer.concat([Buffer.from([0]), b])); }
function makeCert() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pub = publicKey.export({ type: 'spki', format: 'der' });
  const sigAlg = der(0x30, Buffer.concat([derOid('1.2.840.113549.1.1.11'), der(0x05, Buffer.alloc(0))]));
  const name = der(0x30, Buffer.concat([der(0x31, Buffer.concat([der(0x30, Buffer.concat([derOid('2.5.4.3'), der(0x0c, Buffer.from('localhost', 'ascii'))]))]))]));
  const validity = der(0x30, Buffer.concat([der(0x17, Buffer.from('20240101000000Z', 'ascii')), der(0x17, Buffer.from('20340101000000Z', 'ascii'))]));
  const tbs = der(0x30, Buffer.concat([derInt(123456789), sigAlg, name, validity, name, pub]));
  const sig = crypto.sign('sha256', tbs, privateKey);
  const cert = der(0x30, Buffer.concat([tbs, sigAlg, derBit(sig)]));
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert: '-----BEGIN CERTIFICATE-----\n' + cert.toString('base64').replace(/(.{64})/g, '$1\n') + '\n-----END CERTIFICATE-----\n' };
}

function startHttpTarget() {
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ method: req.method, body: b, url: req.url })); });
  });
  return new Promise((res) => server.listen(0, '127.0.0.1', () => { server.unref(); res({ port: server.address().port, close: () => server.close() }); }));
}
function startHttpsTarget({ key, cert }) {
  const server = https.createServer({ key, cert }, (req, res) => { res.writeHead(200); res.end('secure'); });
  return new Promise((res) => server.listen(0, '127.0.0.1', () => { server.unref(); res({ port: server.address().port, close: () => server.close() }); }));
}
function startConnectProxy() {
  const sockets = new Set();
  const connects = [];
  let forwarded = Buffer.alloc(0);
  const server = http.createServer();
  server.on('connect', (req, clientSocket, head) => {
    sockets.add(clientSocket); clientSocket.on('close', () => sockets.delete(clientSocket));
    connects.push(req.url);
    const [h, p] = req.url.split(':');
    const up = net.connect(Number(p), h, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      up.write(head); up.pipe(clientSocket); clientSocket.pipe(up);
      clientSocket.on('data', (d) => { forwarded = Buffer.concat([forwarded, d]); });
    });
    sockets.add(up); up.on('close', () => sockets.delete(up));
    up.on('error', () => clientSocket.destroy());
  });
  return new Promise((res) => server.listen(0, '127.0.0.1', () => { server.unref(); res({ port: server.address().port, connects, get forwarded() { return forwarded.toString('latin1'); }, close: () => { for (const s of sockets) s.destroy(); server.close(); } }); }));
}
function startSocks5(targetHost, targetPort) {
  const sockets = new Set();
  const connects = [];
  let forwarded = Buffer.alloc(0);
  const server = net.createServer((client) => {
    sockets.add(client); client.on('close', () => sockets.delete(client));
    let stage = 0, buf = Buffer.alloc(0);
    client.on('data', function onData(d) {
      buf = Buffer.concat([buf, d]);
      if (stage === 0) {
        if (buf.length < 2 || buf.length < 2 + buf[1]) return;
        buf = buf.subarray(2 + buf[1]);
        client.write(Buffer.from([0x05, 0x00]));
        stage = 1;
      } else if (stage === 1) {
        if (buf.length < 4) return;
        const atyp = buf[3]; let host, headerLen;
        if (atyp === 0x01) { if (buf.length < 10) return; host = buf.subarray(4, 8).join('.'); headerLen = 10; }
        else if (atyp === 0x03) { headerLen = 5 + buf[4] + 2; if (buf.length < headerLen) return; host = buf.subarray(5, 5 + buf[4]).toString(); }
        else { client.destroy(); return; }
        const port = buf.readUInt16BE(headerLen - 2);
        const extra = buf.subarray(headerLen);
        client.removeListener('data', onData);
        connects.push(`${host}:${port}`);
        const up = net.connect(port, host, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          if (extra.length) up.write(extra);
          client.pipe(up); up.pipe(client);
          client.on('data', (d) => { forwarded = Buffer.concat([forwarded, d]); });
        });
        sockets.add(up); up.on('close', () => sockets.delete(up));
        up.on('error', () => client.destroy());
      }
    });
  });
  return new Promise((res) => server.listen(0, '127.0.0.1', () => { server.unref(); res({ port: server.address().port, connects, get forwarded() { return forwarded.toString('latin1'); }, close: () => { for (const s of sockets) s.destroy(); server.close(); } }); }));
}

test('parseProxy understands the supported forms', () => {
  assert.deepEqual(parseProxy('1.2.3.4:8080'), { scheme: 'http', host: '1.2.3.4', port: 8080, username: '', password: '' });
  assert.deepEqual(parseProxy('1.2.3.4:80'), { scheme: 'http', host: '1.2.3.4', port: 80, username: '', password: '' });   // 80 is the URL default and used to vanish
  assert.deepEqual(parseProxy('1.2.3.4:443'), { scheme: 'http', host: '1.2.3.4', port: 443, username: '', password: '' });
  assert.deepEqual(parseProxy('http://u:p@h:3128'), { scheme: 'http', host: 'h', port: 3128, username: 'u', password: 'p' });
  assert.deepEqual(parseProxy('https://h:8443'), { scheme: 'https', host: 'h', port: 8443, username: '', password: '' });
  assert.deepEqual(parseProxy('socks5://u:p@h:1080'), { scheme: 'socks5', host: 'h', port: 1080, username: 'u', password: 'p' });
  assert.deepEqual(parseProxy('socks://h:1080'), { scheme: 'socks5', host: 'h', port: 1080, username: '', password: '' });
  assert.deepEqual(parseProxy('1.2.3.4:8080:user:pa55'), { scheme: 'http', host: '1.2.3.4', port: 8080, username: 'user', password: 'pa55' });   // host:port:user:pass (Webshare)
  assert.deepEqual(parseProxy('1.2.3.4:8080:user:pa:ss'), { scheme: 'http', host: '1.2.3.4', port: 8080, username: 'user', password: 'pa:ss' });
  assert.equal(parseProxy('1.2.3.4:99999:user:pass'), null);
  assert.equal(parseProxy(''), null);
  assert.equal(parseProxy('http://'), null);
  assert.equal(parseProxy('ftp://h:21'), null);
  assert.equal(parseProxy('::::'), null);
  assert.equal(parseProxy('junk'), null);   // scheme-less entries need a port
});
test('cleanList trims and drops empty lines', () => {
  assert.deepEqual(cleanList(['  a ', '', 'b', null, '  ']), ['a', 'b']);
});
test('firefoxProxyPrefs writes full prefs for direct, http and socks5', () => {
  const direct = firefoxProxyPrefs(null).join('\n');
  assert.match(direct, /"network\.proxy\.type", 0/);
  assert.match(direct, /"network\.proxy\.http", ""/);
  const hp = firefoxProxyPrefs(parseProxy('http://h:8080')).join('\n');
  assert.match(hp, /"network\.proxy\.type", 1/);
  assert.match(hp, /"network\.proxy\.http", "h"/);
  assert.match(hp, /"network\.proxy\.http_port", 8080/);
  assert.match(hp, /"network\.proxy\.ssl", "h"/);
  assert.match(hp, /"network\.proxy\.share_proxy_settings", true/);
  const sp = firefoxProxyPrefs(parseProxy('socks5://h:1080')).join('\n');
  assert.match(sp, /"network\.proxy\.socks", "h"/);
  assert.match(sp, /"network\.proxy\.socks_port", 1080/);
  assert.match(sp, /"network\.proxy\.socks_remote_dns", true/);
  assert.match(sp, /"network\.proxy\.http", ""/);
});
test('fetchViaProxy without a proxy goes direct', async () => {
  const target = await startHttpTarget();
  const r = await fetchViaProxy(`http://127.0.0.1:${target.port}/a?b=1`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"x":1}' });
  assert.equal(r.status, 200);
  assert.equal(r.proxy, null);
  const j = JSON.parse(await r.text());
  assert.equal(j.method, 'POST');
  assert.equal(j.body, '{"x":1}');
  target.close();
});
test('fetchViaProxy tunnels http through an http proxy', async () => {
  const target = await startHttpTarget();
  const proxy = await startConnectProxy();
  const r = await fetchViaProxy(`http://127.0.0.1:${target.port}/x`, { method: 'GET' }, parseProxy(`http://127.0.0.1:${proxy.port}`));
  assert.equal(r.status, 200);
  assert.equal(r.proxy.host, '127.0.0.1');
  assert.equal(JSON.parse(await r.text()).url, '/x');
  target.close(); proxy.close();
});
test('fetchViaProxy tunnels https through an http proxy', async () => {
  const target = await startHttpsTarget(makeCert());
  const proxy = await startConnectProxy();
  const r = await fetchViaProxy(`https://localhost:${target.port}/secure`, { rejectUnauthorized: false }, parseProxy(`http://127.0.0.1:${proxy.port}`));
  assert.equal(r.status, 200);
  assert.equal(await r.text(), 'secure');
  target.close(); proxy.close();
});
test('fetchViaProxy connects through a socks5 proxy', async () => {
  const target = await startHttpTarget();
  const proxy = await startSocks5('127.0.0.1', target.port);
  const r = await fetchViaProxy(`http://127.0.0.1:${target.port}/s`, { method: 'GET' }, parseProxy(`socks5://127.0.0.1:${proxy.port}`));
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(await r.text()).url, '/s');
  target.close(); proxy.close();
});
test('fetchViaProxy sends http requests through the http proxy tunnel, not directly', async () => {
  const target = await startHttpTarget();
  const proxy = await startConnectProxy();
  const r = await fetchViaProxy(`http://127.0.0.1:${target.port}/tunnel`, { method: 'GET' }, parseProxy(`http://127.0.0.1:${proxy.port}`));
  assert.equal(r.status, 200);
  assert.deepEqual(proxy.connects, [`127.0.0.1:${target.port}`]);
  assert.match(proxy.forwarded, /^GET \/tunnel HTTP\/1\.1/);
  assert.equal(JSON.parse(await r.text()).url, '/tunnel');
  target.close(); proxy.close();
});
test('fetchViaProxy sends https requests through the http proxy tunnel, not directly', async () => {
  const target = await startHttpsTarget(makeCert());
  const proxy = await startConnectProxy();
  const r = await fetchViaProxy(`https://localhost:${target.port}/secure`, { rejectUnauthorized: false }, parseProxy(`http://127.0.0.1:${proxy.port}`));
  assert.equal(r.status, 200);
  assert.deepEqual(proxy.connects, [`localhost:${target.port}`]);
  assert.ok(proxy.forwarded.length > 0, 'the TLS handshake went through the proxy');
  assert.equal(await r.text(), 'secure');
  target.close(); proxy.close();
});
test('fetchViaProxy sends requests through the socks5 proxy, not directly', async () => {
  const target = await startHttpTarget();
  const proxy = await startSocks5('127.0.0.1', target.port);
  const r = await fetchViaProxy(`http://127.0.0.1:${target.port}/socks`, { method: 'GET' }, parseProxy(`socks5://127.0.0.1:${proxy.port}`));
  assert.equal(r.status, 200);
  assert.deepEqual(proxy.connects, [`127.0.0.1:${target.port}`]);
  assert.match(proxy.forwarded, /^GET \/socks HTTP\/1\.1/);
  target.close(); proxy.close();
});
test('proxyFetch routes through the listed proxy and reports it', async () => {
  const target = await startHttpTarget();
  const proxy = await startConnectProxy();
  const f = proxyFetch({ proxies: () => [`http://127.0.0.1:${proxy.port}`] });
  const r = await f(`http://127.0.0.1:${target.port}/z`);
  assert.equal(r.status, 200);
  assert.equal(r.proxy.port, proxy.port);
  target.close(); proxy.close();
});
