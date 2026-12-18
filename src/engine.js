'use strict';
const { wantFor, seatSizes, cleanCarts } = require('./plan');
const { span, clock } = require('./span');

/** kind: busy (other carts) | terminal (sold out, closed, bought) | seats (that count refused) | refused | rate | net | trash (this account cannot transact) */
class HoldError extends Error { constructor(kind, message) { super(message); this.kind = kind; } }

/**
 * The auto-hold loop. Each signed-in account holds at most one cart at a time, so the loop keeps
 * trying on every account that does not yet have a live hold: with three accounts you hold up to
 * three carts at once (one per account). An account with a waiting checkout is left alone.
 */
function createEngine({ api, store, checkout, settings, now = Date.now, log, trace = () => {}, deviceActive = () => true }) {
  const cache = new Map(), unlocked = new Set(), noted = new Set(), status = {};
  const carted = new Set();   // showtimes that answered "seats are in other carts": asked again only while tickets are listed
  let restUntil = 0, restWhy = '', upcoming = null, headline = 'Starting', queue = Promise.resolve(), timer = null, stopped = true;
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
    // Every show is read, and every open window is tried, at the same moment: nothing waits for another show.
    const shows = Object.entries(store.plan.shows).filter(([, show]) => Object.values(show.cells || {}).some(Boolean));
    const reads = await Promise.all(shows.map(async ([showId, show]) => {
      try { return { showId, show, list: await windows(showId) }; }
      catch (e) { return { showId, show, e }; }
    }));
    let rateWhy = null, lastHold = null;
    const jobs = [];
    // A show's own multiplier replaces the one in Settings. Shows with a higher one pick their accounts first.
    const multiplierOf = (show) => Math.max(1, show.multiplier || s.cartMultiplier || 1);
    reads.sort((a, b) => multiplierOf(b.show) - multiplierOf(a.show));
    for (const { showId, show, list, e } of reads) {
      if (e) {
        status[showId] = 'Cannot read showtimes: ' + e.message;
        trace('error', `${show.name}: cannot read showtimes: ${e.message}`);
        if (e.kind === 'rate') { const why = 'TodayTix said too many requests (Wait when told to slow down)'; rest(s.rateLimitMs, why); rateWhy = why; continue; }
        waits.push({ ms: s.errorBackoffMs, why: `${show.name}: reading showtimes again (Wait after a connection error)` }); continue;
      }
      let next = null;
      const attempts = [...list].sort((a, b) => a.opensAt - b.opensAt).map(async (win) => {
        const want = wantFor(show.cells, win.time), id = win.showtimeId;
        const label = `${show.name} ${win.time}`, full = `${show.name} ${win.date} ${win.time}`;
        if (!want) return;
        const carts = cleanCarts(show.carts), cartKey = `${showId}|${win.date}`;
        if (win.closesAt && win.closesAt * 1000 <= now()) { once('closed ' + id, `${full}: skipped, the window has closed`); return; }
        const start = (win.opensAt - s.leadSeconds) * 1000;
        if (start > now()) {
          once('later ' + id, `${full}: starts trying in ${span(start - now())}, at ${clock(start)} (opens ${clock(win.opensAt * 1000)}, Start early ${s.leadSeconds} s)`);
          waits.push({ ms: start - now(), why: `${label}: time to start trying` }); if (!next) next = win; return;
        }
        const early = win.opensAt * 1000 > now();
        const seats = win.seats == null ? '' : ` · ${win.seats} seats left`;
        if (show.stopNoSeats && win.seats != null && Number(win.seats) <= 0) {
          status[showId] = `${win.time}: no seats left, not sending holds`;
          once('noseats ' + id, `${full}: no seats left, no hold requests sent (Stop sending holds when no seats left is on for this show)`);
          return;
        }
        const soldOut = (w) => w.seats != null && Number(w.seats) <= 0;
        // The seat count as it is now: the list is read again once it is older than "Refresh seat counts".
        const noneLeft = async () => {
          try { return soldOut((await windows(showId)).find((w) => w.showtimeId === id) || win); }
          catch { return soldOut(win); }
        };
        if (carted.has(id) && soldOut(win)) {
          status[showId] = `${win.time}: seats are in other carts and none are left, trying again when one is free`;
          once('carted ' + id, `${full}: no tickets left, so no retry until one is listed again (Retry when seats are in other carts)`);
          waits.push({ ms: s.retryBusyMs, why: `${label}: looking for a ticket to come back (Retry when seats are in other carts)` });
          return;
        }
        noted.delete('carted ' + id);   // tickets again: say it once more the next time they run out
        status[showId] = `${win.time}: ${early ? 'opens soon, trying' : 'open, trying'}${seats}`;
        // Try this window on every account that is still free and allowed to hold it.
        // Carts still needed x "Requests per needed cart" are asked for at the same time, each on its own account.
        const eligible = (a) => {
          const done = store.state.done?.[a.id] || {};
          const fails = store.state.fails?.[a.id] || {};
          const heldFor = (store.state.carts?.[a.id] || {})[cartKey] || 0;
          if (carts && heldFor >= carts) { once('carts ' + a.id + ' ' + cartKey, `${show.name} ${win.date} (${a.email || a.id}): ${heldFor} of ${carts} carts held, no more for this show today`); return false; }
          const timeCap = cleanCarts(show.cartTimes?.[win.time]), timeKey = `${cartKey}|${win.time}`, atTime = cartsAt(timeKey);
          if (timeCap && atTime >= timeCap) { once('timecap ' + timeKey, `${full}: ${atTime} of ${timeCap} carts held at ${win.time} (all accounts), no more for this time`); return false; }
          if (done[id]) { once('done ' + a.id + ' ' + id, `${full} (${a.email || a.id}): skipped, already held once ("Reset progress" on Plan tries it again)`); return false; }
          if ((fails[id] || 0) >= s.maxFails) { once('given ' + a.id + ' ' + id, `${full} (${a.email || a.id}): skipped, given up (limit of ${s.maxFails} failures)`); return false; }
          return true;
        };
        const one = async (a) => {
          const began = now();
          try {
            const hold = await landed(await attempt(showId, win, want, a.id), showId, show.name, win);
            status[showId] = `${win.time}: held ${hold.seats} (${a.email || a.id})`;
            return { held: hold };
          } catch (e) {
            status[showId] = `${win.time} (${a.email || a.id}): ${e.message}${seats}`;
            const said = `${label} (${a.email || a.id}): ${e.message} (after ${span(now() - began)})`;
            const retry = (ms, setting, note) => {
              trace('fail', `${said}. ${note}; retry in ${span(ms)} (${setting})`);
              waits.push({ ms, why: `retrying ${label} (${setting})` });
            };
            if (e.kind === 'trash') {
              api.trash?.(a.id, e.message);
              log('error', `${a.email || a.id} moved to Trash accounts: ${e.message}`);
              trace('error', `${said}. This account is moved to the Trash accounts tab and is not used again`);
              return { trashed: true };
            }
            if (e.kind === 'rate') {
              const why = 'TodayTix said too many requests (Wait when told to slow down)';
              rest(s.rateLimitMs, why); log('error', 'TodayTix says too many requests, resting'); trace('error', said + '. Everything rests');
              return { rate: why };
            }
            if (e.kind === 'busy') carted.add(id);
            if (e.kind === 'busy') retry(s.retryBusyMs, 'Retry when seats are in other carts', 'Not counted as a failure');
            else if (e.kind === 'terminal') { const f = (store.state.fails || (store.state.fails = {})); (f[a.id] || (f[a.id] = {}))[id] = s.maxFails; store.save(); log('info', `${show.name} ${win.time} (${a.email || a.id}): ${e.message}`); trace('error', said + '. This performance is left alone for this account'); }
            else if (e.kind === 'net' || !e.kind) retry(s.errorBackoffMs, 'Wait after a connection error', 'Not counted as a failure');
            else if (early) retry(s.retryEarlyMs, 'Retry before opening', 'Not open yet, so not counted');
            else {
              const f = (store.state.fails || (store.state.fails = {}));
              const n = ((f[a.id] || (f[a.id] = {}))[id] || 0) + 1;
              f[a.id][id] = n; store.save(); log('fail', `${show.name} ${win.time} (${a.email || a.id}): ${e.message}`);
              if (n < s.maxFails) retry(s.retryOpenMs, 'Retry after a failure', `That is failure ${n} of ${s.maxFails}`);
              else { trace('error', `${said}. That is failure ${n} of ${s.maxFails}: giving up on this performance`); waits.push({ ms: s.retryOpenMs, why: 'next round after giving up (Retry after a failure)' }); }
            }
            return {};
          }
        };
        const tried = new Set();
        for (;;) {
          const ready = free.filter((a) => !tried.has(a.id) && eligible(a));
          if (!ready.length) break;
          const timeCap = cleanCarts(show.cartTimes?.[win.time]);
          const needed = timeCap ? Math.max(1, timeCap - cartsAt(`${cartKey}|${win.time}`)) : 1;
          const batch = ready.slice(0, Math.min(ready.length, needed * multiplierOf(show)));
          if (batch.length > 1) trace('try', `  ${needed} cart${needed === 1 ? '' : 's'} needed x ${multiplierOf(show)}: asking on ${batch.length} accounts at the same time`);
          batch.forEach((a) => { tried.add(a.id); free.splice(free.indexOf(a), 1); });   // claimed now, so no other show or window picks the same account
          const results = await Promise.all(batch.map(one));
          const rate = results.find((r) => r.rate);
          if (rate) { rateWhy = rate.rate; return; }
          results.forEach((r, i) => { if (r.held) lastHold = { hold: r.held, label }; else if (!r.trashed) free.push(batch[i]); });   // an account that did not land a cart is free again
          if (carted.has(id) && await noneLeft()) break;   // nothing left to get: the other accounts are not asked either
        }
      });
      jobs.push(Promise.all(attempts).then(() => {
        if (next && !/trying|held/.test(status[showId] || '')) status[showId] = `next window ${next.date} ${next.time}`;
      }));
    }
    await Promise.all(jobs);
    if (rateWhy) return pause(s.rateLimitMs, rateWhy);
    if (lastHold && !free.length) return pause(Math.max(100, Math.min(s.idleMs, lastHold.hold.expiresAt - now())), `checking on the hold for ${lastHold.label}`);
    const soonest = waits.reduce((a, b) => (b.ms < a.ms ? b : a));
    const ms = Math.max(100, soonest.ms);
    return pause(ms, soonest.why + (soonest.ms < 100 ? `, set to ${span(soonest.ms)} but never sooner than 100 ms` : ''));
  }
  function run() {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      let wait = settings().errorBackoffMs;
      try { wait = await engine.tick(); }
      catch (e) { log('error', e.message); trace('error', 'Unexpected error: ' + e.message); pause(wait, 'after an unexpected error (Wait after a connection error)'); }
      if (!stopped) { clearTimeout(timer); timer = setTimeout(run, wait); }
    }, 0);
  }

  const engine = {
    tick: () => locked(step),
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
      const free = freeAccounts();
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
    forget: () => { cache.clear(); unlocked.clear(); noted.clear(); carted.clear(); for (const k of Object.keys(status)) delete status[k]; },   // a rest in progress stays
    state: () => ({ headline, shows: { ...status }, next: upcoming }),
    start() { stopped = false; trace('info', 'Bot started'); run(); },
    stop() { stopped = true; clearTimeout(timer); },
    /** Something changed in the app: check now instead of finishing the current wait. */
    kick() {
      if (stopped) return;
      if (upcoming && upcoming.at > now()) trace('info', `Wait cut short with ${span(upcoming.at - now())} left, after a change or button press: checking now`);
      upcoming = null;
      run();
    },
  };
  return engine;
}
module.exports = { createEngine, HoldError };
