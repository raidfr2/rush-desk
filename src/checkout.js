'use strict';
// Checkout opens in a NEW Firefox profile each time, holding only that account's TodayTix login cookie.
// (The one saved profile is still used for signing into Google and for checking a proxy.)
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { firefoxProxyPrefs, firefoxProxyFor, randomProxy } = require('./proxy');
const { openChrome, findChrome, installChrome } = require('./chrome');

/** Write the Firefox proxy prefs for a hold's proxy (or direct when none) into the profile's user.js. */
async function writeFirefoxProxy(profileDir, proxy) {
  const lines = firefoxProxyPrefs(await firefoxProxyFor(proxy));
  if (!lines.length) { try { fs.rmSync(path.join(profileDir, 'user.js'), { force: true }); } catch {} return; }
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'user.js'), lines.join('\n') + '\n');
}

function writeLoginCookie(profileDir, value) {
  const d = new DatabaseSync(path.join(profileDir, 'cookies.sqlite'));
  try {
    d.exec('PRAGMA busy_timeout = 3000');
    const now = Date.now();
    const wanted = {
      originAttributes: '', name: 'tt-app-auth', value, host: 'www.todaytix.com', path: '/', expiry: now + 24 * 3600e3,
      lastAccessed: now * 1000, creationTime: now * 1000, isSecure: 1, isHttpOnly: 0, inBrowserElement: 0, sameSite: 0,
      schemeMap: 2, isPartitionedAttributeSet: 0, updateTime: now * 1000,
    };
    const have = new Set(d.prepare('PRAGMA table_info(moz_cookies)').all().map((c) => c.name));   // columns differ between Firefox versions
    const cols = Object.keys(wanted).filter((c) => have.has(c));
    d.prepare("DELETE FROM moz_cookies WHERE name = 'tt-app-auth' AND host = 'www.todaytix.com'").run();
    d.prepare(`INSERT INTO moz_cookies (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => wanted[c]));
  } finally {
    d.close();
  }
}

const powershell = (script, env) => new Promise((resolve) => {
  execFile('powershell', ['-NoProfile', '-Command', script], { windowsHide: true, env: { ...process.env, ...env } }, () => resolve());
});

/** Close only the Firefox that uses this profile: politely first, so it saves its sign-ins, then by force. */
async function closeProfile(profileDir) {
  const find = "$p = Get-CimInstance Win32_Process -Filter \"Name='firefox.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:RD_PROFILE) };";
  const script = [
    find,
    '$p | ForEach-Object { $x = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue; if ($x -and $x.MainWindowHandle -ne 0) { [void]$x.CloseMainWindow() } };',
    'for ($i = 0; $i -lt 12; $i++) {', find, 'if (-not $p) { break }; Start-Sleep -Milliseconds 250 };',
    find, '$p | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
  ].join(' ');
  await powershell(script, { RD_PROFILE: profileDir });
}

/** TodayTix's page only reads the login cookie when the address says it is opened from the app (inApp=true). */
const withInApp = (url) => { try { const u = new URL(url); u.searchParams.set('inApp', 'true'); return u.toString(); } catch { return url; } };

const launchDetached = (exe, args) => spawn(exe, args, { detached: true, stdio: 'ignore' }).unref();

function createCheckout({ settings, defaultProfile, authCookie, proxies = () => [], close = closeProfile, launch = launchDetached, chrome = openChrome, find = findChrome, install = installChrome, fixPath = () => {} }) {
  const profile = () => settings().profileDir || defaultProfile;
  const firefox = () => {
    const p = settings().firefoxPath;
    if (!fs.existsSync(p)) throw new Error(`Firefox was not found at ${p}. Set the path in Settings.`);
    return p;
  };
  async function prepare(exe, dir) {
    fs.mkdirSync(dir, { recursive: true });
    const db = path.join(dir, 'cookies.sqlite');
    if (fs.existsSync(db)) return;
    launch(exe, ['-profile', dir, '-headless', 'about:blank']);   // brand-new profile: let Firefox create its files
    for (let i = 0; i < 40 && !fs.existsSync(db); i++) await new Promise((r) => setTimeout(r, 500));
    await new Promise((r) => setTimeout(r, 1500));
    await close(dir);
  }
  /**
   * A brand-new Firefox profile for one account: nothing stored from any earlier account, only that account's login
   * cookie. Made by copying a clean template (created once), so it is quick. Old ones are deleted after a few hours.
   */
  async function freshProfile(exe, cookie, proxy) {
    const base = path.dirname(defaultProfile), template = path.join(base, 'firefox-template');
    await prepare(exe, template);
    await close(template);
    const dir = path.join(base, 'firefox-session-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6));
    fs.cpSync(template, dir, { recursive: true, filter: (f) => !/(^|[\\/])(parent\.lock|lock|\.parentlock)$/.test(f) });
    try {
      for (const n of fs.readdirSync(base)) {
        const m = /^firefox-session-(\d+)-/.exec(n);
        if (m && Date.now() - Number(m[1]) > 6 * 3600e3) { try { fs.rmSync(path.join(base, n), { recursive: true, force: true }); } catch {} }
      }
    } catch {}
    writeLoginCookie(dir, cookie);
    await writeFirefoxProxy(dir, proxy);
    return dir;
  }
  let installing = null;
  /** Chrome's path: installs Chrome when there is none, and saves the right path when the saved one is wrong. */
  async function ensureChrome() {
    let exe = find(settings().chromePath), installed = false;
    if (!exe) {
      installing ||= install().finally(() => { installing = null; });
      await installing;
      installed = true;
      exe = find(settings().chromePath);
      if (!exe) throw new Error('Chrome was not found. Set the path in Settings.');
    }
    if (exe !== settings().chromePath) fixPath(exe);
    return { exe, installed };
  }
  /** A brand-new, empty Chrome profile signed in as one account. Old ones are deleted after a few hours. */
  async function chromeAs(accountId, url, proxy) {
    const { exe, installed } = await ensureChrome();
    const cookie = await authCookie(accountId);
    const base = path.dirname(defaultProfile);
    const dir = path.join(base, 'chrome-session-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6));
    try {
      for (const n of fs.readdirSync(base)) {
        const m = /^chrome-session-(\d+)-/.exec(n);
        if (m && Date.now() - Number(m[1]) > 6 * 3600e3) { try { fs.rmSync(path.join(base, n), { recursive: true, force: true }); } catch {} }
      }
    } catch {}
    await chrome({ exe, dir, cookie, url: withInApp(url), proxy: await firefoxProxyFor(proxy) });
    return { installed };
  }
  return {
    profile,
    ensureChrome,
    /** Chrome, brand new and empty each time, signed in as the account that got the hold (nothing else is stored). */
    async open(hold) { await chromeAs(hold.accountId, hold.url, hold.proxy || null); },
    /** The Accounts tab's "Login page" button: Chrome signed in as that account. */
    openAccountChrome: (accountId, url) => chromeAs(accountId, url, settings().giftRandomProxy ? randomProxy(proxies()) : null),
    /** Open TodayTix in the profile, signed in as one account, so you can make a basket yourself. */
    async openAccount(accountId, url) {
      const exe = firefox();
      const cookie = await authCookie(accountId);
      // "Open signed-in Firefox with a random proxy" (Settings): one of the saved proxies, at random; off = direct.
      const dir = await freshProfile(exe, cookie, settings().giftRandomProxy ? randomProxy(proxies()) : null);
      launch(exe, ['-no-remote', '-profile', dir, '-new-window', withInApp(url)]);
    },
    /** Open TodayTix through one given proxy (nothing signed in), for checking a proxy by eye. */
    async visitWith(proxy, url) {
      const exe = firefox();
      const dir = profile();
      await close(dir);
      fs.mkdirSync(dir, { recursive: true });
      await writeFirefoxProxy(dir, proxy);
      launch(exe, ['-profile', dir, '-new-window', url]);
    },
    /** Close this profile's Firefox (saving its history), then find the newest cart id in its history. */
    async readCartId() {
      const dir = profile();
      await close(dir);
      const db = path.join(dir, 'places.sqlite');
      if (!fs.existsSync(db)) return { cartId: null, reason: 'Firefox has no history yet. Open TodayTix first.' };
      const d = new DatabaseSync(db, { readOnly: true });
      try {
        const rows = d.prepare("SELECT url FROM moz_places WHERE url LIKE '%todaytix.com%' ORDER BY last_visit_date DESC LIMIT 500").all();
        const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
        for (const { url } of rows) {
          const m = /\/carts\/([0-9a-f-]{36})/i.exec(url) || /[?&](?:cartId|cart_id)=([0-9a-f-]{36})/i.exec(url);
          if (m && uuid.test(m[1])) return { cartId: m[1], reason: '' };
        }
        return { cartId: null, reason: 'No cart id in the Firefox history. Make the basket in the Firefox window first, then press this again.' };
      } finally { d.close(); }
    },
    /** Open the profile on a normal page, to sign into Google. No proxy is applied here. */
    async visit(url) {
      const exe = firefox();
      const dir = profile();
      fs.mkdirSync(dir, { recursive: true });
      await writeFirefoxProxy(dir, null);
      launch(exe, ['-profile', dir, '-new-window', url]);
    },
  };
}
module.exports = { writeLoginCookie, createCheckout };
