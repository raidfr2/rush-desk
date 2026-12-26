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
  const save = () => fs.writeFileSync(file, JSON.stringify({ key: cfg.key, syncedAt: cfg.syncedAt || 0, hash: cfg.hash || '', planAt: cfg.planAt || 0, planHash: cfg.planHash || '', proxiesAt: cfg.proxiesAt || 0, proxiesHash: cfg.proxiesHash || '', shards: cfg.shards || 1 }, null, 2));
  if (!cfg.key) { cfg.key = crypto.randomBytes(24).toString('hex'); save(); }
  const status = { at: cfg.syncedAt || 0, error: '', busy: false };
  let timer = null, queue = Promise.resolve(), ready = false;
  const snapshot = () => JSON.stringify(store.accounts);
  function hashOf(text) { return crypto.createHash('sha1').update(text).digest('hex'); }
  const same = () => hashOf(snapshot()) === cfg.hash;   // this PC's accounts equal what was last synced
  const fail = (e) => { status.error = e.message; };

  // Next to the accounts there are two more documents, vaults/<key>-plan and vaults/<key>-proxies. The plan is the one plan link:
  // this exe writes it, other PCs read it to share the shows, and the phone app reads the same document (armed, cells, names).
  // The proxy list goes the same way, so a phone can import it.
  const planShows = () => store.plan?.shows || {};
  /** What the phone app reads from the plan: per show, the cells that are on ('any' is its "a"), and the show names. */
  function phoneView() {
    const cells = {}, names = {};
    for (const [id, show] of Object.entries(planShows())) {
      const on = {};
      for (const [k, v] of Object.entries(show.cells || {})) if (v) on[k] = v === 'any' ? 'a' : v;
      if (Object.keys(on).length) { cells[id] = on; if (show.name) names[id] = show.name; }
    }
    return { cells, names };
  }
  /**
   * One synced document. state(): this PC's part as text. payload(at): the document's JSON. take(json): puts a newer cloud copy
   * here. present(): false when this PC has nothing to sync (a store without it).
   */
  function syncedDoc(suffix, { present, state, payload, take, empty }) {
    const url = () => `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/vaults/${cfg.key}-${suffix}?key=${apiKey}`;
    const atKey = suffix + 'At', hashKey = suffix + 'Hash';
    // A PC that never synced and has nothing here has nothing to protect.
    const same = () => !present() || hashOf(state()) === cfg[hashKey] || (!cfg[hashKey] && empty());
    async function get() {
      const res = await fetch(url());
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`cloud sync failed (${res.status})`);
      const doc = await res.json();
      return { at: Number(doc.fields?.at?.integerValue || 0), json: JSON.parse(doc.fields?.json?.stringValue || '{}') };
    }
    async function put() {
      const at = now();
      const res = await fetch(url(), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fields: { json: { stringValue: JSON.stringify(payload(at)) }, at: { integerValue: String(at) } } }) });
      if (!res.ok) throw new Error(`cloud sync failed (${res.status})`);
      cfg[hashKey] = hashOf(state()); cfg[atKey] = at; save();
    }
    /** Takes the cloud copy when this PC has not changed its own since the last sync; otherwise uploads this PC's. True if it changed here. */
    async function sync() {
      if (!present()) return false;
      const r = await get();
      if (!r) { await put(); return false; }
      if (same() && r.at > (cfg[atKey] || 0)) {
        const before = state();
        take(r.json);
        cfg[atKey] = r.at; cfg[hashKey] = hashOf(state()); save();
        const changed = state() !== before;
        if (changed) store.save();
        return changed;
      }
      if (!same()) await put();
      return false;
    }
    /** Takes the cloud copy now, whatever this PC has. Returns false when the cloud has none. */
    async function force() {
      const r = await get();
      if (!r) return false;
      take(r.json); cfg[atKey] = r.at; cfg[hashKey] = hashOf(state()); save(); store.save();
      return true;
    }
    return { same, put, sync, force };
  }
  const planDoc = syncedDoc('plan', {
    present: () => Boolean(store.plan),
    state: () => JSON.stringify({ shows: planShows(), armed: Boolean(store.plan?.armed) }),   // armed travels to the phone only: a PC keeps its own
    payload: (at) => ({ v: 1, updated: at, armed: Boolean(store.plan?.armed), ...phoneView(), shows: planShows() }),
    take: (j) => { store.plan.shows = j.shows || {}; for (const show of Object.values(store.plan.shows)) delete show.multiplier; },
    empty: () => !Object.keys(planShows()).length,
  });
  const proxyDoc = syncedDoc('proxies', {
    present: () => Array.isArray(store.proxies),
    state: () => JSON.stringify([store.proxies || [], store.lotteryProxies || []]),
    payload: (at) => ({ v: 1, updated: at, list: store.proxies || [], lottery: store.lotteryProxies || [] }),   // list = Rush (the phone reads it)
    take: (j) => { const clean = (l) => (Array.isArray(l) ? l.map((p) => String(p || '').trim()).filter(Boolean) : []); store.proxies = clean(j.list); store.lotteryProxies = clean(j.lottery); },
    empty: () => !(store.proxies || []).length && !(store.lotteryProxies || []).length,
  });
  const syncExtras = async () => { const a = await planDoc.sync(), b = await proxyDoc.sync(); return a || b; };
  const extrasSame = () => planDoc.same() && proxyDoc.same();

  // The cloud rules refuse a document over 500,000 characters, so a long account list is cut into pieces: the first is the main
  // document (a plain list, as the phone reads it), the rest are vaults/<key>-a2, -a3 ... Pieces that are no longer needed are emptied.
  const LIMIT = 400000;
  const shardUrl = (n) => `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/vaults/${cfg.key}${n > 1 ? '-a' + n : ''}?key=${apiKey}`;
  const chunksOf = (accounts) => {
    const out = [[]]; let size = 2;
    for (const a of accounts) {
      const len = JSON.stringify(a).length + 1;
      if (size + len > LIMIT && out[out.length - 1].length) { out.push([]); size = 2; }
      out[out.length - 1].push(a); size += len;
    }
    return out;
  };
  async function remote() {
    const res = await fetch(shardUrl(1));
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`cloud sync failed (${res.status})`);
    const doc = await res.json();
    const out = { at: Number(doc.fields?.at?.integerValue || 0), accounts: JSON.parse(doc.fields?.json?.stringValue || '[]') };
    for (let n = 2; n <= (cfg.shards || 1) + 20; n++) {   // pieces written by any PC, found by asking until one is missing
      const r = await fetch(shardUrl(n));
      if (r.status === 404) break;
      if (!r.ok) throw new Error(`cloud sync failed (${r.status})`);
      out.accounts.push(...JSON.parse((await r.json()).fields?.json?.stringValue || '[]'));
    }
    return out;
  }
  async function put() {
    const at = now();
    const text = snapshot();
    const chunks = chunksOf(store.accounts);
    const write = async (n, list) => {
      const res = await fetch(shardUrl(n), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fields: { json: { stringValue: JSON.stringify(list) }, at: { integerValue: String(at) } } }) });
      if (!res.ok) throw new Error(`cloud sync failed (${res.status})`);
    };
    for (let n = chunks.length; n >= 2; n--) await write(n, chunks[n - 1]);   // the main piece last: it is what says something changed
    for (let n = chunks.length + 1; n <= (cfg.shards || 1); n++) await write(n, []);
    await write(1, chunks[0]);
    cfg.shards = chunks.length;
    cfg.hash = hashOf(text); cfg.syncedAt = at; status.at = at; save();
  }
  const run = (job) => { const p = queue.then(async () => { status.busy = true; status.error = ''; try { return await job(); } catch (e) { fail(e); } finally { status.busy = false; } }); queue = p; return p; };

  /** Fetches the cloud copy and uploads this PC's when that is newer or the cloud has none. Resolves to true if accounts changed here. */
  const pull = () => run(async () => {
    const r = await remote();
    if (!r) { await put(); const pc0 = await syncExtras(); ready = true; return pc0; }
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
    if (await syncExtras()) changed = true;
    ready = true;
    return changed;
  });
  /** Called whenever the store saves: uploads the accounts shortly after they change. */
  const touch = () => {
    if (!ready || (same() && extrasSame())) return;
    clearTimeout(timer);
    timer = setTimeout(() => run(async () => { if (!same()) await put(); if (!planDoc.same()) await planDoc.put(); if (!proxyDoc.same()) await proxyDoc.put(); }), debounceMs);
    timer.unref?.();
  };
  return {
    pull, touch,
    /** Proxies page buttons: Export sends this PC's list to the cloud, Import replaces it with the cloud's. */
    async proxiesExport() { await proxyDoc.put(); },
    async proxiesImport() { return proxyDoc.force(); },
    key: () => cfg.key,
    status: () => ({ ...status, key: cfg.key }),
    /** Switch to the key from another PC and take its accounts. */
    async useKey(key) {
      const k = String(key || '').trim();
      if (!/^[0-9a-f]{48}$/.test(k)) throw new Error('That is not a sync key');
      cfg.key = k; cfg.syncedAt = 0; cfg.hash = ''; cfg.planAt = 0; cfg.planHash = ''; cfg.proxiesAt = 0; cfg.proxiesHash = ''; ready = false; save();
      await pull();
      if (status.error) throw new Error(status.error);
    },
  };
}
module.exports = { createSync, mergeAccounts, PROJECT, API_KEY };
