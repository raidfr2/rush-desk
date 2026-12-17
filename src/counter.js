'use strict';
// Ticket counter: remembers every rush window (and lottery window) TodayTix lists, so the app can say how many
// tickets dropped today and on every earlier day, show by show. It looks at the shows only as rush opens: at the show
// city's usual opening time, and at any other opening time TodayTix lists. The PC's time zone makes no difference.
//   - a rush window's tickets are the most seats ever seen on it (stock is visible before it opens, so this is the drop size);
//     a window first seen already half sold counts what was left, so the number is "at least".
//   - a lottery window has no seat count, so lottery drops are counted as windows.
//   - a window belongs to the day it opens, on this PC's clock.
const fs = require('node:fs');
const path = require('node:path');

const KEEP_DAYS = 120;   // window-by-window records are kept this long; older days stay as totals

// When rush usually opens, on the show city's own clock (09:00 New York = 15:00 in Algiers in winter).
const OPENINGS = { 1: ['America/New_York', 9], 2: ['Europe/London', 10], 3: ['America/Chicago', 9] };
const LEAD_MS = 60e3;     // look a minute before the opening, while every seat is still there
const RETRY_MS = 5 * 60e3;

const wallClock = (zone, ms) => Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
  .formatToParts(ms).filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]));
/** The moment the city's clock shows `hour`:00, `days` days from its date at `ms`. */
function cityTime(zone, hour, ms, days) {
  const d = wallClock(zone, ms), guess = Date.UTC(d.year, d.month - 1, d.day + days, hour);
  const seen = wallClock(zone, guess);
  return guess - (Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute) - guess);
}

const pad = (n) => String(n).padStart(2, '0');
const dayOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

