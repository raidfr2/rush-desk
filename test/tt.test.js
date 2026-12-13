const test = require('node:test'), assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createClient } = require('../src/tt');

// Stand-in for the network: answers by "METHOD /path", records requests.
function setup(routes, account = { email: 'a@b.c', accessToken: 'tok', refreshToken: 'ref', customerId: 'cus', expiresAt: Date.now() + 3600e3 }) {
  const seen = [], store = { account, save() {} };
  const fetch = async (url, o = {}) => {
    const u = new URL(url), key = `${o.method || 'GET'} ${u.pathname}`;
    seen.push({ key, headers: o.headers, body: o.body, url });
    let r = routes[key]; if (Array.isArray(r)) r = r.shift();
    if (r instanceof Error) throw r;
    r ||= { status: 404, json: {} };
    return { status: r.status || 200, text: async () => JSON.stringify(r.json || {}) };
  };
  return { client: createClient({ store, fetch, settings: () => ({ requestTimeoutMs: 5000 }) }), seen, store };
}

test('requests carry the app headers and the login token', async () => {
  const { client, seen } = setup({ 'GET /api/v2/shows/7/showtimes': { json: { data: [] } }, 'GET /api/v2/shows/7/showtimes/with_rush_availability': { json: { data: [] } } });
  await client.windows('7');
  const h = seen[0].headers;
  assert.equal(h['X-TT-Key'], crypto.createHash('sha1').update('marathon' + h['X-TT-Time']).digest('hex'));
  assert.equal(h.Authorization, 'Bearer tok');
});

test('windows use the logged-in seat counts, drop closed ones and sort by opening', async () => {
  const now = Math.floor(Date.now() / 1000);
  const rt = (opens, closes, q) => ({ availableAfterEpoch: opens, availableUntilEpoch: closes, quantityAvailable: q, maxTickets: 2, minTickets: 1 });
  const { client } = setup({
    'GET /api/v2/shows/7/showtimes': { json: { data: [
      { id: 2, localDate: 'd', localTime: '19:00', rushTickets: rt(now + 500, now + 900, 1) },
      { id: 1, localDate: 'd', localTime: '14:00', rushTickets: rt(now + 10, now + 900, 1) },
      { id: 3, localTime: '10:00', rushTickets: rt(1, 2, 1) },
      { id: 4, localTime: '11:00' }] } },
    'GET /api/v2/shows/7/showtimes/with_rush_availability': { json: { data: [{ id: 2, rushTickets: rt(now + 500, now + 900, 9) }] } },
  });
  const w = await client.windows('7');
  assert.deepEqual(w.map((x) => x.showtimeId), ['1', '2']);
  assert.equal(w[1].seats, 9);
});

test('a hold returns its id, expiry and checkout link, asking for the exact count', async () => {
  const exp = Math.floor(Date.now() / 1000) + 300;
  const { client, seen } = setup({ 'POST /api/v2/holds': { status: 201, json: { data: { id: 55, expiresAt: exp } } } });
  const h = await client.hold('99', 2);
  assert.equal(h.holdId, 55);
  assert.equal(h.expiresAt, exp * 1000);
  assert.equal(h.url, 'https://www.todaytix.com/checkout/basket?holdId=55');   // plain website checkout: it opens in a real browser
  assert.deepEqual(JSON.parse(seen[0].body), { holdType: 'RUSH', showtime: '99', numTickets: '2', customer: 'cus' });
});

test('refusals are sorted into kinds the engine understands', async () => {
  const cases = [[400, 'AllSeatsInOtherUserCarts', 'busy'], [400, 'DuplicateEntry', 'busy'], [400, 'RushSoldOut', 'terminal'], [400, 'SalesClosed', 'terminal'],
    [400, 'RushAlreadyMadePurchase', 'terminal'], [400, 'InvalidNumberOfSeats', 'seats'], [429, 'x', 'rate'], [503, 'x', 'net'], [403, 'NotUnlocked', 'refused']];
  for (const [status, code, kind] of cases) {
    const { client } = setup({ 'POST /api/v2/holds': { status, json: { error: code, message: code } } });
    await assert.rejects(client.hold('1', 2), (e) => e.kind === kind, `${status} ${code}`);
  }
  const { client } = setup({ 'POST /api/v2/holds': new Error('socket hang up') });
  await assert.rejects(client.hold('1', 2), (e) => e.kind === 'net');
});

