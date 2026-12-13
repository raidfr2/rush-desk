'use strict';
// Orders as a CSV in the sheet layout the seller uses: one row per order, with the seat range, the cost and the face value.
// Money is in dollars. Blank columns are kept so the sheet lines up with the layout.

const COLUMNS = ['PID', 'Event', 'Venue', 'EventDate', 'EventTime', 'Section', 'Row', 'Start', 'End', 'Quantity', 'Cost_ea', 'Cost_total', 'List_ea', 'Price Floor', 'InternalNote', 'ExternalNote', 'InHand', 'AccountEmail', 'FaceValue', 'FaceValueTotal'];

/** A CSV field: quoted when it has a comma, a quote or a line break. */
function field(v) {
  const s = v === undefined || v === null ? '' : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

const money = (n) => (Number.isFinite(n) ? (Math.round(n * 100) / 100).toString() : '');

/** "Sat 10/17" from the show's own date (YYYY-MM-DD). */
function eventDate(date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  if (!m) return '';
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12);
  const wd = d.toLocaleDateString('en-US', { weekday: 'short' });
  return `${wd} ${Number(m[2])}/${Number(m[3])}`;
}

/** "2:00 PM" from "14:00". */
function eventTime(t) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(t || ''));
  if (!m) return '';
  const H = Number(m[1]);
  return `${H % 12 || 12}:${m[2]} ${H < 12 ? 'AM' : 'PM'}`;
}

/** One order as one CSV row (an array of values in the column order). */
function orderRow(o, links = []) {
  const seats = (o.seatNumbers || []).map(String);
  const qty = o.seats || seats.length || 1;
  const face = o.money ? o.money.face : NaN;
  // A voucher or credit can cover the whole order, so the amount paid is 0. Then the cost is the face value the voucher covered.
  const paidRaw = o.money ? o.money.paid : NaN;
  const paid = paidRaw === 0 && face > 0 ? face : paidRaw;
  return {
    PID: '',
    Event: o.show || '',
    Venue: o.venue || '',
    EventDate: eventDate(o.date),
    EventTime: eventTime(o.time),
    Section: o.section || '',
    Row: o.row || '',
    Start: seats[0] || '',
    End: seats.length ? seats[seats.length - 1] : '',
    Quantity: qty,
    Cost_ea: money(paid / qty),
    Cost_total: money(paid),
    List_ea: '',
    'Price Floor': '',
    InternalNote: links.join(' '),   // the public ticket link(s) of this order
    ExternalNote: '',
    InHand: '',
    AccountEmail: o.email || '',
    FaceValue: money(face / qty),
    FaceValueTotal: money(face),
  };
}

/** The whole CSV text for these orders, with the header line first. */
function ordersCsv(orders, linksFor = () => []) {
  const lines = [COLUMNS.join(',')];
  for (const o of orders) {
    const row = orderRow(o, linksFor(o));
    lines.push(COLUMNS.map((c) => field(row[c])).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

/** The same table as tab-separated text: paste it into a Google Sheet and each column lands in its own cell. */
function ordersTsv(orders, linksFor = () => []) {
  const clean = (v) => String(v === undefined || v === null ? '' : v).replace(/[\t\r\n]+/g, ' ');
  const lines = [COLUMNS.join('\t')];
  for (const o of orders) {
    const row = orderRow(o, linksFor(o));
    lines.push(COLUMNS.map((c) => clean(row[c])).join('\t'));
  }
  return lines.join('\n') + '\n';
}

module.exports = { ordersCsv, ordersTsv, orderRow, COLUMNS, eventDate, eventTime };
