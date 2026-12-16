'use strict';
// How many requests were sent to TodayTix, per day. Each one is counted in memory as it is sent and saved
// every few seconds. The detailed logs are read only once, to count what was sent before this counter existed.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const KINDS = ['total', 'holds', 'orders', 'showtimes', 'login', 'other', 'limited', 'failed'];
const LINE = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) \[(?:net|error)\] (GET|POST|PUT|PATCH|DELETE) (\/\S*) → (\d{3}|no answer)/;

let days = {}, names = {}, imported = false, file = null, dirty = false, timer = null, opened = 0;

const empty = () => Object.fromEntries(KINDS.map((k) => [k, 0]));
const dayOf = (at) => { const d = new Date(at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const kindOf = (route) => route.includes('/holds') ? 'holds' : route.includes('/orders') ? 'orders' : route.includes('/showtimes') ? 'showtimes' : route.includes('/oauth') ? 'login' : 'other';

function count(into, route, status, at, show = null) {
  const d = into[dayOf(at)] ||= empty();
  d.total++;
  d[kindOf(route)]++;
  if (status === 429) d.limited++;
  if (!status) d.failed++;
  const h = (d.hours ||= Array(24).fill(0));   // requests per hour of the day
  h[new Date(at).getHours()]++;
  if (show && show.id) {                       // per show: { id: { name, total } }
    const s = (d.shows ||= {})[show.id] ||= { total: 0 };
    s.total++;
    if (show.name) names[show.id] ||= show.name;
  }
}
function save() {
  dirty = false;
  if (file) try { fs.writeFileSync(file, JSON.stringify({ imported, days, names })); } catch {}
}
/** A show's name, kept so the page can name every show, also after a restart. */
function nameShow(id, name) {
  if (!id || !name || names[id] === name) return;
  names[id] = name;
  dirty = true;
  if (file && !timer) { timer = setTimeout(() => { timer = null; if (dirty) save(); }, 5000); timer.unref(); }
}
/** One request was sent. `status` is null when no answer came. `show` ({ id, name }) is the show it was for, when known. */
function add(method, route, status, at = Date.now(), show = null) {
  count(days, route, status, at, show);
  dirty = true;
  if (file && !timer) { timer = setTimeout(() => { timer = null; if (dirty) save(); }, 5000); timer.unref(); }
}

function logFiles(dir) {
  const list = (d, re) => { try { return fs.readdirSync(d).filter((n) => re.test(n)).map((n) => path.join(d, n)); } catch { return []; } };
  return [...list(path.join(dir, 'logs'), /^detail-.*\.log$/), ...list(dir, /^detail(\.old)?\.log$/)];
}

/** Keep the numbers in `dir`. The first time, count the logs written before `now`; later requests are counted by add(). */
async function open(dir, { now = Date.now() } = {}) {
  const mine = ++opened;
  file = path.join(dir, 'requests.json');
  let old = null;
  try { old = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  imported = !!old?.imported;
  days = imported ? old.days || {} : {};   // an import that was cut short starts over from the logs
  names = old?.names || {};
  dirty = false;
  if (imported) return;
  const found = {};
  for (const f of logFiles(dir)) {
    try {
      for await (const text of readline.createInterface({ input: fs.createReadStream(f), crlfDelay: Infinity })) {
        const m = LINE.exec(text);
        const at = m && Date.parse(m[1]);
        if (m && at < now) count(found, m[3], Number(m[4]) || null, at);
      }
    } catch {}   // an unreadable log is skipped
  }
  if (mine !== opened) return;
  for (const [day, d] of Object.entries(found)) { const to = days[day] ||= empty(); for (const k of KINDS) to[k] += d[k]; }
  imported = true;
  save();
}

function snapshot(now = Date.now()) {
  const total = empty();
  for (const d of Object.values(days)) for (const k of KINDS) total[k] += d[k] || 0;
  // Per show: requests today and over every day kept.
  const shows = new Map();
  for (const [day, d] of Object.entries(days)) for (const [id, s] of Object.entries(d.shows || {})) {
    const e = shows.get(id) || { id, name: '', today: 0, total: 0 };
    e.total += s.total; if (day === dayOf(now)) e.today += s.total;
    shows.set(id, e);
  }
  for (const e of shows.values()) e.name = names[e.id] || '';
  return {
    counting: !imported,
    today: { ...empty(), ...days[dayOf(now)] },
    total,
    hours: days[dayOf(now)]?.hours || Array(24).fill(0),
    shows: [...shows.values()].sort((a, b) => b.total - a.total || String(a.name).localeCompare(String(b.name))),
    days: Object.keys(days).sort().reverse().map((day) => ({ day, ...days[day] })),
  };
}
const flush = () => { if (dirty) save(); };

module.exports = { add, open, snapshot, flush, nameShow };