test('an expired token is refreshed once and the request repeated', async () => {
  const { client, store, seen } = setup({
    'POST /api/v2/customers/me/rushGrants': [{ status: 401 }, { status: 201, json: {} }],
    'POST /oauth/v1/token': { json: { access_token: 'new', refresh_token: 'ref2', expires_in: 3600 } },
  });
  await client.unlock('7');
  assert.equal(store.account.accessToken, 'new');
  assert.equal(seen.at(-1).headers.Authorization, 'Bearer new');
});

test('logging in with the e-mailed code saves the account', async () => {
  const { client, store } = setup({
    'POST /api/v2/login': { json: {} },
    'POST /api/v2/accessTokens': { status: 201, json: { data: { accessToken: 'A', refreshToken: 'R', expiresIn: 3600 } } },
    'GET /api/v2/customers/me': { json: { data: { id: 'C1', firstName: 'Sam', lastName: 'Lee' } } },
  }, {});
  await client.loginRequest(' Me@X.com ');
  await client.loginVerify('me@x.com', '123456');
  assert.equal(store.account.email, 'me@x.com');
  assert.equal(store.account.customerId, 'C1');
  assert.equal(store.account.name, 'Sam Lee');
  assert.equal(client.loggedIn(), true);
  client.logout();
  assert.equal(client.loggedIn(), false);
});

test('the show list asks TodayTix only for rush and lottery shows of the chosen city', async () => {
  const { client, seen } = setup({ 'GET /api/v2/shows': { json: { data: [{ id: 2, name: 'Zed', isRushActive: true }, { id: 1, name: 'Abba', isRushActive: true }, { id: 3, name: 'Lotto', isRushActive: false }] } } });
  const list = await client.shows('2');
  const q = new URL(seen[0].url).searchParams;
  assert.equal(q.get('areAccessProgramsActive'), '1');
  assert.equal(q.get('location'), '2');
  assert.equal(q.get('timezone'), 'Europe/London');
  assert.deepEqual(list.map((s) => s.name), ['Abba', 'Zed']);
});

test('lottery lists the shows that run a lottery, with price and availability', async () => {
  const { client } = setup({ 'GET /api/v2/shows': { json: { data: [
    { id: 1, displayName: 'Rush only', isRushActive: true, isLotteryActive: false },
    { id: 2, displayName: 'Zed', isLotteryActive: true, areLotteryTicketsAvailable: true, lowPriceForLotteryTickets: { value: 25 }, venue: { name: 'Palace' }, lotteryBannerText: 'Enter now' },
    { id: 3, displayName: 'Abba', isLotteryActive: true, areLotteryTicketsAvailable: false },
  ] } } });
  const list = await client.lottery('1');
  assert.deepEqual(list.map((s) => s.name), ['Abba', 'Zed']);
  assert.deepEqual({ ...list[1] }, { id: '2', name: 'Zed', venue: 'Palace', image: '', price: 25, available: true, note: 'Enter now' });
  assert.equal(list[0].available, false);
});

test('lottery windows keep only performances open for entries, and entering posts one batch', async () => {
  const now = Date.now() / 1000;
  const { client, seen } = setup({
    'GET /api/v2/shows/9/showtimes': { json: { data: [
      { id: 1, localDate: '2026-12-10', localTime: '19:30:00', lotteryTickets: { availableAfterEpoch: now - 60, availableUntilEpoch: now + 3600, lowPrice: { value: 20 }, maxTickets: 2 } },
      { id: 2, localDate: '2026-12-11', localTime: '19:30:00', lotteryTickets: { availableAfterEpoch: now + 600, availableUntilEpoch: now + 3600 } },
      { id: 3, localDate: '2026-12-12', localTime: '19:30:00', lotteryTickets: { availableAfterEpoch: now - 600, availableUntilEpoch: now - 5 } },
      { id: 4, localDate: '2026-12-13', localTime: '19:30:00' },
    ] } },
    'POST /api/v2/customers/cus/lotteryEntries/alohomora': { json: {} },
  });
  const w = await client.lotteryWindows('9');
  assert.deepEqual(w.map((x) => x.showtimeId), ['1']);
  await client.enterLottery({ showtimeIds: ['1'], numSeats: 2, phone: '555', countryCode: '1', pickupName: 'Sam' });
  const post = seen.find((s) => s.key.startsWith('POST'));
  const body = JSON.parse(post.body);
  assert.deepEqual({ ...body, email: undefined }, { showtimeIds: [1], numSeats: '2', email: undefined, phone: '555', countryCode: '1', pickupName: 'Sam' });
});

