'use strict';
// Proxies: every request goes through a random proxy from the list, and the proxy that landed a
// hold is remembered so Firefox opens that checkout through the same proxy.
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { URL } = require('node:url');

const SCHEMES = ['http', 'https', 'socks5', 'socks'];

/** "host:port", "http://user:pass@host:port", "socks5://host:port" -> { scheme, host, port, username, password } or null. */
const usage = require('./usage');

function parseProxy(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  // "host:port:user:pass" (the form proxy vendors such as Webshare list), password may itself contain ':'.
  const colon = /^([^\s:@/]+):(\d{1,5}):([^:\s@/]+):(\S+)$/.exec(s);
  if (colon) {
    const port = Number(colon[2]);
    if (port < 1 || port > 65535) return null;
    return { scheme: 'http', host: colon[1], port, username: colon[3], password: colon[4] };
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s);
  let u;
  try { u = new URL(hasScheme ? s : 'http://' + s); } catch { return null; }
  const scheme = (u.protocol || 'http:').replace(/:$/, '').toLowerCase();
  if (!SCHEMES.includes(scheme)) return null;
  const host = u.hostname;
  if (!host) return null;
  const defaultPort = scheme === 'https' ? 443 : scheme === 'http' ? 80 : 1080;
  // A scheme-less entry needs an explicit port. The URL parser hides the scheme's default one (80 for http), so read it from the text.
  const typed = hasScheme ? null : /:(\d{1,5})(?:\/.*)?$/.exec(s.replace(/^[^@]*@/, ''));
  const port = u.port ? Number(u.port) : (hasScheme ? defaultPort : (typed ? Number(typed[1]) : null));
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const dec = (v) => { try { return v ? decodeURIComponent(v) : ''; } catch { return v; } };
  return { scheme: scheme === 'socks' ? 'socks5' : scheme, host, port, username: dec(u.username), password: dec(u.password) };
}

function cleanList(list) {
  return (list || []).map((p) => String(p || '').trim()).filter(Boolean);
}

function randomProxy(list) {
  const arr = cleanList(list).map(parseProxy).filter(Boolean);
  return arr.length ? arr[Math.floor(Math.random() * arr.length)] : null;
}

/**
 * A local, login-free door to a proxy that needs a username and password. Firefox cannot be given those, so it would
 * ask for them; instead Firefox talks to 127.0.0.1 and this adds the login on the way out.
 */
