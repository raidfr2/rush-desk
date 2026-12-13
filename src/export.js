'use strict';
// The ticket export: one HTML page that lists every upcoming order by day and account, with each order's links
// (public ticket URLs and ticket PDFs), plus a log of every export.
const fs = require('node:fs');
const path = require('node:path');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Local calendar date as YYYY-MM-DD. */
function ymd(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Midnight today, local time. */
function startOfDay(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/**
 * Upcoming orders (today and later), grouped by day, then by account (the e-mail the order is on).
 * Today comes first because it is the earliest day in the list. Each day's orders are in show-time order.
 */
function exportDays(orders, now = Date.now()) {
  const today = ymd(now);
  const byDay = new Map();
  for (const o of orders) {
    if (!(o.at > now)) continue;   // shows that have started are left out (the times are absolute, so the PC's zone does not matter)
    const key = o.date || ymd(o.at);   // the show's own date at the venue
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push(o);
  }
  return [...byDay.keys()].sort().map((key) => {
    const list = byDay.get(key).sort((a, b) => a.at - b.at);
    const accounts = new Map();
    for (const o of list) {
      const email = o.email || 'No account';
      if (!accounts.has(email)) accounts.set(email, []);
      accounts.get(email).push(o);
    }
    return {
      key,
      isToday: key === today,
      accounts: [...accounts].map(([email, items]) => ({ email, orders: items })),
    };
  });
}

const fmtTime = (t) => { const m = /^(\d{1,2}):(\d{2})/.exec(String(t || '')); if (!m) return t || ''; const H = +m[1]; return `${H % 12 || 12}:${m[2]} ${H < 12 ? 'AM' : 'PM'}`; };

/** The page. links: { [orderId]: { tickets: [{ url, pdf }], error } }; pdf is a path relative to the export folder. */
function exportHtml({ days, exported, links = {}, log = [] }) {
  const link = (href, text) => href ? `<a href="${esc(encodeURI(href))}">${esc(text)}</a>` : `<span class="none">${esc(text)}: not made</span>`;
  const orderCard = (o) => {
    const seats = [o.section, o.row && 'Row ' + o.row, (o.seatNumbers || []).length && 'Seats ' + o.seatNumbers.join(', ')].filter(Boolean).join(' · ');
    const L = links[o.id] || { tickets: [], error: null };
    const n = o.barcodes?.length || 0;
    const tickets = n
      ? Array.from({ length: n }, (_, t) => {
        const tk = L.tickets[t] || {};
        return `<li><b>Ticket ${t + 1}</b> · ${tk.url ? `<a href="${esc(tk.url)}">ticket page</a>` : '<span class="none">ticket page: not published</span>'} · ${link(tk.pdf, 'PDF')}</li>`;
      }).join('')
      : '<li class="none">No ticket codes on this order yet</li>';
    return `<div class="card">
  <div class="row"><div><b>${esc(o.show)}</b> · ${esc(fmtTime(o.time))}<div class="mut">${esc(o.venue)}${o.address ? ' · ' + esc(o.address) : ''}</div>
  <div class="mut">${esc(seats || `${o.seats || 1} seat(s)`)} · Conf. ${esc(o.confirmation)} · ${esc(o.status === 'CHARGED' ? 'Paid' : o.status)}</div></div></div>
  <ul>${tickets}</ul>
  ${L.error ? `<div class="err">${esc(L.error)}</div>` : ''}
</div>`;
  };
  const dayHtml = (d) => {
    const label = new Date(d.key + 'T12:00').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
    const count = d.accounts.reduce((s, a) => s + a.orders.length, 0);
    return `<section class="day${d.isToday ? ' today' : ''}">
<h2>${d.isToday ? 'Today · ' : ''}${esc(label)} <span class="mut">${count} order${count === 1 ? '' : 's'}</span></h2>
${d.accounts.map((a) => `<h3>${esc(a.email)}</h3>${a.orders.map(orderCard).join('\n')}`).join('\n')}
</section>`;
  };
  const logHtml = log.slice(-10).reverse().map((e) => `<li>${esc(new Date(e.at).toLocaleString('en-US'))} · ${e.orders} order(s)${e.errors ? ` · ${e.errors} with errors` : ''}</li>`).join('');
  const total = days.reduce((s, d) => s + d.accounts.reduce((x, a) => x + a.orders.length, 0), 0);
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ticket export · ${esc(new Date(exported).toLocaleDateString('en-US'))}</title>
<style>
body{margin:0;background:#f4f4f6;color:#111;font-family:Segoe UI,Arial,sans-serif;font-size:14px}
main{max-width:980px;margin:0 auto;padding:24px}
h1{font-size:22px;margin:0 0 4px}
h2{font-size:18px;margin:28px 0 8px;padding-bottom:6px;border-bottom:2px solid #ddd}
h3{font-size:14px;margin:16px 0 6px;color:#444}
.day.today h2{color:#b00040;border-color:#b00040}
.card{background:#fff;border-radius:10px;padding:14px 16px;margin:8px 0;box-shadow:0 1px 2px rgba(0,0,0,.08)}
.row{display:flex;justify-content:space-between;gap:12px}
.card ul{margin:8px 0 0;padding-left:18px}
.card li{margin:3px 0}
.mut{color:#666;font-size:13px}
.none{color:#999}
.err{margin-top:6px;color:#b00040}
a{color:#0b5bd3}
.log{margin-top:32px;color:#555;font-size:13px}
</style></head><body><main>
<h1>Ticket export</h1>
<div class="mut">Exported ${esc(new Date(exported).toLocaleString('en-US'))} · ${total} upcoming order(s) across ${days.length} day(s)</div>
${days.length ? days.map(dayHtml).join('\n') : '<p>No upcoming orders.</p>'}
<div class="log"><b>Export log</b><ul>${logHtml || '<li>No earlier exports</li>'}</ul></div>
</main></body></html>`;
}

/** Adds one entry to exports.json in the export folder (the log of every export). Returns the whole log. */
function appendLog(dir, entry) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'exports.json');
  let log = [];
  try { log = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first export */ }
  log.push(entry);
  fs.writeFileSync(file, JSON.stringify(log, null, 2));
  return log;
}

function readLog(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'exports.json'), 'utf8')); } catch { return []; }
}

module.exports = { exportDays, exportHtml, appendLog, readLog, ymd, startOfDay };
