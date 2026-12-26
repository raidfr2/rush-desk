'use strict';
const { wantFor, seatSizes } = require('./plan');
const { span, clock } = require('./span');

/** kind: busy (other carts) | terminal (sold out, closed, bought) | seats (that count refused) | refused | rate | net | trash (this account cannot transact) */
class HoldError extends Error { constructor(kind, message) { super(message); this.kind = kind; } }

/**
 * The auto-hold loop. Each signed-in account holds at most one cart at a time, so the loop keeps
 * trying on every account that does not yet have a live hold: with three accounts you hold up to
 * three carts at once (one per account). An account with a waiting checkout is left alone.
 * Every account runs on its own clock: it sends, waits for its reply, waits its own time and sends
 * again, taking the open showtimes in turn. No account waits for another one's reply or pause.
 */
function createEngine({ api, store, checkout, settings, now = Date.now, log, trace = () => {}, deviceActive = () => true }) {
  const cache = new Map(), unlocked = new Set(), noted = new Set(), status = {};
  const carted = new Set();   // showtimes that answered "seats are in other carts": asked again only while tickets are listed
  let restUntil = 0, restWhy = '', upcoming = null, headline = 'Starting', queue = Promise.resolve(), timer = null, timerAt = -Infinity, stopped = true;
  const inflight = new Map();   // account id -> its request still waiting for a reply
  const due = new Map();        // account id -> { at, why }: when that account may send again
  const turns = new Map(), sent = new Map();   // when (by count) an account, or anyone, last asked for a showtime
  let count = 0;
  const locked = (fn) => { const p = queue.then(fn); queue = p.catch(() => {}); return p; };
  const holdsMap = () => (store.state.holds || (store.state.holds = {}));
  const liveHolds = () => { const out = {}; for (const [id, h] of Object.entries(holdsMap())) if (h && h.expiresAt > now()) out[id] = h; return out; };
  /** Carts held for one showtime key (showId|date|time), summed over every account. */
  const cartsAt = (key) => Object.values(store.state.carts || {}).reduce((n, by) => n + ((by && by[key]) || 0), 0);
  const freeAccounts = () => { const live = liveHolds(); return api.activeAccounts().filter((a) => !live[a.id]); };

  /** Record how long the bot is about to wait, and why, then hand the wait back. */
  function pause(ms, why) {
    upcoming = { at: now() + ms, why };
    // The key folds a wait that only repeats itself (idle, plan off) into one line on screen.
    trace('wait', `Waiting ${span(ms)} — ${why}. Next check at ${clock(upcoming.at)}`, `wait ${ms} ${why}`);
    return ms;
  }
  /** Say something about a performance once, not on every round. */
  const once = (key, text) => { if (!noted.has(key)) { noted.add(key); trace('info', text); } };
  function rest(ms, why) {
    if (now() + ms <= restUntil) return;
    restUntil = now() + ms; restWhy = why;
  }

  async function windows(showId) {
    const hit = cache.get(showId);
    if (hit && now() - hit.at < settings().windowRefreshMs) return hit.list;
    const list = await api.windows(showId);
    cache.set(showId, { at: now(), list });
    return list;
  }

  async function trySizes(showtimeId, sizes, accountId) {
    let first = null;
    for (const n of sizes) {
      trace('try', `  asking for ${n} ticket${n === 1 ? '' : 's'}`);
      try { return { ...(await api.hold(showtimeId, n, accountId)), seats: n, accountId }; }
      catch (e) {
        if (!['seats', 'refused'].includes(e.kind)) throw e;
        first ||= e;
        trace('fail', `  ${n} ticket${n === 1 ? '' : 's'} refused: ${e.message}`);
      }
    }
    throw first || new HoldError('refused', 'nothing to try');
  }

  async function attempt(showId, win, want, accountId) {
    const sizes = seatSizes(want, win);
    try { return await trySizes(win.showtimeId, sizes, accountId); }
    catch (e) {
      if (e.kind !== 'refused' || !settings().autoUnlock) throw e;
      // A rush unlock belongs to one account; retry that same account.
      const key = `${accountId}:${showId}`;
      if (unlocked.has(key)) throw e;
      unlocked.add(key);
      trace('info', '  refused: asking TodayTix to unlock rush for this show, then trying again at once');
      await api.unlock(showId, accountId);
      return trySizes(win.showtimeId, sizes, accountId);
    }
  }

  async function landed(res, showId, name, win) {
    const accountId = res.accountId;
    const hold = { holdId: res.holdId, url: res.url, expiresAt: res.expiresAt || now() + 290e3, seats: res.seats, showId, name, date: win.date, time: win.time, accountId, email: res.email, proxy: res.proxy || null };
    holdsMap()[accountId] = hold;
    const done = (store.state.done || (store.state.done = {}));
    (done[accountId] || (done[accountId] = {}))[win.showtimeId] = true;
    const carts = (store.state.carts || (store.state.carts = {}));
    const cartKey = `${showId}|${win.date}`, timeKey = `${cartKey}|${win.time}`;
    const by = (carts[accountId] || (carts[accountId] = {}));
    by[cartKey] = (by[cartKey] || 0) + 1;
    by[timeKey] = (by[timeKey] || 0) + 1;
    store.save();
    log('hold', `${name} ${win.time}: held ${hold.seats} ticket(s)${hold.email ? ' on ' + hold.email : ''}`);
    trace('hold', `${name} ${win.time}: HELD ${hold.seats} ticket(s)${hold.email ? ' on ' + hold.email : ''}, expires in ${span(hold.expiresAt - now())}`);
    if (settings().openCheckout) {
      trace('info', 'Opening checkout in Chrome');
      try { await checkout(hold); trace('info', 'Checkout opened'); }
      catch (e) { log('error', 'could not open checkout: ' + e.message); trace('error', 'Could not open checkout: ' + e.message); }
    } else trace('info', 'Not opening checkout ("Open checkout automatically" is off)');
    return hold;
  }

  function endHold(accountId) {
    const holds = holdsMap();
    if (holds[accountId]) { delete holds[accountId]; store.save(); }
    if (!Object.values(holds).some((h) => h && h.expiresAt > now())) rest(settings().afterHoldMs, 'pausing after a hold ended (Pause after a hold ends)');
  }

  async function step() {
    const s = settings();
    upcoming = null;
    for (const [id, h] of Object.entries(holdsMap())) {
      if (h && h.expiresAt <= now()) {
        log('info', 'hold ended: ' + h.name + (h.email ? ' on ' + h.email : ''));
        trace('info', 'Hold ran out: ' + h.name + (h.email ? ' on ' + h.email : ''));
        endHold(id);
      }
    }
    const live = liveHolds();
    const held = Object.keys(live).length;
    const free = api.activeAccounts().filter((a) => !live[a.id]);
    if (held && !free.length) {
      headline = 'Waiting for your checkout';
      const soonest = Math.min(...Object.values(live).map((h) => h.expiresAt));
      const left = soonest - now();
      const ms = Math.min(s.idleMs, left);
      upcoming = { at: now() + ms, why: `waiting for your checkout${held > 1 ? 's' : ''} (${held} cart${held === 1 ? '' : 's'} held)` };
      trace('wait', `Waiting ${span(ms)} — ${held} cart${held === 1 ? '' : 's'} held, no account free; soonest ends in ${span(left)}`);
      return ms;
    }
    if (!api.loggedIn()) { headline = (api.hasAccounts && api.hasAccounts()) ? 'Activate an account' : 'Log in first'; return pause(s.idleMs, (api.hasAccounts && api.hasAccounts()) ? 'no account is active (Idle check)' : 'not logged in (Idle check)'); }
    if (!api.activeAccounts().length) { headline = 'No account set to Rush'; return pause(s.idleMs, 'no active account is set to Rush (Idle check)'); }
    if (!store.plan.armed) { headline = 'Plan is off'; return pause(s.idleMs, 'the plan is off (Idle check)'); }
    if (!deviceActive()) { headline = 'Paused on this device'; return pause(s.idleMs, 'another device is set as the active one (Settings)'); }
    if (restUntil > now()) { headline = 'Pausing'; return pause(restUntil - now(), restWhy); }
    headline = held ? `Watching · ${held} cart${held === 1 ? '' : 's'} held` : 'Watching';
    const waits = [{ ms: s.idleMs, why: 'nothing is due sooner (Idle check)' }];
    const shows = Object.entries(store.plan.shows).filter(([, show]) => Object.values(show.cells || {}).some(Boolean));
    const reads = await Promise.all(shows.map(async ([showId, show]) => {
      try { return { showId, show, list: await windows(showId) }; }
      catch (e) { return { showId, show, e }; }
    }));
    const targets = [];   // every showtime that can be asked for right now
    for (const { showId, show, list, e } of reads) {
      if (e) {
        status[showId] = 'Cannot read showtimes: ' + e.message;
        trace('error', `${show.name}: cannot read showtimes: ${e.message}`);
        if (e.kind === 'rate') { rest(s.rateLimitMs, 'TodayTix said too many requests (Wait when told to slow down)'); continue; }
        waits.push({ ms: s.errorBackoffMs, why: `${show.name}: reading showtimes again (Wait after a connection error)` }); continue;
      }
      let next = null, open = false;
      for (const win of [...list].sort((a, b) => a.opensAt - b.opensAt)) {
        const want = wantFor(show.cells, win.time), id = win.showtimeId;
        const label = `${show.name} ${win.time}`, full = `${show.name} ${win.date} ${win.time}`;
        if (!want) continue;
        if (win.closesAt && win.closesAt * 1000 <= now()) { once('closed ' + id, `${full}: skipped, the window has closed`); continue; }
        const start = (win.opensAt - s.leadSeconds) * 1000;
        if (start > now()) {
          once('later ' + id, `${full}: starts trying in ${span(start - now())}, at ${clock(start)} (opens ${clock(win.opensAt * 1000)}, Start early ${s.leadSeconds} s)`);
          waits.push({ ms: start - now(), why: `${label}: time to start trying` }); if (!next) next = win; continue;
        }
        const early = win.opensAt * 1000 > now();
        if (show.stopNoSeats && soldOut(win)) {
          status[showId] = `${win.time}: no seats left, not sending holds`;
          once('noseats ' + id, `${full}: no seats left, no hold requests sent (Stop sending holds when no seats left is on for this show)`);
          continue;
        }
        if (carted.has(id) && soldOut(win)) {
          status[showId] = `${win.time}: seats are in other carts and none are left, trying again when one is free`;
          once('carted ' + id, `${full}: no tickets left, so no retry until one is listed again (Retry when seats are in other carts)`);
          waits.push({ ms: s.retryBusyMs, why: `${label}: looking for a ticket to come back (Retry when seats are in other carts)` });
          continue;
        }
        noted.delete('carted ' + id);   // tickets again: say it once more the next time they run out
        open = true;
        if (!(status[showId] || '').startsWith(win.time)) status[showId] = `${win.time}: ${early ? 'opens soon, trying' : 'open, trying'}${seatsNote(win)}`;
        targets.push({ showId, show, win, want, early });
      }
      if (!open && next && !/trying|held/.test(status[showId] || '')) status[showId] = `next window ${next.date} ${next.time}`;
    }
    const jobs = [];
    for (const a of free) {
      if (restUntil > now()) break;
      if (inflight.has(a.id) || due.get(a.id)?.at > now()) continue;
      const target = pick(a, targets);
      if (target) jobs.push(send(a, target));
    }
    /** How long until there is something to do. Read after sending, and in tests after the replies. */
    const wait = () => {
      if (restUntil > now()) return pause(restUntil - now(), restWhy);
      const live = liveHolds();
      const list = [...waits];
      let idle = 0;
      for (const a of api.activeAccounts()) {
        if (live[a.id]) continue;
        idle++;
        const d = due.get(a.id);
        if (d && d.why && !inflight.has(a.id) && targets.length) list.push({ ms: d.at - now(), why: d.why });
      }
      const holds = Object.values(live);
      if (!idle && holds.length) {
        const first = holds.reduce((x, y) => (y.expiresAt < x.expiresAt ? y : x));
        return pause(Math.max(100, Math.min(s.idleMs, first.expiresAt - now())), `checking on the hold for ${first.name} ${first.time}`);
      }
      const soonest = list.reduce((x, y) => (y.ms < x.ms ? y : x));
      const ms = Math.max(100, soonest.ms);
      const why = soonest.why + (soonest.ms < 100 ? `, set to ${span(soonest.ms)} but never sooner than 100 ms` : '');
      if (inflight.size) { upcoming = { at: now() + ms, why }; return ms; }   // replies are still coming: not a wait worth a line
      return pause(ms, why);
    };
    return { jobs, wait };
  }

  const soldOut = (w) => w.seats != null && Number(w.seats) <= 0;
  const seatsNote = (w) => (w.seats == null ? '' : ` · ${w.seats} seats left`);

  /** The showtime this account asks for next: the one it asked longest ago, and between equals the one least asked by anyone. */
  function pick(a, targets) {
    const s = settings();
    const done = store.state.done?.[a.id] || {};
    const fails = store.state.fails?.[a.id] || {};
    let best = null, bestMine = 0, bestAll = 0;
    for (const t of targets) {
      const id = t.win.showtimeId, full = `${t.show.name} ${t.win.date} ${t.win.time}`;
      if (done[id]) { once('done ' + a.id + ' ' + id, `${full} (${a.email || a.id}): skipped, already held once ("Reset progress" on Plan tries it again)`); continue; }
      if ((fails[id] || 0) >= s.maxFails) { once('given ' + a.id + ' ' + id, `${full} (${a.email || a.id}): skipped, given up (limit of ${s.maxFails} failures)`); continue; }
      const mine = turns.get(a.id + ' ' + id) || 0, all = sent.get(id) || 0;
      if (!best || mine < bestMine || (mine === bestMine && all < bestAll)) { best = t; bestMine = mine; bestAll = all; }
    }
    return best;
  }

  /** One account asks once. Its own reply decides when it asks again. */
  function send(a, { showId, show, win, want, early }) {
    const id = win.showtimeId, label = `${show.name} ${win.time}`, began = now();
    turns.set(a.id + ' ' + id, ++count); sent.set(id, count);
    let after = { ms: 0 };
    const job = (async () => {
      try {
        const hold = await landed(await attempt(showId, win, want, a.id), showId, show.name, win);
        status[showId] = `${win.time}: held ${hold.seats} (${a.email || a.id})`;
      } catch (e) {
        const s = settings();
        status[showId] = `${win.time} (${a.email || a.id}): ${e.message}${seatsNote(win)}`;
        const said = `${label} (${a.email || a.id}): ${e.message} (after ${span(now() - began)})`;
        const retry = (ms, setting, note) => {
          trace('fail', `${said}. ${note}; retry in ${span(ms)} (${setting})`);
          after = { ms, why: `retrying ${label} (${setting})` };
        };
        if (e.kind === 'trash') {
          api.trash?.(a.id, e.message);
          log('error', `${a.email || a.id} moved to Trash accounts: ${e.message}`);
          trace('error', `${said}. This account is moved to the Trash accounts tab and is not used again`);
        } else if (e.kind === 'rate') {
          rest(s.rateLimitMs, 'TodayTix said too many requests (Wait when told to slow down)');
          log('error', 'TodayTix says too many requests, resting'); trace('error', said + '. Everything rests');
        } else if (e.kind === 'busy') { carted.add(id); retry(s.retryBusyMs, 'Retry when seats are in other carts', 'Not counted as a failure'); }
        else if (e.kind === 'terminal') { const f = (store.state.fails || (store.state.fails = {})); (f[a.id] || (f[a.id] = {}))[id] = s.maxFails; store.save(); log('info', `${label} (${a.email || a.id}): ${e.message}`); trace('error', said + '. This performance is left alone for this account'); }
        else if (e.kind === 'net' || !e.kind) retry(s.errorBackoffMs, 'Wait after a connection error', 'Not counted as a failure');
        else if (early) retry(s.retryEarlyMs, 'Retry before opening', 'Not open yet, so not counted');
        else {
          const f = (store.state.fails || (store.state.fails = {}));
          const n = ((f[a.id] || (f[a.id] = {}))[id] || 0) + 1;
          f[a.id][id] = n; store.save(); log('fail', `${label} (${a.email || a.id}): ${e.message}`);
          if (n < s.maxFails) retry(s.retryOpenMs, 'Retry after a failure', `That is failure ${n} of ${s.maxFails}`);
          else { trace('error', `${said}. That is failure ${n} of ${s.maxFails}: giving up on this performance`); after = { ms: s.retryOpenMs, why: 'next round after giving up (Retry after a failure)' }; }
        }
      }
    })()
      .catch((e) => { log('error', e.message); trace('error', 'Unexpected error: ' + e.message); after = { ms: settings().errorBackoffMs, why: 'after an unexpected error (Wait after a connection error)' }; })
      .finally(() => {
        inflight.delete(a.id);
        const at = now() + Math.max(100, after.ms);
        due.set(a.id, { at, why: after.why });
        wakeBy(Math.max(at, restUntil), after.why || 'an account is free again');
      });
    inflight.set(a.id, job);
    return job;
  }

  function schedule(ms) {
    clearTimeout(timer);
    timerAt = now() + ms;
    timer = setTimeout(run, ms);
  }
  /** A reply came in: check again sooner if this account is due before the next planned check. */
  function wakeBy(at, why) {
    if (stopped || at >= timerAt) return;
    upcoming = { at, why };
    schedule(Math.max(0, at - now()));
  }
  function run() {
    if (stopped) return;
    clearTimeout(timer);
    timerAt = -Infinity;   // a check is on its way: nothing needs to wake it
    // Sends and goes back to waiting; the replies are handled as they arrive.
    locked(async () => {
      const r = await step();
      const ms = typeof r === 'number' ? r : r.wait();
      if (!stopped) schedule(ms);
    }).catch((e) => {
      const wait = settings().errorBackoffMs;
      log('error', e.message); trace('error', 'Unexpected error: ' + e.message); pause(wait, 'after an unexpected error (Wait after a connection error)');
      if (!stopped) schedule(wait);
    });
  }

  const engine = {
    /** One check, waiting for the replies to what it sent. Returns how long until the next one. */
    tick: () => locked(async () => {
      const r = await step();
      if (typeof r === 'number') return r;
      await Promise.all(r.jobs);
      return r.wait();
    }),
    // Not queued behind a running check: it only edits the hold list (no await), so the button answers at once.
    finishHold: async (accountId) => {
      const holds = holdsMap();
      if (accountId) {
        if (holds[accountId]) { trace('info', `"Finished" pressed: hold closed${holds[accountId].email ? ' on ' + holds[accountId].email : ''}`); delete holds[accountId]; store.save(); }
      } else {
        for (const k of Object.keys(holds)) { trace('info', '"Finished" pressed: hold closed'); delete holds[k]; }
        store.save();
      }
      if (!Object.values(holdsMap()).some((h) => h && h.expiresAt > now())) rest(settings().afterHoldMs, 'pausing after a hold ended (Pause after a hold ends)');
    },
    holdNow: ({ showId, name, window: win, want, accountId }) => locked(async () => {
      // An account that is still waiting for a reply is not used twice at once: wait for replies only when all are.
      const idle = () => freeAccounts().filter((a) => !inflight.has(a.id));
      let free = idle();
      if (!free.length && inflight.size) { await Promise.all([...inflight.values()]); free = idle(); }
      if (!free.length) throw new HoldError('terminal', Object.keys(liveHolds()).length ? 'Every active rush account already has a hold. Pay one or press Finished first.' : 'No active account is set to Rush (Rush accounts tab)');
      // A named account is used as it is. Otherwise a RANDOM free account, one that has not already taken this performance
      // first; when TodayTix says that account cannot take it (it already took rush), the next random one is tried.
      let order;
      if (accountId) { const a = free.find((x) => x.id === accountId); if (!a) throw new HoldError('terminal', 'That account is not free'); order = [a]; }
      else {
        const done = store.state.done || {};
        const shuffled = free.map((a) => [Math.random(), a]).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
        order = [...shuffled.filter((a) => !done[a.id]?.[win.showtimeId]), ...shuffled.filter((a) => done[a.id]?.[win.showtimeId])].slice(0, 12);
      }
      let last = null;
      for (const a of order) {
        trace('try', `${name} ${win.date} ${win.time}: "Hold now" pressed${a.email ? ' on ' + a.email : ''}, want ${want}`);
        try { return await landed(await attempt(showId, win, want, a.id), showId, name, win); }
        catch (e) {
          last = e;
          trace('error', `${name} ${win.time}${a.email ? ' (' + a.email + ')' : ''}: ${e.message}`);
          if (e.kind === 'trash') { api.trash?.(a.id, e.message); log('error', `${a.email || a.id} moved to Trash accounts: ${e.message}`); }
          if (!['terminal', 'refused', 'seats', 'trash'].includes(e.kind) || order.length === 1) break;   // rate limit or no connection: another account will not help
          trace('info', '  trying another random account');
        }
      }
      trace('error', `${name} ${win.time}: "Hold now" is not retried`);
      throw last;
    }),
    forget: () => { cache.clear(); unlocked.clear(); noted.clear(); carted.clear(); due.clear(); turns.clear(); sent.clear(); for (const k of Object.keys(status)) delete status[k]; },   // a rest in progress stays
    state: () => ({ headline, shows: { ...status }, next: upcoming }),
    start() { stopped = false; trace('info', 'Bot started'); run(); },
    stop() { stopped = true; clearTimeout(timer); },
    /** Something changed in the app: check now instead of finishing the current wait. */
    kick() {
      if (stopped) return;
      if (upcoming && upcoming.at > now()) trace('info', `Wait cut short with ${span(upcoming.at - now())} left, after a change or button press: checking now`);
      upcoming = null;
      due.clear();   // every account checks now
      run();
    },
  };
  return engine;
}
module.exports = { createEngine, HoldError };
