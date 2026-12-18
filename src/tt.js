'use strict';
// TodayTix client for one account (the same calls its Android app makes).
const crypto = require('node:crypto');
const { HoldError } = require('./engine');
const requests = require('./requests');
const { span } = require('./span');

const API = 'https://api.todaytix.com';
const SITE = 'https://www.todaytix.com';
const TIMEZONES = { 1: 'America/New_York', 2: 'Europe/London', 3: 'America/Chicago' };
const HOLD_ERRORS = {
  AllSeatsInOtherUserCarts: ['busy', 'Seats are in other carts'],
  DuplicateEntry: ['busy', 'This account already has an active hold'],
  RushAlreadyMadePurchase: ['terminal', 'You already bought rush tickets for this show'],
  RushSoldOut: ['terminal', 'Rush is sold out'],
  OfferSoldOut: ['terminal', 'Sold out'],
  SalesClosed: ['terminal', 'Sales are closed'],
  InvalidNumberOfSeats: ['seats', "That number of seats isn't allowed"],
  PricesChanged: ['refused', 'The price changed'],
};
const messageOf = (r) => r.json?.message || r.json?.error?.message || r.json?.errors?.[0]?.message
  || (/^\s*</.test(r.text || '') ? `HTTP ${r.status} (an error web page, not an answer from TodayTix: the connection or proxy was blocked)` : r.text?.slice(0, 160)) || `HTTP ${r.status}`;

function classify(r) {
  if (r.status === 429) return new HoldError('rate', 'Too many requests');
  if (r.status >= 500) return new HoldError('net', `TodayTix error ${r.status}`);
  const raw = JSON.stringify(r.json || r.text || '');
  // TodayTix will not process anything for this account: it is moved to the Trash accounts tab.
  if (/not able to process your transaction/i.test(raw)) return new HoldError('trash', messageOf(r));
  const known = Object.entries(HOLD_ERRORS).find(([code]) => raw.includes(code));
  return known ? new HoldError(...known[1]) : new HoldError('refused', messageOf(r));
}

function toMillis(v) {
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : 0;
}

/** The headers the TodayTix Android app sends with every call. */
function appHeaders(anonId = crypto.randomUUID()) {
  const ts = String(Math.floor(Date.now() / 1000));
  return {
    'X-TT-Platform': 'android', 'X-TT-Version': '2.341.0', 'X-TT-Retailer': 'todaytix',
    'X-TT-Time': ts, 'X-TT-Key': crypto.createHash('sha1').update('marathon' + ts).digest('hex'),
    'X-TT-Device-Locale': 'en_US', Accept: 'application/json', 'X-TT-Anonymous-ID': anonId,
  };
}

// Which show a request is for, for the Requests tab: the show's name by its id, and each showtime's show.
const showNames = new Map(), showOfShowtime = new Map();
/** Remembers a show's name, here and in the Requests tab's saved names. */
function rememberShow(id, name) { name = String(name || "").trim(); showNames.set(id, name); requests.nameShow(id, name); }
function showFor(route, body) {
  let id = /\/api\/v2\/shows\/(\d+)/.exec(route)?.[1] || null;
  if (!id && body) {
    let b = null;
    try { b = JSON.parse(body); } catch {}
    const st = b?.showtime ?? (Array.isArray(b?.showtimeIds) ? b.showtimeIds[0] : null);
    if (st != null) id = showOfShowtime.get(String(st)) || null;
  }
  return id ? { id, name: showNames.get(id) || '' } : null;
}

