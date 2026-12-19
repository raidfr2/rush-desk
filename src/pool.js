'use strict';
// Many accounts, one bot. Every request is sent by ONE account; the pool picks a
// random ACTIVE account each time. Deactivating keeps the login but excludes the
// account from requests. Each account is also used for rush, the lottery or both:
// rush requests only go out on rush accounts, lottery requests on lottery ones.
const crypto = require('node:crypto');
const { createClient } = require('./tt');
const { HoldError } = require('./engine');
const { USES, usableFor } = require('./store');

/** A random US-style phone number: 10 digits, where the area code and the exchange start with 2 to 9. */
function randomPhone() {
  const digits = (n) => Array.from({ length: n }, () => crypto.randomInt(10)).join('');
  const lead = () => String(crypto.randomInt(2, 10));
  return lead() + digits(2) + lead() + digits(2) + digits(4);
}

function createPool({ store, settings, fetch, lotteryFetch, trace }) {
  const clients = new Map();   // account id -> its client (each client refreshes its own token)
  let ordersProg = null;       // progress of the My shows check: { done, total, failed, running }
  const pending = new Map();   // e-mail -> account being logged in, not yet in the list (several can wait at once)

  const byId = (id) => store.accounts.find((a) => a.id === id);
  /** An account used only for the lottery goes out through the Lottery proxies; everything else through the Rush ones. */
  const fetchFor = (a) => (a && a.use === 'lottery' && lotteryFetch ? lotteryFetch : fetch);
  const clientFor = (id) => {
    let c = clients.get(id);
    if (!c) { c = createClient({ store, settings, fetch: fetchFor(byId(id)), trace, account: () => byId(id) }); clients.set(id, c); }
    return c;
  };
  /** Active, signed-in accounts; with a kind ('rush' or 'lottery'), only those used for it. */
  const active = (kind) => store.accounts.filter((a) => a.active && !a.trash && a.accessToken && a.customerId && (!kind || usableFor(a, kind)));
  const none = (kind) => Object.assign(new HoldError('terminal', !kind ? 'Activate at least one account' : `No active account is set to ${kind === 'rush' ? 'Rush' : 'Lottery'} (${kind === 'rush' ? 'Rush' : 'Lottery'} accounts tab)`), { noAccount: true });
  const pick = (kind) => { const list = active(kind); return list.length ? list[Math.floor(Math.random() * list.length)] : null; };
  const need = (kind) => { const a = pick(kind); if (!a) throw none(kind); return a; };

  return {
    loggedIn: () => active().length > 0,
    hasAccounts: () => store.accounts.length > 0,
    accounts: () => store.accounts.map((a) => ({ id: a.id, email: a.email, name: a.name, active: a.active, use: a.use || 'both', ...(a.trash ? { trash: true, trashWhy: a.trashWhy || '', trashAt: a.trashAt || 0 } : {}) })),
    /** Moves an account TodayTix will not process transactions for to the Trash accounts tab: it is switched off and never picked again. */
    trash(id, why) {
      const a = byId(id);
      if (!a || a.trash) return false;
      Object.assign(a, { trash: true, active: false, trashWhy: String(why || ''), trashAt: Date.now() });
      store.save();
      return true;
    },
    /** Takes an account out of the Trash accounts tab and switches it on again. */
    async restore(id) {
      const a = byId(id);
      if (!a) throw new Error('Unknown account');
      delete a.trash; delete a.trashWhy; delete a.trashAt;
      a.active = true;
      store.save();
    },
    /** The accounts the engine may hold a cart on: active, signed in and used for rush, without exposing tokens. */
    activeAccounts: () => active('rush').map((a) => ({ id: a.id, email: a.email, name: a.name })),

    async loginRequest(email, names, use) {
      const e = String(email || '').trim().toLowerCase();
      if (!e.includes('@')) throw new Error('Enter your e-mail');
      const had = store.accounts.find((a) => a.email === e && a.customerId);
      if (had) {
        if ((use !== 'rush' && use !== 'lottery') || usableFor(had, use)) throw new Error('That account is already added');
        had.use = 'both';   // it is signed in already, so the other tab needs no new code
        store.save();
        return { added: true };
      }
      const p = { id: crypto.randomUUID(), email: e, active: true, ...(USES.includes(use) ? { use } : {}) };
      pending.set(e, p);
      try { await createClient({ store, settings, fetch: fetchFor(p), trace, account: () => p }).loginRequest(e, names); }
      catch (err) { pending.delete(e); throw err; }
    },
    async loginVerify(email, code) {
      const e = String(email || '').trim().toLowerCase();
      const p = pending.get(e);
      if (!p) throw new Error('Ask for the code for that e-mail first');
      await createClient({ store, settings, fetch: fetchFor(p), trace, account: () => p }).loginVerify(e, code);
      store.accounts.push(p);
      clients.delete(p.id);
      pending.delete(e);
      store.save();
    },
    async toggle(id, active) {
      const a = byId(id);
      if (!a) throw new Error('Unknown account');
      a.active = active !== false;
      store.save();
    },
    /** Sets what these accounts are used for: 'rush', 'lottery' or 'both'. */
    async setUse(ids, use) {
      if (!USES.includes(use)) throw new Error('Pick Rush, Lottery or Both');
      const list = ids.map(byId);
      if (!list.length || list.some((a) => !a)) throw new Error('Unknown account');
      for (const a of list) a.use = use;
      store.save();
    },
    async remove(id) {
      const i = store.accounts.findIndex((a) => a.id === id);
      if (i < 0) throw new Error('Unknown account');
      store.accounts.splice(i, 1);
      clients.delete(id);
      store.save();
    },
    async logoutAll() {
      store.accounts = [];
      clients.clear();
      pending.clear();
      store.save();
    },

    async shows(location) { return clientFor(need('rush').id).shows(location); },
    async lotteryWindows(showId) { return clientFor(need('lottery').id).lotteryWindows(showId); },
    /** Every lottery performance of a show, open or not yet open (for the ticket counter). */
    async lotteryAll(showId) { return clientFor(need('lottery').id).lotteryWindows(showId, true); },
    /** Enters the lottery with every active lottery account (or just the given ones). Each account is entered under its own name and a random phone number. A failing account is reported, the others still go. */
    async enterLottery(entry, ids) {
      const accounts = ids ? ids.map(byId).filter((a) => a && usableFor(a, 'lottery')) : active('lottery');
      if (!accounts.length) throw none('lottery');
      const results = [];
      // One account at a time, with a random pause between them (Settings > Lottery), so the requests are spread out.
      const lo = Math.max(0, Number(settings().lotteryGapMinMs) || 0), hi = Math.max(lo, Number(settings().lotteryGapMaxMs) || 0);
      for (const [i, a] of accounts.entries()) {
        if (i > 0 && hi > 0) await new Promise((r) => setTimeout(r, lo + Math.random() * (hi - lo)));
        try { await clientFor(a.id).enterLottery({ ...entry, pickupName: a.name || a.email, phone: randomPhone() }); results.push({ email: a.email, ok: true }); }
        catch (e) { results.push({ email: a.email, ok: false, error: e.message }); }
      }
      return results;
    },
    /** Every active lottery account's wins, one list. An account that fails is reported, not hidden. */
    async lotteryWins() {
      const wins = [], errors = [], list = active('lottery');
      let next = 0;
      // Eight accounts at a time: with many accounts, one request each at once would flood TodayTix.
      const worker = async () => {
        while (next < list.length) {
          const a = list[next++];
          try {
            for (const e of await clientFor(a.id).lotteryEntries()) if (e.won) wins.push({ ...e, accountId: a.id, email: a.email, name: a.name });
          } catch (err) { errors.push(`${a.email || 'account'}: ${err.message}`); }
        }
      };
      await Promise.all(Array.from({ length: Math.min(8, list.length) }, worker));
      return { wins, errors };
    },
    async lottery(location) { return clientFor(need('lottery').id).lottery(location); },
    async windows(showId) { return clientFor(need('rush').id).windows(showId); },
    /** Every logged-in account's tickets, one list. A failing account is reported, not hidden. */
    async orders() {
      const list = store.accounts.filter((x) => x.accessToken && x.customerId);
      const orders = [], errors = [], prog = ordersProg = { done: 0, total: list.length, failed: 0, running: true, orders, errors };
      let next = 0;
      // Several accounts at once; each request goes out through its own proxy.
      const worker = async () => {
        while (next < list.length) {
          const a = list[next++];
          try { orders.push(...(await clientFor(a.id).orders()).map((o) => ({ ...o, email: a.email, name: a.name }))); }
          catch (e) { errors.push(`${a.email || 'account'}: ${e.message}`); prog.failed++; }
          prog.done++;
        }
      };
      try { await Promise.all(Array.from({ length: Math.min(Math.max(1, Math.floor(Number(settings().ordersAtOnce)) || 1), list.length) }, worker)); }
      finally { prog.running = false; }
      return { orders: orders.sort((x, y) => x.at - y.at), errors };
    },
    ordersProgress: () => (ordersProg ? { done: ordersProg.done, total: ordersProg.total, failed: ordersProg.failed, running: ordersProg.running } : null),
    /** What the running check has found so far, so the page can list it before the check ends. */
    ordersSoFar: () => (ordersProg ? { ...{ done: ordersProg.done, total: ordersProg.total, failed: ordersProg.failed, running: ordersProg.running }, orders: [...ordersProg.orders].sort((x, y) => x.at - y.at), errors: [...ordersProg.errors] } : { done: 0, total: 0, failed: 0, running: false, orders: [], errors: [] }),
    async hold(showtimeId, count, id) {
      const a = id ? byId(id) : need('rush');
      if (!a || !a.active || a.trash || !a.customerId || !usableFor(a, 'rush')) throw none('rush');
      const r = await clientFor(a.id).hold(showtimeId, count);
      return { ...r, accountId: a.id, email: a.email };
    },
    async unlock(showId, id) {
      const a = id ? byId(id) : need('rush');
      await clientFor(a.id).unlock(showId);
    },
    async authCookie(id, minLife) {
      const a = id ? byId(id) : need();
      if (!a) throw new Error('That account is gone');
      return clientFor(a.id).authCookie(minLife);
    },
  };
}
module.exports = { createPool };
