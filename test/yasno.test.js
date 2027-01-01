import test from 'node:test';
import assert from 'node:assert/strict';

import { coversToday, latestUpdate, normalizeYasno } from '../src/sources/yasno/parse.js';
import dnipro from '../src/sources/yasno/dnipro.js';
import kyiv from '../src/sources/yasno/kyiv.js';
import { getSource } from '../src/sources/registry.js';

const NOW = new Date('2027-01-01T15:45:00Z');
const day = (date, status, slots = []) => ({
  date: `${date}T00:00:00+02:00`,
  status,
  slots: slots.map(([start, end, type]) => ({ start, end, type })),
});
// Shape and values as served live on 2027-01-01 (Kyiv, queue 1.1).
const QUEUE = {
  today: day('2027-01-01', 'ScheduleApplies', [
    [0, 210, 'NotPlanned'], [210, 510, 'Definite'], [510, 810, 'NotPlanned'],
    [810, 1200, 'Definite'], [1200, 1440, 'NotPlanned'],
  ]),
  tomorrow: day('2027-01-02', 'WaitingForSchedule'),
  updatedOn: '2026-12-31T18:15:01+00:00',
};
const brief = (s) => s.intervals.map((i) => `${i.start.slice(5, 16)} ${i.end.slice(5, 16)} ${i.kind}/${i.type}`);
const one = (queue, now = NOW) =>
  brief(normalizeYasno([{ queues: { '1.1': queue }, label: (q) => q, name: (q) => q }], now).schedules['1.1']);

test('definite slots become outages; a day still waiting for its schedule adds nothing', () => {
  assert.deepEqual(one(QUEUE), [
    '01-01T03:30 01-01T08:30 off/planned',
    '01-01T13:30 01-01T20:00 off/planned',
  ]);
});

test('possible slots, and outages that run across midnight are merged', () => {
  const q = {
    today: day('2027-01-01', 'ScheduleApplies', [[0, 60, 'Possible'], [1320, 1440, 'Definite']]),
    tomorrow: day('2027-01-02', 'ScheduleApplies', [[0, 120, 'Definite']]),
  };
  assert.deepEqual(one(q), ['01-01T00:00 01-01T01:00 possible/possible', '01-01T22:00 01-02T02:00 off/planned']);
});

test('an emergency day never looks like power is on', () => {
  assert.deepEqual(one({ today: day('2027-01-01', 'EmergencyShutdowns'), tomorrow: null }), [
    '01-01T00:00 01-02T00:00 possible/emergency',
  ]);
  const q = { today: day('2027-01-01', 'EmergencyShutdowns', [[60, 120, 'Definite'], [120, 1440, 'NotPlanned']]) };
  assert.deepEqual(one(q), [
    '01-01T00:00 01-01T01:00 possible/emergency',
    '01-01T01:00 01-01T02:00 off/planned',
    '01-01T02:00 01-02T00:00 possible/emergency',
  ]);
});

test('yesterday is dropped and a response without today is recognised as stale', () => {
  const stale = { today: day('2026-12-31', 'ScheduleApplies', [[0, 60, 'Definite']]), tomorrow: null };
  assert.deepEqual(one(stale), []);
  assert.equal(coversToday({ '1.1': stale }, NOW), false);
  assert.equal(coversToday({ '1.1': QUEUE }, NOW), true);
  // Just after midnight, while the API still calls the new day "tomorrow".
  assert.equal(coversToday({ '1.1': QUEUE }, new Date('2027-01-01T22:05:00Z')), true);
});

test('update label is the latest stamp in Kyiv time', () => {
  assert.equal(latestUpdate([{ a: QUEUE }, { b: { updatedOn: '2026-12-31T23:30:00+00:00' } }]), '01.01.2027 01:30');
  assert.equal(latestUpdate([{ a: {} }]), null);
});

test('Dnipro: ЦЕК queues keep the labels the DTEK site used', () => {
  const raw = { fact: { dnem: { '10.1': QUEUE, '2.1': QUEUE }, cek: { '1.2': QUEUE } } };
  const { groups, schedules } = dnipro.parse(raw, NOW);
  assert.deepEqual(groups, ['2.1', '10.1', '1001.2']);
  assert.equal(schedules['1001.2'].name, 'ЦЕК 1.2');
  assert.equal(schedules['10.1'].name, 'Черга 10.1');
});

test('fetch: source ids are unchanged, failures get a status instead of bad data', async (t) => {
  assert.equal(getSource('dtek-kem'), kyiv);
  assert.equal(getSource('dtek-dnem'), dnipro);
  const reply = (body, init) => t.mock.method(globalThis, 'fetch', async () => new Response(body, init));
  reply('{}');
  await assert.rejects(kyiv.fetch(), { code: 'no_data' });
  reply('oops', { status: 503 });
  await assert.rejects(kyiv.fetch(), { code: 'no_data' });
  reply('<html>');
  await assert.rejects(kyiv.fetch(), { code: 'parse_error' });
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('fetch failed'); });
  await assert.rejects(kyiv.fetch(), { code: 'timeout' });
});
