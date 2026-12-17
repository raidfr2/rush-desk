const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const { openStore } = require('../src/store');
const fakePublisher = { publish: async (pages) => pages.map((p) => `https://pub.test/${p.key}/`), has: () => false, url: (k) => `https://pub.test/${k}/` };
const { createApp } = require('../src/app');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rd-app-'));

test('the store starts empty, keeps what is saved, and survives a damaged file', () => {
  const dir = tmp();
  const a = openStore(dir);
  assert.deepEqual(a.plan, { armed: false, shows: {} });
  a.plan.armed = true;
  a.accounts.push({ email: 'x@y.z', active: true });
  a.save();
  assert.equal(openStore(dir).plan.armed, true);
  assert.equal(openStore(dir).accounts[0].email, 'x@y.z');
  fs.writeFileSync(path.join(dir, 'plan.json'), '{broken');
  assert.deepEqual(openStore(dir).plan, { armed: false, shows: {} });
});

async function start(extra = {}) {
  const store = openStore(tmp());
  store.accounts = [{ id: 'a1', email: 'me@x.com', name: 'Me', accessToken: 'SECRET', refreshToken: 'SECRET2', customerId: 'c', active: true }];
  const calls = [];
  const client = {
    loggedIn: () => store.accounts.some((a) => a.active && a.customerId),
    accounts: () => store.accounts.map((a) => ({ id: a.id, email: a.email, name: a.name, active: a.active })),
    shows: async (city) => { calls.push(['shows', city]); return []; },
    windows: async () => [{ showtimeId: 'w9', date: 'd', time: '19:00' }],
    loginRequest: async (email, names) => calls.push(['loginRequest', email, names]),
    loginVerify: async (email, code) => { calls.push(['loginVerify', email, code]); },
    toggle: (id, active) => { const a = store.accounts.find((x) => x.id === id); if (a) a.active = active; },
    remove: (id) => { store.accounts = store.accounts.filter((x) => x.id !== id); },
    logoutAll: () => { store.accounts = []; },
  };
  const engine = { state: () => ({ headline: 'Watching', shows: {} }), kick: () => calls.push('kick'), forget: () => {}, finishHold: async () => calls.push('finish'),
    holdNow: async (a) => { calls.push(['hold', a.window.showtimeId, a.want]); return { holdId: 1 }; } };
  const checkout = { open: async () => calls.push('open'), visit: async (u) => calls.push(['visit', u]), profile: () => 'P' };
  const inbox = { enabled: () => true, status: () => ({ enabled: true }), getCode: async (email) => { if (email.startsWith('bad')) throw new Error('No code mail arrived in time'); return '111222'; } };
  const server = createApp({ store, client, engine, checkout, ui: '<h1>ui</h1>', quit: () => calls.push('quit'), inbox, ...extra });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  server.unref();   // a failing test must not leave the run hanging on an open server
  const port = server.address().port;
  const req = (method, route, body, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: route, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      let t = '';
      res.on('data', (d) => (t += d));
      res.on('end', () => resolve({ status: res.statusCode, text: t, json: t.startsWith('{') || t.startsWith('[') ? JSON.parse(t) : null }));
    });
    r.on('error', reject);
    r.end(body ? JSON.stringify(body) : undefined);
  });
  return { store, client, calls, req, port, close: () => server.close() };
}

test('serves the page and a state that never includes login tokens', async () => {
  const s = await start();
  assert.match((await s.req('GET', '/')).text, /ui/);
  const state = await s.req('GET', '/api/state');
  assert.equal(state.json.accounts[0].email, 'me@x.com');
  assert.equal(state.json.accounts[0].active, true);
  assert.ok(!state.text.includes('SECRET'));
  s.close();
});

test('plan cells are cleaned, and an empty show is dropped', async () => {
  const s = await start();
  await s.req('POST', '/api/plan/cell', { showId: '5', name: 'Show', time: '19:00', value: '2' });
  assert.equal(s.store.plan.shows['5'].cells['19:00'], 2);
  await s.req('POST', '/api/plan/cell', { showId: '5', name: 'Show', time: '19:00', value: null });
  assert.equal(s.store.plan.shows['5'], undefined);
  s.close();
});

test('settings posted from the page are saved exactly as entered', async () => {
  const s = await start();
  const r = await s.req('POST', '/api/settings', { retryOpenMs: 5, maxFails: 999 });
  assert.equal(r.json.retryOpenMs, 5);
  assert.equal(s.store.settings.maxFails, 999);
  assert.equal((await s.req('POST', '/api/settings', { retryEarlyMs: -5 })).json.retryEarlyMs, 0);
  s.close();
});

