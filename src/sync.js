'use strict';
// Keeps the account list the same on every PC through a Firebase (Firestore) document.
// The document is named by a long random "sync key" that works like a password: copy it to the other PC once.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { normalizeAccount } = require('./store');

const PROJECT = 'rush-desk-accounts-raid';
const API_KEY = 'AIzaSyCZ-enS6-isNs6A21F9ThyY5jQxe2DDi6k';   // identifies the project only; the sync key is what protects the data
const sameAccount = (a, b) => (a.customerId && a.customerId === b.customerId) || (a.email && a.email === b.email);

/** Union of two lists. For an account on both sides the fresher login wins, but this PC keeps its own id and on/off switch. */
function mergeAccounts(local, remote) {
  const out = local.map((a) => ({ ...a }));
  for (const r of remote.map(normalizeAccount).filter(Boolean)) {
    const mine = out.find((a) => sameAccount(a, r));
    if (!mine) out.push(r);
    else if (r.expiresAt > mine.expiresAt || (!mine.accessToken && r.accessToken)) Object.assign(mine, { ...r, id: mine.id, active: mine.active });
  }
  return out;
}

function createSync({ store, fetch = globalThis.fetch, project = PROJECT, apiKey = API_KEY, now = Date.now, debounceMs = 3000 }) {
  const file = path.join(store.dir, 'sync.json');
  const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
  const cfg = read();
  const save = () => fs.writeFileSync(file, JSON.stringify({ key: cfg.key, syncedAt: cfg.syncedAt || 0, hash: cfg.hash || '' }, null, 2));
  if (!cfg.key) { cfg.key = crypto.randomBytes(24).toString('hex'); save(); }
  const status = { at: cfg.syncedAt || 0, error: '', busy: false };
  let timer = null, queue = Promise.resolve(), ready = false;
  const snapshot = () => JSON.stringify(store.accounts);
  const hashOf = (text) => crypto.createHash('sha1').update(text).digest('hex');
  const same = () => hashOf(snapshot()) === cfg.hash;   // this PC's accounts equal what was last synced
  const url = () => `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/vaults/${cfg.key}?key=${apiKey}`;
  const fail = (e) => { status.error = e.message; };

  async function remote() {
    const res = await fetch(url());
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`cloud sync failed (${res.status})`);
    const doc = await res.json();
    return { at: Number(doc.fields?.at?.integerValue || 0), accounts: JSON.parse(doc.fields?.json?.stringValue || '[]') };
  }
  async function put() {
    const at = now();
    const res = await fetch(url(), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fields: { json: { stringValue: snapshot() }, at: { integerValue: String(at) } } }) });
    if (!res.ok) throw new Error(`cloud sync failed (${res.status})`);
    cfg.hash = hashOf(snapshot()); cfg.syncedAt = at; status.at = at; save();
  }
  const run = (job) => { const p = queue.then(async () => { status.busy = true; status.error = ''; try { return await job(); } catch (e) { fail(e); } finally { status.busy = false; } }); queue = p; return p; };

  /** Fetches the cloud copy and uploads this PC's when that is newer or the cloud has none. Resolves to true if accounts changed here. */
  const pull = () => run(async () => {
    const r = await remote();
    if (!r) { await put(); ready = true; return false; }
    const theirs = r.accounts.map(normalizeAccount).filter(Boolean);
    let changed = false;
    if (r.at > (cfg.syncedAt || 0)) {
      // Nothing changed on this PC since the last sync: take the cloud list as is (so removals travel). Otherwise merge both.
      const next = same() ? theirs : mergeAccounts(store.accounts, theirs);
      const mine = new Map(store.accounts.map((a) => [a.customerId || a.email, a]));   // keep this PC's id and on/off switch
      const before = snapshot();
      store.accounts = next.map((a) => { const m = mine.get(a.customerId || a.email); return m ? { ...a, id: m.id, active: m.active, use: a.use || m.use } : a; });
      changed = snapshot() !== before;
      store.save();
      cfg.syncedAt = r.at; status.at = r.at; save();
    }
    if (JSON.stringify(theirs) !== snapshot()) await put(); else { cfg.hash = hashOf(snapshot()); save(); }
    ready = true;
    return changed;
  });
  /** Called whenever the store saves: uploads the accounts shortly after they change. */
  const touch = () => {
    if (!ready || same()) return;
    clearTimeout(timer);
    timer = setTimeout(() => run(() => (same() ? null : put())), debounceMs);
    timer.unref?.();
  };
  return {
    pull, touch,
    key: () => cfg.key,
    status: () => ({ ...status, key: cfg.key }),
    /** Switch to the key from another PC and take its accounts. */
    async useKey(key) {
      const k = String(key || '').trim();
      if (!/^[0-9a-f]{48}$/.test(k)) throw new Error('That is not a sync key');
      cfg.key = k; cfg.syncedAt = 0; cfg.hash = ''; ready = false; save();
      await pull();
      if (status.error) throw new Error(status.error);
    },
  };
}
module.exports = { createSync, mergeAccounts, PROJECT, API_KEY };