function createClient({ store, account = () => store.account, fetch = globalThis.fetch, settings, trace = () => {} }) {
  const loggedIn = () => { const a = account(); return !!(a && a.accessToken && a.customerId); };

  function headers() {
    const a = account();
    a.anonId ||= crypto.randomUUID();
    const h = appHeaders(a.anonId);
    if (a.accessToken) h.Authorization = 'Bearer ' + a.accessToken;
    if (a.customerId) h['X-TT-Customer-PubID'] = a.customerId;
    return h;
  }

  let via = null;   // while a login runs: the one proxy all of its requests share

  async function send(url, options) {
    // Only the method, path, status, time and TodayTix's own error text are traced: never headers or bodies.
    const what = `${options.method || 'GET'} ${new URL(url).pathname}`;
    const began = Date.now();
    try {
      const r = await (via || fetch)(url, { ...options, signal: AbortSignal.timeout(settings().requestTimeoutMs) });
      const text = await r.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch {}
      const answer = { status: r.status, text, json, proxy: r.proxy || null };
      requests.add(options.method || 'GET', new URL(url).pathname, r.status, Date.now(), showFor(new URL(url).pathname, options.body));
      trace('net', `${what} → ${r.status} in ${span(Date.now() - began)}${r.status >= 300 ? ': ' + messageOf(answer) : ''}`);
      return answer;
    } catch (e) {
      requests.add(options.method || 'GET', new URL(url).pathname, null, Date.now(), showFor(new URL(url).pathname, options.body));
      trace('error', `${what} → no answer after ${span(Date.now() - began)}: ${e.message}`);
      throw new HoldError('net', 'Cannot reach TodayTix: ' + e.message);
    }
  }

  let refreshing = null;
  function refresh() {
    return refreshing ||= (async () => {
      const h = headers();
      delete h.Authorization;
      const r = await send(API + '/oauth/v1/token', {
        method: 'POST', headers: { ...h, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: 'android', grant_type: 'refresh_token', refresh_token: account().refreshToken }).toString(),
      });
      if (r.status >= 300 || !r.json?.access_token) return false;
      Object.assign(account(), { accessToken: r.json.access_token, expiresAt: Date.now() + (r.json.expires_in || 0) * 1000 });
      if (r.json.refresh_token) account().refreshToken = r.json.refresh_token;
      store.save();
      return true;
    })().finally(() => { refreshing = null; });
  }

  async function ensureFresh(minLife = 5 * 60e3) {
    const a = account();
    if (a.refreshToken && (!a.expiresAt || a.expiresAt - Date.now() < minLife)) await refresh().catch(() => false);
  }

  async function call(method, route, { query, body, form, bearer, retry = true } = {}) {
    const h = headers();
    if (bearer) h.Authorization = 'Bearer ' + bearer;
    if (body) h['Content-Type'] = 'application/json';
    if (form) h['Content-Type'] = 'application/x-www-form-urlencoded';
    const url = API + route + (query ? '?' + new URLSearchParams(query) : '');
    const r = await send(url, { method, headers: h, body: form ? new URLSearchParams(form).toString() : body && JSON.stringify(body) });
    if (r.status === 401 && retry && !bearer && account().refreshToken && await refresh()) return call(method, route, { query, body, form, retry: false });
    return r;
  }

  /**
   * Is this e-mail already a TodayTix account? Asks TodayTix to register the address (the app's own first sign-up step).
   * Resolves to { exists: true } or { exists: false, code } where code is the one-time grant used to create the customer.
   */
  async function registerEmail(email) {
    const n = await call('GET', '/id/v1/nonce', { retry: false });
    if (n.status >= 300) throw new Error(messageOf(n));
    const nd = n.json?.data || n.json || {};
    if (!nd.signup_nonce) throw new Error('TodayTix did not hand out a sign-up nonce');
    if (nd.delay_millis) await new Promise((r) => setTimeout(r, Math.min(Number(nd.delay_millis), 15000)));   // the nonce is not usable before this
    const r = await call('POST', '/id/v1/email', { form: { client_id: 'android', signup_nonce: nd.signup_nonce, email }, retry: false });
    if (r.status >= 300) {
      if (JSON.stringify(r.json || r.text || '').includes('EmailAlreadyAssociated')) return { exists: true };
      throw new Error(messageOf(r));
    }
    const d = r.json?.data || r.json || {};
    if (d.customer_id) return { exists: true };
    if (!d.code) throw new Error('TodayTix did not return a sign-up code');
    return { exists: false, code: d.code };
  }

  /** Creates the TodayTix customer for an address registerEmail found to be new. Signing in afterwards is by e-mailed code. */
  async function createCustomer(email, code, firstName, lastName, password = '') {
    const t = await call('POST', '/oauth/v1/token', { form: { client_id: 'android', grant_type: 'authorization_code', code, scope: 'identity' }, retry: false });
    const identity = t.json?.access_token || t.json?.data?.access_token;
    if (t.status >= 300 || !identity) throw new Error(t.status >= 300 ? messageOf(t) : 'TodayTix did not return an identity token');
    const r = await call('POST', '/api/v2/customers', { bearer: identity, retry: false, body: {
      identity: code, firstName, lastName, email, password: password || crypto.randomBytes(9).toString('hex') + 'Aa1!',
      privacyLaw: 'NONE', subscriptionSource: 'SIGNUP', marketingEmailConsent: 'DENIED', shouldVerifyPhone: false,
    } });
    if (r.status >= 300) throw new Error('Could not create the account: ' + messageOf(r));
  }

  const ok = (r) => { if (r.status >= 300) throw classify(r); return r; };
  const needLogin = () => { if (!loggedIn()) throw new HoldError('terminal', 'Log in first'); };

  // areAccessProgramsActive keeps TodayTix from sending its whole catalogue (megabytes, 10-20 s) when only rush/lottery shows matter.
  async function accessShows(location) {
    const r = ok(await call('GET', '/api/v2/shows', { query: { fieldset: 'SHOW_SUMMARY', location, timezone: TIMEZONES[location] || TIMEZONES[1], limit: 200, context: 'TRANSACTIONAL', areAccessProgramsActive: 1 } }));
    return r.json?.data || [];
  }

  return {
    loggedIn,
    /** Asks for the e-mailed code. An address with no account yet gets one created first (needs a first and last name; a password is optional, random when empty). */
    async loginRequest(email, { firstName = '', lastName = '', password = '' } = {}) {
      const e = String(email || '').trim().toLowerCase();
      if (!e.includes('@')) throw new Error('Enter your e-mail');
      const a = account();
      if (a.email !== e) { a.email = e; store.save(); }
      // TodayTix ties the sign-up nonce to the IP that fetched it, so the whole login uses ONE proxy (a new one if that proxy is dead).
      const pin = () => (typeof fetch.pin === 'function' ? fetch.pin() : null);
      try {
        let known = { exists: true };
        for (let attempt = 1; attempt <= 3; attempt++) {
          via = pin();
          try { known = await registerEmail(e); break; }
          catch (err) { trace('info', `could not check whether the account exists (try ${attempt}/3): ${err.message}`); known = { exists: true }; }   // after the last try fall back to a plain login
        }
        if (!known.exists) {
          const first = String(firstName).trim(), last = String(lastName).trim();
          if (!first || !last) throw new Error('No account for this e-mail yet: type a first and last name to create it');
          const pass = String(password || '').trim();
          if (pass && pass.length < 8) throw new Error('The password needs at least 8 characters');
          await createCustomer(e, known.code, first, last, pass);
          trace('info', 'created a new TodayTix account for ' + e);
        }
        const r = await call('POST', '/api/v2/login', { body: { email: e }, retry: false });
        if (r.status >= 300) throw new Error(messageOf(r));
      } finally { via = null; }
    },
    async loginVerify(email, code) {
      const e = String(email || '').trim().toLowerCase();
      if (!e || !String(code || '').trim()) throw new Error('Enter the code from your e-mail');
      const r = await call('POST', '/api/v2/accessTokens', { retry: false, body: { code: String(code).trim(), grantType: 'oneTimePassword', scope: 'customer', email: e } });
      if (r.status >= 300) throw new Error(messageOf(r));
      const d = r.json.data;
      Object.assign(account(), { email: e, accessToken: d.accessToken, refreshToken: d.refreshToken, expiresAt: Date.now() + (d.expiresIn || 0) * 1000 });
      const me = await call('GET', '/api/v2/customers/me');
      if (me.status !== 200) throw new Error(messageOf(me));
      const m = me.json.data;
      Object.assign(account(), { customerId: m.id, name: [m.firstName, m.lastName].filter(Boolean).join(' ') });
      store.save();
    },
    logout() { const a = account(); for (const k of Object.keys(a)) delete a[k]; store.save(); },

    async shows(location = 1) {
      const list = (await accessShows(location)).filter((s) => s.isRushActive);
      list.forEach((s) => rememberShow(String(s.id), s.displayName || s.name));
      return list.map((s) => ({
        id: String(s.id), name: s.displayName || s.name, venue: s.venue?.name || '', image: s.posterImageSquareUrl || s.posterImageUrl || '',
        price: s.lowPriceForRushTickets?.value ?? null, available: !!s.areRushTicketsAvailable,
      })).sort((a, b) => a.name.localeCompare(b.name));
    },
    /** Shows that run a lottery. Listing only: entering is done in the TodayTix app. */
    async lottery(location = 1) {
      const list = (await accessShows(location)).filter((s) => s.isLotteryActive);
      list.forEach((s) => rememberShow(String(s.id), s.displayName || s.name));
      return list.map((s) => ({
        id: String(s.id), name: s.displayName || s.name, venue: s.venue?.name || '', image: s.posterImageSquareUrl || s.posterImageUrl || '',
        price: s.lowPriceForLotteryTickets?.value ?? null, available: !!s.areLotteryTicketsAvailable, note: s.lotteryBannerText || '',
      })).sort((a, b) => a.name.localeCompare(b.name));
    },
    /** The performances of a lottery show that accept entries right now. */
    async lotteryWindows(showId, all = false) {
      await ensureFresh();
      const r = ok(await call('GET', `/api/v2/shows/${encodeURIComponent(showId)}/showtimes`, { query: { context: 'TRANSACTIONAL' } }));
      const nowS = Date.now() / 1000;
      for (const x of r.json?.data || []) showOfShowtime.set(String(x.id), String(showId));
      return (r.json?.data || []).filter((x) => x.lotteryTickets).map((x) => ({
        showtimeId: String(x.id), date: x.localDate, time: x.localTime, opensAt: x.lotteryTickets.availableAfterEpoch || 0, closesAt: x.lotteryTickets.availableUntilEpoch || 0,
        price: x.lotteryTickets.lowPrice?.value ?? null, minTickets: x.lotteryTickets.minTickets ?? 1, maxTickets: x.lotteryTickets.maxTickets ?? 2,
      })).filter((w) => all || ((!w.opensAt || w.opensAt <= nowS) && (!w.closesAt || w.closesAt > nowS))).sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));
    },
    /** Enters the lottery for these performances. One request: TodayTix rejects the whole batch if any performance is closed. */
    async enterLottery({ showtimeIds, numSeats, phone, countryCode, pickupName }) {
      needLogin();
      await ensureFresh();
      const a = account();
      ok(await call('POST', `/api/v2/customers/${a.customerId}/lotteryEntries/alohomora`, { body: {
        showtimeIds: showtimeIds.map(Number), numSeats: String(numSeats), email: a.email, phone, ...(countryCode && { countryCode }), pickupName,
      } }));
    },
    /** This account's lottery entries. Each has its status; a win is one flagged by lotteryWon(). */
    async lotteryEntries() {
      needLogin();
      await ensureFresh();
      const r = ok(await call('GET', `/api/v2/customers/${account().customerId}/lotteryEntries`));
      return (r.json?.data || []).map((e) => {
        const status = String(e.status || '');
        return {
          id: String(e.id), status, won: lotteryWon(e),
          show: e.show?.name || '', showId: String(e.show?.id || ''),
          at: toMillis(e.showDatetime), numSeats: Number(e.numSeats) || 1,
          notifyFrom: toMillis(e.winnerNotificationStart), notifyTo: toMillis(e.winnerNotificationEnd),
          // The show's page on TodayTix (the share link without its ?share=enter part): opening it signed in continues the win.
          pageUrl: showPageOf(e),
        };
      });
    },
    async windows(showId) {
      await ensureFresh();
      const route = `/api/v2/shows/${encodeURIComponent(showId)}/showtimes`;
      const query = { context: 'TRANSACTIONAL' };
      const [plain, mine] = await Promise.all([call('GET', route, { query }), loggedIn() ? call('GET', route + '/with_rush_availability', { query }) : null]);
      ok(plain);
      const own = new Map((mine?.json?.data || []).map((x) => [x.id, x.rushTickets]));
      for (const x of plain.json?.data || []) showOfShowtime.set(String(x.id), String(showId));
      const nowS = Date.now() / 1000;
      return (plain.json?.data || []).map((x) => ({ x, r: own.get(x.id) ?? x.rushTickets })).filter((w) => w.r)
        .map(({ x, r }) => ({
          showtimeId: String(x.id), date: x.localDate, time: x.localTime, opensAt: r.availableAfterEpoch, closesAt: r.availableUntilEpoch,
          price: r.lowPrice?.value ?? null, seats: r.quantityAvailable ?? null, minTickets: r.minTickets ?? 1, maxTickets: r.maxTickets ?? 2,
        }))
        .filter((w) => !w.closesAt || w.closesAt > nowS).sort((a, b) => a.opensAt - b.opensAt).slice(0, 30);
    },
    /** Tickets this account already owns: what TodayTix's own My Orders page lists. */
    async orders() {
      needLogin();
      await ensureFresh();
      const r = ok(await call('GET', '/api/v2/orders'));
      return (r.json?.data || []).map((o) => {
        const st = o.showtime || {}, seats = o.seatsInfo || {}, theater = o.show?.theater;
        return {
          id: String(o.id), confirmation: o.confirmationNumber || '', status: o.status || '',
          show: o.show?.name || '', venue: typeof theater === 'string' ? theater : theater?.name || '',
          image: o.show?.posterImageSquareUrl || o.show?.posterImageUrl || '',
          address: (theater && typeof theater === 'object' ? [theater.address || theater.addressLine1 || theater.address1 || theater.street, theater.city, theater.state, theater.postalCode].filter((v) => typeof v === 'string' && v).join(', ') : ''),
          date: st.localDate || '', time: st.localTime || '', at: toMillis(o.showDatetime || st.datetime),
          tz: o.show?.timezone || o.showtime?.show?.location?.timezone || '',
          seats: o.numSeats ?? (seats.seats || []).length, section: seats.sectionName || '', row: seats.row || '',
          seatNumbers: (seats.seats || []).map(String), purchasedAt: toMillis(o.purchaseDatetime),
          money: orderMoney(o),
          barcodes: (o.barcodes || []).filter((b) => b.imageUrl).map((b) => ({ type: String(b.type || ''), image: String(b.imageUrl) })),
        };
        // Gift cards are orders too, but not tickets: they are named one, or belong to no performance.
      }).filter((o) => (o.at || o.date) && !/gift\s*card/i.test(o.show));
    },
    async hold(showtimeId, count) {
      needLogin();
      await ensureFresh();
      const r = ok(await call('POST', '/api/v2/holds', { body: { holdType: 'RUSH', showtime: String(showtimeId), numTickets: String(count), customer: account().customerId } }));
      const d = r.json?.data || {};
      const holdId = d.id ?? d.holdId ?? d.hold?.id;
      if (!holdId) throw new HoldError('net', 'Hold answered without an id');
      const found = Object.entries(d).find(([k, v]) => /expir|ttl|until|deadline/i.test(k) && v != null);
      let expiresAt = found ? toMillis(found[1]) : 0;
      if (expiresAt < Date.now() || expiresAt > Date.now() + 3600e3) expiresAt = 0;   // not a believable expiry
      return { holdId, expiresAt, url: `${SITE}/checkout/basket?holdId=${holdId}`, proxy: r.proxy || null };
    },
    async unlock(showId) {
      needLogin();
      ok(await call('POST', '/api/v2/customers/me/rushGrants', { body: { showId: String(showId) } }));
    },
    /** The login cookie TodayTix's checkout page reads. */
    async authCookie(minLife) {
      needLogin();
      await ensureFresh(minLife);
      const a = account();
      return JSON.stringify({
        access_token: a.accessToken, refresh_token: a.refreshToken,
        expires_in: Math.max(60, Math.round(((a.expiresAt || Date.now() + 1800e3) - Date.now()) / 1000)),
        token_type: 'Bearer', scope: 'customer', SameSite: 'Strict',
      });
    },
  };
}
/** A lottery entry that won: its status says so, or it has a claim time still running. Losers, expired entries and pending ones without a claim are not wins. */
function lotteryWon(e) {
  const status = String(e.status || '');
  if (/LOSER|LOST|EXPIRED|CLOSED/i.test(status)) return false;
  if (/WIN|SELECT|CLAIM/i.test(status)) return true;
  // A claim time still in the future means the entry can be claimed now (expired entries keep an old claim time).
  return toMillis(e.claimExpirationTime) > Date.now();
}
/** The show's TodayTix page for an entry, or '' when the entry has no link. Only TodayTix addresses are kept. */
function showPageOf(e) {
  try {
    const u = new URL(e.shareConfig?.facebook?.url || '');
    if (u.protocol !== 'https:' || !/(^|\.)todaytix\.com$/.test(u.hostname)) return '';
    u.search = ''; u.hash = '';
    return u.toString();
  } catch { return ''; }
}
/** Face value and amount paid for one order, in dollars. Paid is 0 when a voucher or credit covered the order. */
function orderMoney(o) {
  const val = (m) => (m && typeof m.value === 'number' ? m.value : 0);
  const tix = o.tickets || o.ticketsOffice || [];
  const face = typeof o.preDiscountSubtotal?.value === 'number' ? o.preDiscountSubtotal.value : tix.reduce((s, t) => s + val(t.salePrice), 0);
  return { face, paid: val(o.total), currency: o.total?.currency || o.preDiscountSubtotal?.currency || 'USD' };
}

module.exports = { createClient, appHeaders, API, lotteryWon, showPageOf };