test('an account can be deactivated and later removed without losing other accounts', async () => {
  const s = await start();
  s.store.accounts.push({ id: 'a2', email: 'two@x.com', accessToken: 'T2', customerId: 'c2', active: true });
  await s.req('POST', '/api/accounts/toggle', { id: 'a1', active: false });
  assert.equal(s.store.accounts.find((a) => a.id === 'a1').active, false);
  assert.equal(s.store.accounts.find((a) => a.id === 'a1').accessToken, 'SECRET');   // stays signed in
  assert.equal((await s.req('GET', '/api/state')).json.loggedIn, true);             // the other account is still active
  await s.req('POST', '/api/accounts/remove', { id: 'a1' });
  assert.deepEqual(s.store.accounts.map((a) => a.id), ['a2']);
  s.close();
});

test('a manual hold uses the window looked up on the server', async () => {
  const s = await start();
  const r = await s.req('POST', '/api/hold/now', { showId: '5', name: 'Show', showtimeId: 'w9', want: 2 });
  assert.equal(r.status, 200);
  assert.deepEqual(s.calls[0], ['hold', 'w9', 2]);
  s.close();
});

test('other websites cannot drive the app', async () => {
  const s = await start();
  assert.equal((await s.req('GET', '/api/state', null, { Host: 'evil.example' })).status, 403);
  assert.equal((await s.req('POST', '/api/plan/armed', { armed: true }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await s.req('POST', '/api/plan/armed', null, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal(s.store.plan.armed, false);
  s.close();
});

test("the show list is for the city saved in Settings", async () => {
  const s = await start();
  await s.req("POST", "/api/settings", { city: "2" });
  s.calls.length = 0;
  await s.req("GET", "/api/shows");
  assert.deepEqual(s.calls[0], ["shows", "2"]);
  s.close();
});

test("starred shows are remembered until unstarred", async () => {
  const s = await start();
  await s.req("POST", "/api/star", { showId: "5", on: true });
  await s.req("POST", "/api/star", { showId: "7", on: true });
  await s.req("POST", "/api/star", { showId: "5", on: true });
  assert.deepEqual((await s.req("GET", "/api/state")).json.stars, ["5", "7"]);
  assert.deepEqual(openStore(s.store.dir).stars.ids, ["5", "7"]);
  await s.req("POST", "/api/star", { showId: "5", on: false });
  assert.deepEqual(s.store.stars.ids, ["7"]);
  assert.equal((await s.req("POST", "/api/star", { showId: "x", on: true })).status, 400);
  s.close();
});

test('the detailed log is served to the page', async () => {
  const s = await start();
  s.store.detail('wait', 'Waiting 1 s');
  const r = await s.req('GET', '/api/detail');
  assert.equal(r.json.lines[0].text, 'Waiting 1 s');
  assert.match(r.json.file, /detail-\d{4}-\d\d-\d\d\.log$/);
  s.close();
});

test('a ticket page shows its codes, and Share publishes it', async () => {
  const opened = [];
  const order = { id: '77', show: 'Show <b>x</b>', venue: 'Venue', seats: 2, section: 'Orch', row: 'A', seatNumbers: ['1', '2'], confirmation: 'C1', at: Date.parse('2026-12-04T20:30:00-05:00'), barcodes: [{ type: 'QR', image: 'https://img.ttix.io/prod/x.png' }] };
  const client = { loggedIn: () => true, accounts: () => [], orders: async () => ({ orders: [order], errors: [] }), ordersSoFar: () => ({ orders: [order], running: false }) };
  const server = createApp({ store: openStore(tmp()), client, engine: { state: () => ({}) }, checkout: {}, ui: '', quit: () => {}, openUrl: (u) => opened.push(u), publisher: fakePublisher });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  server.unref();
  const port = server.address().port;
  const get = (p) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: p }, (res) => { let t = ''; res.on('data', (d) => (t += d)); res.on('end', () => resolve({ status: res.statusCode, text: t })); }).on('error', reject));
  const post = (p, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: p, headers: { 'Content-Type': 'application/json' } }, (res) => { let t = ''; res.on('data', (d) => (t += d)); res.on('end', () => resolve({ status: res.statusCode, text: t })); });
    r.on('error', reject); r.end(JSON.stringify(body));
  });
  try {
    const page = await get('/ticket/77');
    assert.equal(page.status, 200);
    assert.match(page.text, /<img src="https:\/\/img\.ttix\.io\/prod\/x\.png"/);
    assert.match(page.text, /Show &lt;b&gt;x&lt;\/b&gt;/);
    assert.equal((await get('/ticket/999')).status, 404);
    assert.equal((await get('/ticket/abc')).status, 404);
    assert.equal((await post('/api/ticket/share', { id: '77' })).status, 200);
    assert.deepEqual(opened, ['https://pub.test/77-0/']);
    assert.equal((await post('/api/ticket/share', { id: '999' })).status, 400);
    assert.equal(opened.length, 1);
  } finally { server.close(); }
});

