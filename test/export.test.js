'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { exportDays, exportHtml, appendLog, readLog, ymd, startOfDay } = require('../src/export');
const { createApp } = require('../src/app');
const { openStore } = require('../src/store');
/** Starts the export, then waits for its status route to say it finished. */
async function runExportAndWait(port) {
  const call = (p, method) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { 'Content-Type': 'application/json' } }, (r) => { let s = ''; r.on('data', (d) => (s += d)); r.on('end', () => resolve(JSON.parse(s))); });
    req.on('error', reject);
    req.end(method === 'POST' ? '{}' : undefined);
  });
  const started = await call('/api/export/tickets', 'POST');
  assert.equal(started.started, true);
  for (;;) {
    const st = await call('/api/export/status', 'GET');
    if (!st.running) return st;
    await new Promise((r) => setTimeout(r, 10));
  }
}


const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rd-export-'));
const now = new Date(2026, 11, 11, 10, 0).getTime();          // 11 Dec 2026, 10:00 local
const at = (y, m, d, h, min = 0) => new Date(y, m - 1, d, h, min).getTime();

test('upcoming orders are grouped by day (today first) and then by account, and past shows are left out', () => {
  const orders = [
    { id: '1', show: 'A', email: 'x@a.com', at: at(2026, 12, 11, 19) },
    { id: '2', show: 'B', email: 'y@a.com', at: at(2026, 12, 11, 14) },
    { id: '3', show: 'C', email: 'x@a.com', at: at(2026, 12, 12, 20) },
    { id: '4', show: 'Old', email: 'x@a.com', at: at(2026, 12, 10, 20) },
  ];
  const days = exportDays(orders, now);
  assert.deepEqual(days.map((d) => d.key), ['2026-12-11', '2026-12-12']);
  assert.equal(days[0].isToday, true);
  assert.equal(days[1].isToday, false);
  assert.deepEqual(days[0].accounts.map((a) => a.email), ['y@a.com', 'x@a.com']);   // accounts in order of their earliest show
  assert.deepEqual(days[0].accounts[1].orders.map((o) => o.id), ['1']);
  assert.equal(ymd(startOfDay(now)), '2026-12-11');
});

test('the export page links each ticket page and ticket PDF, and shows the log', () => {
  const order = { id: '9', show: 'The Show', venue: 'Hall', email: 'x@a.com', time: '19:00', at: at(2026, 12, 11, 19), section: 'Orch', row: 'J', seatNumbers: ['13', '15'], confirmation: 'C9', status: 'CHARGED', barcodes: [{ image: 'q1' }, { image: 'q2' }] };
  const days = exportDays([order], now);
  const links = { 9: { tickets: [{ url: 'https://pub.test/9-0/', pdf: '2026-12-11/9/ticket-1.pdf' }, { url: null, pdf: null }], error: null } };
  const html = exportHtml({ days, exported: now, links, log: [{ at: now, orders: 1, errors: 0 }] });
  assert.match(html, /Today · /);
  assert.match(html, /href="https:\/\/pub\.test\/9-0\/"/);
  assert.match(html, /href="2026-12-11\/9\/ticket-1\.pdf"/);
  assert.match(html, /ticket page: not published/);
  assert.match(html, /Export log/);
});

test('each export is appended to exports.json', () => {
  const dir = tmp();
  appendLog(dir, { at: 1, orders: 2 });
  const log = appendLog(dir, { at: 2, orders: 3 });
  assert.equal(log.length, 2);
  assert.deepEqual(readLog(dir).map((e) => e.orders), [2, 3]);
});

