'use strict';
// Prints a web page to PDF with the Edge (or Chrome) already on this PC, driven over the DevTools protocol.
// Headless command-line printing was unreliable here (blank or no output), so the page is printed through the protocol.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');

const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
];
const VIEW_WIDTH = 600;   // same width the ticket page is laid out for on a phone-sized window

/** Returns the PDF bytes of one page, drawn as a single tall page that holds all of its content. */
async function renderPdf(pageUrl, { profileDir, timeoutMs = 30000, cssPage = false, browser = BROWSERS.find((p) => fs.existsSync(p)) } = {}) {
  const viewWidth = cssPage ? 816 : VIEW_WIDTH;   // US Letter is 816 x 1056 px at 96 dpi
  if (!browser) throw new Error('Microsoft Edge or Google Chrome is needed to make a PDF');
  const port = 9300 + Math.floor(Math.random() * 600);
  // Each render gets its own profile folder: a profile still held by an earlier Edge makes a new one exit at once.
  const dir = path.join(profileDir, `job-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  const proc = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${path.resolve(dir)}`, `--remote-debugging-port=${port}`, 'about:blank'], { stdio: 'ignore', windowsHide: true });
  let ws = null;
  const deadline = Date.now() + timeoutMs;
  try {
    let page = null;
    while (!page) {
      if (Date.now() > deadline) throw new Error('The browser did not start for the PDF');
      try { page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page'); } catch { /* not up yet */ }
      if (!page) await new Promise((r) => setTimeout(r, 200));
    }
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = () => bad(new Error('Could not connect to the PDF browser')); });

    let seq = 0;
    let onLoad = null;
    const waiting = new Map();
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.method === 'Page.loadEventFired' && onLoad) onLoad();
      if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
    };
    const send = (method, params = {}) => new Promise((ok) => { const id = ++seq; waiting.set(id, ok); ws.send(JSON.stringify({ id, method, params })); });

    await send('Emulation.setDeviceMetricsOverride', { width: viewWidth, height: 900, deviceScaleFactor: 1, mobile: false });
    await send('Page.enable');
    const loaded = new Promise((ok) => { onLoad = ok; });
    await send('Page.navigate', { url: pageUrl });
    await Promise.race([loaded, new Promise((_, bad) => setTimeout(() => bad(new Error('The ticket page did not load for the PDF')), timeoutMs))]);
    await new Promise((r) => setTimeout(r, 300));   // let images that are already cached paint

    if (cssPage) {
      // A fixed-size page: the page's own @page rule sets the size, and nothing is scaled.
      const pdf = await send('Page.printToPDF', { printBackground: true, preferCSSPageSize: true, marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0 });
      if (pdf.error || !pdf.result?.data) throw new Error('The browser could not print the page: ' + (pdf.error?.message || 'no data'));
      return Buffer.from(pdf.result.data, 'base64');
    }
    const metrics = await send('Page.getLayoutMetrics');
    const size = metrics.result?.cssContentSize || { width: VIEW_WIDTH, height: 900 };
    const pdf = await send('Page.printToPDF', {
      printBackground: true, preferCSSPageSize: false,
      paperWidth: Math.max(size.width, VIEW_WIDTH) / 96, paperHeight: Math.max(size.height, 200) / 96,
      marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0,
    });
    if (pdf.error || !pdf.result?.data) throw new Error('The browser could not print the page: ' + (pdf.error?.message || 'no data'));
    return Buffer.from(pdf.result.data, 'base64');
  } finally {
    if (ws) try { ws.close(); } catch { /* already closed */ }
    // Edge starts several helper processes; stop the whole tree, not just the launcher.
    // Wait until the tree is really gone, so nothing is left holding the profile.
    await new Promise((done) => { const k = spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); k.on('exit', done); k.on('error', done); setTimeout(done, 8000); });
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Edge may still be letting go; the folder is left */ }
  }
}

module.exports = { renderPdf, BROWSERS };