test('a multi-ticket order shares one link per ticket, each page showing one code', async () => {
  const opened = [];
  const order = { id: '88', show: 'Two', venue: 'V', seats: 2, section: 'Orch', row: 'A', seatNumbers: ['21', '22'], confirmation: 'C2', at: Date.parse('2026-12-04T20:30:00-05:00'), barcodes: [{ type: 'QR', image: 'https://img.ttix.io/prod/a.png' }, { type: 'QR', image: 'https://img.ttix.io/prod/b.png' }] };
  const client = { loggedIn: () => true, accounts: () => [], orders: async () => ({ orders: [order], errors: [] }), ordersSoFar: () => ({ orders: [order], running: false }) };
  const server = createApp({ store: openStore(tmp()), client, engine: { state: () => ({}) }, checkout: {}, ui: '', quit: () => {}, openUrl: (u) => opened.push(u), publisher: fakePublisher });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  server.unref();
  const port = server.address().port;
  const get = (p) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: p }, (res) => { let t = ''; res.on('data', (d) => (t += d)); res.on('end', () => resolve({ status: res.statusCode, text: t })); }).on('error', reject));
  const post = (p, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: p, headers: { 'Content-Type': 'application/json' } }, (res) => { let t = ''; res.on('data', (d) => (t += d)); res.on('end', () => resolve({ status: res.statusCode, text: t })); });
    r.on('error', reject); r.end(JSON.stringify(body));
  });
  try {
    const p0 = await get('/ticket/88');
    assert.equal(p0.status, 200);
    assert.match(p0.text, /img\.ttix\.io\/prod\/a\.png/);
    assert.doesNotMatch(p0.text, /img\.ttix\.io\/prod\/b\.png/);
    assert.match(p0.text, /Ticket 1 of 2/);
    assert.match(p0.text, /Seat 21/);
    const p1 = await get('/ticket/88/1');
    assert.match(p1.text, /img\.ttix\.io\/prod\/b\.png/);
    assert.doesNotMatch(p1.text, /img\.ttix\.io\/prod\/a\.png/);
    assert.match(p1.text, /Ticket 2 of 2/);
    assert.match(p1.text, /Seat 22/);
    assert.equal((await post('/api/ticket/share', { id: '88' })).status, 200);
    assert.deepEqual(opened, ['https://pub.test/88-0/', 'https://pub.test/88-1/']);
  } finally { server.close(); }
});

test('"Generate all links" publishes only upcoming tickets without a link, in one publish', async () => {
  const ticket = (id, at, codes) => ({ id, show: 'Show', venue: 'V', seats: codes, section: 'Orch', row: 'A', seatNumbers: [], confirmation: id, at, barcodes: Array.from({ length: codes }, () => ({ type: 'QR', image: 'https://img.ttix.io/prod/a.png' })) });
  const orders = [ticket('1', Date.now() + 86400e3, 2), ticket('2', Date.now() - 86400e3, 1), ticket('3', Date.now() + 86400e3, 0)];
  const done = new Set(['1-0']), published = [];
  const publisher = { has: (k) => done.has(k), url: (k) => 'https://pub.test/' + k + '/', publish: async (pages) => { published.push(pages.map((p) => p.key)); for (const p of pages) done.add(p.key); return pages.map((p) => 'https://pub.test/' + p.key + '/'); } };
  const s = await start({ publisher, client: { loggedIn: () => true, accounts: () => [], ordersSoFar: () => ({ orders, running: false }) } });
  const r = await s.req('POST', '/api/ticket/share-all', {});
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { made: 1 });
  assert.deepEqual(published, [['1-1']]);
  assert.deepEqual((await s.req('POST', '/api/ticket/share-all', {})).json, { made: 0 });
  assert.equal(published.length, 1);
  s.close();
});

