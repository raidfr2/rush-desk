'use strict';
// Opens Chrome on a brand-new, empty profile, signed in as ONE account: the login cookie is set through Chrome's
// debugging port (Chrome keeps its own cookies encrypted, so they cannot be written into a file), then the page opens.
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile, execFileSync } = require('node:child_process');

const CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
];

/** Where Windows itself says Chrome is (covers installs outside the usual folders). */
function registeredChrome() {
  return ['HKCU', 'HKLM'].map((hive) => {
    try {
      const out = execFileSync('reg', ['query', `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe`, '/ve'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      return /REG_SZ\s+(.+)/.exec(out)?.[1].trim();
    } catch { return null; }
  });
}

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

/** The saved path if it works (quotes or just the folder are fine), else the usual places, else the registry. */
function findChrome(wanted, { candidates = CANDIDATES, registry = registeredChrome } = {}) {
  const typed = String(wanted || '').trim().replace(/^"+|"+$/g, '');
  const mine = typed && [typed, path.join(typed, 'chrome.exe')].find(isFile);
  return mine || candidates.find(isFile) || registry().find((p) => p && isFile(p)) || null;
}

const runProgram = (exe, args) => new Promise((resolve, reject) => {
  execFile(exe, args, { windowsHide: true, timeout: 10 * 60e3 }, (e) => (e ? reject(e) : resolve()));
});
const INSTALLER = 'https://dl.google.com/chrome/install/latest/chrome_installer.exe';

/** Install Chrome: with winget, or by running Google's own installer when winget is missing or fails. */
async function installChrome({ run = runProgram, download = fetch } = {}) {
  try { await run('winget', ['install', '--id', 'Google.Chrome', '-e', '--silent', '--accept-package-agreements', '--accept-source-agreements']); return; } catch {}
  const file = path.join(os.tmpdir(), `rd-chrome-setup-${Date.now()}.exe`);
  try {
    const res = await download(INSTALLER);
    if (!res.ok) throw new Error(`download answered ${res.status}`);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    await run(file, ['/silent', '/install']);
  } catch (e) {
    throw new Error(`Chrome could not be installed (${e.message}). Install it from google.com/chrome.`);
  } finally { try { fs.rmSync(file, { force: true }); } catch {} }
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Proxy as Chrome's --proxy-server value. A proxy with a login must already be the local forwarder (no login). */
function proxyArg(proxy) {
  if (!proxy) return null;
  return `${proxy.scheme === 'socks5' ? 'socks5' : 'http'}://${proxy.host}:${proxy.port}`;
}

/** Send commands to one page over the debugging port. */
function talk(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0; const waiting = new Map();
    ws.onmessage = (m) => { const d = JSON.parse(m.data); const w = waiting.get(d.id); if (w) { waiting.delete(d.id); d.error ? w.reject(new Error(d.error.message)) : w.resolve(d.result); } };
    ws.onerror = () => reject(new Error('Could not talk to Chrome'));
    ws.onopen = () => resolve({
      send: (method, params = {}) => new Promise((res, rej) => { const n = ++id; waiting.set(n, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: n, method, params })); }),
      close: () => ws.close(),
    });
  });
}

/** Runs in TodayTix's page before its own scripts: puts the login into the state the site saves and reads. */
const saveLogin = (data) => `(() => {
  if (location.hostname !== 'www.todaytix.com') return;
  let root = {}; try { root = JSON.parse(localStorage.getItem('persist:root')) || {}; } catch {}
  let viewer = {}; try { viewer = JSON.parse(root.viewer) || {}; } catch {}
  viewer.auth = Object.assign({}, viewer.auth, { data: ${JSON.stringify(data)} });
  root.viewer = JSON.stringify(viewer);
  if (!root._persist) root._persist = JSON.stringify({ version: -1, rehydrated: true });
  localStorage.setItem('persist:root', JSON.stringify(root));
})()`;

/**
 * Sign the normal website in as an account. The site does not read the app's login cookie there: it keeps its login in its own
 * saved state (localStorage "persist:root", viewer.auth.data). The refresh token is left out on purpose, so this window can never
 * change or revoke the app's login. It stays signed in as long as the access token lasts; opening it again renews it.
 */
async function signInWeb(c, { login, url, wait = sleep, tries = 120 }) {
  const { access_token, token_type, scope, expires_in } = JSON.parse(login);
  await c.send('Network.enable');
  // With this cookie present the site keeps a saved login that has no refresh token, instead of wiping it.
  const r = await c.send('Network.setCookie', { name: 'bearer', value: JSON.stringify({ accessToken: access_token, refreshToken: '', signInType: 'EMAIL' }),
    domain: '.todaytix.com', path: '/', secure: true, expires: Math.floor(Date.now() / 1000) + 24 * 3600 });
  if (!r.success) throw new Error('Chrome refused the login cookie');
  await c.send('Page.enable');
  await c.send('Page.addScriptToEvaluateOnNewDocument', { source: saveLogin({ access_token, token_type, scope, expires_in }) });
  await c.send('Page.navigate', { url });
  // The script above only lives while this connection is open, so wait for the page before letting go.
  for (let i = 0; i < tries; i++) {
    try {
      const s = await c.send('Runtime.evaluate', { expression: "location.hostname === 'www.todaytix.com' && document.readyState !== 'loading'", returnByValue: true });
      if (s.result.value) return;
    } catch {}   // the page is between two documents
    await wait(250);
  }
  throw new Error('TodayTix did not load, so the account could not be signed in. Check the proxy, or turn off the random proxy in Settings.');
}

async function openChrome({ exe, dir, cookie, webLogin = null, url, proxy = null, spawnChrome = (a) => spawn(exe, a, { detached: true, stdio: 'ignore' }).unref() }) {
  const port = await freePort();
  const args = [`--user-data-dir=${dir}`, `--remote-debugging-port=${port}`, '--remote-allow-origins=*', '--no-first-run', '--no-default-browser-check', '--disable-sync', '--new-window'];
  const px = proxyArg(proxy);
  if (px) args.push(`--proxy-server=${px}`, '--proxy-bypass-list=<-loopback>');
  spawnChrome([...args, 'about:blank']);
  let page = null;
  for (let i = 0; i < 60 && !page; i++) {
    await sleep(250);
    try { page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page'); } catch {}
  }
  if (!page) throw new Error('Chrome did not start');
  const c = await talk(page.webSocketDebuggerUrl);
  try {
    if (cookie) {
      await c.send('Network.enable');
      const r = await c.send('Network.setCookie', { name: 'tt-app-auth', value: cookie, domain: 'www.todaytix.com', path: '/', secure: true, expires: Math.floor(Date.now() / 1000) + 24 * 3600 });
      if (!r.success) throw new Error('Chrome refused the login cookie');
    }
    if (webLogin) await signInWeb(c, { login: webLogin, url });
    else await c.send('Page.navigate', { url });
  } finally { c.close(); }
  return { port };
}

module.exports = { openChrome, signInWeb, findChrome, installChrome, proxyArg };
