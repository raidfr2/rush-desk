'use strict';
// The local web server behind the window. It only ever listens on this PC.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { FIELDS, GROUPS, clean } = require('./settings');
const { cleanCell, cleanCarts } = require('./plan');
const { renderPdf } = require('./pdf');
const { ordersCsv, ordersTsv } = require('./csv');
const { exportDays, exportHtml, appendLog, readLog, ymd } = require('./export');
const { cleanList, parseProxy, probeProxy, randomProxy } = require('./proxy');
const proxyUsage = require('./usage');
const requests = require('./requests');
const { appHeaders, API: TT_API } = require('./tt');
const { randomName } = require('./names');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** One order's ticket, shown in the look of TodayTix's own mobile pass. Only this PC serves it. */
/** "row A seat 4": what a ticket's public link starts with. Each ticket takes its own seat from the order's seat list. */
function ticketLabel(o, t = 0) {
  const n = o.barcodes?.length || 0;
  const seats = (o.seatNumbers || []).map(String);
  const seat = seats.length === n ? seats[t] : seats[t] ?? seats[0];
  return [o.row && 'row ' + o.row, seat && 'seat ' + seat].filter(Boolean).join(' ') || 'ticket ' + (t + 1);
}
function ticketPage(o, t = 0) {
  const fmtTime = (t) => { const m = /^(\d{1,2}):(\d{2})/.exec(String(t || '')); if (!m) return t || ''; const H = +m[1]; return `${H % 12 || 12}:${m[2]} ${H < 12 ? 'AM' : 'PM'}`; };
  const when = (o.date && o.time)
    ? `${new Date(o.date + 'T12:00').toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}, ${fmtTime(o.time)}`
    : o.at
      ? new Date(o.at).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
      : '';
  const barcodes = o.barcodes || [];
  const many = barcodes.length > 1;
  const seat = (o.seatNumbers?.length === barcodes.length && o.seatNumbers[t] != null) ? String(o.seatNumbers[t]) : (o.seatNumbers?.length ? o.seatNumbers.join(', ') : '');
  const where = [o.section, o.row && 'Row ' + o.row, seat && 'Seat ' + seat].filter(Boolean).join(', ');
  const poster = o.image || '';
  const glow = poster ? `<div class="glow"><img src="${esc(poster)}" alt=""></div>` : '';
  const thumb = poster
    ? `<img class="poster" src="${esc(poster)}" alt="">`
    : '<span class="poster poster-fallback" aria-hidden="true"></span>';
  const qr = barcodes[t]
    ? `<figure class="qr-block"><img src="${esc(barcodes[t].image)}" alt="Ticket ${t + 1} code">${many ? `<figcaption>Ticket ${t + 1} of ${barcodes.length}${barcodes[t].type ? ' · ' + esc(barcodes[t].type) : ''}</figcaption>` : ''}</figure>`
    : '<p class="mut">No ticket codes on this order yet.</p>';
  const holder = o.name || o.email || '';
  const address = o.address || '';
  const showStart = o.time || (o.at ? new Date(o.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) : '');
  const place = [o.venue, address].filter(Boolean).join(', ') || o.venue || o.show || '';
  const dirs = encodeURIComponent(place);
  const uber = encodeURIComponent(address || o.venue || o.show || '');
  const cal = new URL('https://www.google.com/calendar/render');
  cal.searchParams.set('action', 'TEMPLATE');
  cal.searchParams.set('text', o.show || '');
  cal.searchParams.set('location', place);
  if (o.at) {
    const s = new Date(o.at), e = new Date(o.at + 2 * 3600e3);
    const pad = (n) => String(n).padStart(2, '0');
    const fmt = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}T${pad(d.getHours())}${pad(d.getMinutes())}00`;
    cal.searchParams.set('dates', `${fmt(s)}/${fmt(e)}`);
  }
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(o.show)} · your ticket</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#0b0615;color:#fff;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.page{position:relative;min-height:100vh;overflow:hidden}
.glow{position:absolute;top:0;left:0;right:0;height:420px;overflow:hidden;background:rgba(255,255,255,.1);-webkit-mask-image:linear-gradient(180deg,#000 7px,rgba(0,0,0,.8)76px,rgba(0,0,0,.5)144px,rgba(0,0,0,.37)213px,rgba(0,0,0,.23)282px,rgba(0,0,0,.1)350px,transparent 419px);mask-image:linear-gradient(180deg,#000 7px,rgba(0,0,0,.8)76px,rgba(0,0,0,.5)144px,rgba(0,0,0,.37)213px,rgba(0,0,0,.23)282px,rgba(0,0,0,.1)350px,transparent 419px);pointer-events:none}
.glow img{display:block;width:100%;height:100%;object-fit:cover;opacity:.46;filter:blur(48px) saturate(.25);transform:scale(1.5)}
.shell{position:relative;z-index:1;max-width:540px;margin:0 auto;padding:0 12px 40px}
.done{display:flex;justify-content:flex-end;padding:18px 14.5px 35px}
.done button{margin:0;padding:0;border:0;background:none;color:#fff;font:inherit;font-size:14px;line-height:18px;font-weight:500;cursor:pointer}
.stub{border-radius:24px;background:#16121e}
.ticket{position:relative;padding:24px;background:#fff;color:#0b0615;border-radius:24px;overflow:hidden}
.head{display:flex;align-items:flex-start;gap:12px;min-height:52px}
.head-text{flex:1;min-width:0}
.title{font-size:18px;line-height:22px;font-weight:700}
.sub{margin-top:2px;font-size:14px;line-height:18px}
.poster{width:52px;height:52px;border-radius:4px;object-fit:cover;object-position:center top;flex:0 0 auto}
.poster-fallback{display:inline-block;background:linear-gradient(135deg,#fe104f,#fd0e77 55%,#fc0b9f)}
.venue-line{position:relative;display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:8px}
.venue{min-width:0;font-size:14px;line-height:18px}
.brand{flex:0 0 auto;color:#7a7a7a;font-size:14px;font-weight:700;letter-spacing:-.01em}
.notch{position:absolute;top:100%;width:16px;height:16px;border-radius:50%;background:#16121e}
.notch-l{left:-32px}.notch-r{right:-32px}
.ticket-bar{margin-top:16px;padding:4px 10px;border-radius:8px 8px 0 0;background:linear-gradient(90deg,#fe104f 0%,#fd0e77 50%,#fc0b9f 100%);color:#fff;text-align:center;font-size:16px;line-height:21px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.qr-wrap{position:relative;width:100%;max-width:300px;margin:27px auto}
.qr-wrap img{width:100%;height:auto;display:block}
.qr-block{width:100%}
.scan{position:absolute;top:0;bottom:0;left:40px;width:10px;background:rgba(25,117,243,.5);animation:scan 1.7s cubic-bezier(.37,0,.63,1) infinite alternate;pointer-events:none}
@keyframes scan{from{left:40px}to{left:calc(100% - 50px)}}
.seat-row{display:flex;align-items:center;gap:12px;min-height:44px}
.seat-text{font-size:16px;line-height:22px;flex:1;min-width:0}
.wallet{display:flex;align-items:center;gap:9px;flex:0 0 auto;height:39px;padding:0 19px;border-radius:5px;background:#1e1e1e;color:#fff;user-select:none;font-size:14px;line-height:16px;letter-spacing:.01em}
.wallet small{display:block;font-size:11px;line-height:13px}
.qr-block{margin:0;text-align:center}
.qr-block + .qr-block{margin-top:24px}
figcaption{font-size:13px;margin-top:6px;color:rgba(0,0,0,.55)}
.mut{color:rgba(0,0,0,.55)}
.actions{display:grid;grid-template-columns:repeat(4,1fr);margin-top:20px;border-radius:24px;background:#16121e;overflow:hidden;height:80px}
.action{display:flex;flex-direction:column;align-items:center;gap:7px;padding-top:18px;color:#b8b8b8;text-decoration:none;font-size:12px;line-height:16px;cursor:pointer}
.card{display:block;margin-top:20px;border-radius:24px;background:#16121e;color:#fff;overflow:hidden}
.map{display:block;height:132px;background:repeating-linear-gradient(35deg,#ececec 0 2px,#f6f6f6 2px 40px);position:relative;overflow:hidden}
.map::before,.map::after{content:"";position:absolute;background:#fff;transform:rotate(-18deg)}
.map::before{width:140%;height:24px;left:-20%;top:36%}
.map::after{width:120%;height:16px;left:-10%;top:66%;transform:rotate(12deg)}
.map-pin{position:absolute;left:50%;top:30px;width:30px;height:30px;margin-left:-15px;border-radius:50% 50% 50% 0;background:#ff1654;transform:rotate(-45deg);z-index:1}
.map-pin::after{content:"";position:absolute;width:11px;height:11px;background:#fff;border-radius:50%;left:9.5px;top:9.5px}
.card-body{padding:24px 24px 6px}
.card-title{font-size:24px;line-height:26px;font-weight:700;letter-spacing:-.24px}
.card-body .card-title{margin-bottom:18px}
.grey{color:#b8b8b8}
.link-row{display:flex;align-items:center;gap:12px;height:57px;border-top:1px solid #312d3a;color:#fff;text-decoration:none;font-size:16px;line-height:22px}
.link-row span:first-child{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.uber{font-size:19px;font-weight:700;letter-spacing:-.02em}
.glance{padding:24px}
.time-row{display:flex;align-items:center;gap:8px;margin-top:16px;font-size:16px;line-height:22px}
.dot{width:8px;height:8px;margin:0 9px 0 1px;border-radius:50%;background:#b8b8b8;flex:0 0 auto}
.divider{height:1px;background:#312d3a;margin:16px 0 24px}
.seats-row{display:flex;align-items:center;gap:16px}
.seats-text{flex:1;min-width:0}
.plan-thumb{position:relative;flex:0 0 auto;width:79px;height:79px;margin:-8px 0;padding:0;border:0;border-radius:8px;background:#dfe2e6;overflow:hidden;cursor:pointer}
.plan-zoom{position:absolute;right:5px;bottom:5px;display:flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:50%;background:#16121e}
.seats-label{color:#b8b8b8;font-size:14px;line-height:18px}
.seats-value{margin-top:4px;font-size:16px;line-height:22px}
.holder{margin-top:8px;color:#b8b8b8;font-size:14px;line-height:18px}
.help{display:grid;grid-template-columns:1fr 1fr;gap:13px}
.help .card{display:flex;flex-direction:column;gap:11px;height:111px;padding:20px;text-decoration:none;font-size:16px;line-height:22px}
.code{text-align:center;color:#4d4658;font-size:11px;margin-top:22px;letter-spacing:.12em}
.foot{padding:18px 6px 0;font-size:12px;color:#7b6a72;text-align:center}
@media print{.done,.scan{display:none}}
</style></head>
<body><div class="page">${glow}
<div class="shell">
<div class="done"><button type="button" onclick="window.close()">Done</button></div>
<div class="stub"><div class="ticket">
<div class="head"><div class="head-text"><div class="title">${esc(o.show)}</div>${when ? `<div class="sub">${esc(when)}</div>` : ''}</div>${thumb}</div>
<div class="venue-line"><div class="venue">${esc(o.venue || '')}</div><div class="brand">todaytix</div><span class="notch notch-l"></span><span class="notch notch-r"></span></div>
<div class="ticket-bar">Your ticket${many ? ` · ${t + 1} of ${barcodes.length}` : ''}</div>
<div class="qr-wrap">${qr}<span class="scan"></span></div>
<div class="seat-row"><div class="seat-text">${esc(where || 'Your seats')}</div>
<div class="wallet" aria-hidden="true"><svg width="26" height="20" viewBox="0 0 26 20"><rect width="26" height="20" rx="3.2" fill="#dedbce"></rect><rect x="1.6" y="1.6" width="22.8" height="6" rx="1.6" fill="#3c9bd8"></rect><rect x="1.6" y="4" width="22.8" height="6" rx="1.6" fill="#f5c543"></rect><rect x="1.6" y="6.4" width="22.8" height="6" rx="1.6" fill="#5bb75c"></rect><rect x="1.6" y="8.8" width="22.8" height="6" rx="1.6" fill="#ee6a5b"></rect><path d="M0 10.6h7.2c.9 0 1.5.5 1.9 1.3.7 1.5 2.1 2.5 3.9 2.5s3.2-1 3.9-2.5c.4-.8 1-1.3 1.9-1.3H26v6.2A3.2 3.2 0 0 1 22.8 20H3.2A3.2 3.2 0 0 1 0 16.8z" fill="#dedbce"></path></svg><span><small>Add to</small>Apple Wallet</span></div></div>
</div></div>
<div class="actions">
<a class="action" target="_blank" rel="noreferrer" href="https://www.google.com/maps/search/?api=1&amp;query=${dirs}"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s-6.5-5.6-6.5-10.5a6.5 6.5 0 1 1 13 0C18.5 15.4 12 21 12 21z"></path><circle cx="12" cy="10.5" r="2.3"></circle></svg><span>Directions</span></a>
<span class="action" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><path d="M9.5 14.5l5-5M10.5 9.5h4v4"></path></svg><span>Send tix</span></span>
<a class="action" target="_blank" rel="noreferrer" href="https://support.todaytix.com/"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a9 9 0 1 1-4.6 16.7l-3.9.8.9-3.8A9 9 0 0 1 12 3z"></path><path d="M9.8 9.7a2.3 2.3 0 1 1 3.4 2c-.7.4-1.2.9-1.2 1.7"></path><path d="M12 16.4h.01"></path></svg><span>Help</span></a>
<a class="action" target="_blank" rel="noreferrer" href="${esc(cal.toString())}"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="5" width="16" height="15" rx="4"></rect><path d="M8 3v3M16 3v3M12 9.5v6M9 12.5h6"></path></svg><span>Calendar</span></a>
</div>
<div class="card">
<a class="map" aria-label="Open in maps" target="_blank" rel="noreferrer" href="https://www.google.com/maps/search/?api=1&amp;query=${dirs}"><span class="map-pin"></span></a>
<div class="card-body">
<div class="card-title">${esc(o.venue || '')}</div>
<a class="link-row" target="_blank" rel="noreferrer" href="https://www.google.com/maps/search/?api=1&amp;query=${dirs}"><span class="grey">${esc(address || o.venue || '')}</span><span>Open maps</span><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"></path></svg></a>
<a class="link-row" target="_blank" rel="noreferrer" href="https://m.uber.com/ul/?action=setPickup&amp;pickup=my_location&amp;dropoff[formatted_address]=${uber}"><span class="uber">Uber</span><span>Order car</span><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"></path></svg></a>
</div></div>
<div class="card glance">
<div class="card-title">Your show at a glance.</div>
<div class="time-row"><span class="dot"></span><span>${esc(showStart)}</span><span class="grey">Show start</span></div>
<div class="divider"></div>
<div class="seats-row">
<div class="seats-text">
<div class="seats-label">Your seats</div>
<div class="seats-value">${esc(where || '—')}</div>${holder ? `<div class="holder">${esc(holder)}</div>` : ''}
</div>
<button type="button" aria-label="Show my seat on the seating plan" class="plan-thumb"><svg viewBox="0 0 100 100" width="100%" height="100%" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Seating plan"><rect x="8" y="8" width="84" height="18" rx="3" fill="#adc0cf"></rect><text x="50" y="17" text-anchor="middle" dominant-baseline="central" font-size="10" font-weight="700" fill="#5b6b7c" font-family="Arial, Helvetica, sans-serif">STAGE</text><g fill="#e3e6ea"><circle cx="24" cy="40" r="4"></circle><circle cx="38" cy="40" r="4"></circle><circle cx="52" cy="40" r="4"></circle><circle cx="66" cy="40" r="4"></circle><circle cx="80" cy="40" r="4"></circle><circle cx="24" cy="54" r="4"></circle><circle cx="38" cy="54" r="4"></circle><circle cx="52" cy="54" r="4"></circle><circle cx="66" cy="54" r="4"></circle><circle cx="80" cy="54" r="4"></circle><circle cx="24" cy="68" r="4"></circle><circle cx="38" cy="68" r="4"></circle><circle cx="52" cy="68" r="4"></circle><circle cx="66" cy="68" r="4"></circle><circle cx="80" cy="68" r="4"></circle><circle cx="31" cy="82" r="4"></circle><circle cx="45" cy="82" r="4"></circle><circle cx="59" cy="82" r="4"></circle><circle cx="73" cy="82" r="4"></circle></g></svg><span class="plan-zoom"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="6.5"></circle><path d="M15.5 15.5L21 21M10.5 8v5M8 10.5h5"></path></svg></span></button>
</div>
</div>
<div class="help">
<a class="card" target="_blank" rel="noreferrer" href="https://support.todaytix.com/"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a9 9 0 1 1-4.6 16.7l-3.9.8.9-3.8A9 9 0 0 1 12 3z"></path><path d="M9.8 9.7a2.3 2.3 0 1 1 3.4 2c-.7.4-1.2.9-1.2 1.7"></path><path d="M12 16.4h.01"></path></svg><span>Help</span></a>
<div class="card"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 4h12a2 2 0 0 1 2 2v13l-2.7-1.6-2.6 1.6-2.7-1.6-2.7 1.6-2.6-1.6L4 19V6a2 2 0 0 1 2-2z"></path><path d="M9 10h.01M15 10h.01"></path></svg><span>Order details</span></div>
</div>
${o.confirmation ? `<div class="code">${esc(o.confirmation)}</div>` : ''}
<div class="foot">Shown on this PC only.</div>
</div></div></body></html>`;
}