test('asking for a code passes the typed name, or a random one for each e-mail when asked', async () => {
  const s = await start();
  await s.req('POST', '/api/login/request', { emails: ['a@x.com'], firstName: 'Sam', lastName: 'Lee' });
  assert.deepEqual(s.calls.find((c) => c[0] === 'loginRequest')[2], { firstName: 'Sam', lastName: 'Lee', password: '' });
  s.calls.length = 0;
  await s.req('POST', '/api/login/request', { emails: ['p@x.com'], firstName: 'Sam', lastName: 'Lee', password: 'My-Pass-123' });
  assert.equal(s.calls.find((c) => c[0] === 'loginRequest')[2].password, 'My-Pass-123');
  s.calls.length = 0;
  await s.req('POST', '/api/login/request', { emails: ['b@x.com', 'c@x.com'], firstName: 'Sam', lastName: 'Lee', randomName: true });
  const names = s.calls.filter((c) => c[0] === 'loginRequest').map((c) => c[2]);
  assert.equal(names.length, 2);
  for (const n of names) { assert.match(n.firstName, /^[A-Z][a-z]+$/); assert.notEqual(n.firstName + n.lastName, 'SamLee'); }
  s.close();
});

test('automatic login asks for each code, reads it from the mailbox and logs in; a failure does not stop the rest', async () => {
  const s = await start();
  const r = await s.req('POST', '/api/login/auto', { emails: ['a@x.com', 'bad@x.com', 'c@x.com'], firstName: 'Sam', lastName: 'Lee' });
  assert.deepEqual(r.json.results.map((x) => [x.email, x.ok]).sort(), [['a@x.com', true], ['bad@x.com', false], ['c@x.com', true]]);
  assert.match(r.json.results.find((x) => !x.ok).error, /in time/);
  assert.deepEqual(s.calls.filter((c) => c[0] === 'loginVerify').map((c) => [c[1], c[2]]).sort(), [['a@x.com', '111222'], ['c@x.com', '111222']]);
  assert.equal((await s.req('GET', '/api/state')).json.inbox.rush.enabled, true);
  s.close();
});

test('page pings reach the page watch: open beats, closing says goodbye, bad ids are ignored', async () => {
  const seen = [];
  const s = await start({ pages: { beat: (id) => seen.push(['beat', id]), bye: (id) => seen.push(['bye', id]) } });
  await s.req('POST', '/api/page', { id: 'abc123', state: 'open' });
  await s.req('POST', '/api/page', { id: 'abc123', state: 'closing' });
  await s.req('POST', '/api/page', { id: '../x y', state: 'open' });
  assert.deepEqual(seen, [['beat', 'abc123'], ['bye', 'abc123']]);
  s.close();
});

test('automatic login runs as many at once as the setting says and reports its progress', async () => {
  let live = 0, peak = 0;
  const release = [];
  const inbox = { enabled: () => true, status: () => ({ enabled: true }), getCode: () => { live++; peak = Math.max(peak, live); return new Promise((r) => release.push(() => { live--; r('111222'); })); } };
  const s = await start({ inbox });
  await s.req('POST', '/api/settings', { loginAtOnce: 2 });
  const run = s.req('POST', '/api/login/auto', { emails: ['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com', 'e@x.com'], firstName: 'Sam', lastName: 'Lee' });
  const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 5)); };
  await until(() => release.length === 2);
  assert.equal(peak, 2);
  let st = (await s.req('GET', '/api/state')).json.login.rush;
  assert.deepEqual({ total: st.total, done: st.done, running: st.running }, { total: 5, done: 0, running: 2 });
  release.shift()();
  await until(() => release.length === 2);   // the freed slot is taken by the next e-mail at once
  st = (await s.req('GET', '/api/state')).json.login.rush;
  assert.deepEqual({ total: st.total, done: st.done, running: st.running }, { total: 5, done: 1, running: 2 });
  while (release.length || live) { if (release.length) release.shift()(); await new Promise((r) => setTimeout(r, 5)); }
  const r = await run;
  assert.equal(r.json.results.length, 5);
  assert.equal(peak, 2);
  assert.deepEqual((await s.req('GET', '/api/state')).json.login, { rush: null, lottery: null });   // nothing running any more
  s.close();
});

