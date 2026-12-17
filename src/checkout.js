'use strict';
// Everything opens in Chrome, on a NEW empty profile each time, holding at most that one account's TodayTix login.
const fs = require('node:fs');
const path = require('node:path');
const { browserProxyFor, randomProxy } = require('./proxy');
const { openChrome, findChrome, installChrome } = require('./chrome');
const { watchBasket } = require('./giftcart');

/** TodayTix's page only reads the login cookie when the address says it is opened from the app (inApp=true). */
const withInApp = (url) => { try { const u = new URL(url); u.searchParams.set('inApp', 'true'); return u.toString(); } catch { return url; } };

function createCheckout({ settings, dataDir, authCookie, proxies = () => [], chrome = openChrome, find = findChrome, install = installChrome, watch = watchBasket, fixPath = () => {} }) {
  let installing = null, basket = null;   // basket: the Chrome opened to make a gift card basket in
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
  /** A new, empty profile folder. Ones older than a few hours are deleted. */
  function newProfile() {
    try {
      for (const n of fs.readdirSync(dataDir)) {
        const m = /^chrome-session-(\d+)-/.exec(n);
        if (m && Date.now() - Number(m[1]) > 6 * 3600e3) { try { fs.rmSync(path.join(dataDir, n), { recursive: true, force: true }); } catch {} }
      }
    } catch {}
    return path.join(dataDir, 'chrome-session-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6));
  }
  /**
   * Open `url` in a new Chrome, signed in as one account (or as nobody when no account is given).
   * web: sign in the normal website, for browsing by hand. Otherwise the app-style cookie that a hold's checkout page reads.
   */
  async function show(accountId, url, proxy, { web = false } = {}) {
    const { exe, installed } = await ensureChrome();
    // For browsing, ask for a login with at least half an hour left on it: the window cannot renew it itself.
    const login = accountId ? await authCookie(accountId, web ? 30 * 60e3 : undefined) : null;
    const dir = newProfile();
    const auth = web ? { cookie: null, webLogin: login } : { cookie: login };
    const started = await chrome({ exe, dir, ...auth, url: login && !web ? withInApp(url) : url, proxy: await browserProxyFor(proxy) });
    return { installed, dir, port: started?.port };
  }
  // "Open signed-in browsers with a random proxy" (Settings): one of the saved proxies, at random; off = direct.
  const signedProxy = () => (settings().giftRandomProxy ? randomProxy(proxies()) : null);
  return {
    ensureChrome,
    /** Chrome signed in as the account that got the hold, through the hold's proxy. */
    async open(hold) { await show(hold.accountId, hold.url, hold.proxy || null); },
    /** The "Login page" button on the account tabs: Chrome signed in as that account. */
    async openAccountChrome(accountId, url) { const { installed } = await show(accountId, url, signedProxy(), { web: true }); return { installed }; },
    /** The Gift cards tab: Chrome signed in as one account, so you can make a basket yourself. */
    async openAccount(accountId, url) {
      const { port } = await show(accountId, url, signedProxy(), { web: true });
      basket?.watch.close();
      basket = null;
      basket = { accountId, watch: await watch(port) };
    },
    /** One gift card code, sent from inside that window on the basket it is showing. */
    async checkVoucher(accountId, code, email) {
      if (!basket || basket.watch.closed()) throw new Error('Press Open TodayTix in Chrome first, add tickets there and go to checkout. Keep that window open.');
      if (basket.accountId !== accountId) throw new Error('The open Chrome is signed in as another account. Pick that account, or press Open TodayTix in Chrome again.');
      return basket.watch.voucher(code, email);
    },
    /** Open TodayTix through one given proxy (nothing signed in), for checking a proxy by eye. */
    async visitWith(proxy, url) { await show(null, url, proxy); },
  };
}
module.exports = { createCheckout };