const forwarders = new Map();
async function localForwarder(proxy) {
  const key = `${proxy.host}:${proxy.port}:${proxy.username}`;
  if (forwarders.has(key)) return forwarders.get(key);
  const auth = 'Basic ' + Buffer.from(`${proxy.username}:${proxy.password || ''}`).toString('base64');
  const net = require('node:net');
  // One client connection (Firefox reuses it for many requests): every request gets the login, and CONNECT tunnels are relayed.
  const handle = (client) => {
    client.on('error', () => client.destroy());
    let pending = Buffer.alloc(0), upstream = null, state = 'head', bodyLeft = 0, busy = false, piping = false;
    const dropAll = () => { if (upstream) upstream.destroy(); client.destroy(); };
    const connectUpstream = () => {
      upstream = net.connect(proxy.port, proxy.host);
      upstream.on('error', dropAll);
      const u = upstream;
      upstream.on('close', () => { usage.add(proxy, u.bytesWritten, u.bytesRead); client.destroy(); });
      client.on('close', () => upstream && upstream.destroy());
    };
    const onData = (d) => {
      pending = Buffer.concat([pending, d]);
      if (busy) return;
      for (;;) {
        if (state === 'body') {
          const n = Math.min(bodyLeft, pending.length);
          if (n) { upstream.write(pending.subarray(0, n)); pending = pending.subarray(n); bodyLeft -= n; }
          if (bodyLeft > 0) return;
          state = 'head';
        }
        const end = pending.indexOf('\r\n\r\n');
        if (end < 0) { if (pending.length > 65536) dropAll(); return; }
        const [line, ...headers] = pending.subarray(0, end).toString('latin1').split('\r\n');
        pending = pending.subarray(end + 4);
        if (!upstream && /^CONNECT /i.test(line)) { tunnel(line, headers); return; }
        if (!upstream) connectUpstream();
        upstream.write(`${line}\r\nProxy-Authorization: ${auth}\r\n${headers.join('\r\n')}\r\n\r\n`);
        if (!piping) { upstream.pipe(client); piping = true; }
        if (headers.some((h) => /^transfer-encoding:.*chunked/i.test(h))) {
          // A chunked body is passed on as it comes, without counting it.
          client.removeListener('data', onData);
          if (pending.length) upstream.write(pending);
          pending = Buffer.alloc(0);
          client.pipe(upstream);
          return;
        }
        const cl = headers.map((h) => /^content-length:\s*(\d+)/i.exec(h)).find(Boolean);
        bodyLeft = cl ? Number(cl[1]) : 0;
        state = bodyLeft > 0 ? 'body' : 'head';
      }
    };
    const tunnel = (line, headers) => {
      busy = true;
      connectUpstream();
      upstream.once('connect', () => {
        upstream.write(`${line}\r\nProxy-Authorization: ${auth}\r\n${headers.join('\r\n')}\r\n\r\n`);
        let reply = Buffer.alloc(0);
        const onReply = (r) => {
          reply = Buffer.concat([reply, r]);
          const e = reply.indexOf('\r\n\r\n');
          if (e < 0) return;
          upstream.removeListener('data', onReply);
          const status = reply.subarray(0, e).toString('latin1').split(' ')[1];
          if (status !== '200') { client.end(reply.subarray(0, e + 4)); upstream.destroy(); return; }
          client.write('HTTP/1.1 200 Connection established\r\n\r\n');
          if (reply.length > e + 4) client.write(reply.subarray(e + 4));
          client.removeListener('data', onData);
          if (pending.length) upstream.write(pending);
          pending = Buffer.alloc(0);
          upstream.pipe(client); client.pipe(upstream);
        };
        upstream.on('data', onReply);
        busy = false;
      });
    };
    client.on('data', onData);
  };
  const server = net.createServer(handle);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const f = { port: server.address().port, close: () => { forwarders.delete(key); server.close(); } };
  forwarders.set(key, f);
  return f;
}

/** The proxy Firefox should be given: a proxy with a login goes through the local forwarder; anything else as it is. */
async function firefoxProxyFor(proxy) {
  if (!proxy || proxy.scheme === 'socks5' || !proxy.username) return proxy;
  const f = await localForwarder(proxy);
  return { ...proxy, scheme: 'http', host: '127.0.0.1', port: f.port, username: '', password: '' };
}

/** The full set of Firefox proxy prefs, as user.js lines. Empty (null) switches the profile to direct. */
function firefoxProxyPrefs(proxy) {
  const lines = [];
  const P = (k, v) => lines.push(`user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`);
  if (!proxy) {
    P('network.proxy.type', 0);
    P('network.proxy.http', ''); P('network.proxy.http_port', 0);
    P('network.proxy.ssl', ''); P('network.proxy.ssl_port', 0);
    P('network.proxy.socks', ''); P('network.proxy.socks_port', 0);
    P('network.proxy.socks_version', 5); P('network.proxy.socks_remote_dns', false);
    P('network.proxy.share_proxy_settings', false); P('network.proxy.no_proxies_on', 'localhost, 127.0.0.1');
    return lines;
  }
  P('network.proxy.type', 1);
  if (proxy.scheme === 'socks5') {
    P('network.proxy.http', ''); P('network.proxy.http_port', 0);
    P('network.proxy.ssl', ''); P('network.proxy.ssl_port', 0);
    P('network.proxy.socks', proxy.host); P('network.proxy.socks_port', proxy.port);
    P('network.proxy.socks_version', 5); P('network.proxy.socks_remote_dns', true);
    P('network.proxy.share_proxy_settings', false);
  } else {
    P('network.proxy.http', proxy.host); P('network.proxy.http_port', proxy.port);
    P('network.proxy.ssl', proxy.host); P('network.proxy.ssl_port', proxy.port);
    P('network.proxy.socks', ''); P('network.proxy.socks_port', 0);
    P('network.proxy.socks_version', 5); P('network.proxy.socks_remote_dns', false);
    P('network.proxy.share_proxy_settings', true);
  }
  P('network.proxy.no_proxies_on', 'localhost, 127.0.0.1');
  return lines;
}

function headerLines(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === 'function') headers.forEach((v, k) => { out[String(k)] = String(v); });
  else if (typeof headers.entries === 'function') for (const [k, v] of headers.entries()) out[String(k)] = String(v);
  else for (const [k, v] of Object.entries(headers)) out[String(k)] = String(v);
  return out;
}