test('the "logins at once" setting defaults to 4 and is a whole number; 0 still logs in one at a time', async () => {
  const { clean } = require('../src/settings');
  assert.equal(clean({}).loginAtOnce, 4);
  assert.equal(clean({ loginAtOnce: 7.6 }).loginAtOnce, 8);
  const s = await start();
  await s.req('POST', '/api/settings', { loginAtOnce: 0 });
  const r = await s.req('POST', '/api/login/auto', { emails: ['a@x.com', 'c@x.com'], firstName: 'Sam', lastName: 'Lee' });
  assert.equal(r.json.results.filter((x) => x.ok).length, 2);
  s.close();
});

test('proxy test checks every saved line, reports progress, and never shows the login or password', async () => {
  const probed = [];
  const proxyProbe = async (proxy) => { probed.push(proxy); if (proxy.host === 'bad.example') return { ok: false, ms: 12, error: 'HTTP 403 (blocked page)' }; return { ok: true, ms: 40 }; };
  const s = await start({ proxyProbe });
  await s.req('POST', '/api/proxies', { list: ['1.1.1.1:80:me:secretpw', 'bad.example:8080:me:secretpw', 'garbage', ''] });
  assert.equal((await s.req('POST', '/api/proxies/test', {})).json.started, true);
  let r;
  for (let i = 0; i < 200; i++) { r = (await s.req('GET', '/api/proxies/test')).json; if (!r.running) break; await new Promise((x) => setTimeout(x, 5)); }
  assert.equal(r.running, false);
  assert.deepEqual({ total: r.total, done: r.done, ok: r.ok }, { total: 3, done: 3, ok: 1 });
  assert.deepEqual(r.results.map((x) => [x.line, x.label, x.ok]), [[1, '1.1.1.1:80', true], [2, 'bad.example:8080', false], [3, 'garbage', false]]);
  assert.match(r.results[1].error, /403/);
  assert.match(r.results[2].error, /read/);
  assert.equal(probed.length, 2);   // the unreadable line is not sent anywhere
  assert.equal(JSON.stringify(r).includes('secretpw'), false);
  assert.equal(JSON.stringify((await s.req('GET', '/api/state')).json.proxyTest).includes('secretpw'), false);
  s.close();
});

test('proxy test with nothing saved says so, and a second start while running is refused', async () => {
  let release; const gate = new Promise((r) => (release = r));
  const s = await start({ proxyProbe: async () => { await gate; return { ok: true, ms: 1 }; } });
  assert.match((await s.req('POST', '/api/proxies/test', {})).json.error, /no proxies/i);
  await s.req('POST', '/api/proxies', { list: ['1.1.1.1:80'] });
  assert.equal((await s.req('POST', '/api/proxies/test', {})).json.started, true);
  assert.match((await s.req('POST', '/api/proxies/test', {})).json.error, /already/i);
  release();
  s.close();
});

test('a big pasted proxy list (thousands of lines) is saved, not refused as too large', async () => {
  const s = await start();
  const list = Array.from({ length: 6000 }, (_, i) => `10.${i % 250}.${Math.floor(i / 250)}.1:8080:user${i}:password${i}`);
  const r = await s.req('POST', '/api/proxies', { list });
  assert.equal(r.status, 200);
  assert.equal(r.json.proxies.length, 6000);
  assert.equal(JSON.stringify(list).length > 1e5, true);   // the old limit would have refused this
  s.close();
});

test('a show keeps its own request multiplier, and "From Settings" clears it', async () => {
  const s = await start();
  await s.req('POST', '/api/plan/cell', { showId: '5', name: 'Show', time: '19:00', value: '2' });
  await s.req('POST', '/api/plan/multiplier', { showId: '5', multiplier: '3' });
  assert.equal(s.store.plan.shows['5'].multiplier, 3);
  await s.req('POST', '/api/plan/multiplier', { showId: '5', multiplier: '' });
  assert.equal('multiplier' in s.store.plan.shows['5'], false);
  s.close();
});

