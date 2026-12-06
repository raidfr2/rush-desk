'use strict';
// Everything is kept as small JSON files in the data folder.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { clean } = require('./settings');

// One TodayTix account. `active` means the bot may pick it for requests; an inactive
// account keeps its tokens but is skipped.
function normalizeAccount(a) {
  if (!a || typeof a !== 'object') return null;
  if (!a.email && !a.accessToken && !a.customerId) return null;
  return {
    id: String(a.id || crypto.randomUUID()),
    email: String(a.email || ''),
    name: String(a.name || ''),
    accessToken: String(a.accessToken || ''),
    refreshToken: String(a.refreshToken || ''),
    expiresAt: Number(a.expiresAt || 0),
    customerId: String(a.customerId || ''),
    anonId: String(a.anonId || crypto.randomUUID()),
    active: a.active !== false,
  };
}

/** Progress state, all keyed by account id so every account holds its own cart, done list and failures. */
function normalizeState(st = {}) {
  const state = { done: {}, fails: {}, holds: {}, carts: {} };
  // Old single-account shapes had showtime/cart keys with boolean/number values; new shapes nest per account id.
  for (const [id, v] of Object.entries(st.done || {})) if (v && typeof v === 'object') state.done[id] = { ...v };
  for (const [id, v] of Object.entries(st.fails || {})) if (v && typeof v === 'object') state.fails[id] = { ...v };
  for (const [id, v] of Object.entries(st.carts || {})) if (v && typeof v === 'object') state.carts[id] = { ...v };
  for (const [id, h] of Object.entries(st.holds || {})) if (h && typeof h === 'object' && h.accountId) state.holds[String(h.accountId)] = h;
  return state;
}

function openStore(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = (n) => path.join(dir, n + '.json');
  const read = (n, empty) => {
    try { return { ...empty, ...JSON.parse(fs.readFileSync(file(n), 'utf8')) }; } catch { return empty; }
  };
  const write = (n, v) => {
    fs.writeFileSync(file(n) + '.tmp', JSON.stringify(v, null, 2));
    fs.renameSync(file(n) + '.tmp', file(n));
  };
  const entries = read('log', { list: [] }).list;
  // The detailed log: the latest lines in memory for the page, every line appended to detail.log.
  const detail = [], detailFile = path.join(dir, 'detail.log');
  let size = 0;
  try { size = fs.statSync(detailFile).size; } catch {}
  const append = (line) => {
    try {
      if (size > 5 * 1024 * 1024) { fs.renameSync(detailFile, path.join(dir, 'detail.old.log')); size = 0; }
      fs.appendFileSync(detailFile, line);
      size += Buffer.byteLength(line);
    } catch {}   // a log that cannot be written must never stop the bot
  };
  const accounts = read('accounts', { list: [] }).list.map(normalizeAccount).filter(Boolean);
  if (!accounts.length) {   // upgrade from the old single-account file
    const legacy = normalizeAccount(read('account', {}));
    if (legacy) accounts.push(legacy);
  }
  const store = {
    dir,
    detailFile,
    accounts,
    /** Lines with the same key in a row are shown once on the page, with a count. */
    detail(type, text, key) {
      const at = Date.now();
      append(`${new Date(at).toISOString()} [${type}] ${text}\n`);
      if (key && detail[0]?.key === key) Object.assign(detail[0], { at, text, n: detail[0].n + 1 });
      else detail.unshift({ at, type, text, key, n: 1 });
      detail.length = Math.min(detail.length, 1000);
    },
    details: () => detail,
    plan: read('plan', { armed: false, shows: {} }),
    settings: clean(read('settings', {})),
    state: normalizeState(read('state', {})),
    stars: read('stars', { ids: [] }),
    proxies: read('proxies', { list: [] }).list.map((p) => String(p || '').trim()).filter(Boolean),
    save() {
      write('stars', store.stars);
      write('accounts', { list: store.accounts });
      write('plan', store.plan);
      write('settings', store.settings);
      write('state', store.state);
      write('proxies', { list: store.proxies });
      if (store.onSave) store.onSave();
    },
    log(type, text) {
      entries.unshift({ at: Date.now(), type, text });
      entries.length = Math.min(entries.length, 300);
      write('log', { list: entries });
    },
    logs: () => entries,
  };
  return store;
}
module.exports = { openStore, normalizeAccount };
