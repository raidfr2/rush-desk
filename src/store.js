'use strict';
// Everything is kept as small JSON files in the data folder.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { clean } = require('./settings');

// One TodayTix account. `active` means the bot may pick it for requests; an inactive
// account keeps its tokens but is skipped.
const USES = ['rush', 'lottery', 'both'];
/** May this account be used for 'rush' or for 'lottery'? */
const usableFor = (a, kind) => !a.use || a.use === 'both' || a.use === kind;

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
    // What the account is used for: 'rush', 'lottery' or 'both'. Left out means both (and lets sync keep this PC's choice).
    ...(USES.includes(a.use) ? { use: a.use } : {}),
    // An account TodayTix refuses to process transactions for goes to the Trash accounts tab and is never used again until restored.
    ...(a.trash ? { trash: true, trashWhy: String(a.trashWhy || ''), trashAt: Number(a.trashAt || 0) } : {}),
  };
}

/** Progress state, all keyed by account id so every account holds its own cart, done list and failures. */
function normalizeState(st = {}) {
  const state = { done: {}, fails: {}, holds: {}, carts: {}, wins: {} };
  // Old single-account shapes had showtime/cart keys with boolean/number values; new shapes nest per account id.
  for (const [id, v] of Object.entries(st.done || {})) if (v && typeof v === 'object') state.done[id] = { ...v };
  for (const [id, v] of Object.entries(st.fails || {})) if (v && typeof v === 'object') state.fails[id] = { ...v };
  for (const [id, v] of Object.entries(st.carts || {})) if (v && typeof v === 'object') state.carts[id] = { ...v };
  for (const [id, h] of Object.entries(st.holds || {})) if (h && typeof h === 'object' && h.accountId) state.holds[String(h.accountId)] = h;
  for (const [key, w] of Object.entries(st.wins || {})) if (w && typeof w === 'object' && w.accountId) state.wins[key] = w;
  return state;
}

/** Priority is gone (every account sends): a value saved by an older version is removed, so the phone does not read it. */
function dropPriority(plan) { for (const show of Object.values(plan.shows || {})) delete show.multiplier; return plan; }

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
  // The detailed log: the latest lines in memory for the page, every line appended to a file of its own day
  // in the logs folder (logs/detail-YYYY-MM-DD.log). Nothing is trimmed or deleted.
  const detail = [], logDir = path.join(dir, 'logs');
  const dayName = (d = new Date()) => `detail-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.log`;
  const detailFile = () => path.join(logDir, dayName());
  try { fs.mkdirSync(logDir, { recursive: true }); } catch {}
  // Move the logs of older versions into the folder.
  for (const [from, to] of [['detail.log', 'detail-before-folder.log'], ['detail.old.log', 'detail-before-folder-old.log'], ['app.log', 'app.log']]) {
    try { if (fs.existsSync(path.join(dir, from)) && !fs.existsSync(path.join(logDir, to))) fs.renameSync(path.join(dir, from), path.join(logDir, to)); } catch {}
  }
  const append = (line) => {
    try { fs.mkdirSync(logDir, { recursive: true }); fs.appendFileSync(detailFile(), line); } catch {}   // a log that cannot be written must never stop the bot
  };
  const accounts = read('accounts', { list: [] }).list.map(normalizeAccount).filter(Boolean);
  if (!accounts.length) {   // upgrade from the old single-account file
    const legacy = normalizeAccount(read('account', {}));
    if (legacy) accounts.push(legacy);
  }
  const store = {
    dir,
    get detailFile() { return detailFile(); },
    logDir,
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
    plan: dropPriority(read('plan', { armed: false, shows: {} })),
    settings: clean(read('settings', {})),
    state: normalizeState(read('state', {})),
    stars: read('stars', { ids: [] }),
    proxies: read('proxies', { list: [] }).list.map((p) => String(p || '').trim()).filter(Boolean),   // for Rush accounts
    lotteryProxies: (read('proxies', {}).lottery || []).map((p) => String(p || '').trim()).filter(Boolean),   // for Lottery-only accounts; empty = the Rush list
    save() {
      write('stars', store.stars);
      write('accounts', { list: store.accounts });
      write('plan', store.plan);
      write('settings', store.settings);
      write('state', store.state);
      write('proxies', { list: store.proxies, lottery: store.lotteryProxies });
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
module.exports = { openStore, normalizeAccount, USES, usableFor };