test('a lottery win continues to checkout on its TodayTix show page, and can be dismissed', async () => {
  const opened = [];
  const store = openStore(tmp());
  const lottery = { get: (k) => (k === 'a1:9' ? { key: 'a1:9', accountId: 'a1', pageUrl: 'https://www.todaytix.com/x/nyc/shows/13709' } : k === 'a1:none' ? { key: 'a1:none', accountId: 'a1', pageUrl: '' } : null), list: () => [], dismiss: (k) => opened.push(['dismiss', k]) };
  const s = await start({ checkout: { open: async (h) => opened.push(h), visit: async () => {}, profile: () => 'P' }, lottery });
  try {
    assert.equal((await s.req('POST', '/api/win/checkout', { key: 'nope' })).status, 400);
    assert.equal((await s.req('POST', '/api/win/checkout', { key: 'a1:none' })).status, 400);
    assert.equal(opened.length, 0);
    assert.equal((await s.req('POST', '/api/win/checkout', { key: 'a1:9' })).status, 200);
    assert.deepEqual(opened, [{ accountId: 'a1', url: 'https://www.todaytix.com/x/nyc/shows/13709', proxy: null }]);
    assert.equal((await s.req('POST', '/api/win/dismiss', { key: 'a1:9' })).status, 200);
    assert.deepEqual(opened[1], ['dismiss', 'a1:9']);
  } finally { s.close(); }
});

test('the sign-in button asks the publisher to sign in', async () => {
  let asked = 0;
  const s = await start({ publisher: { signIn: async () => { asked++; } } });
  assert.deepEqual((await s.req('POST', '/api/ticket/sign-in', {})).json, { pending: false });
  assert.equal(asked, 1);
  s.close();
});

test('the key file from Settings is passed to the publisher, and only its e-mail is shown', async () => {
  const got = [];
  let info = null;
  const publisher = { keyInfo: () => info, useKey: async (t) => { got.push(t); return (info = { email: 'a@b' }); }, removeKey: () => { info = null; } };
  const s = await start({ publisher });
  assert.deepEqual((await s.req('POST', '/api/ticket/key', { key: '{"private_key":"secret"}' })).json, { email: 'a@b' });
  assert.deepEqual(got, ['{"private_key":"secret"}']);
  await s.req('POST', '/api/ticket/key/remove', {});
  assert.equal(info, null);
  s.close();
});

const box = (name, log) => ({ enabled: () => true, status: () => ({ enabled: true, key: name }), getCode: async () => { log.push(name); return '111222'; }, save: async (b) => log.push(['save', name, b.key]), clear: () => log.push(['clear', name]) });

test('rush accounts and lottery accounts each use their own AYCD key', async () => {
  const log = [];
  const s = await start({ inbox: box('rush', log), lotteryInbox: box('lottery', log) });
  await s.req('POST', '/api/login/auto', { emails: ['l@x.com'], use: 'lottery' });
  await s.req('POST', '/api/login/auto', { emails: ['r@x.com'], use: 'rush' });
  await s.req('POST', '/api/inbox', { kind: 'lottery', key: 'K2' });
  await s.req('POST', '/api/inbox/clear', { kind: 'rush' });
  assert.deepEqual(log, ['lottery', 'rush', ['save', 'lottery', 'K2'], ['clear', 'rush']]);
  assert.deepEqual((await s.req('GET', '/api/state')).json.inbox, { rush: { enabled: true, key: 'rush' }, lottery: { enabled: true, key: 'lottery' } });
  s.close();
});

test('automatic login asks for no code when the account only had to be added to the other tab', async () => {
  const log = [];
  const s = await start({ inbox: box('rush', log), lotteryInbox: box('lottery', log) });
  s.client.loginRequest = async () => ({ added: true });
  const r = await s.req('POST', '/api/login/auto', { emails: ['me@x.com'], use: 'lottery' });
  assert.equal(r.json.results[0].ok, true);
  assert.deepEqual(log, []);
  s.close();
});

test('removing all of one tab deletes its own accounts and keeps the shared ones for the other', async () => {
  const s = await start();
  s.store.accounts = [{ id: 'r', use: 'rush' }, { id: 'l', use: 'lottery' }, { id: 'b' }];
  s.client.accounts = () => s.store.accounts.map((a) => ({ id: a.id, use: a.use || 'both' }));
  s.client.setUse = async (ids, use) => { for (const a of s.store.accounts) if (ids.includes(a.id)) a.use = use; };
  s.store.plan.armed = true;
  assert.equal((await s.req('POST', '/api/accounts/clear', { kind: 'lottery' })).status, 200);
  assert.deepEqual(s.store.accounts, [{ id: 'r', use: 'rush' }, { id: 'b', use: 'rush' }]);
  assert.equal(s.store.plan.armed, true);
  await s.req('POST', '/api/accounts/clear', { kind: 'rush' });
  assert.deepEqual(s.store.accounts, []);
  assert.equal(s.store.plan.armed, false);
  s.close();
});
