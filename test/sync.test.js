const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { createSync, mergeAccounts } = require('../src/sync');

const acct = (o) => ({ id: 'id-' + o.email, email: o.email, name: '', accessToken: 't', refreshToken: 'r', expiresAt: 1, customerId: o.customerId || o.email, anonId: 'a', active: true, ...o });

/** A fake Firestore: one document per URL path, the way the REST API answers. */
function cloud() {
  const docs = new Map();
  const fetch = async (url, opts = {}) => {
    const key = new URL(url).pathname;
    if (opts.method === 'PATCH') { docs.set(key, JSON.parse(opts.body).fields); return { ok: true, status: 200, json: async () => ({}) }; }
    if (!docs.has(key)) return { ok: false, status: 404 };
    return { ok: true, status: 200, json: async () => ({ fields: docs.get(key) }) };
  };
  return { fetch, docs };
}
function pc(c, accounts = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-sync-'));
  const store = { dir, accounts, saves: 0, save() { this.saves++; if (this.onSave) this.onSave(); } };
  let t = 1000;
  const sync = createSync({ store, fetch: c.fetch, now: () => ++t, debounceMs: 5 });
  store.onSave = sync.touch;
  return { store, sync, dir };
}
const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));

test('a new PC makes its own key and uploads its accounts', async () => {
  const c = cloud();
  const a = pc(c, [acct({ email: 'a@x.com' })]);
  assert.match(a.sync.key(), /^[0-9a-f]{48}$/);
  await a.sync.pull();
  assert.equal(c.docs.size, 1);
  const saved = JSON.parse([...c.docs.values()][0].json.stringValue);
  assert.equal(saved[0].email, 'a@x.com');
  assert.equal(JSON.parse(fs.readFileSync(path.join(a.dir, 'sync.json'), 'utf8')).key, a.sync.key());
});

test('a second PC using the same key gets the accounts', async () => {
  const c = cloud();
  const a = pc(c, [acct({ email: 'a@x.com' }), acct({ email: 'b@x.com' })]);
  await a.sync.pull();
  const b = pc(c, []);
  await b.sync.useKey(a.sync.key());
  assert.deepEqual(b.store.accounts.map((x) => x.email), ['a@x.com', 'b@x.com']);
});

test('a change on one PC reaches the other, including a removal', async () => {
  const c = cloud();
  const a = pc(c, [acct({ email: 'a@x.com' }), acct({ email: 'b@x.com' })]);
  await a.sync.pull();
  const b = pc(c, []);
  await b.sync.useKey(a.sync.key());
  a.store.accounts = a.store.accounts.filter((x) => x.email !== 'a@x.com');
  a.store.save();
  await wait();
  assert.equal(await b.sync.pull(), true);
  assert.deepEqual(b.store.accounts.map((x) => x.email), ['b@x.com']);
});

test('the other PC keeps its own id and on/off switch for accounts it already has', async () => {
  const c = cloud();
  const a = pc(c, [acct({ email: 'a@x.com', id: 'one' })]);
  await a.sync.pull();
  const b = pc(c, [acct({ email: 'a@x.com', id: 'two', active: false })]);
  await b.sync.useKey(a.sync.key());
  assert.equal(b.store.accounts.length, 1);
  assert.equal(b.store.accounts[0].id, 'two');
  assert.equal(b.store.accounts[0].active, false);
});

test('merge keeps the fresher login of an account and adds missing ones', () => {
  const out = mergeAccounts([acct({ email: 'a@x.com', accessToken: 'old', expiresAt: 5 })], [acct({ email: 'a@x.com', accessToken: 'new', expiresAt: 9 }), acct({ email: 'b@x.com' })]);
  assert.equal(out.length, 2);
  assert.equal(out[0].accessToken, 'new');
});

test('a key that is not a sync key is refused, and a cloud failure is reported', async () => {
  const c = cloud();
  const a = pc(c, []);
  await assert.rejects(a.sync.useKey('nope'), /not a sync key/);
  const bad = createSync({ store: { dir: a.dir, accounts: [], save() {} }, fetch: async () => ({ ok: false, status: 403 }) });
  await bad.pull();
  assert.match(bad.status().error, /403/);
});

test('what an account is used for is kept on load and when a copy without it wins the merge', () => {
  const { normalizeAccount } = require('../src/store');
  const { mergeAccounts } = require('../src/sync');
  assert.equal(normalizeAccount({ email: 'a@x.com', use: 'rush' }).use, 'rush');
  assert.equal('use' in normalizeAccount({ email: 'a@x.com', use: 'junk' }), false);
  const [merged] = mergeAccounts([acct({ email: 'a@x.com', use: 'lottery' })], [acct({ email: 'a@x.com', expiresAt: 5 })]);
  assert.equal(merged.use, 'lottery');
});

