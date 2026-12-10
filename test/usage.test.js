const test = require('node:test'), assert = require('node:assert/strict');
const http = require('node:http'), net = require('node:net');
const { fetchViaProxy } = require('../src/proxy');
const usage = require('../src/usage');

test('data through a proxy is counted: bytes up, bytes down, requests, per proxy; reset clears it', async () => {
  const web = http.createServer((_q, r) => r.end('x'.repeat(5000)));
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  const proxy = net.createServer((c) => {   // a tiny HTTP CONNECT proxy
    c.once('data', (d) => {
      const m = /CONNECT ([^:]+):(\d+)/.exec(d.toString());
      const up = net.connect(Number(m[2]), m[1], () => { c.write('HTTP/1.1 200 OK\r\n\r\n'); up.pipe(c); c.pipe(up); });
      up.on('error', () => c.destroy()); c.on('error', () => up.destroy());
    });
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  usage.reset();
  const px = { scheme: 'http', host: '127.0.0.1', port: proxy.address().port, username: '', password: '' };
  const r = await fetchViaProxy(`http://127.0.0.1:${web.address().port}/`, {}, px);
  assert.equal((await r.text()).length, 5000);
  await new Promise((res) => setTimeout(res, 100));   // the connection's close is counted
  const u = usage.snapshot();
  assert.ok(u.received >= 5000, 'received ' + u.received);
  assert.ok(u.sent > 0);
  assert.equal(u.requests, 1);
  assert.deepEqual(Object.keys(u.by), [`127.0.0.1:${px.port}`]);
  usage.reset();
  assert.equal(usage.snapshot().received, 0);
  web.close(); proxy.close();
});
