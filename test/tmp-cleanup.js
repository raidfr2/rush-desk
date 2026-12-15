'use strict';
// Loaded before every test file (see the "test" script). Tests make many temp folders and leave them behind, so each
// test process gets one folder of its own as its temp directory, removed with everything in it when the process ends.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const own = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-test-'));
process.env.TEMP = process.env.TMP = process.env.TMPDIR = own;
process.on('exit', () => {
  try { fs.rmSync(own, { recursive: true, force: true, maxRetries: 3 }); } catch (e) { console.error('Could not remove ' + own + ': ' + e.message); }
});
