'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createApp } = require('../src/app');
const { openStore } = require('../src/store');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rd-dup-'));
const order = { id: '31', show: 'Show', venue: 'V', email: 'x@a.com', seats: 1, seatNumbers: ['4'], confirmation: 'C31', status: 'CHARGED', at: Date.now() + 3600e3, date: '2030-01-01', time: '19:00', barcodes: [{ type: 'QR', image: 'i' }] };

function start(extra = {}) {
  const opened = [];
  const published = [];
  const publisher = {
    has: extra.has || (() => false),
    url: (k) => `https://pub.test/${k}/`,
    publish: async (pages) => { published.push(...pages.map((p) => p.key)); return pages.map((p) => `https://pub.test/${p.key}/`); },
  };
  const client = { loggedIn: () => true, accounts: () => [], orders: async () => ({ orders: [order], errors: [] }), ordersSoFar: () => ({ orders: [order], running: false }) };
  const saveDir = path.join(tmp(), 'PDFs');
  const server = createApp({ store: openStore(tmp()), client, engine: { state: () => ({}) }, checkout: {}, ui: '', quit: () => {}, publisher, render: async () => Buffer.from('%PDF-1.4 d'), pdfSaveDir: saveDir, pdfProfileDir: path.join(tmp(), 'pb'), openUrl: (u) => opened.push(u) });
  return { server, opened, published, saveDir };
}
const post = (port, route, body = { id: '31' }) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path: '/api/' + route, method: 'POST', headers: { 'Content-Type': 'application/json' } }, (r) => { let t = ''; r.on('data', (d) => (t += d)); r.on('end', () => resolve(JSON.parse(t))); });
  req.on('error', reject); req.end(JSON.stringify(body));
});


test('a ticket PDF that is already made is not made again', async () => {
  const { server, opened, saveDir } = start();
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); server.unref();
  try {
    fs.mkdirSync(saveDir, { recursive: true });
    fs.writeFileSync(path.join(saveDir, 'ticket-31-1.pdf'), 'x');
    const res = await post(server.address().port, 'ticket/pdf');
    assert.equal(res.existing, true);
    assert.equal(opened.length, 1);
    assert.match(opened[0], /ticket-31-1\.pdf$/);
  } finally { server.close(); }
});

test('a ticket link that is already published is not published again', async () => {
  const { server, published } = start({ has: (k) => k === '31-0' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); server.unref();
  try {
    const res = await post(server.address().port, 'ticket/share');
    assert.equal(res.existing, true);
    assert.deepEqual(res.urls, ['https://pub.test/31-0/']);
    assert.equal(published.length, 0);
  } finally { server.close(); }
});
