'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const sea = require('node:sea');
const { openStore } = require('./store');
const { createPool } = require('./pool');
const { createEngine } = require('./engine');
const { createCheckout } = require('./checkout');
const { clean } = require('./settings');
const { createApp } = require('./app');
const { createPublisher } = require('./publish');
const { proxyFetch } = require('./proxy');
const { createSync } = require('./sync');
const { createUpdater } = require('./update');
const { createInbox } = require('./aycd');
const { createCounter } = require('./counter');
const { createPageWatch } = require('./pages');
const { createLottery } = require('./lottery');

const packed = sea.isSea();
const root = packed ? path.dirname(process.execPath) : path.join(__dirname, '..');
const PORT = Number(process.env.RD_PORT) || 4310;
const URL_ = `http://127.0.0.1:${PORT}`;
const dataDir = process.env.RD_DATA || path.join(root, 'data');

function openWindow() {
  if (process.env.RD_NOWINDOW) return;
  const edge = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].find((p) => fs.existsSync(p));
  const [exe, args] = edge ? [edge, [`--app=${URL_}`, '--window-size=1100,820']] : ['cmd', ['/c', 'start', '', URL_]];
  spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

const store = openStore(dataDir);
const proxyUsage = require('./usage');
proxyUsage.persistTo(path.join(dataDir, 'proxy-usage.json'));
process.on('exit', () => proxyUsage.flush());
const requests = require('./requests');
requests.open(dataDir);   // the first start counts the old logs in the background
process.on('exit', () => requests.flush());
const note = (text) => { try { fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true }); fs.appendFileSync(path.join(dataDir, 'logs', 'app.log'), `${new Date().toISOString()} ${text}\n`); } catch {} };
process.on('uncaughtException', (e) => note('crash: ' + (e.stack || e.message)));
process.on('unhandledRejection', (e) => note('rejected: ' + (e?.stack || e)));

const settings = () => store.settings;
const trace = (type, text, key) => store.detail(type, text, key);
const fetch = proxyFetch({ proxies: () => store.proxies, trace });
const client = createPool({ store, settings, trace, fetch });
const checkout = createCheckout({ settings, dataDir, authCookie: (accountId, minLife) => client.authCookie(accountId, minLife), proxies: () => store.proxies,
  fixPath: (chromePath) => { store.settings = clean({ ...store.settings, chromePath }); store.save(); } });
const engine = createEngine({ api: client, store, settings, checkout: (hold) => checkout.open(hold), log: (type, text) => store.log(type, text), trace });
const ui = packed ? sea.getAsset('ui.html', 'utf8') : fs.readFileSync(path.join(root, 'ui', 'index.html'), 'utf8');
const openUrl = (url) => spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
// Share puts a ticket on the Firebase site (its project folder is next to this app).
// The ticket site's folder. A PC that does not have the usual one gets its own, next to the app's data.
const usualSite = 'E:\\Bots\\tickets-hosting';
const publisher = createPublisher({ siteDir: process.env.RD_TICKET_SITE || (fs.existsSync(usualSite) ? usualSite : path.join(dataDir, 'tickets-hosting')), dataDir });
const exportDir = path.join(os.homedir(), 'Documents', 'Rush Desk Exports');
// Accounts follow you between PCs through Firebase; new releases on GitHub replace the exe by themselves.
const sync = createSync({ store });
store.onSave = sync.touch;
const readJson = (n) => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, n), 'utf8')); } catch { return {}; } };
const version = globalThis.__RD_VERSION || JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version || '0.0.0';
const updater = createUpdater({ version, exePath: process.execPath, packed, token: readJson('update.json').githubToken || '' });
const restart = () => {
  // wait for this copy to release the port, then start the new one
  const cmd = `ping -n 3 127.0.0.1 >nul & start "" "${process.execPath}"`;
  spawn('cmd', ['/c', cmd], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true }).unref();
  engine.stop(); setTimeout(() => process.exit(0), 200);
};
const counter = createCounter({ dir: dataDir, client, settings, trace });
const lottery = createLottery({ store, pool: client, log: (type, text) => store.log(type, text), trace });
const server = createApp({ store, client, engine, checkout, ui, quit: () => { engine.stop(); process.exit(0); }, openUrl, publisher, exportDir, trace, sync, updater, restart, inbox: createInbox({ dir: dataDir, trace }), lotteryInbox: createInbox({ dir: dataDir, name: 'inbox-lottery.json', seed: 'inbox.json', trace }), counter, lottery, pages: createPageWatch({ quit: () => { note('window closed: quitting'); engine.stop(); process.exit(0); }, timer: !process.env.RD_KEEPALIVE }) });

/** Another Rush Desk is running on this port: ask it to quit. False when the port belongs to something else. */
async function closeRunningCopy() {
  try {
    const state = await (await globalThis.fetch(URL_ + '/api/state', { signal: AbortSignal.timeout(3000) })).json();
    if (!state || !state.plan) return false;   // not Rush Desk: leave it alone
    await globalThis.fetch(URL_ + '/api/quit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(3000) });
    return true;
  } catch { return false; }
}
// Opening Rush Desk while it is already running replaces the running copy (so a new version always replaces the old one).
let tookOver = false, listenTries = 0;
server.on('error', async (e) => {
  if (e.code !== 'EADDRINUSE') { note('server: ' + e.message); process.exit(1); }
  if (listenTries === 0) { tookOver = await closeRunningCopy(); if (tookOver) note('closed the copy that was already running'); }
  if (!tookOver || ++listenTries > 20) { note('port ' + PORT + ' is busy'); openWindow(); setTimeout(() => process.exit(0), 500); return; }   // not ours / will not close: just show it
  setTimeout(() => server.listen(PORT, '127.0.0.1'), 500);   // wait for the old copy to let go of the port
});
server.listen(PORT, '127.0.0.1', () => {
  note('started on ' + URL_); engine.start(); openWindow();
  // Install Chrome if it is missing and correct a wrong saved path now, so a hold never has to wait for it.
  checkout.ensureChrome().then((c) => { if (c.installed) note('Chrome was missing: installed at ' + c.exe); }, (e) => note('chrome: ' + e.message));
  const pull = () => sync.pull().then((changed) => { if (changed) { note('accounts updated from the cloud'); engine.forget(); engine.kick(); } });
  pull(); setInterval(pull, 5 * 60e3).unref();
  // Lottery wins: every active account's entries, soon after start and then again a minute after each check.
  // The next check starts a minute after the last one ends, so two never overlap.
  const lotteryCheck = () => lottery.check().catch((e) => note('lottery: ' + e.message)).finally(() => setTimeout(lotteryCheck, 60e3).unref());
  setTimeout(lotteryCheck, 15e3).unref();
  const count = () => counter.tick().catch((e) => note('counter: ' + e.message));
  setTimeout(count, 20e3).unref(); setInterval(count, 15e3).unref();
  const update = () => updater.check().then((s) => { if (s.error) note('update: ' + s.error); else if (s.ready) note('update ' + s.latest + ' installed, starts on next launch'); });
  setTimeout(update, 5e3).unref(); setInterval(update, 30 * 60e3).unref();
  // Once, when Rush Desk starts: check the tickets the accounts already own, so My shows is ready and the log says what was found.
  setTimeout(() => client.orders().then(
    (r) => note(`my shows: ${r.orders.length} ticket order(s) found at start${r.errors && r.errors.length ? `, ${r.errors.length} account(s) could not be read` : ''}`),
    (e) => note('my shows at start: ' + e.message)), 8e3).unref();
});