function abortOn(signal, destroy) {
  if (!signal) return;
  if (signal.aborted) { destroy(); return; }
  signal.addEventListener('abort', () => destroy(), { once: true });
}

/** A fetch-shaped function (returns { status, text() }) that honours the request through the given proxy. */
function fetchViaProxy(url, options = {}, proxy = null) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(url); } catch (e) { return reject(e); }
    const isHttps = target.protocol === 'https:';
    const method = String(options.method || 'GET').toUpperCase();
    const headers = headerLines(options.headers);
    const body = options.body == null ? null : (typeof options.body === 'string' ? options.body : String(options.body));
    const targetPort = target.port ? Number(target.port) : (isHttps ? 443 : 80);
    const path = target.pathname + target.search;
    if (body != null && headers['content-length'] == null && headers['Content-Length'] == null) headers['Content-Length'] = Buffer.byteLength(body);
    const rejectUnauthorized = options.rejectUnauthorized !== false;

    const respond = (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode || 0, text: async () => Buffer.concat(chunks).toString('utf8'), proxy }));
      res.on('error', reject);
    };
    const fail = (e) => { try { reject(e); } catch {} };
    const issue = (mod, opts) => {
      let req;
      try { req = mod.request(opts, respond); } catch (e) { return fail(e); }
      req.on('error', fail);
      abortOn(options.signal, () => req.destroy(new Error('aborted')));
      if (body != null) req.write(body);
      req.end();
    };

    const baseOpts = () => { const o = { host: target.hostname, port: targetPort, method, path, headers }; if (isHttps) { o.servername = target.hostname; o.rejectUnauthorized = rejectUnauthorized; } return o; };

    if (!proxy) {
      issue(isHttps ? https : http, baseOpts());
      return;
    }

    // CONNECT tunnel (http/https proxy) or SOCKS5 handshake, then the real request over the socket.
    const socket = net.connect(proxy.port, proxy.host);
    socket.on('error', (e) => { socket.destroy(); fail(e); });
    socket.on('close', () => usage.add(proxy, socket.bytesWritten, socket.bytesRead, 1));
    abortOn(options.signal, () => socket.destroy(new Error('aborted')));

    // The open tunnel becomes the request's connection. A plain `createConnection` option is ignored
    // when `agent: false`, which silently sent the request straight out without the proxy.
    const issueOverTunnel = () => {
      const mod = isHttps ? https : http;
      const agent = new mod.Agent({ keepAlive: false });
      agent.createConnection = () => (isHttps
        ? tls.connect({ socket, servername: target.hostname, rejectUnauthorized: options.rejectUnauthorized !== false })
        : socket);
      issue(mod, { ...baseOpts(), agent });
    };

    if (proxy.scheme === 'http' || proxy.scheme === 'https') {
      socket.on('connect', () => {
        const auth = proxy.username ? 'Basic ' + Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64') : '';
        socket.write(`CONNECT ${target.hostname}:${targetPort} HTTP/1.1\r\nHost: ${target.hostname}:${targetPort}\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ''}\r\n`);
      });
      let buf = '';
      socket.on('data', function onData(d) {
        buf += d.toString('latin1');
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) { if (buf.length > 65536) { socket.destroy(); fail(new Error('proxy CONNECT: no header end')); } return; }
        socket.removeListener('data', onData);
        const head = buf.slice(0, idx);
        const rest = buf.slice(idx + 4);
        const status = Number((/^HTTP\/[\d.]+\s+(\d{3})/.exec(head) || [])[1] || 0);
        if (status !== 200) { socket.destroy(); fail(new Error(`proxy CONNECT failed: HTTP ${status}`)); return; }
        if (rest) socket.unshift(Buffer.from(rest, 'latin1'));
        issueOverTunnel();
      });
      return;
    }

    if (proxy.scheme === 'socks5') {
      const hostBuf = Buffer.from(target.hostname, 'utf8');
      let stage = 0, acc = Buffer.alloc(0);
      const sendConnect = () => {
        const req = Buffer.alloc(5 + hostBuf.length + 2);
        req[0] = 0x05; req[1] = 0x01; req[2] = 0x00; req[3] = 0x03; req[4] = hostBuf.length;
        hostBuf.copy(req, 5); req.writeUInt16BE(targetPort, 5 + hostBuf.length);
        socket.write(req); stage = 2;
      };
      const sendAuth = () => {
        const u = Buffer.from(proxy.username, 'utf8'), p = Buffer.from(proxy.password, 'utf8');
        const req = Buffer.alloc(3 + u.length + p.length);
        req[0] = 0x01; req[1] = u.length; u.copy(req, 2);
        req[2 + u.length] = p.length; p.copy(req, 3 + u.length);
        socket.write(req); stage = 1;
      };
      socket.on('connect', () => socket.write(proxy.username ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00])));
      socket.on('data', function onData(d) {
        acc = Buffer.concat([acc, d]);
        if (stage === 0) {
          if (acc.length < 2) return;
          const method = acc[1]; acc = acc.subarray(2);
          if (proxy.username) { if (method !== 0x02) { socket.destroy(); fail(new Error('socks5: proxy refused username/password auth')); return; } sendAuth(); }
          else { if (method !== 0x00) { socket.destroy(); fail(new Error('socks5: no acceptable auth method')); return; } sendConnect(); }
        } else if (stage === 1) {
          if (acc.length < 2) return;
          const ok = acc[1] === 0x00; acc = acc.subarray(2);
          if (!ok) { socket.destroy(); fail(new Error('socks5: authentication failed')); return; }
          sendConnect();
        } else if (stage === 2) {
          if (acc.length < 4) return;
          const rep = acc[1], atyp = acc[3];
          let alen;
          if (atyp === 0x01) alen = 4 + 2;
          else if (atyp === 0x04) alen = 16 + 2;
          else if (atyp === 0x03) alen = acc.length >= 5 ? 1 + acc[4] + 2 : -1;
          else { socket.destroy(); fail(new Error('socks5: bad address type')); return; }
          const total = 4 + alen;
          if (acc.length < total) return;
          const extra = acc.subarray(total);
          if (rep !== 0x00) { socket.destroy(); fail(new Error('socks5: connect failed (code ' + rep + ')')); return; }
          socket.removeListener('data', onData);
          if (extra.length) socket.unshift(extra);
          issueOverTunnel();
        }
      });
      return;
    }

    fail(new Error(`unsupported proxy scheme: ${proxy.scheme}`));
  });
}