test('an e-mail with no account gets one created, then the code is requested', async () => {
  const { client, seen } = setup({
    'GET /id/v1/nonce': { json: { data: { signup_nonce: 'n1', delay_millis: 0 } } },
    'POST /id/v1/email': { json: { data: { code: 'grant1' } } },
    'POST /oauth/v1/token': { json: { access_token: 'identity-tok' } },
    'POST /api/v2/customers': { json: { data: { customer: { id: 5 } } } },
    'POST /api/v2/login': { status: 201, json: { data: {} } },
  }, { });
  await client.loginRequest('New@X.com', { firstName: 'Sam', lastName: 'Lee' });
  assert.deepEqual(seen.map((s) => s.key), ['GET /id/v1/nonce', 'POST /id/v1/email', 'POST /oauth/v1/token', 'POST /api/v2/customers', 'POST /api/v2/login']);
  assert.match(seen[1].body, /signup_nonce=n1/);
  assert.match(seen[1].body, /email=new%40x.com/);
  const create = JSON.parse(seen[3].body);
  assert.equal(seen[3].headers.Authorization, 'Bearer identity-tok');
  assert.deepEqual({ identity: create.identity, firstName: create.firstName, lastName: create.lastName, email: create.email, subscriptionSource: create.subscriptionSource }, { identity: 'grant1', firstName: 'Sam', lastName: 'Lee', email: 'new@x.com', subscriptionSource: 'SIGNUP' });
});

test('an e-mail that already has an account only gets the code', async () => {
  const { client, seen } = setup({
    'GET /id/v1/nonce': { json: { data: { signup_nonce: 'n1' } } },
    'POST /id/v1/email': { json: { data: { customer_id: 9, code: 'x' } } },
    'POST /api/v2/login': { status: 201, json: { data: {} } },
  }, { });
  await client.loginRequest('old@x.com');
  assert.deepEqual(seen.map((s) => s.key), ['GET /id/v1/nonce', 'POST /id/v1/email', 'POST /api/v2/login']);
});

test('a new e-mail without a name creates nothing and says what is missing', async () => {
  const { client, seen } = setup({
    'GET /id/v1/nonce': { json: { data: { signup_nonce: 'n1' } } },
    'POST /id/v1/email': { json: { data: { code: 'grant1' } } },
  }, { });
  await assert.rejects(client.loginRequest('new@x.com'), /first and last name/);
  assert.equal(seen.some((s) => s.key === 'POST /api/v2/customers' || s.key === 'POST /api/v2/login'), false);
});

test('EmailAlreadyAssociated counts as an existing account', async () => {
  const { client, seen } = setup({
    'GET /id/v1/nonce': { json: { data: { signup_nonce: 'n1' } } },
    'POST /id/v1/email': { status: 409, json: { error: 'EmailAlreadyAssociated' } },
    'POST /api/v2/login': { status: 201, json: { data: {} } },
  }, { });
  await client.loginRequest('old@x.com');
  assert.equal(seen.at(-1).key, 'POST /api/v2/login');
});

test('orders are mapped from TodayTix My Orders into plain rows', async () => {
  const { client, seen } = setup({ 'GET /api/v2/orders': { json: { data: [{
    id: 24522555, status: 'CHARGED', confirmationNumber: 'T1', numSeats: 2, purchaseDatetime: '2026-12-04T09:08:13-05:00',
    show: { name: 'Pre-Existing Condition', theater: { name: 'Some Theater' } },
    showtime: { localDate: '2026-12-04', localTime: '20:30' }, showDatetime: '2026-12-04T20:30:00-05:00',
    seatsInfo: { sectionName: 'Orchestra', row: 'A', seats: ['10', '12'] },
  }] } } });
  const [o] = await client.orders();
  assert.equal(seen[0].key, 'GET /api/v2/orders');
  assert.deepEqual({ show: o.show, venue: o.venue, date: o.date, time: o.time, seats: o.seats, section: o.section, row: o.row, seatNumbers: o.seatNumbers, status: o.status, confirmation: o.confirmation },
    { show: 'Pre-Existing Condition', venue: 'Some Theater', date: '2026-12-04', time: '20:30', seats: 2, section: 'Orchestra', row: 'A', seatNumbers: ['10', '12'], status: 'CHARGED', confirmation: 'T1' });
  assert.equal(o.at, Date.parse('2026-12-04T20:30:00-05:00'));
});

