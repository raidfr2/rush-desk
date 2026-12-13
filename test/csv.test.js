'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ordersCsv, eventDate, eventTime, COLUMNS } = require('../src/csv');

test('the CSV has the seller header, and a row laid out like the sample', () => {
  assert.equal(COLUMNS.join(','), 'PID,Event,Venue,EventDate,EventTime,Section,Row,Start,End,Quantity,Cost_ea,Cost_total,List_ea,Price Floor,InternalNote,ExternalNote,InHand,AccountEmail,FaceValue,FaceValueTotal');
  const links = ['https://pub.test/a/', 'https://pub.test/b/'];
  const csv = ordersCsv([{ id: '9', show: 'Wicked', venue: 'Gershwin Theatre Theatre New York', date: '2026-10-17', time: '14:00', section: 'Mezzanine', row: 'N', seatNumbers: ['1', '2'], seats: 2, money: { face: 110, paid: 110, currency: 'USD' }, email: 'a@b.c' }], () => links);
  const [header, row] = csv.trim().split('\r\n');
  assert.equal(header, COLUMNS.join(','));
  assert.equal(row, ',Wicked,Gershwin Theatre Theatre New York,Sat 10/17,2:00 PM,Mezzanine,N,1,2,2,55,110,,,https://pub.test/a/ https://pub.test/b/,,,a@b.c,55,110');
});

test('a field with a comma or quote is quoted, and money is per ticket', () => {
  const csv = ordersCsv([{ show: 'Hello, "Dolly"', venue: 'V', date: '2026-12-11', time: '19:00', seatNumbers: ['5', '9', '10'], seats: 3, money: { face: 150, paid: 0, currency: 'USD' }, email: 'x@y.z' }]);
  const row = csv.trim().split('\r\n')[1];
  assert.ok(row.startsWith(',"Hello, ""Dolly""",V,Fri 12/11,7:00 PM,'));
  assert.ok(row.includes(',3,50,150,'), row);   // voucher paid 0, so the cost is the face value: 3 tickets at 50
  assert.ok(row.endsWith(',x@y.z,50,150'), row);
});

test('the date and time read the way the sample does', () => {
  assert.equal(eventDate('2026-10-17'), 'Sat 10/17');
  assert.equal(eventTime('14:00'), '2:00 PM');
  assert.equal(eventTime('00:30'), '12:30 AM');
  assert.equal(eventDate(''), '');
});
