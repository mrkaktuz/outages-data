import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeLviv, parseItem, __test__ } from '../src/sources/lviv/lviv.js';
import { QUEUES } from '../src/core/ranges.js';

const ON = 'Електроенергія є.';
const html = (day, stamp, rows = {}) =>
  `<div><p><b>Графік погодинних відключень на ${day}</b></p>\n<p><b>Інформація станом на ${stamp}</b></p>\n` +
  QUEUES.map((q) => `<p>Група ${q}. ${rows[q] ?? ON}</p>\n`).join('') + '</div>';
const now = new Date('2026-12-23T18:00:00+02:00');
const hours = (doc, queue) => doc.schedules[queue].intervals.map((i) => `${i.start.slice(8, 16)}–${i.end.slice(8, 16)}`);

/** Serve the two menu items; returns the requested addresses. */
function serve(t, today, tomorrow) {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(String(url));
    const isToday = String(url).includes('/238');
    return new Response(JSON.stringify({ name: isToday ? 'Today' : 'Tomorrow', rawHtml: '', imageUrl: '', ...(isToday ? today : tomorrow) }));
  });
  return urls;
}

test('reads both days from the small menu items, past the cache', async (t) => {
  const urls = serve(
    t,
    { rawHtml: html('23.12.2026', '16:03 23.12.2026', { 1.2: 'Електроенергії немає з 08:00 до 11:30, з 22:00 до 24:00.' }) },
    { rawHtml: html('24.12.2026', '17:40 23.12.2026', { 1.2: 'Електроенергії немає з 00:00 до 02:00.' }) },
  );
  const raw = await __test__.fetchSnapshot(now);
  assert.equal(raw.sourceUpdatedAt, '23.12.2026 17:40');
  assert.ok(urls.every((url) => /menu_items\/(238|256)\?_=\d+$/.test(url)));
  const doc = normalizeLviv(raw);
  assert.equal(doc.groups.length, 12);
  assert.deepEqual(hours(doc, '1.2'), ['23T08:00–23T11:30', '23T22:00–24T02:00']);
  assert.deepEqual(hours(doc, '1.1'), []);
});

test('empty items mean no schedule, not "power is on"', async (t) => {
  serve(t, {}, {});
  const raw = await __test__.fetchSnapshot(now);
  assert.equal(raw.sourceUpdatedAt, null);
  assert.deepEqual(normalizeLviv(raw), { groups: [], schedules: {} });
});

test('an item left over from yesterday is not today\'s schedule', async (t) => {
  serve(t, { rawHtml: html('22.12.2026', '20:16 22.12.2026') }, {});
  assert.deepEqual(normalizeLviv(await __test__.fetchSnapshot(now)).groups, []);
});

test('the same day in both items: the newest edition wins', async (t) => {
  serve(
    t,
    { rawHtml: html('23.12.2026', '16:03 23.12.2026', { 1.1: 'Електроенергії немає з 18:00 до 20:00.' }) },
    { rawHtml: html('23.12.2026', '20:00 22.12.2026') },
  );
  assert.deepEqual(hours(normalizeLviv(await __test__.fetchSnapshot(now)), '1.1'), ['23T18:00–23T20:00']);
});

test('a picture without text, or other items under these ids, are failures', async (t) => {
  serve(t, { imageUrl: '/media/x_GPV.png' }, {});
  await assert.rejects(__test__.fetchSnapshot(now), { code: 'parse_error' });
  serve(t, { name: 'Arhiv' }, {});
  await assert.rejects(__test__.fetchSnapshot(now), { code: 'parse_error' });
});

test('whatever does not read completely is an error', () => {
  const lines = (rows, extra = []) => [
    'Графік погодинних відключень на 23.12.2026',
    'Інформація станом на 16:03 23.12.2026',
    ...QUEUES.map((q) => `Група ${q}. ${rows[q] ?? ON}`),
    ...extra,
  ];
  assert.equal(parseItem(lines({})).queues.size, 12);
  const broken = {
    'missing end': lines({ 1.1: 'Електроенергії немає з 10:00.' }),
    'half-read list': lines({ 1.1: 'Електроенергії немає з 10:00 до 12:00, 14:00 до 16:00.' }),
    'over midnight': lines({ 1.1: 'Електроенергії немає з 21:00 до 02:00.' }),
    'unknown state': lines({ 1.1: 'Можливі відключення.' }),
    'extra line': lines({}, ['Графіки скасовано.']),
    'queue twice': lines({}, [`Група 1.1. ${ON}`]),
    'queue missing': lines({}).slice(0, -1),
    'other title': ['Графік аварійних відключень на 23.12.2026', ...lines({}).slice(1)],
  };
  for (const [name, item] of Object.entries(broken)) assert.throws(() => parseItem(item), { code: 'parse_error' }, name);
});
