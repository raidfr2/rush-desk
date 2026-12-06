const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { execFileSync } = require('node:child_process');
const { bundle, asWindowApp } = require('../build');

test('the bundle is one file that runs its own modules and Node built-ins', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-b-'));
  fs.writeFileSync(path.join(dir, 'a.js'), "'use strict';\nmodule.exports = { n: 40 };\n");
  fs.writeFileSync(path.join(dir, 'main.js'), "'use strict';\nconst path = require('node:path');\nconst { n } = require('./a');\nconsole.log(n + 2, path.posix.join('x', 'y'));\n");
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rd-o-')), 'one.js');
  fs.writeFileSync(out, bundle(dir, 'main'));
  assert.equal(execFileSync(process.execPath, [out]).toString().trim(), '42 x/y');
});

// The smallest 64-bit Windows program header that has the two fields we change.
function fakeExe() {
  const b = Buffer.alloc(1024), pe = 128, opt = pe + 24;
  b.writeUInt16LE(0x5a4d, 0); b.writeUInt32LE(pe, 60); b.writeUInt32LE(0x4550, pe); b.writeUInt16LE(0x20b, opt);
  b.writeUInt16LE(3, opt + 68);                                      // console program
  b.writeUInt32LE(900, opt + 144); b.writeUInt32LE(124, opt + 148);  // signature at the end of the file
  return { b, opt };
}

test('the program is marked as a window app (no black console) and the stale signature is removed', () => {
  const { b, opt } = fakeExe();
  const out = asWindowApp(b);
  assert.equal(out.readUInt16LE(opt + 68), 2);
  assert.equal(out.readUInt32LE(opt + 144), 0);
  assert.equal(out.readUInt32LE(opt + 148), 0);
  assert.equal(out.length, 900);
});

test('refuses a file that is not a Windows program', () => {
  assert.throws(() => asWindowApp(Buffer.alloc(200)), /not a Windows program/);
});
