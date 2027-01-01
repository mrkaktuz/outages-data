import test from 'node:test';
import assert from 'node:assert/strict';

import { bodyLines, normalizeCherkasy, parseEdition, pickPosts, stampLabel, titleDay } from '../src/sources/cherkasy/parse.js';
import { __test__ } from '../src/sources/cherkasy/cherkasy.js';

const MAIN = 'Години відсутності електропостачання для всіх споживачів Черкаської області:';
const LOCAL = 'Тимчасові індивідуальні графіки відключень електроенергії для споживачів ВСП «Уманські енергетичні мережі»';
const FOOTER = 'Сторінка у Telegram: t.me/pat_cherkasyoblenergo';

const first = (date) => `Графік погодинних відключень (ГПВ) на ${date}`;
const update = (date) => `Оновлено графік погодинних відключень (ГПВ) на ${date}`;
const post = (day, publishedAt, title, rows) => ({ day, publishedAt, title, lines: [MAIN, ...rows, FOOTER] });
const snapshot = (posts, extra) => ({ fact: { days: ['2027-01-01', '2027-01-02'], unread: [], posts, ...extra } });
const hours = (doc, queue) => doc.schedules[queue].intervals.map((i) => `${i.start.slice(8, 16)}–${i.end.slice(8, 16)}`);

test('titleDay takes the year nearest to the publication', () => {
  assert.equal(titleDay(first('1 січня'), '2026-12-31T19:55:00'), '2027-01-01');
  assert.equal(titleDay(update('31 грудня'), '2027-01-01T00:05:00'), '2026-12-31');
  assert.equal(titleDay(first('31 листопада'), '2026-11-30T10:00:00'), null); // no such day
  assert.equal(titleDay('Графіки погодинних відключень: чому вони необхідні', '2026-11-10T13:40:00'), null);
});

test('pickPosts keeps today and tomorrow, oldest first, and ignores industry limits', () => {
  const now = new Date('2027-01-01T20:00:00+02:00');
  const { days, posts, latest, unread } = pickPosts(
    [
      { title: first('2 січня'), slug: 'd', publishedAt: '2027-01-01T19:26:00' },
      { title: 'Для промисловості та бізнесу Черкаської області 2 січня діятимуть графіки обмеження потужності (ГОП)', slug: 'x', publishedAt: '2027-01-01T18:36:00' },
      { title: update('1 січня'), slug: 'c', publishedAt: '2027-01-01T10:50:00' },
      { title: first('1 січня'), slug: 'b', publishedAt: '2026-12-31T19:55:00' },
      { title: update('31 грудня'), slug: 'a', publishedAt: '2026-12-31T16:53:00' },
    ],
    now,
  );
  assert.deepEqual(days, ['2027-01-01', '2027-01-02']);
  assert.deepEqual(posts.map((p) => p.slug), ['b', 'c', 'd']);
  assert.equal(latest, '2027-01-01T19:26:00');
  assert.deepEqual(unread, []);
});

test('the "updated" label does not move back when the day changes', () => {
  const items = [
    { title: update('1 січня'), slug: 'b', publishedAt: '2027-01-01T22:50:00' },
    { title: first('2 січня'), slug: 'a', publishedAt: '2027-01-01T19:26:00' },
  ];
  assert.equal(pickPosts(items, new Date('2027-01-01T23:59:00+02:00')).latest, '2027-01-01T22:50:00');
  assert.equal(pickPosts(items, new Date('2027-01-02T00:01:00+02:00')).latest, '2027-01-01T22:50:00');
  assert.equal(stampLabel('2027-01-01T22:50:00'), '01.01.2027 22:50');
});

test('an unfamiliar schedule title is a failure until a readable edition follows', () => {
  const now = new Date('2027-01-01T20:00:00+02:00');
  const odd = { title: 'Графік ГПВ на 1 січня скасовано', slug: 'x', publishedAt: '2027-01-01T12:00:00' };
  const older = { title: first('1 січня'), slug: 'a', publishedAt: '2026-12-31T19:55:00' };
  const newer = { title: update('1 січня'), slug: 'b', publishedAt: '2027-01-01T13:00:00' };
  assert.equal(pickPosts([odd, older], now).unread.length, 1);
  assert.equal(pickPosts([newer, odd, older], now).unread.length, 0);
  assert.throws(() => normalizeCherkasy(snapshot([], { unread: [odd] })), { code: 'parse_error' });
});

test('bodyLines glues hours that the editor split into spans', () => {
  const html = '<p><b>1.1&nbsp;</b><span>17</span><span>:00 - 19:00, 2</span>3:00 - 24:00\u200b</p><p><br></p><div>2.2 16:00- 18:00</div>';
  assert.deepEqual(bodyLines(html), ['1.1 17:00 - 19:00, 23:00 - 24:00', '2.2 16:00- 18:00']);
});

test('queues not listed are published with no outages', () => {
  const doc = normalizeCherkasy(
    snapshot([post('2027-01-02', '2027-01-01T19:26:00', first('2 січня'), ['1.1 17:00 - 19:00', '1.2 00:00 - 01:00, 23:00-24:00'])]),
  );
  assert.equal(doc.groups.length, 12);
  assert.deepEqual(hours(doc, '1.1'), ['02T17:00–02T19:00']);
  assert.deepEqual(hours(doc, '1.2'), ['02T00:00–02T01:00', '02T23:00–03T00:00']);
  assert.deepEqual(hours(doc, '6.2'), []);
  assert.deepEqual(doc.schedules['1.1'].intervals[0], {
    start: '2027-01-02T17:00:00+02:00', end: '2027-01-02T19:00:00+02:00', kind: 'off', type: 'planned', origin: 'fact',
  });
});

