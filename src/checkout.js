'use strict';
// Checkout always opens in ONE Firefox profile: sign into Google there once and Google Pay is available.
// Before each checkout the TodayTix login cookie is written into that profile (its Firefox must be closed for that).
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { firefoxProxyPrefs, firefoxProxyFor, randomProxy } = require('./proxy');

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

const launchDetached = (exe, args) => spawn(exe, args, { detached: true, stdio: 'ignore' }).unref();

function createCheckout({ settings, defaultProfile, authCookie, proxies = () => [], close = closeProfile, launch = launchDetached }) {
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
  return {
    profile,
    async open(hold) {
      const exe = firefox();
      const dir = profile();
      const cookie = await authCookie(hold.accountId);
      await close(dir);
      await prepare(exe, dir);
      writeLoginCookie(dir, cookie);
      await writeFirefoxProxy(dir, hold.proxy || null);
      launch(exe, ['-profile', dir, '-new-window', hold.url]);
    },
    /** Open TodayTix in the profile, signed in as one account, so you can make a basket yourself. */
    async openAccount(accountId, url) {
      const exe = firefox();
      const dir = profile();
      const cookie = await authCookie(accountId);
      await close(dir);
      fs.mkdirSync(dir, { recursive: true });
      writeLoginCookie(dir, cookie);
      // "Open signed-in Firefox with a random proxy" (Settings): one of the saved proxies, at random; off = direct.
      await writeFirefoxProxy(dir, settings().giftRandomProxy ? randomProxy(proxies()) : null);
      launch(exe, ['-profile', dir, '-new-window', url]);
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