test('the export route makes PDFs per order, writes the page, and opens it', async () => {
  const exportDir = path.join(tmp(), 'Rush Desk Exports');
  const rendered = [];
  const render = async (url) => { rendered.push(url); return Buffer.from('%PDF-1.4 x'); };
  const today = Date.now();
  const order = { id: '55', show: 'Show', venue: 'V', email: 'x@a.com', seats: 2, seatNumbers: ['1', '2'], confirmation: 'C55', status: 'CHARGED', at: today + 3600e3, date: ymd(today), time: '19:00', barcodes: [{ type: 'QR', image: 'https://img/1.png' }] };
  const published = [];
  const publisher = {
    has: () => false,
    publish: async (pages) => { published.push(...pages.map((p) => p.key)); return pages.map((p) => `https://pub.test/${p.key}/`); },
    url: (key) => `https://pub.test/${key}/`,
  };
  const opened = [];
  const client = { loggedIn: () => true, accounts: () => [], orders: async () => ({ orders: [order], errors: [] }), ordersSoFar: () => ({ orders: [order], running: false }) };
  const server = createApp({ store: openStore(tmp()), client, engine: { state: () => ({}) }, checkout: {}, ui: '', quit: () => {}, publisher, render, pdfSaveDir: path.join(tmp(), 'PDFs'), exportDir, openUrl: (u) => opened.push(u) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  server.unref();
  try {
    const res = await runExportAndWait(server.address().port);
    assert.equal(res.orders, 1);
    assert.equal(res.errors, 0);
    assert.deepEqual(published, ['55-0']);
    const day = ymd(order.at);
    assert.deepEqual(rendered.map((u) => u.replace(/^http:\/\/127\.0\.0\.1:\d+/, '')), [`/ticket/55/0`]);
    assert.equal(fs.readFileSync(path.join(exportDir, day, '55', 'ticket-1.pdf'), 'utf8'), '%PDF-1.4 x');
    const html = fs.readFileSync(res.file, 'utf8');
    assert.match(html, new RegExp(`href="${day}/55/ticket-1\\.pdf"`));
    assert.match(html, /https:\/\/pub\.test\/55-0\//);
    assert.equal(readLog(exportDir).length, 1);
    assert.equal(opened.length, 1);
    assert.match(opened[0], /^file:\/\/\//);
  } finally { server.close(); }
});

test('the export makes its PDFs in parallel, never more than the limit at once, each worker with its own browser profile', async () => {
  const exportDir = path.join(tmp(), 'Rush Desk Exports');
  let inFlight = 0, most = 0;
  const profiles = new Set();
  const render = async (url, opts) => {
    inFlight++; most = Math.max(most, inFlight);
    profiles.add(opts.profileDir);
    await new Promise((r) => setTimeout(r, 30));
    inFlight--;
    return Buffer.from('%PDF-1.4 p');
  };
  const today = Date.now();
  const orders = [1, 2, 3].map((n) => ({ id: String(100 + n), show: 'S' + n, venue: 'V', email: 'x@a.com', seats: 2, seatNumbers: ['1', '2'], confirmation: 'C' + n, status: 'CHARGED', at: today + n * 3600e3, date: ymd(today), time: '19:00', barcodes: [{ type: 'QR', image: 'i' }, { type: 'QR', image: 'j' }] }));
  const publisher = { has: () => true, publish: async () => [], url: (k) => `https://pub.test/${k}/` };
  const client = { loggedIn: () => true, accounts: () => [], orders: async () => ({ orders, errors: [] }), ordersSoFar: () => ({ orders, running: false }) };
  const server = createApp({ store: openStore(tmp()), client, engine: { state: () => ({}) }, checkout: {}, ui: '', quit: () => {}, publisher, render, pdfSaveDir: path.join(tmp(), 'PDFs'), pdfProfileDir: path.join(tmp(), 'pdf-browser'), exportDir, exportConcurrency: 3, openUrl: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  server.unref();
  try {
    const res = await runExportAndWait(server.address().port);
    assert.equal(res.errors, 0);
    assert.equal(most, 3, 'three renders should overlap, and no more');
    assert.equal(profiles.size, 3, 'one browser profile per worker');
    assert.equal(fs.readFileSync(path.join(exportDir, ymd(orders[0].at), orders[0].id, 'ticket-2.pdf'), 'utf8'), '%PDF-1.4 p');
  } finally { server.close(); }
});

test('a PDF that fails is written to the detailed log, and the status reports the errors', async () => {
  const exportDir = path.join(tmp(), 'Rush Desk Exports');
  const logged = [];
  const render = async (url) => { if (url.includes('/ticket/')) throw new Error('Edge did not start'); return Buffer.from('%PDF-1.4 s'); };
  const today = Date.now();
  const order = { id: '77', show: 'Show', venue: 'V', email: 'x@a.com', seats: 1, seatNumbers: ['1'], confirmation: 'C77', status: 'CHARGED', at: today + 3600e3, date: ymd(today), time: '19:00', barcodes: [{ type: 'QR', image: 'i' }] };
  const publisher = { has: () => true, publish: async () => [], url: (k) => `https://pub.test/${k}/` };
  const client = { loggedIn: () => true, accounts: () => [], orders: async () => ({ orders: [order], errors: [] }), ordersSoFar: () => ({ orders: [order], running: false }) };
  const server = createApp({ store: openStore(tmp()), client, engine: { state: () => ({}) }, checkout: {}, ui: '', quit: () => {}, publisher, render, pdfSaveDir: path.join(tmp(), 'PDFs'), pdfProfileDir: path.join(tmp(), 'pdf-browser'), exportDir, trace: (type, text) => logged.push([type, text]), openUrl: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  server.unref();
  try {
    const st = await runExportAndWait(server.address().port);
    assert.equal(st.errors, 1);
    assert.equal(st.pct, 100);
    assert.ok(logged.some(([type, text]) => type === 'export' && /Order 77.*ticket 1 failed: Edge did not start/.test(text)), JSON.stringify(logged));
    assert.ok(fs.existsSync(st.file), 'the page is still written when some PDFs fail');
  } finally { server.close(); }
});

test('the export skips shows that have started and orders already exported', async () => {
  const exportDir = path.join(tmp(), 'Rush Desk Exports');
  const now = Date.now();
  const rendered = [];
  const render = async (url) => { rendered.push(url); return Buffer.from('%PDF-1.4 d'); };
  const base = { show: 'S', venue: 'V', email: 'x@a.com', seats: 1, seatNumbers: ['1'], confirmation: 'C', status: 'CHARGED', time: '19:00', barcodes: [] };
  const orders = [
    { ...base, id: '1', at: now - 3600e3, date: ymd(now) },            // already started
    { ...base, id: '2', at: now + 3600e3, date: ymd(now), barcodes: [{ image: 'q' }] },   // upcoming, not exported yet
    { ...base, id: '3', at: now + 7200e3, date: ymd(now) },            // upcoming, exported before
  ];
  fs.mkdirSync(exportDir, { recursive: true });
  fs.writeFileSync(path.join(exportDir, 'exports.json'), JSON.stringify([{ at: 1, orders: 1, errors: 0, done: ['3'] }]));
  const publisher = { has: () => true, publish: async () => [], url: () => null };
  const client = { loggedIn: () => true, accounts: () => [], orders: async () => ({ orders, errors: [] }), ordersSoFar: () => ({ orders, running: false }) };
  const server = createApp({ store: openStore(tmp()), client, engine: { state: () => ({}) }, checkout: {}, ui: '', quit: () => {}, publisher, render, pdfSaveDir: path.join(tmp(), 'PDFs'), pdfProfileDir: path.join(tmp(), 'pdf-browser'), exportDir, openUrl: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  server.unref();
  try {
    const st = await runExportAndWait(server.address().port);
    assert.equal(st.orders, 1, 'only order 2 is new and upcoming');
    assert.deepEqual(rendered.map((u) => u.replace(/^http:\/\/127\.0\.0\.1:\d+/, '')), ['/ticket/2/0']);
    assert.deepEqual(readLog(exportDir).at(-1).done, ['2']);
    // a second run has nothing new
    const again = await runExportAndWait(server.address().port);
    assert.equal(again.step, 'Nothing new to export');
    assert.equal(rendered.length, 1);
  } finally { server.close(); }
});