test('an update during the day keeps the hours that have passed', () => {
  const doc = normalizeCherkasy(
    snapshot([
      post('2027-01-01', '2026-12-31T19:55:00', first('1 січня'), ['1.1 06:00 - 08:00, 14:00 - 16:00', '2.2 08:00 - 10:00, 15:00 - 17:00']),
      post('2027-01-01', '2027-01-01T09:25:00', update('1 січня'), ['1.1 13:30 - 15:30']),
    ]),
  );
  assert.deepEqual(hours(doc, '1.1'), ['01T06:00–01T08:00', '01T13:30–01T15:30']);
  assert.deepEqual(hours(doc, '2.2'), ['01T08:00–01T09:30']); // cancelled from 09:30 on
});

test('an update published before the day replaces the schedule whole', () => {
  const doc = normalizeCherkasy(
    snapshot([
      post('2027-01-02', '2027-01-01T19:26:00', first('2 січня'), ['1.1 06:00 - 08:00']),
      post('2027-01-02', '2027-01-01T22:10:00', update('2 січня'), ['1.1 07:00 - 09:00']),
    ]),
  );
  assert.deepEqual(hours(doc, '1.1'), ['02T07:00–02T09:00']);
});

test('no schedule posts means no groups, not twelve queues with power on', () => {
  assert.deepEqual(normalizeCherkasy(snapshot([])), { groups: [], schedules: {} });
});

test('the separate list for the Uman area does not override the regional one', () => {
  const queues = parseEdition({
    day: '2027-01-01',
    title: first('1 січня'),
    lines: [
      'Години відсутності електропостачання по області (крім ВСП «Уманські енергетичні мережі», Жашківської філії):',
      '1.1 17:00 - 20:00',
      LOCAL,
      'Години відсутності електропостачання:',
      '1.1 00:00 - 03:00',
      '1.2 18:00 - 21:00',
    ],
  });
  assert.deepEqual([...queues], [['1.1', [{ from: 1020, to: 1200 }]]]);
});

test('whatever does not read completely is an error', () => {
  const parse = (lines) => () => parseEdition({ day: '2027-01-01', title: first('1 січня'), lines });
  const broken = {
    'a typo in the hours': [MAIN, '1.1 17:00:20:30'],
    'an unknown queue': [MAIN, '1.1 17:00 - 19:00', '7.1 17:00 - 19:00'],
    'a queue listed twice': [MAIN, '1.1 17:00 - 19:00', '1.1 20:00 - 21:00'],
    'hours outside a row': [MAIN, '1.1 17:00 - 19:00', 'Черга 2.1: 17:00 - 19:00'],
    'overlapping hours': [MAIN, '1.1 17:00 - 19:00, 18:00 - 20:00'],
    'hours back to front': [MAIN, '1.1 19:00 - 17:00'],
    'hours past midnight': [MAIN, '1.1 23:00 - 25:00'],
    'text about another day': ['Оновлення графіка погодинних відключень (ГПВ) на 2 січня', MAIN, '1.1 17:00 - 19:00'],
    'a list for some branches only': ['Години відсутності електропостачання для споживачів Канівської філії:', '1.1 17:00 - 19:00'],
    'a second list of unknown scope': [MAIN, '1.1 17:00 - 19:00', 'Години відсутності електропостачання:', '1.1 20:00 - 21:00'],
    'no list': ['1.1 17:00 - 19:00'],
    'no hours': [MAIN, FOOTER],
  };
  for (const [name, lines] of Object.entries(broken)) assert.throws(parse(lines), { code: 'parse_error' }, name);
});

test('fetch: a news list that stops short of yesterday is not trusted', async (t) => {
  const now = new Date('2027-01-01T20:00:00+02:00');
  const reply = (data) => new Response(JSON.stringify({ success: true, data }));
  const list = [
    { title: first('1 січня'), slug: 'hpv-1', publishedAt: '2026-12-31T19:55:00' },
    { title: 'Інше', slug: 'x', publishedAt: '2026-12-30T10:00:00' },
  ];
  const mock = t.mock.method(globalThis, 'fetch', async (url) =>
    String(url).includes('/main?') ? reply(list) : reply({ content: `<p>${MAIN}</p><p>1.1 17:00 - 19:00</p>` }),
  );
  const raw = await __test__.fetchSnapshot(now);
  assert.equal(raw.sourceUpdatedAt, '31.12.2026 19:55');
  assert.deepEqual(hours(normalizeCherkasy(raw), '1.1'), ['01T17:00–01T19:00']);

  mock.mock.mockImplementation(async () => reply(list.slice(0, 1)));
  await assert.rejects(__test__.fetchSnapshot(now), { code: 'no_data' });
  mock.mock.mockImplementation(async () => new Response('', { status: 403 }));
  await assert.rejects(__test__.fetchSnapshot(now), { code: 'no_data' });
  mock.mock.mockImplementation(async () => {
    throw new TypeError('fetch failed');
  });
  await assert.rejects(__test__.fetchSnapshot(now), { code: 'timeout' });
});