function createApp({ store, client, engine, checkout, ui, quit, openUrl = () => {}, publisher, pdfProfileDir, pdfSaveDir = null, exportDir = null, exportConcurrency = 3, trace = () => {}, render = renderPdf, sync = null, updater = null, restart = () => {}, proxyProbe = (proxy) => probeProxy(proxy, { url: TT_API + '/id/v1/nonce', headers: appHeaders() }), inbox = null, counter = null, pages = null }) {
  const namesFor = (b) => ({ ...(b.randomName === true ? randomName() : { firstName: b.firstName, lastName: b.lastName }), password: typeof b.password === 'string' ? b.password : '' });
  const emailsOf = (b) => [...new Set((Array.isArray(b.emails) ? b.emails : [b.email]).map((x) => String(x || '').trim()).filter(Boolean))];
  let proxyTest = null;   // { total, done, ok, running, results: [{ line, label, ok, ms, error }] } of the last proxy test
  const proxyTestView = (full) => (proxyTest ? (full ? { ...proxyTest } : { total: proxyTest.total, done: proxyTest.done, ok: proxyTest.ok, running: proxyTest.running }) : null);
  let loginJob = null;   // while automatic login runs: { total, done, ok, running }, shown at the top of the page
  const changed = () => { store.save(); engine.forget(); engine.kick(); };
  const liveHolds = () => Object.values(store.state.holds || {}).filter((h) => h && h.expiresAt > Date.now()).sort((a, b) => a.expiresAt - b.expiresAt);
  // The orders the My shows check has loaded (it runs at start and when you open My shows). Copy, CSV and export use these,
  // so they do not ask TodayTix again.
  const checkedOrders = () => {
    const so = client.ordersSoFar ? client.ordersSoFar() : null;
    if (!so) throw new Error('Orders are not loaded yet. Open My shows, wait for it to finish, then try again.');
    return so.orders;
  };
  // The upcoming orders, sorted by show time, with their ticket links. Tickets with no public link yet get one first.
  async function sheetOrders(now) {
    const orders = checkedOrders();
    const upcoming = orders.filter((o) => o.at > now).sort((a, b) => a.at - b.at);
    const missing = [];
    for (const o of upcoming) for (let t = 0; t < (o.barcodes?.length || 0); t++) if (!publisher.has(`${o.id}-${t}`)) missing.push({ key: `${o.id}-${t}`, html: ticketPage(o, t), label: ticketLabel(o, t) });
    let linkError = null;
    if (missing.length) { try { await publisher.publish(missing); } catch (e) { linkError = e.message; trace('csv', 'Ticket links not published: ' + e.message); } }
    const linksFor = (o) => Array.from({ length: o.barcodes?.length || 0 }, (_, t) => publisher.url(`${o.id}-${t}`)).filter(Boolean);
    return { upcoming, linksFor, linkError };
  }
  const orderById = async (id) => (await client.orders()).orders.find((o) => o.id === id);
  /** The order behind a ticket request, and how many tickets (barcodes) it has. */
  const ticketFor = async (b) => {
    const id = String(b.id || '');
    if (!/^\d+$/.test(id)) throw new Error('bad ticket');
    const order = await orderById(id);
    if (!order) throw new Error('That ticket is no longer on these accounts');
    return { id, order, n: order.barcodes?.length || 1 };
  };

  // The export runs in the background: the page starts it, then reads its progress from /api/export/status.
  // Every failure is written to the Detailed log, so a problem can be read there.
  let exportJob = null;
  const runExport = async () => {
    const job = exportJob;
    const fail = (msg) => { job.running = false; job.error = msg; job.step = 'Failed'; trace('export', 'Export failed: ' + msg); };
    try {
      const now = Date.now();
      const port = server.address().port;
      job.step = 'Reading orders'; job.pct = 2;
      const orders = checkedOrders();
      // Only shows that have not started yet, and only orders not already exported before (the export log remembers them).
      const doneIds = new Set(readLog(exportDir).flatMap((e) => e.done || []).map(String));
      const upcoming = orders.filter((o) => o.at > now && !doneIds.has(String(o.id)));
      if (!upcoming.length) { job.pct = 100; job.step = 'Nothing new to export'; job.running = false; trace('export', 'Export: nothing new (every upcoming order is already exported)'); return; }
      job.orders = upcoming.length;
      trace('export', `Export started: ${upcoming.length} upcoming order(s)`);
      // Tickets that have no public link yet are published first, the same way new tickets are.
      job.step = 'Publishing ticket links'; job.pct = 5;
      const pages = [];
      for (const o of upcoming) for (let t = 0; t < (o.barcodes?.length || 0); t++) {
        const key = `${o.id}-${t}`;
        if (!publisher.has(key)) pages.push({ key, html: ticketPage(o, t), label: ticketLabel(o, t) });
      }
      if (pages.length) {
        try { await publisher.publish(pages); }
        catch (e) { job.publishError = e.message; trace('export', 'Publishing ticket links failed: ' + e.message); }
      }
      // Every PDF is one job. Up to exportConcurrency run at once; each worker has its own browser profile,
      // because two Edge windows cannot share one profile.
      job.step = 'Making PDFs'; job.pct = 10;
      const links = {}, failed = new Set(), jobsList = [];
      for (const o of upcoming) {
        const day = ymd(o.at), dir = path.join(exportDir, day, String(o.id));
        const rel = (f) => `${day}/${o.id}/${f}`;
        links[o.id] = { tickets: [], error: null };
        try { fs.mkdirSync(dir, { recursive: true }); }
        catch (e) { links[o.id].error = e.message; failed.add(o.id); trace('export', `Order ${o.id}: could not make folder: ${e.message}`); continue; }
        const n = o.barcodes?.length || 0;
        for (let t = 0; t < n; t++) jobsList.push({ o, dir, rel, t });
      }
      job.total = jobsList.length; job.done = 0;
      const finishOne = () => { job.done++; job.pct = 10 + Math.round((80 * job.done) / Math.max(1, job.total)); };
      const runJob = async (item, profileDir) => {
        const L = links[item.o.id];
        const what = `ticket ${item.t + 1}`;
        try {
          const pdf = await render(`http://127.0.0.1:${port}/ticket/${item.o.id}/${item.t}`, { profileDir });
          fs.writeFileSync(path.join(item.dir, `ticket-${item.t + 1}.pdf`), pdf);
          L.tickets[item.t] = { url: publisher.url(`${item.o.id}-${item.t}`), pdf: item.rel(`ticket-${item.t + 1}.pdf`) };
        } catch (e) {
          L.error = `${what}: ${e.message}`; failed.add(item.o.id);
          trace('export', `Order ${item.o.id} (${item.o.show || 'show'}), ${what} failed: ${e.message}`);
        }
        finishOne();
      };
      let next = 0;
      const worker = async (w) => { const profileDir = `${pdfProfileDir}-w${w}`; while (next < jobsList.length) await runJob(jobsList[next++], profileDir); };
      await Promise.all(Array.from({ length: Math.min(exportConcurrency, jobsList.length) }, (_, w) => worker(w)));
      for (const id of Object.keys(links)) links[id].tickets = Array.from(links[id].tickets, (x) => x || { url: null, pdf: null });
      job.step = 'Writing the export page'; job.pct = 92;
      const exported = Date.now();
      const file = path.join(exportDir, `tickets-${new Date(exported).toISOString().slice(0, 16).replace(/[:T]/g, '-')}.html`);
      job.errors = failed.size;
      const done = upcoming.filter((o) => !failed.has(o.id)).map((o) => String(o.id));
      const log = appendLog(exportDir, { at: exported, file: path.basename(file), orders: upcoming.length, errors: failed.size, publishError: job.publishError, done });
      fs.writeFileSync(file, exportHtml({ days: exportDays(upcoming, exported), exported, links, log }));
      job.file = file;
      job.pct = 100; job.step = 'Done'; job.running = false;
      trace('export', `Export done: ${upcoming.length} order(s), ${failed.size} with errors, page ${file}`);
      openUrl('file:///' + encodeURI(file.replace(/\\/g, '/')));
    } catch (e) { fail(e.message); }
  };
  // Requests being made right now, by key. A second identical request is refused instead of starting again.
  const busy = new Set();
  const madeFile = (file) => Boolean(file && pdfSaveDir && fs.existsSync(file));
  const openFile = (file) => openUrl('file:///' + encodeURI(file.replace(/\\/g, '/')));
  const routes = {
    'GET /api/state': () => ({
      loggedIn: client.loggedIn(), accounts: client.accounts(),
      plan: store.plan, settings: store.settings, fields: FIELDS, groups: GROUPS, holds: liveHolds(), done: store.state.done, fails: store.state.fails,
      ...engine.state(), log: store.logs().slice(0, 80), now: Date.now(), stars: store.stars.ids, proxies: store.proxies, proxyUsage: proxyUsage.snapshot(),
      orders: client.ordersProgress ? client.ordersProgress() : null, login: loginJob ? { ...loginJob } : null, proxyTest: proxyTestView(false), inbox: inbox ? inbox.status() : null, sync: sync ? sync.status() : null, update: updater ? updater.status() : null,
    }),
    'GET /api/shows': async (_b, q) => ({ shows: await client.shows(q.get('city') || store.settings.city) }),
    'GET /api/lottery': async (_b, q) => ({ shows: await client.lottery(q.get('city') || store.settings.city) }),
    'GET /api/lottery/windows': async (_b, q) => ({ windows: await client.lotteryWindows(q.get('showId')) }),
    'POST /api/lottery/enter': async (b) => {
      const ids = (Array.isArray(b.showtimeIds) ? b.showtimeIds : []).map(String);
      const numSeats = Number(b.numSeats), phone = String(b.phone || '').trim(), pickupName = String(b.pickupName || '').trim();
      if (!ids.length || ids.some((x) => !/^\d+$/.test(x))) throw new Error('Pick at least one performance');
      if (!(numSeats >= 1 && numSeats <= 6)) throw new Error('Pick how many tickets');
      const results = await client.enterLottery({ showtimeIds: ids, numSeats, phone, countryCode: String(b.countryCode || '').trim(), pickupName });
      store.log('info', `lottery entered for ${ids.length} performance(s): ${results.filter((r) => r.ok).length}/${results.length} accounts`);
      return { results };
    },
    'GET /api/counter': () => { if (!counter) throw new Error('Counter is off'); return counter.snapshot(); },
    'POST /api/counter/scan': async () => { if (!counter) throw new Error('Counter is off'); await counter.scan(); return counter.snapshot(); },
    'POST /api/counter/settings': (b) => { if (!counter) throw new Error('Counter is off'); counter.set({ enabled: b.enabled }); return counter.snapshot(); },
    // One code per request, on one account's own basket. The page sends them one after another.
    // Make a basket by hand: Chrome opens TodayTix signed in as the chosen account; the codes are then sent from that window.
    'POST /api/giftcards/open': async (b) => {
      if (!client.accounts().some((a) => a.id === b.accountId)) throw new Error('Pick an account');
      await checkout.openAccount(b.accountId, 'https://www.todaytix.com/');
      return {};
    },
    'POST /api/giftcards/check': async (b) => {
      const code = String(b.code || '').trim();
      if (!/^[A-Za-z0-9-]{4,40}$/.test(code)) throw new Error('That is not a gift card code');
      const account = client.accounts().find((a) => a.id === b.accountId);
      if (!account) throw new Error('Pick an account');
      return checkout.checkVoucher(account.id, code, account.email);
    },
    'POST /api/star': (b) => {
      const id = String(b.showId || '');
      if (!/^\d+$/.test(id)) throw new Error('bad show');
      store.stars.ids = store.stars.ids.filter((x) => x !== id || b.on === true);
      if (b.on === true && !store.stars.ids.includes(id)) store.stars.ids.push(id);
      store.save();
      return {};
    },
    'GET /api/detail': () => ({ lines: store.details().slice(0, 400), file: store.detailFile }),
    'GET /api/windows': async (_b, q) => ({ windows: await client.windows(q.get('showId')) }),
    'GET /api/orders': async () => client.orders(),
    // The upcoming orders as a CSV, in the seller's sheet layout. Opens the file when it is saved.
    'POST /api/orders/csv': async () => {
      if (!exportDir) throw new Error('No export folder is set');
      const now = Date.now();
      const { upcoming, linksFor, linkError } = await sheetOrders(now);
      fs.mkdirSync(exportDir, { recursive: true });
      const stamp = new Date(now).toISOString().slice(0, 16).replace(/[:T]/g, '-');
      const file = path.join(exportDir, `orders-${stamp}.csv`);
      fs.writeFileSync(file, '\uFEFF' + ordersCsv(upcoming, linksFor));   // the byte-order mark lets Excel read the letters right
      openFile(file);
      return { rows: upcoming.length, file, linkError };
    },
    // The same table as text, for pasting straight into a Google Sheet (the page copies it).
    'POST /api/orders/copy': async () => {
      const now = Date.now();
      const { upcoming, linksFor, linkError } = await sheetOrders(now);
      return { rows: upcoming.length, text: ordersTsv(upcoming, linksFor), linkError };
    },
    'GET /api/orders/so-far': () => client.ordersSoFar(),
    // One e-mail or a list of them. Each one is asked on its own, so one bad address does not stop the rest.
    'POST /api/login/request': async (b) => {
      const list = (Array.isArray(b.emails) ? b.emails : [b.email]).map((x) => String(x || '').trim()).filter(Boolean);
      if (!list.length) throw new Error('Enter at least one e-mail');
      const results = [];
      for (const email of list) {
        try { await client.loginRequest(email, namesFor(b)); results.push({ email: email.toLowerCase(), ok: true }); }
        catch (e) { results.push({ email: email.toLowerCase(), ok: false, error: e.message }); }
      }
      return { results };
    },
    // With an AYCD Inbox key: ask for the code, read it from the mailbox and log in, for every e-mail (a few at a time).
    'POST /api/login/auto': async (b) => {
      if (!inbox || !inbox.enabled()) throw new Error('Set the AYCD Inbox key first (Settings tab)');
      const list = emailsOf(b);
      if (!list.length) throw new Error('Enter at least one e-mail');
      if (loginJob) throw new Error('A login is already running');
      const results = [];
      const job = loginJob = { total: list.length, done: 0, ok: 0, running: 0 };
      const one = async (email) => {
        job.running++;
        try {
          await client.loginRequest(email, namesFor(b));
          const code = await inbox.getCode(email.toLowerCase());
          await client.loginVerify(email, code);
          results.push({ email: email.toLowerCase(), ok: true }); job.ok++;
        } catch (e) { results.push({ email: email.toLowerCase(), ok: false, error: e.message }); }
        job.running--; job.done++;
      };
      // A fixed number of workers, each taking the next e-mail the moment it is free (not in batches that wait for the slowest).
      const atOnce = Math.max(1, Math.floor(Number(store.settings.loginAtOnce)) || 1);
      let next = 0;
      try { await Promise.all(Array.from({ length: Math.min(atOnce, list.length) }, async () => { while (next < list.length) await one(list[next++]); })); }
      finally { loginJob = null; }
      store.log('info', `auto login: ${results.filter((r) => r.ok).length}/${results.length} accounts`);
      changed();
      return { results };
    },
    'POST /api/inbox': async (b) => { if (!inbox) throw new Error('Not available'); await inbox.save(b); return inbox.status(); },
    'POST /api/inbox/clear': () => { if (inbox) inbox.clear(); return {}; },
    'POST /api/login/verify': async (b) => { await client.loginVerify(b.email, b.code); store.log('info', 'logged in'); changed(); return {}; },
    'POST /api/accounts/open': async (b) => {
      if (!client.accounts().some((a) => a.id === b.id)) throw new Error('That account is no longer here');
      return checkout.openAccountChrome(b.id, 'https://www.todaytix.com/');
    },
    'POST /api/accounts/toggle': (b) => { client.toggle(String(b.id), b.active !== false); changed(); return {}; },
    'POST /api/accounts/remove': (b) => {
      const id = String(b.id);
      if (store.state.holds?.[id] && store.state.holds[id].expiresAt > Date.now()) throw new Error('Finish the hold on that account before removing it');
      client.remove(id); changed(); return {};
    },
    'POST /api/logout': () => { client.logoutAll(); store.plan.armed = false; store.state.holds = {}; changed(); return {}; },
    'POST /api/plan/armed': (b) => { store.plan.armed = b.armed === true; changed(); return {}; },
    'POST /api/plan/cell': (b) => {
      const id = String(b.showId || '');
      const time = String(b.time || '');
      if (!/^\d+$/.test(id) || !/^(any|\d{1,2}:\d{2}(:\d{2})?)$/.test(time)) throw new Error('bad plan cell');
      const show = (store.plan.shows[id] ||= { name: '', cells: {} });
      if (b.name) show.name = String(b.name).slice(0, 100);
      if (b.value === null || b.value === '') delete show.cells[time];
      else show.cells[time] = cleanCell(b.value);
      if (!Object.keys(show.cells).length) delete store.plan.shows[id];
      changed();
      return {};
    },
    'POST /api/plan/remove': (b) => { delete store.plan.shows[String(b.showId)]; changed(); return {}; },
    'POST /api/plan/carts': (b) => {
      const show = store.plan.shows[String(b.showId)];
      if (!show) throw new Error('That show is not in the plan');
      const carts = cleanCarts(b.carts);
      if (carts) show.carts = carts; else delete show.carts;
      changed();
      return {};
    },
    'POST /api/plan/cart-time': (b) => {
      const show = store.plan.shows[String(b.showId)];
      if (!show) throw new Error('That show is not in the plan');
      const time = String(b.time || '');
      if (!/^\d{1,2}:\d{2}(:\d{2})?$/.test(time)) throw new Error('bad time');
      const carts = cleanCarts(b.carts);
      show.cartTimes ||= {};
      if (carts) show.cartTimes[time] = carts; else delete show.cartTimes[time];
      if (!Object.keys(show.cartTimes).length) delete show.cartTimes;
      changed();
      return {};
    },
    'POST /api/plan/multiplier': (b) => {
      const show = store.plan.shows[String(b.showId)];
      if (!show) throw new Error('That show is not in the plan');
      const n = Math.min(50, Math.floor(Number(b.multiplier) || 0));
      if (n >= 1) show.multiplier = n; else delete show.multiplier;
      changed();
      return {};
    },
    'POST /api/plan/reset': () => { store.state.done = {}; store.state.fails = {}; store.state.carts = {}; changed(); return {}; },
    'GET /api/proxies/test': () => proxyTestView(true) || { total: 0, done: 0, ok: 0, running: false, results: [] },
    // Opens Chrome through one saved proxy ("random" = any of them). Nothing is signed in.
    'POST /api/proxies/open': async (b) => {
      const list = cleanList(store.proxies);
      const picked = b.index === 'random' ? randomProxy(list) : parseProxy(list[Number(b.index)]);
      if (!picked) throw new Error('No proxy to use. Save one on this page first.');
      await checkout.visitWith(picked, 'https://www.todaytix.com/');
      return { host: picked.host, port: picked.port };
    },
    // Tests every saved proxy against TodayTix a few at a time. Returns at once; poll GET /api/proxies/test or the state.
    'POST /api/proxies/test': async () => {
      if (proxyTest && proxyTest.running) throw new Error('A proxy test is already running');
      const list = cleanList(store.proxies);
      if (!list.length) throw new Error('There are no proxies saved to test');
      const run = proxyTest = { total: list.length, done: 0, ok: 0, running: true, results: [] };
      const lines = list.map((raw, i) => ({ line: i + 1, proxy: parseProxy(raw), raw }));
      let next = 0;
      const worker = async () => {
        while (next < lines.length) {
          const it = lines[next++];
          let res;
          if (!it.proxy) res = { ok: false, ms: 0, error: 'This line could not be read as a proxy' };
          else { try { res = await proxyProbe(it.proxy); } catch (e) { res = { ok: false, ms: 0, error: String(e.message || e) }; } }
          run.results[it.line - 1] = { line: it.line, label: it.proxy ? `${it.proxy.host}:${it.proxy.port}` : it.raw.split(/[:@]/)[0].slice(0, 40), ok: !!res.ok, ms: res.ms || 0, error: res.ok ? '' : res.error || 'failed' };
          run.done++; if (res.ok) run.ok++;
        }
      };
      Promise.all(Array.from({ length: Math.min(10, lines.length) }, worker)).finally(() => { run.running = false; });
      return { started: true, total: list.length };
    },
    'GET /api/requests': () => requests.snapshot(),
    'POST /api/proxies/usage/reset': () => { proxyUsage.reset(); return proxyUsage.snapshot(); },
    'POST /api/proxies': (b) => { store.proxies = cleanList(Array.isArray(b.list) ? b.list : String(b.list || '').split(/\r?\n/)); changed(); return { proxies: store.proxies }; },
    'POST /api/settings': (b) => { store.settings = clean({ ...store.settings, ...b }); changed(); return store.settings; },
    'POST /api/hold/now': async (b) => {
      const win = (await client.windows(b.showId)).find((w) => w.showtimeId === String(b.showtimeId));
      if (!win) throw new Error('That performance is no longer listed');
      const want = cleanCell(b.want);
      if (!want) throw new Error('Choose how many tickets');
      const hold = await engine.holdNow({ showId: String(b.showId), name: String(b.name || ''), window: win, want });
      engine.kick();
      return { hold };
    },
    'POST /api/hold/finish': async (b) => { await engine.finishHold(String(b.accountId || '')); engine.kick(); return {}; },
    'POST /api/hold/open': async (b) => {
      const hold = store.state.holds?.[String(b.accountId || '')] || liveHolds()[0];
      if (!hold) throw new Error('There is no hold');
      await checkout.open(hold);
      return {};
    },
    'POST /api/sync/key': async (b) => { if (!sync) throw new Error('Cloud sync is off'); await sync.useKey(b.key); changed(); return sync.status(); },
    'POST /api/sync/now': async () => { if (!sync) throw new Error('Cloud sync is off'); if (await sync.pull()) changed(); return sync.status(); },
    'POST /api/update/check': async () => { if (!updater) throw new Error('Updates are off'); return updater.check(); },
    'POST /api/update/restart': () => { if (!updater?.status().ready) throw new Error('No update is waiting'); setTimeout(restart, 200); return {}; },
    // The open window says it is alive, and says goodbye when it is closed (see pages.js).
    'POST /api/page': (b) => { if (pages && /^[A-Za-z0-9_-]{1,40}$/.test(String(b.id))) (b.state === 'closing' ? pages.bye(b.id) : pages.beat(b.id)); return {}; },
    'POST /api/quit': () => { setTimeout(quit, 200); return {}; },
    'POST /api/ticket/share': async (b) => {
      const { id, order, n } = await ticketFor(b);
      const keys = Array.from({ length: n }, (_, t) => `${id}-${t}`);
      if (keys.every((k) => publisher.has(k))) {
        const urls = keys.map((k) => publisher.url(k));
        for (const url of urls) openUrl(url);
        return { opened: urls.length, existing: true, urls };
      }
      if (busy.has('share:' + id)) return { opened: 0, busy: true };
      busy.add('share:' + id);
      try {
        const pages = [];
        for (let t = 0; t < n; t++) pages.push({ key: `${id}-${t}`, html: ticketPage(order, t), label: ticketLabel(order, t) });
        const urls = await publisher.publish(pages);
        for (const url of urls) openUrl(url);
        return { opened: urls.length };
      } finally { busy.delete('share:' + id); }
    },
    'POST /api/ticket/pdf': async (b) => {
      const { id, n } = await ticketFor(b);
      const files = Array.from({ length: n }, (_, t) => path.join(pdfSaveDir || '', `ticket-${id}-${t + 1}.pdf`));
      if (files.every(madeFile)) { files.forEach(openFile); return { opened: n, existing: true, saved: pdfSaveDir }; }
      if (busy.has('pdf:' + id)) return { opened: 0, busy: true, saved: pdfSaveDir };
      const port = server.address().port;
      for (let t = 0; t < n; t++) openUrl(`http://127.0.0.1:${port}/pdf/${id}/${t}`);
      return { opened: n, saved: pdfSaveDir };
    },
    // Starts the export in the background and returns at once; the page follows it through /api/export/status.
    'POST /api/export/tickets': async () => {
      if (!exportDir) throw new Error('No export folder is set');
      if (exportJob && exportJob.running) throw new Error('An export is already running');
      exportJob = { running: true, pct: 0, step: 'Starting', done: 0, total: 0, orders: 0, errors: 0, file: null, error: null, publishError: null };
      runExport();
      return { started: true };
    },
    'GET /api/export/status': () => (exportJob ? { ...exportJob } : { running: false, pct: 0, step: '' }),
  };

  const server = http.createServer(async (req, res) => {
    const send = (status, body, type = 'application/json') => {
      res.writeHead(status, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    // Only this app's own page may talk to it: not another website, not another device.
    const port = server.address().port;
    const own = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!own.includes(req.headers.host)) return send(403, { error: 'forbidden' });
    if (req.headers.origin && !own.some((h) => req.headers.origin === 'http://' + h)) return send(403, { error: 'forbidden' });
    const url = new URL(req.url, 'http://' + req.headers.host);
    if (req.method === 'GET' && url.pathname === '/') return send(200, ui, 'text/html');
    const pdfAt = req.method === 'GET' && /^\/pdf\/(\d+)\/(\d+)$/.exec(url.pathname);
    if (pdfAt) {
      const [, id, tAsked] = pdfAt;
      const order = await orderById(id);
      if (!order) return send(404, 'No such ticket', 'text/plain');
      const n = order.barcodes?.length || 0;
      const t = n ? Math.min(parseInt(tAsked, 10), n - 1) : 0;
      if (busy.has('pdf:' + id)) return send(409, 'This ticket PDF is already being made', 'text/plain');
      busy.add('pdf:' + id);
      try {
        const pdf = await render(`http://127.0.0.1:${port}/ticket/${id}/${t}`, { profileDir: pdfProfileDir });
        // Keep a copy on this PC: the same file name each time, so a repeat replaces the older copy.
        if (pdfSaveDir) {
          fs.mkdirSync(pdfSaveDir, { recursive: true });
          fs.writeFileSync(path.join(pdfSaveDir, `ticket-${id}-${t + 1}.pdf`), pdf);
        }
        res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="ticket-${id}-${t + 1}.pdf"`, 'Cache-Control': 'no-store' });
        return res.end(pdf);
      } catch (e) { return send(500, e.message, 'text/plain'); } finally { busy.delete('pdf:' + id); }
    }
    if (req.method === 'GET' && /^\/ticket(?:\/|$)/.test(url.pathname)) {
      const seg = url.pathname.split('/').filter(Boolean);          // ['ticket', id, t?]
      const id = seg[1] || url.searchParams.get('id') || '';
      const order = /^\d+$/.test(id) ? await orderById(id) : null;
      if (!order) return send(404, 'No such ticket', 'text/plain');
      const n = order.barcodes?.length || 0;
      let t = parseInt(seg[2] || url.searchParams.get('t') || '0', 10);
      if (!Number.isFinite(t) || t < 0) t = 0;
      if (n && t >= n) t = n - 1;
      return send(200, ticketPage(order, t), 'text/html');
    }
    const route = routes[`${req.method} ${url.pathname}`];
    if (!route) return send(404, { error: 'not found' });
    let body = {};
    if (req.method === 'POST') {
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
        if (Number(req.headers['content-length'] || 0) > 0 || req.headers['content-type']) return send(415, { error: 'send JSON' });
      }
      let text = '';
      // Only this PC can reach the server, and a pasted proxy list can be big, so the limit is generous.
      for await (const chunk of req) { text += chunk; if (text.length > 20e6) return send(413, { error: 'That is too much text to send at once (over 20 million characters)' }); }
      try { body = text ? JSON.parse(text) : {}; } catch { return send(400, { error: 'bad JSON' }); }
    }
    try { send(200, await route(body, url.searchParams)); }
    catch (e) { send(400, { error: e.message }); }
  });
  return server;
}
/**
 * Publishes the link for every upcoming ticket that does not have one yet (a new show on any account).
 * Past tickets and tickets already published are left alone. Returns how many pages were published.
 */
async function publishNewTickets({ client, publisher, now = Date.now }) {
  const { orders } = await client.orders();
  const pages = [];
  for (const o of orders) {
    if (!(o.at >= now())) continue;                        // past show
    const n = o.barcodes?.length || 0;                     // no codes yet: try again next time
    for (let t = 0; t < n; t++) {
      const key = `${o.id}-${t}`;
      if (!publisher.has(key)) pages.push({ key, html: ticketPage(o, t), label: ticketLabel(o, t) });
    }
  }
  if (pages.length) await publisher.publish(pages);
  return pages.length;
}

module.exports = { createApp, publishNewTickets };
