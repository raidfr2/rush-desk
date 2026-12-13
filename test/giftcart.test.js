const test = require('node:test'), assert = require('node:assert/strict');
const { basketRequest, voucherResult, watchBasket } = require('../src/giftcart');

const ID = 'bf65c985-2e82-4b81-9910-564dec503567';
const HEADERS = { Authorization: 'Bearer T', 'X-TT-API-Key': 'K', 'x-ttg-cookie': 'C', 'X-TT-Time': '1', 'User-Agent': 'x', Referer: 'y' };

test('a signed-in basket request of the page gives the basket id and only the headers the site adds itself', () => {
  const seen = basketRequest({ method: 'GET', url: `https://api.todaytix.com/api/v3/carts/${ID}?a=1`, headers: HEADERS });
  assert.equal(seen.cartId, ID);
  assert.deepEqual(Object.keys(seen.headers).sort(), ['Authorization', 'X-TT-API-Key', 'X-TT-Time', 'x-ttg-cookie']);
  assert.equal(basketRequest({ method: 'OPTIONS', url: `https://api.todaytix.com/api/v3/carts/${ID}`, headers: HEADERS }), null);
  assert.equal(basketRequest({ method: 'GET', url: `https://api.todaytix.com/api/v3/carts/${ID}`, headers: {} }), null);
  assert.equal(basketRequest({ method: 'GET', url: `https://evil.example/api/v3/carts/${ID}`, headers: HEADERS }), null);
});

test('a gift card code is read from the cart answer: balance when accepted, TodayTix\'s own words when refused', () => {
  const bad = voucherResult(400, { error: { code: 'INVALID_VOUCHER', message: 'This voucher has no remaining balance.' } }, '', 'ABCD1234');
  assert.deepEqual([bad.ok, bad.message], [false, 'This voucher has no remaining balance.']);
  const usd = (amount) => ({ amount, currency: 'USD' });
  const good = voucherResult(201, { data: { total: usd(25120), voucher: { code: 'X', discount: usd(9800), balance: usd(9800), balanceRemaining: usd(0) } } }, '', 'X');
  assert.equal(good.ok, true);
  assert.equal(good.voucher.balance.amount, 9800);
  assert.equal(good.voucher.left.amount, 0);
  assert.match(voucherResult(401, { error: { message: 'Unauthorized.' } }, '', 'X').message, /sign-in .* ran out/);
  assert.throws(() => voucherResult(429, null, '', 'X'), /Too many/);
});

/** A pretend Chrome debugging connection: records what is sent and lets the test raise events. */
function fakeChrome(answer = { status: 400, text: '{"error":{"message":"Not this cart"}}' }) {
  const sent = [];
  const ws = {
    send(raw) {
      const m = JSON.parse(raw);
      sent.push(m);
      const result = m.method === 'Runtime.evaluate' ? { result: { value: answer } } : {};
      queueMicrotask(() => ws.onmessage({ data: JSON.stringify({ id: m.id, result }) }));
    },
    close() { ws.onclose?.(); },
  };
  const raise = (method, params, sessionId) => ws.onmessage({ data: JSON.stringify({ method, params, sessionId }) });
  const open = async () => { setImmediate(() => ws.onopen()); return ws; };
  return { ws, sent, raise, open };
}

test('a code is sent from inside the window, on the basket the page is showing, with the site\'s own headers', async () => {
  const chrome = fakeChrome();
  const basket = await watchBasket(1234, { open: chrome.open });
  await assert.rejects(basket.voucher('ABCD1234'), /No basket/);
  chrome.raise('Target.attachedToTarget', { sessionId: 'S1', targetInfo: { type: 'page' } });
  chrome.raise('Network.requestWillBeSent', { request: { method: 'GET', url: `https://api.todaytix.com/api/v3/carts/${ID}`, headers: HEADERS } }, 'S1');
  const r = await basket.voucher('ABCD1234', 'a@b.c');
  assert.deepEqual([r.ok, r.message], [false, 'Not this cart']);
  assert.ok(chrome.sent.some((m) => m.method === 'Network.enable' && m.sessionId === 'S1'), 'every tab is listened to');
  const run = chrome.sent.find((m) => m.method === 'Runtime.evaluate');
  assert.equal(run.sessionId, 'S1');
  assert.ok(run.params.expression.includes(`/api/v3/carts/${ID}/vouchers`));
  assert.ok(run.params.expression.includes('x-ttg-cookie') && run.params.expression.includes('ABCD1234') && run.params.expression.includes('a@b.c'));
  assert.ok(!run.params.expression.includes('"X-TT-Time":"1"'), 'the time header is made fresh');
});

test('closing the window is noticed', async () => {
  const chrome = fakeChrome();
  const basket = await watchBasket(1234, { open: chrome.open });
  assert.equal(basket.closed(), false);
  chrome.ws.close();
  assert.equal(basket.closed(), true);
});