function createCounter({ dir, client, settings, now = Date.now, trace = () => {}, workers = 4 }) {
  const file = path.join(dir, 'counter.json');
  let st = { enabled: true, windows: {}, archive: {}, scans: 0, lastScan: 0, lastCity: '', retryAt: 0, lastError: '' };
  try { st = { ...st, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch {}
  let scanning = null;
  const save = () => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file + '.tmp', JSON.stringify(st)); fs.renameSync(file + '.tmp', file); };

  function record(kind, show, w, city) {
    const key = `${kind}:${w.showtimeId}`;
    const seats = Number(w.seats) || 0;
    const r = st.windows[key] ||= { kind, city, showId: show.id, name: show.name, date: w.date, time: w.time, opensAt: w.opensAt || 0, closesAt: w.closesAt || 0, price: w.price ?? null, max: 0, last: 0, first: now() };
    r.name = show.name; r.opensAt = w.opensAt || r.opensAt; r.closesAt = w.closesAt || r.closesAt;
    if (kind === 'rush') { r.max = Math.max(r.max, seats); r.last = seats; }
    r.seen = now();
  }

  function prune() {
    const cutoff = now() - KEEP_DAYS * 864e5;
    for (const [key, r] of Object.entries(st.windows)) {
      const at = (r.opensAt || 0) * 1000 || r.first;
      if (at >= cutoff) continue;
      const day = dayOf(at), a = ((st.archive[day] ||= {})[r.showId] ||= { name: r.name, city: r.city, tickets: 0, windows: 0, lottery: 0 });
      if (r.kind === 'rush') { a.tickets += r.max; a.windows++; } else a.lottery++;
      delete st.windows[key];
    }
  }

  /** Looks at every rush and lottery show of the chosen city once. */
  async function scan() {
    if (scanning) return scanning;
    scanning = (async () => {
      const city = String(settings().city);
      try {
        // Rush and lottery use their own accounts: with none set for one of them, the other is still counted.
        const lists = await Promise.allSettled([client.shows(city), client.lottery(city)]);
        // Any other failure stops the count, so it is tried again soon.
        const failure = lists.find((l) => l.status === 'rejected' && !l.reason.noAccount);
        if (failure || lists.every((l) => l.status === 'rejected')) throw (failure || lists[0]).reason;
        const [rush, lottery] = lists.map((l) => l.value || []);
        const jobs = [...rush.map((s) => ['rush', s]), ...lottery.map((s) => ['lottery', s])];
        let failed = 0;
        for (let i = 0; i < jobs.length; i += workers) {
          await Promise.all(jobs.slice(i, i + workers).map(async ([kind, show]) => {
            try { for (const w of await (kind === 'rush' ? client.windows(show.id) : client.lotteryAll(show.id))) record(kind, show, w, city); }
            catch (e) { failed++; trace('error', `counter: ${show.name}: ${e.message}`); }
          }));
        }
        st.lastError = failed ? `${failed} show${failed === 1 ? '' : 's'} could not be read` : '';
        st.scans++;
        st.retryAt = 0;
      } catch (e) { st.lastError = e.message; st.retryAt = now() + RETRY_MS; }
      st.lastScan = now();
      st.lastCity = city;
      prune(); save();
    })().finally(() => { scanning = null; });
    return scanning;
  }

  /** Every moment a count is due around now: the usual opening of yesterday, today and tomorrow, and the listed openings. */
  function moments(city) {
    const [zone, hour] = OPENINGS[city] || OPENINGS[1];
    const listed = Object.values(st.windows).filter((r) => r.kind === 'rush' && r.city === city && r.opensAt).map((r) => r.opensAt * 1000);
    return [...[-1, 0, 1].map((d) => cityTime(zone, hour, now(), d)), ...listed].map((at) => at - LEAD_MS);
  }

  /** Everything the page needs: today, plus the days before it, each with its shows. */
  function snapshot(city = String(settings().city)) {
    const t = now(), today = dayOf(t);
    const days = new Map();   // day -> showId -> { name, tickets, windows, lottery, upcoming }
    const entry = (day, id, name) => { if (!days.has(day)) days.set(day, new Map()); const m = days.get(day); if (!m.has(id)) m.set(id, { id, name, tickets: 0, windows: 0, lottery: 0, upcoming: 0 }); return m.get(id); };
    for (const [day, shows] of Object.entries(st.archive)) for (const [id, a] of Object.entries(shows)) if (!a.city || a.city === city) { const e = entry(day, id, a.name); e.tickets += a.tickets; e.windows += a.windows; e.lottery += a.lottery; }
    for (const r of Object.values(st.windows)) {
      if (r.city !== city) continue;
      const at = (r.opensAt || 0) * 1000 || r.first, e = entry(dayOf(at), r.showId, r.name);
      if (at > t) { if (r.kind === 'rush') e.upcoming += r.max; continue; }   // not open yet: expected, not dropped
      if (r.kind === 'rush') { e.tickets += r.max; e.windows++; } else e.lottery++;
    }
    const out = [...days.entries()].map(([day, m]) => {
      const shows = [...m.values()].filter((s) => s.tickets || s.windows || s.lottery || s.upcoming).sort((a, b) => b.tickets - a.tickets || b.lottery - a.lottery || a.name.localeCompare(b.name));
      return { day, tickets: shows.reduce((n, s) => n + s.tickets, 0), windows: shows.reduce((n, s) => n + s.windows, 0), lottery: shows.reduce((n, s) => n + s.lottery, 0), upcoming: shows.reduce((n, s) => n + s.upcoming, 0), shows };
    }).filter((d) => d.shows.length).sort((a, b) => b.day.localeCompare(a.day));
    const todayRow = out.find((d) => d.day === today) || { day: today, tickets: 0, windows: 0, lottery: 0, upcoming: 0, shows: [] };
    return {
      enabled: st.enabled, nextScan: Math.min(...moments(city).filter((at) => at > t)), scans: st.scans, lastScan: st.lastScan, lastError: st.lastError, scanning: Boolean(scanning),
      today: todayRow, history: out.filter((d) => d.day !== today).slice(0, 90),
    };
  }

  return {
    scan, snapshot,
    /** Called often: scans when it is on and an opening has come since the last look (also one missed while the app was closed). */
    tick: async () => {
      if (!st.enabled) return;
      const city = String(settings().city), t = now();
      const due = Math.max(...moments(city).filter((at) => at <= t));
      const retry = st.retryAt && t >= st.retryAt;
      if (retry || st.lastCity !== city || (!st.retryAt && st.lastScan < due)) await scan();
    },
    set({ enabled }) {
      if (enabled !== undefined) st.enabled = enabled === true;
      save();
    },
  };
}
module.exports = { createCounter, dayOf };
