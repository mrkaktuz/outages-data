import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeIvanoFrankivsk, __test__ } from '../src/sources/ivano-frankivsk/ivano-frankivsk.js';
import { QUEUES } from '../src/core/ranges.js';

const now = new Date('2026-12-22T15:00:00+02:00');
const hours = (doc, queue) => doc.schedules[queue].intervals.map((i) => `${i.start.slice(8, 16)}–${i.end.slice(8, 16)}`);
const range = (from, to, status = 1) => ({ shutdownHours: `${from}-${to}`, from, to, status });
const entry = (queue, eventDate, list, approved = '22.12.2026 14:09') => ({
  eventDate, queues: { [queue]: list }, createdAt: '21.12.2026 21:07', scheduleApprovedSince: approved,
});

function serve(t, answer) {
  const asked = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const queue = new URL(url).searchParams.get('queue');
    asked.push(queue);
    return new Response(JSON.stringify(answer(queue)));
  });
  return asked;
}

test('joins the twelve answers; an empty list on a listed day means no outages', async (t) => {
  const asked = serve(t, (q) => [
    entry(q, '22.12.2026', q === '1.1' ? [range('08:00', '10:00'), range('22:00', '00:00')] : []),
    entry(q, '23.12.2026', q === '1.1' ? [range('00:00', '01:30')] : []),
  ]);
  const raw = await __test__.fetchSnapshot(now);
  assert.deepEqual(asked, QUEUES);
  assert.equal(raw.sourceUpdatedAt, '22.12.2026 14:09');
  const doc = normalizeIvanoFrankivsk(raw);
  assert.equal(doc.groups.length, 12);
  assert.deepEqual(hours(doc, '1.1'), ['22T08:00–22T10:00', '22T22:00–23T01:30']);
  assert.deepEqual(hours(doc, '6.2'), []);
});

test('nothing published: one request and no groups', async (t) => {
  const asked = serve(t, () => []);
  const raw = await __test__.fetchSnapshot(now);
  assert.deepEqual(asked, ['1.1']);
  assert.equal(raw.sourceUpdatedAt, null);
  assert.deepEqual(normalizeIvanoFrankivsk(raw), { groups: [], schedules: {} });
});

test('answers from different editions are not mixed', async (t) => {
  serve(t, (q) => [entry(q, '22.12.2026', [], q === '4.1' ? '22.12.2026 14:40' : undefined)]);
  await assert.rejects(__test__.fetchSnapshot(now), { code: 'no_data' });
});

test('whatever does not read completely is an error', () => {
  const doc = (item) => () =>
    normalizeIvanoFrankivsk({ fact: { days: ['2026-12-22'], queues: Object.fromEntries(QUEUES.map((q) => [q, [item(q)]])) } });
  assert.doesNotThrow(doc((q) => entry(q, '22.12.2026', [range('08:00', '10:00')])));
  assert.throws(doc((q) => entry(q, '22.12.2026', [range('08:00', '10:00', 2)])), { code: 'parse_error' });
  assert.throws(doc((q) => entry(q, '22.12.2026', [range('10:00', '08:00')])), { code: 'parse_error' });
  assert.throws(doc((q) => entry(q, '22.12', [])), { code: 'parse_error' });
  assert.throws(doc(() => entry('1.1', '22.12.2026', [])), { code: 'parse_error' }); // others lack their own hours
});
