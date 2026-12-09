const test = require('node:test'), assert = require('node:assert/strict');
const net = require('node:net');
const { localForwarder } = require('../src/proxy');

// A fake proxy that needs a login: it answers only when the right Proxy-Authorization arrives.
const want = 'Basic ' + Buffer.from('user1:pw1').toString('base64');
function fakeUpstream(onTunnel) {
  const server = net.createServer((s) => {
    let buf = '';
    s.on('data', function h(d) {
      buf += d.toString('latin1');
      const end = buf.indexOf('\r\n\r\n'); if (end < 0) return;
      s.removeListener('data', h);
      const head = buf.slice(0, end);
      if (!head.includes(`Proxy-Authorization: ${want}`)) { s.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n'); return; }
      if (/^CONNECT /.test(head)) onTunnel(s, buf.slice(end + 4));
      else s.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
    });
    s.on('error', () => {});
  });
  return new Promise((res) => server.listen(0, '127.0.0.1', () => res(server)));
}

test('a proxy with a login is reached through the local door, which adds the login: plain requests', async () => {
  const up = await fakeUpstream(() => {});
  const f = await localForwarder({ scheme: 'http', host: '127.0.0.1', port: up.address().port, username: 'user1', password: 'pw1' });
  const out = await new Promise((res) => {
    const c = net.connect(f.port, '127.0.0.1', () => c.write('GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n'));
    let got = ''; c.on('data', (d) => (got += d.toString('latin1'))); c.on('close', () => res(got)); c.on('error', () => res(got));
  });
  assert.match(out, /^HTTP\/1\.1 200 OK/); assert.match(out, /ok$/);
  f.close(); up.close();
});

test('HTTPS tunnels (CONNECT) get the login too and then carry bytes both ways', async () => {
  const up = await fakeUpstream((s) => { s.write('HTTP/1.1 200 OK\r\n\r\n'); s.on('data', (d) => s.write(d)); });
  const f = await localForwarder({ scheme: 'http', host: '127.0.0.1', port: up.address().port, username: 'user1', password: 'pw1' });
  const echoed = await new Promise((res, rej) => {
    const c = net.connect(f.port, '127.0.0.1', () => c.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n'));
    let got = ''; let tunneled = false;
    c.on('data', (d) => {
      got += d.toString('latin1');
      if (!tunneled && got.includes('\r\n\r\n')) { tunneled = true; got = ''; c.write('ping'); }
      else if (tunneled && got === 'ping') { c.destroy(); res(got); }
    });
    c.on('error', rej);
    setTimeout(() => { c.destroy(); rej(new Error('timeout ' + JSON.stringify(got))); }, 3000);
  });
  assert.equal(echoed, 'ping');
  f.close(); up.close();
});

test('a connection with several requests (keep-alive, a POST body in the first) gets the login on every one', async () => {
  // Upstream: answers 407 unless the request carries the login; reads each request with its body, then the next.
  const up = await new Promise((res) => {
    const server = net.createServer((s) => {
      let buf = Buffer.alloc(0);
      s.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        for (;;) {
          const e = buf.indexOf('\r\n\r\n'); if (e < 0) return;
          const head = buf.subarray(0, e).toString('latin1');
          const m = /content-length:\s*(\d+)/i.exec(head);
          const len = m ? Number(m[1]) : 0;
          if (buf.length < e + 4 + len) return;
          buf = buf.subarray(e + 4 + len);
          const ok = head.includes(`Proxy-Authorization: ${want}`);
          s.write(ok ? 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok' : 'HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
        }
      });
      s.on('error', () => {});
    });
    server.listen(0, '127.0.0.1', () => res(server));
  });
  const f = await localForwarder({ scheme: 'http', host: '127.0.0.1', port: up.address().port, username: 'user1', password: 'pw1' });
  const replies = await new Promise((res) => {
    const c = net.connect(f.port, '127.0.0.1', () => {
      c.write('POST http://example.com/a HTTP/1.1\r\nHost: example.com\r\nContent-Length: 5\r\n\r\nhello');
      setTimeout(() => c.write('GET http://example.com/b HTTP/1.1\r\nHost: example.com\r\n\r\n'), 100);
      setTimeout(() => c.write('GET http://example.com/c HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n'), 200);
    });
    let got = ''; c.on('data', (d) => (got += d.toString('latin1')));
    c.on('close', () => res(got)); c.on('error', () => res(got));
    setTimeout(() => { c.destroy(); res(got); }, 3000);
  });
  assert.equal((replies.match(/HTTP\/1\.1 200 OK/g) || []).length, 3, replies);
  assert.equal((replies.match(/407/g) || []).length, 0, replies);
  f.close(); up.close();
});
