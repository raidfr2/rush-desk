const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { createInbox, extractCode, cleanKey, looksLikeKey } = require('../src/aycd');

const KEY = 'Inbox-abcdefghijklmnop';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rd-aycd-'));
const res = (status, json) => ({ status, text: async () => JSON.stringify(json) });

function fake(routes) {
  const seen = [];
  const fetch = async (url, o = {}) => {
    const key = `${o.method || 'GET'} ${new URL(url).pathname}`;
    seen.push({ key, url, headers: o.headers, body: o.body && JSON.parse(o.body) });
    let r = routes[key]; if (typeof r === 'function') r = r(seen.at(-1)); if (Array.isArray(r)) r = r.shift();
    return r || res(404, {});
  };
  return { fetch, seen };
}
const quick = { pollMs: 1, sleep: async () => {} };

test('codes are found in the usual TodayTix wordings', () => {
  assert.equal(extractCode('Your one-time access code: 455522'), '455522');
  assert.equal(extractCode('enter this security code: 123456 thanks'), '123456');
  assert.equal(extractCode('https://x/login?code=987654&e=1'), '987654');
  assert.equal(extractCode('order 12345678 and 424242 here'), '424242');
  assert.equal(extractCode('nothing here'), null);
});

test('keys are cleaned and recognised', () => {
  assert.equal(cleanKey('  "Authorization: Token Inbox-abcdefghijklmnop" '), 'Inbox-abcdefghijklmnop');
  assert.equal(looksLikeKey(KEY), true);
  assert.equal(looksLikeKey('12345-' + 'a'.repeat(32)), true);
  assert.equal(looksLikeKey('hello'), false);
});

test('a code is read from the finished mail task', async () => {
  const { fetch, seen } = fake({
    'POST /api/v1/tasks/mail/create': res(200, { id: 't1' }),
    'GET /api/v1/tasks/completed': [res(200, { tasks: [] }), res(200, { tasks: [{ id: 't1', status: 'completed', results: { code: 'Your one-time access code: 246810' } }] })],
  });
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ key: KEY }));
  const inbox = createInbox({ dir, fetch, ...quick });
  assert.equal(await inbox.getCode('me@x.com'), '246810');
  assert.equal(seen[0].headers.Authorization, `Token ${KEY}`);
  assert.equal(seen[0].body.email, 'me@x.com');
  assert.deepEqual(seen[0].body.mailFilters, [{ target: 'from', comparator: 'includes', value: 'todaytix' }]);
});

test('a failed or timed-out task is reported', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ key: KEY }));
  const failing = fake({ 'POST /api/v1/tasks/mail/create': res(200, { id: 't1' }), 'GET /api/v1/tasks/completed': res(200, { tasks: [{ id: 't1', status: 'timeout' }] }) });
  await assert.rejects(createInbox({ dir, fetch: failing.fetch, ...quick }).getCode('a@x.com'), /in time/);
  const nokey = createInbox({ dir: tmp(), fetch: failing.fetch });
  await assert.rejects(nokey.getCode('a@x.com'), /key/);
});

test('saving checks the key, keeps it on disk, and the page keeps showing it', async () => {
  const { fetch } = fake({ 'GET /api/v1/user/verify': res(200, {}) });
  const dir = tmp();
  const inbox = createInbox({ dir, fetch });
  await assert.rejects(inbox.save({ key: 'nope' }), /does not look like/);
  await inbox.save({ key: KEY, templateId: 'tpl' });
  assert.equal(inbox.enabled(), true);
  assert.deepEqual(inbox.status(), { enabled: true, key: KEY, templateId: 'tpl', base: '' });
  assert.equal(createInbox({ dir, fetch }).enabled(), true);   // survives a restart
  inbox.clear();
  assert.equal(inbox.enabled(), false);
  const bad = createInbox({ dir: tmp(), fetch: fake({ 'GET /api/v1/user/verify': res(401, {}) }).fetch });
  await assert.rejects(bad.save({ key: KEY }), /rejected the key/);
});

test('the code is found whatever shape AYCD returns the extracted element in', async () => {
  for (const results of [{ code: ['709196'] }, { code: { value: '709196' } }, { code: [{ match: '709196' }] }, '709196', { body: 'Or, enter this security code: 709196 Tap here' }]) {
    const { fetch } = fake({ 'POST /api/v1/tasks/mail/create': res(200, { id: 't1' }), 'GET /api/v1/tasks/completed': res(200, { tasks: [{ id: 't1', status: 'completed', results }] }) });
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ key: KEY }));
    assert.equal(await createInbox({ dir, fetch, ...quick }).getCode('a@x.com'), '709196', JSON.stringify(results));
  }
});

test('when no code is in the answer the error shows what AYCD returned', async () => {
  const { fetch } = fake({ 'POST /api/v1/tasks/mail/create': res(200, { id: 't1' }), 'GET /api/v1/tasks/completed': res(200, { tasks: [{ id: 't1', status: 'completed', results: { code: null } }] }) });
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ key: KEY }));
  await assert.rejects(createInbox({ dir, fetch, ...quick }).getCode('a@x.com'), /AYCD returned: \{"code":null\}/);
});

test('the whole task AYCD returns and the full mail text are written to the log', async () => {
  const mail = ['Subject: Your TodayTix code', 'Hi Sam,', 'enter this security code: 246810', 'Thanks'].join('\n');
  const { fetch, seen } = fake({
    'POST /api/v1/tasks/mail/create': res(200, { id: 't1' }),
    'GET /api/v1/tasks/completed': res(200, { tasks: [{ id: 't1', status: 'completed', results: { code: '246810', rdmail: mail } }] }),
  });
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ key: KEY }));
  const lines = [];
  const inbox = createInbox({ dir, fetch, trace: (type, text) => lines.push(text), ...quick });
  assert.equal(await inbox.getCode('me@x.com'), '246810');
  assert.ok(seen[0].body.mailElements.some((m) => m.name === 'rdmail' && m.target === 'body'));
  const out = lines.join('\n');
  assert.ok(out.includes('"status": "completed"'));
  assert.ok(out.includes(mail));   // the mail itself, with real line breaks
  assert.equal(out.includes(KEY), false);
});

test('a 6-digit number inside the full mail is never taken for the code', async () => {
  const { fetch } = fake({
    'POST /api/v1/tasks/mail/create': res(200, { id: 't1' }),
    'GET /api/v1/tasks/completed': res(200, { tasks: [{ id: 't1', status: 'completed', results: { rdmail: '<td style="color:#000000">enter this security code: 246810</td>' } }] }),
  });
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ key: KEY }));
  assert.equal(await createInbox({ dir, fetch, ...quick }).getCode('me@x.com'), '246810');
});

test('the lottery key starts as a copy of the key already saved, then is its own', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-aycd2-'));
  fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ key: KEY }));
  const make = () => createInbox({ dir, name: 'inbox-lottery.json', seed: 'inbox.json' });
  const lottery = make();
  assert.equal(lottery.status().key, KEY);
  lottery.clear();
  assert.equal(make().enabled(), false);                 // a removed key does not come back after a restart
  assert.equal(createInbox({ dir }).status().key, KEY);  // the rush key is untouched
});

test('with no key saved yet, a rush key saved later is not copied to the lottery', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-aycd3-'));
  const make = () => createInbox({ dir, name: 'inbox-lottery.json', seed: 'inbox.json' });
  assert.equal(make().enabled(), false);
  fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ key: KEY }));
  assert.equal(make().enabled(), false);
});