test('a whole login goes out through ONE proxy: the nonce only works from the IP that fetched it', async () => {
  const used = [];
  let pins = 0;
  const answer = { 'GET /id/v1/nonce': { data: { signup_nonce: 'n1', delay_millis: 0 } }, 'POST /id/v1/email': { data: { customer_id: 9 } }, 'POST /api/v2/login': { data: {} } };
  const fetch = async () => { throw new Error('an unpinned request went out'); };
  fetch.pin = () => {
    const id = ++pins;
    return async (url, o = {}) => {
      const key = `${o.method || 'GET'} ${new URL(url).pathname}`;
      used.push([key, id]);
      return { status: 200, text: async () => JSON.stringify(answer[key] || {}) };
    };
  };
  const client = createClient({ store: { account: {}, save() {} }, fetch, settings: () => ({ requestTimeoutMs: 5000 }) });
  await client.loginRequest('old@x.com');
  assert.deepEqual(used.map((u) => u[0]), ['GET /id/v1/nonce', 'POST /id/v1/email', 'POST /api/v2/login']);
  assert.equal(new Set(used.map((u) => u[1])).size, 1);
});

test('a dead proxy during the account check is replaced by another one', async () => {
  let pins = 0;
  const fetch = async () => { throw new Error('unpinned'); };
  const seenPins = [];
  fetch.pin = () => {
    const id = ++pins;
    return async (url, o = {}) => {
      const key = `${o.method || 'GET'} ${new URL(url).pathname}`;
      seenPins.push([key, id]);
      if (id === 1) throw new Error('proxy CONNECT failed: HTTP 502');
      const body = { 'GET /id/v1/nonce': { data: { signup_nonce: 'n1' } }, 'POST /id/v1/email': { data: { customer_id: 9 } }, 'POST /api/v2/login': { data: {} } }[key];
      return { status: 200, text: async () => JSON.stringify(body || {}) };
    };
  };
  const client = createClient({ store: { account: {}, save() {} }, fetch, settings: () => ({ requestTimeoutMs: 5000 }) });
  await client.loginRequest('old@x.com');
  assert.deepEqual(seenPins.at(-1), ['POST /api/v2/login', 2]);
  assert.equal(seenPins.filter(([k]) => k === 'POST /id/v1/email').every(([, id]) => id === 2), true);
});

test('a typed password is used for the new account, and a random one when none is given', async () => {
  const routes = () => ({
    'GET /id/v1/nonce': { json: { data: { signup_nonce: 'n1', delay_millis: 0 } } },
    'POST /id/v1/email': { json: { data: { code: 'grant1' } } },
    'POST /oauth/v1/token': { json: { access_token: 'identity-tok' } },
    'POST /api/v2/customers': { json: { data: {} } },
    'POST /api/v2/login': { status: 201, json: { data: {} } },
  });
  const a = setup(routes(), {});
  await a.client.loginRequest('new@x.com', { firstName: 'Sam', lastName: 'Lee', password: 'My-Pass-123' });
  assert.equal(JSON.parse(a.seen.find((s) => s.key === 'POST /api/v2/customers').body).password, 'My-Pass-123');
  const b = setup(routes(), {});
  await b.client.loginRequest('new@x.com', { firstName: 'Sam', lastName: 'Lee', password: '  ' });
  assert.match(JSON.parse(b.seen.find((s) => s.key === 'POST /api/v2/customers').body).password, /^[0-9a-f]{18}Aa1!$/);
});

test('a password that is too short is refused before anything is created', async () => {
  const { client, seen } = setup({
    'GET /id/v1/nonce': { json: { data: { signup_nonce: 'n1', delay_millis: 0 } } },
    'POST /id/v1/email': { json: { data: { code: 'grant1' } } },
  }, {});
  await assert.rejects(client.loginRequest('new@x.com', { firstName: 'Sam', lastName: 'Lee', password: 'abc' }), /at least 8/);
  assert.equal(seen.some((s) => s.key === 'POST /api/v2/customers'), false);
});

test('gift card purchases are not listed among the tickets', async () => {
  const { client } = setup({ 'GET /api/v2/orders': { json: { data: [
    { id: 1, show: { name: 'Abba' }, showtime: { localDate: '2026-12-12', localTime: '19:00' }, showDatetime: '2026-12-12T19:00:00-05:00', numSeats: 2 },
    { id: 2, show: { name: 'TodayTix Gift Card' }, showDatetime: '2026-12-12T19:00:00-05:00' },
    { id: 3, orderType: 'x' },   // bought, but for no performance: a gift card or credit
  ] } } });
  assert.deepEqual((await client.orders()).map((o) => o.id), ['1']);
});
