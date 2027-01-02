import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeRivne, tableRows, __test__ } from '../src/sources/rivne/rivne.js';
import { QUEUES } from '../src/core/ranges.js';

// Markup of the live page on 2027-01-01. Cells with hours are made up: no published
// day has been seen yet.
const now = new Date('2027-01-01T20:40:00+02:00');
const cell = (lines) => `<td style="text-align:center;" width="128">${[lines].flat().map((l) => `<p style="white-space:nowrap; margin:0;">${l}</p>`).join('')}</td>`;
const row = (date, cells) =>
  `<tr style="height: 49px"><td width="154"><span><strong><span style="color: #ffffff">${date}</span></strong></span></td>${cells.map(cell).join('')}</tr>`;
const page = (...rows) =>
  '<p>01.01.2020</p><div id="fetched-data-container" style="overflow-x: auto;"><table><tbody>' +
  '<tr><td colspan="13"><strong>Графік погодинних відключень (ГПВ)</strong></td></tr>' +
  `<tr><td rowspan="2"></td>${'<td>Години відключення</td>'.repeat(12)}</tr>` +
  '<tr><td colspan="2">Черга <strong>№ 1</strong></td></tr>' +
  `<tr><td>Підчерга</td>${QUEUES.map((q) => `<td>${q}</td>`).join('')}</tr>${rows.join('')}</tbody></table></div><p>Оновлено: 01.01.2027 20:30\n</p>`;
const all = (value) => QUEUES.map(() => value);
const normalize = (html) => normalizeRivne({ fact: { days: ['2027-01-01', '2027-01-02'], rows: tableRows(html) } });
const hours = (doc, queue) => doc.schedules[queue].intervals.map((i) => `${i.start.slice(8, 16)}–${i.end.slice(8, 16)}`);

test('"Очікується" means no schedule: neither a failure nor "no outages"', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(page(row('01.01.2027', all('Очікується')))));
  const raw = await __test__.fetchSnapshot(now);
  assert.equal(raw.sourceUpdatedAt, '01.01.2027 20:30');
  assert.deepEqual(normalizeRivne(raw), { groups: [], schedules: {} });
});

test('after midnight only yesterday\'s "Очікується" is left: still no schedule', () => {
  assert.deepEqual(normalize(page(row('31.12.2026', all('Очікується')))), { groups: [], schedules: {} });
});

test('reads the hours of a published day and skips the one still expected', () => {
  const cells = all('10:00-12:00');
  cells[0] = ['00:00-02:00', '08:30 - 10:00'];
  cells[11] = '22:00-24:00';
  const doc = normalize(page(row('01.01.2027', cells), row('02.01.2027', all('Очікується'))));
  assert.equal(doc.groups.length, 12);
  assert.deepEqual(hours(doc, '1.1'), ['01T00:00–01T02:00', '01T08:30–01T10:00']);
  assert.deepEqual(hours(doc, '6.2'), ['01T22:00–02T00:00']);
});

test('whatever does not read completely is an error', () => {
  const swap = (value) => [value, ...all('10:00-12:00').slice(1)];
  const broken = {
    'an empty cell': page(row('01.01.2027', swap(''))),
    'half of the row still expected': page(row('01.01.2027', swap('Очікується'))),
    'a typo': page(row('01.01.2027', swap('10:00-12'))),
    'a missing cell': page(row('01.01.2027', all('10:00-12:00').slice(1))),
    'a day twice': page(row('01.01.2027', all('Очікується')), row('01.01.2027', all('10:00-12:00'))),
    'an old table': page(row('30.12.2026', all('Очікується'))),
    'yesterday with hours, nothing newer': page(row('31.12.2026', all('10:00-12:00'))),
    'yesterday not fully expected': page(row('31.12.2026', swap(''))),
    'yesterday and an older day': page(row('30.12.2026', all('Очікується')), row('31.12.2026', all('Очікується'))),
    'other queues': page(row('01.01.2027', all('Очікується'))).replace('<td>6.2</td>', '<td>7.1</td>'),
    'no table': '<html>Технічні роботи</html>',
  };
  for (const [name, html] of Object.entries(broken)) assert.throws(() => normalize(html), { code: 'parse_error' }, name);
});
