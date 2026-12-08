const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { createDevices } = require('../src/devices');

/** A fake Firestore: one JSON doc per path, the way the REST API answers (same shape as sync.test.js's). */
function cloud() {
  const docs = new Map();
  const fetch = async (url, opts = {}) => {
    const key = new URL(url).pathname;
    if (opts.method === 'PATCH') { docs.set(key, JSON.parse(opts.body).fields); return { ok: true, status: 200, json: async () => ({}) }; }
    if (key.endsWith('/devices')) {   // listing the subcollection
      const prefix = key + '/';
      const documents = [...docs.entries()].filter(([k]) => k.startsWith(prefix)).map(([k, fields]) => ({ name: 'projects/p/databases/(default)/documents' + k, fields }));
      return { ok: true, status: 200, json: async () => (documents.length ? { documents } : {}) };
    }
    if (!docs.has(key)) return { ok: false, status: 404 };
    return { ok: true, status: 200, json: async () => ({ fields: docs.get(key) }) };
  };
  return { fetch, docs };
}
function pc(c, { dir, name, now = () => 1000 } = {}) {
  dir ||= fs.mkdtempSync(path.join(os.tmpdir(), 'rd-dev-'));
  const d = createDevices({ dir, fetch: c.fetch, now, key: () => 'thekey', name, heartbeatMs: 20000 });
  return { d, dir };
}

test('a device gets a stable id and a name, kept on disk across restarts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-dev-'));
  const c = cloud();
  const a = createDevices({ dir, fetch: c.fetch, now: () => 1, key: () => 'k' });
  const id1 = a.id(), name1 = a.name();
  assert.ok(id1 && /^[0-9a-f]+$/.test(id1));
  assert.ok(name1);
  const b = createDevices({ dir, fetch: c.fetch, now: () => 1, key: () => 'k' });
  assert.equal(b.id(), id1);
  assert.equal(b.name(), name1);
});

test('heartbeat writes only this device\'s own doc; another device shows up as online, then offline once stale', async () => {
  const c = cloud();
  const a = pc(c, { name: () => 'Desktop' });
  const b = pc(c, { name: () => 'Laptop' });
  let t = 1000;
  a.d.now = () => t; b.d.now = () => t;
  await a.d.heartbeat(); await b.d.heartbeat();
  await a.d.refresh();
  let st = a.d.status();
  assert.equal(st.devices.length, 2);
  const laptop = st.devices.find((x) => x.id === b.d.id());
  assert.equal(laptop.name, 'Laptop'); assert.equal(laptop.online, true); assert.equal(laptop.you, false);
  const me = st.devices.find((x) => x.id === a.d.id());
  assert.equal(me.you, true);
  t += 90000;   // long past b's last heartbeat, a never re-heartbeats
  await a.d.refresh();
  st = a.d.status();
  assert.equal(st.devices.find((x) => x.id === b.d.id()).online, false);
});

test('choosing an active device is seen by every device, and clearing it lets any device run', async () => {
  const c = cloud();
  const a = pc(c, { name: () => 'Desktop' });
  const b = pc(c, { name: () => 'Laptop' });
  await a.d.heartbeat(); await b.d.heartbeat();
  assert.equal(a.d.isActiveHere(), true);   // nobody chosen yet: unrestricted
  await a.d.setActive(a.d.id());
  await b.d.refresh();
  assert.equal(a.d.isActiveHere(), true);
  assert.equal(b.d.isActiveHere(), false);
  assert.equal(b.d.status().activeId, a.d.id());
  await b.d.setActive('');
  await a.d.refresh();
  assert.equal(a.d.isActiveHere(), true);
  assert.equal(b.d.isActiveHere(), true);
  assert.equal(a.d.status().activeId, '');
});

test('a device can rename itself; the new name is heartbeated and persists across restarts', async () => {
  const c = cloud();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-dev-'));
  const a = createDevices({ dir, fetch: c.fetch, now: () => 1, key: () => 'thekey' });
  const before = a.name();
  a.rename('My desktop');
  assert.equal(a.name(), 'My desktop');
  await a.heartbeat();
  const b = pc(c);
  await b.d.refresh();
  assert.equal(b.d.status().devices.find((x) => x.id === a.id()).name, 'My desktop');
  const again = createDevices({ dir, fetch: c.fetch, now: () => 1, key: () => 'thekey' });
  assert.equal(again.name(), 'My desktop');
  assert.notEqual(again.name(), before);
});

test('a fetch failure is reported but does not throw, and keeps the last known device list', async () => {
  const c = cloud();
  const a = pc(c);
  const b = pc(c);
  await a.d.heartbeat(); await b.d.heartbeat();
  await a.d.refresh();
  assert.equal(a.d.status().devices.length, 2);
  let fail = true;
  const flaky = async (...args) => { if (fail) throw new Error('offline'); return c.fetch(...args); };
  const a2 = createDevices({ dir: a.dir, fetch: flaky, now: () => 1, key: () => 'thekey' });
  await a2.refresh();
  assert.match(a2.status().error, /offline/);
  assert.equal(a2.status().devices.length, 2);   // the cache loaded from disk at startup, untouched by the failed refresh
  fail = false;
  await a2.refresh();
  assert.equal(a2.status().error, '');
});
