'use strict';
// Gift card codes are sent from INSIDE the signed-in Chrome window, on the basket it is showing. TodayTix answers 401 to the app's
// own requests for a basket made on the website, and accepts them with the headers the website itself sends.
const { HoldError } = require('./engine');

const CART_REQUEST = /^https:\/\/api\.todaytix\.com\/api\/v3\/carts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?=[/?]|$)/i;
const NO_BASKET = 'No basket seen in the Chrome window yet. Add tickets there and go to checkout, then press Check codes again.';

/** The basket id and the site's own headers of one request the page made, or null when it is not a signed-in basket request. */
function basketRequest({ method, url, headers = {} }) {
  const cart = method !== 'OPTIONS' && url.match(CART_REQUEST);
  if (!cart) return null;
  const own = Object.fromEntries(Object.entries(headers).filter(([k]) => /^(x-|authorization$)/i.test(k)));
  return Object.keys(own).some((k) => /^authorization$/i.test(k)) ? { cartId: cart[1], headers: own } : null;
}

const money = (m) => (m && typeof m.amount === 'number' ? { amount: m.amount, currency: m.currency || '' } : null);

/** What TodayTix answered to one code. Never throws on a refusal. */
function voucherResult(status, json, text, code) {
  if (status === 429) throw new HoldError('rate', 'Too many requests');
  if (status >= 500) throw new HoldError('net', `TodayTix error ${status}`);
  if (status === 401) return { status, ok: false, message: 'The sign-in in that Chrome window ran out. Press Open TodayTix in Chrome again.' };
  if (status >= 300) return { status, ok: false, message: json?.error?.message || json?.message || `TodayTix answered ${status}`, reason: json?.error?.code || '' };
  // TodayTix answers with the whole cart; what matters is the voucher part (amounts are in cents).
  const v = json?.data?.voucher;
  if (!v) return { status, ok: true, message: 'Accepted, but the answer has no voucher details', body: (text || '').slice(0, 400) };
  return { status, ok: true, message: '', voucher: { code: v.code || code, balance: money(v.balance), used: money(v.discount), left: money(v.balanceRemaining), total: money(json.data.total) } };
}

/** The browser-wide debugging connection of the Chrome at `port`. */
async function openBrowser(port) {
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) })).json();
  return new WebSocket(webSocketDebuggerUrl);
}

/**
 * Listen to every tab of an open Chrome for the site's basket requests; the newest one says which basket the person is on.
 * voucher(code, email) then adds one gift card code to that basket, from inside the page.
 */
async function watchBasket(port, { open = openBrowser } = {}) {
  const ws = await open(port);
  let id = 0, closed = false, newest = null;
  const waiting = new Map(), tabs = new Set();
  const gone = () => new Error('The Chrome window was closed. Press Open TodayTix in Chrome again.');
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (closed) return reject(gone());
    const n = ++id;
    waiting.set(n, { resolve, reject });
    ws.send(JSON.stringify({ id: n, method, params, sessionId }));
  });
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id) {
      const w = waiting.get(d.id);
      waiting.delete(d.id);
      if (w) d.error ? w.reject(new Error(d.error.message)) : w.resolve(d.result);
    } else if (d.method === 'Target.attachedToTarget' && d.params.targetInfo.type === 'page') {
      tabs.add(d.params.sessionId);
      send('Network.enable', {}, d.params.sessionId).catch(() => {});
    } else if (d.method === 'Target.detachedFromTarget') {
      tabs.delete(d.params.sessionId);
    } else if (d.method === 'Network.requestWillBeSent') {
      const seen = basketRequest(d.params.request);
      if (seen) newest = { ...seen, tab: d.sessionId };
    }
  };
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('Could not talk to Chrome')); });
  ws.onclose = () => { closed = true; for (const w of waiting.values()) w.reject(gone()); waiting.clear(); };
  await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });

  return {
    closed: () => closed,
    close: () => { closed = true; ws.close(); },
    async voucher(code, email) {
      if (!newest) throw new Error(NO_BASKET);
      const headers = { ...newest.headers, 'Content-Type': 'application/json', Accept: 'application/json' };
      for (const k of Object.keys(headers)) if (/^x-tt-time$/i.test(k)) headers[k] = String(Math.round(Date.now() / 1000));
      const url = `https://api.todaytix.com/api/v3/carts/${newest.cartId}/vouchers`;
      const body = JSON.stringify({ code, ...(email && { email }) });
      const expression = `fetch(${JSON.stringify(url)}, { method: 'POST', headers: ${JSON.stringify(headers)}, body: ${JSON.stringify(body)} })`
        + '.then(async (a) => ({ status: a.status, text: await a.text() })).catch((e) => ({ status: 0, text: e.message }))';
      const tab = tabs.has(newest.tab) ? newest.tab : [...tabs][0];
      const { result } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, tab);
      const answer = result?.value;
      if (!answer?.status) throw new Error('Could not send from the Chrome window: ' + (answer?.text || 'no answer'));
      let json = null;
      try { json = JSON.parse(answer.text); } catch {}
      return voucherResult(answer.status, json, answer.text, code);
    },
  };
}

module.exports = { basketRequest, voucherResult, watchBasket };
