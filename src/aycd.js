'use strict';
// AYCD Inbox API: reads the e-mailed TodayTix login code so accounts can be logged in without typing it.
//   GET  {base}/api/v1/user/verify               key check
//   POST {base}/api/v1/tasks/mail/create         ask AYCD to watch an inbox -> { id }
//   GET  {base}/api/v1/tasks/completed?group=    finished tasks, matched by id
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_BASE = 'https://inbox-api.aycd.io';
// "enter this security code: 455522", "Your one-time access code: 455522", or the magic link ?code=455522
const CODE_PATTERNS = [/login\?code=(\d{6})/i, /code=(\d{6})&/i, /security\s*code[^0-9]{0,20}(\d{6})/i, /access\s*code[^0-9]{0,20}(\d{6})/i,
  /one[-\s]?time\s*code[^0-9]{0,20}(\d{6})/i, /verification\s*code[^0-9]{0,20}(\d{6})/i];

/** Accepts a key pasted alone, quoted, or as "api-key: ..." / "Bearer ...". */
function cleanKey(raw) {
  let t = String(raw || '').trim();
  t = t.replace(/^\s*(api[-_]?key|x-api-key|authorization)\s*[:=]\s*/i, '').replace(/^\s*(bearer|token)\s+/i, '');
  t = t.trim().replace(/^["'`]+|["'`]+$/g, '').trim();
  if (/\s/.test(t)) t = t.split(/\s+/).filter(Boolean).sort((a, b) => b.length - a.length)[0] || '';
  return t;
}
const looksLikeKey = (raw) => { const k = cleanKey(raw); return /^inbox-/i.test(k) ? k.length > 12 : /^[0-9]{3,10}-[0-9a-f]{32}$/i.test(k); };

function extractCode(text) {
  const s = String(text || '');
  for (const p of CODE_PATTERNS) { const m = p.exec(s); if (m) return m[1]; }
  const m = /(?<!\d)(\d{6})(?!\d)/.exec(s);
  return m ? m[1] : null;
}

const MAIL_ELEMENT = 'rdmail';   // asks AYCD to hand back the whole mail body too, so it can be shown in the log
/** The full mail text out of a task's results, whatever shape AYCD used for it. */
function mailOf(results) {
  const v = results && typeof results === 'object' ? results[MAIL_ELEMENT] : null;
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('\n');
  return JSON.stringify(v, null, 2);
}

const errorText = (p) => {
  if (p && typeof p === 'object') {
    for (const k of ['errorMessage', 'message', 'error', 'detail', 'title']) if (p[k]) return String(p[k]);
    if (p.results?.errorMessage || p.results?.errorStatus) return String(p.results.errorMessage || p.results.errorStatus);
  }
  return JSON.stringify(p || '').slice(0, 200);
};

/** dir: the data folder; the key is kept in the file `name` there. `seed`: another key file, copied once when `name` does not exist yet. */
function createInbox({ dir, name = 'inbox.json', seed = null, fetch = globalThis.fetch, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = 3000, timeoutS = 180, trace = () => {} }) {
  const file = path.join(dir, name);
  // Written even when there is nothing to copy, so it happens only once: a key saved or removed later stays on its own.
  if (seed && !fs.existsSync(file)) {
    let text = '{}';
    try { text = fs.readFileSync(path.join(dir, seed), 'utf8'); } catch {}
    try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, text); } catch {}
  }
  let cfg = { key: '', templateId: '', base: '' };
  try { cfg = { ...cfg, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch {}
  const base = () => (String(cfg.base || '').trim().replace(/\/+$/, '') || DEFAULT_BASE).replace(/^https?:\/\/api\.aycd\.io$/i, DEFAULT_BASE);

  async function request(method, route, body, key = cfg.key) {
    if (!key) throw new Error('Set the AYCD Inbox key first');
    let r;
    try {
      r = await fetch(base() + route, { method, headers: { Authorization: `Token ${key}`, Accept: 'application/json', 'User-Agent': 'RushDesk/1', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    } catch (e) { throw new Error('Cannot reach AYCD: ' + e.message); }
    if (r.status === 401) throw new Error('AYCD rejected the key (401). Use the Inbox API key, which starts with "Inbox-".');
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
    return { status: r.status, json };
  }

  /** Reads the code from the newest TodayTix mail for this address. Call right after asking TodayTix for the code. */
  async function getCode(email, group = `rushdesk-${now()}-${Math.random().toString(36).slice(2, 8)}`) {
    const made = await request('POST', '/api/v1/tasks/mail/create', {
      templateId: cfg.templateId || '', group, email, receivedAt: Math.floor(now() / 1000) - 120,
      mailFilters: [{ target: 'from', comparator: 'includes', value: 'todaytix' }],
      mailElements: [{ name: 'code', target: 'body', regex: '\b\d{6}\b' }, { name: MAIL_ELEMENT, target: 'body', regex: '[\\s\\S]+' }], timeout: timeoutS,
    });
    if (made.status >= 400) throw new Error(`AYCD could not start the mail task (${made.status}): ${errorText(made.json)}`);
    const id = made.json?.id;
    if (!id) throw new Error('AYCD gave no task id');
    const deadline = now() + timeoutS * 1000;
    while (now() < deadline) {
      const done = await request('GET', '/api/v1/tasks/completed?group=' + encodeURIComponent(group));
      if (done.status >= 400) throw new Error(`AYCD polling failed (${done.status}): ${errorText(done.json)}`);
      const task = (done.json?.tasks || []).find((t) => String(t.id) === String(id));
      if (task) {
        const state = String(task.status || '').toLowerCase();
        if (state === 'error' || state === 'failed') throw new Error(errorText(task) || 'AYCD task failed');
        if (state === 'timeout') throw new Error('No code mail arrived in time');
        const results = task.results || {};
        const mail = mailOf(results);
        // The whole task as AYCD sent it, then the mail itself with its real line breaks (the key is never part of it).
        trace('info', `AYCD mail task for ${email}:\n${JSON.stringify(task, null, 2)}${mail ? `\n----- the mail -----\n${mail}\n----- end of mail -----` : ''}`);
        if (results.errorStatus) throw new Error(`${results.errorStatus}: ${results.errorMessage || ''}`);
        // Each extracted element may be text, a list or an object, so read the result as text. The full mail is left out
        // here: stray 6-digit numbers in it (colours, ids) must not be mistaken for the code.
        const { [MAIL_ELEMENT]: _mail, ...rest } = typeof results === 'object' && !Array.isArray(results) ? results : {};
        const blob = typeof results === 'string' ? results : JSON.stringify(Array.isArray(results) ? results : rest);
        const code = extractCode(blob) || extractCode(mail);   // the full mail only when the code element came back empty
        if (!code) throw new Error('The mail had no 6-digit code. AYCD returned: ' + blob.slice(0, 160));
        return code;
      }
      await sleep(pollMs);
    }
    throw new Error(`No code mail arrived within ${timeoutS}s`);
  }

  return {
    enabled: () => Boolean(cfg.key),
    /** What the page shows. The app only listens on 127.0.0.1, so the key is shown back to its owner. */
    status: () => ({ enabled: Boolean(cfg.key), key: cfg.key, templateId: cfg.templateId, base: cfg.base }),
    getCode,
    async save({ key, templateId = '', base: b = '' }) {
      const k = cleanKey(key);
      if (!looksLikeKey(k)) throw new Error('That does not look like an AYCD Inbox key (it starts with "Inbox-")');
      const test = await request('GET', '/api/v1/user/verify', null, k).catch((e) => { throw e; });
      if (test.status < 200 || test.status >= 300) throw new Error(`AYCD key check failed (${test.status})`);
      cfg = { key: k, templateId: String(templateId).trim(), base: String(b).trim() };
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
    },
    clear() {
      cfg = { key: '', templateId: '', base: '' };
      try { if (seed) fs.writeFileSync(file, '{}'); else fs.rmSync(file, { force: true }); } catch {}   // a removed copy must not be made again
    },
  };
}
module.exports = { createInbox, extractCode, cleanKey, looksLikeKey };