/**
 * A fetch-compatible function that sends every call through a fresh random proxy from `proxies()`.
 * `.pin()` returns one that keeps a single random proxy for all of its calls (for flows tied to one IP, like login).
 */
function proxyFetch({ proxies = () => [], trace } = {}) {
  const via = (pinned) => (url, options = {}) => {
    const proxy = pinned !== undefined ? pinned : randomProxy(proxies());
    if (trace && proxy) trace('proxy', `using ${proxy.host}:${proxy.port} (${proxy.scheme})`);
    if (trace && !proxy && cleanList(proxies()).length) trace('error', 'none of the saved proxies could be read, so this request goes out direct');
    return fetchViaProxy(url, options, proxy);
  };
  const fetch = via();
  fetch.pin = () => via(randomProxy(proxies()));
  return fetch;
}

/**
 * Can this proxy reach TodayTix? Asks for a sign-up nonce (what login starts with) through it.
 * Resolves { ok, ms, error }; never throws and never includes the proxy's login.
 */
async function probeProxy(proxy, { url, headers, timeoutMs = 15000 }) {
  const began = Date.now();
  try {
    const r = await fetchViaProxy(url, { headers, signal: AbortSignal.timeout(timeoutMs) }, proxy);
    const text = await r.text();
    const ms = Date.now() - began;
    if (/^\s*</.test(text)) return { ok: false, ms, error: `HTTP ${r.status} (an error web page: blocked)` };
    let json = null; try { json = JSON.parse(text); } catch {}
    if (r.status === 200 && (json?.data?.signup_nonce || json?.signup_nonce)) return { ok: true, ms };
    return { ok: false, ms, error: `HTTP ${r.status}${json?.message ? ': ' + json.message : ''}` };
  } catch (e) {
    return { ok: false, ms: Date.now() - began, error: String(e.message || e).split(proxy.password || ' ').join('***') };
  }
}

module.exports = { probeProxy, parseProxy, cleanList, randomProxy, firefoxProxyPrefs, firefoxProxyFor, localForwarder, fetchViaProxy, proxyFetch };