test('the plan travels through one document: this PC uploads it, another PC takes it, and the phone view is there', async () => {
  const c = cloud();
  const a = pc(c, []), b = pc(c, []);
  a.store.plan = { armed: true, shows: { 7: { name: 'Hamilton', cells: { any: 2, '19:00': 'any', '20:00': 0 } } } };
  await a.sync.pull();
  const planDoc = [...c.docs.entries()].find(([k]) => k.endsWith('-plan'));
  assert.ok(planDoc, 'one plan document');
  const j = JSON.parse(planDoc[1].json.stringValue);
  assert.equal(j.armed, true);
  assert.deepEqual(j.cells, { 7: { any: 2, '19:00': 'a' } });
  assert.deepEqual(j.names, { 7: 'Hamilton' });
  b.store.plan = { armed: false, shows: {} };
  await b.sync.useKey(a.sync.key());
  assert.equal(b.store.plan.shows[7].name, 'Hamilton');
  assert.equal(b.store.plan.armed, false, 'armed stays per PC');
});

test('a plan change on one PC is uploaded after the debounce', async () => {
  const c = cloud();
  const a = pc(c, []);
  a.store.plan = { armed: false, shows: {} };
  await a.sync.pull();
  a.store.plan.shows[9] = { name: 'Wicked', cells: { any: 1 } };
  a.store.save();
  await wait(60);
  const planDoc = [...c.docs.entries()].find(([k]) => k.endsWith('-plan'));
  assert.equal(JSON.parse(planDoc[1].json.stringValue).names[9], 'Wicked');
});

test('the proxy list is synced too, so a phone can import it', async () => {
  const c = cloud();
  const a = pc(c, []), b = pc(c, []);
  a.store.proxies = ['1.2.3.4:80:u:p', 'socks5://5.6.7.8:1080'];
  b.store.proxies = [];
  await a.sync.pull();
  const doc = [...c.docs.entries()].find(([k]) => k.endsWith('-proxies'));
  assert.deepEqual(JSON.parse(doc[1].json.stringValue).list, a.store.proxies);
  await b.sync.useKey(a.sync.key());
  assert.deepEqual(b.store.proxies, a.store.proxies);
});

test('Export sends this PC\'s proxies to the cloud, Import replaces the other PC\'s list with it', async () => {
  const c = cloud();
  const a = pc(c, []), b = pc(c, []);
  a.store.proxies = ['1.2.3.4:80:u:p'];
  await a.sync.proxiesExport();
  await b.sync.useKey(a.sync.key());
  b.store.proxies = ['9.9.9.9:1'];
  assert.equal(await b.sync.proxiesImport(), true);
  assert.deepEqual(b.store.proxies, ['1.2.3.4:80:u:p']);
});

test('Rush and Lottery proxy lists are both synced', async () => {
  const c = cloud();
  const a = pc(c, []), b = pc(c, []);
  b.store.proxies = []; b.store.lotteryProxies = [];
  a.store.proxies = ['1.1.1.1:1:u:p']; a.store.lotteryProxies = ['2.2.2.2:2:u:p'];
  await a.sync.proxiesExport();
  await b.sync.useKey(a.sync.key());
  assert.deepEqual(b.store.proxies, ['1.1.1.1:1:u:p']);
  assert.deepEqual(b.store.lotteryProxies, ['2.2.2.2:2:u:p']);
});

test('a long account list is cut into pieces under the cloud size limit, and another PC gets all of it', async () => {
  const c = cloud();
  const many = Array.from({ length: 700 }, (_, i) => acct({ email: `user${i}@x.com`, accessToken: 'x'.repeat(1000) }));
  const a = pc(c, many), b = pc(c, []);
  await a.sync.pull();
  for (const [, f] of c.docs) assert.ok(f.json.stringValue.length < 500000);
  assert.ok(c.docs.size >= 2);
  await b.sync.useKey(a.sync.key());
  assert.equal(b.store.accounts.length, 700);
  // shrinking the list empties the pieces no longer needed
  a.store.accounts = many.slice(0, 5); a.store.save(); await wait(60);
  const c2 = pc(c, []); await c2.sync.useKey(a.sync.key());
  assert.equal(c2.store.accounts.length, 5);
});
