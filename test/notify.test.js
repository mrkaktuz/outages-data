import test from 'node:test';
import assert from 'node:assert/strict';

import { buildNotifications, summarizeChange } from '../src/core/notify.js';

const ev = (over) => ({
  name: 'ДТЕК КРЕМ',
  changed: false,
  prevOk: true,
  nowOk: true,
  code: 'ok',
  groups: 12,
  sourceUpdatedAt: '29.06.2026 10:23',
  ...over,
});

test('no messages when nothing changed and all ok', () => {
  assert.deepEqual(buildNotifications([ev(), ev({ name: 'ДТЕК КЕМ' })]), []);
});

test('data change on healthy source -> one silent message', () => {
  const msgs = buildNotifications([ev({ changed: true })]);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].silent, true);
  assert.match(msgs[0].text, /Оновлення/);
  assert.match(msgs[0].text, /29\.06\.2026 10:23/);
});

test('horizon-only re-date (sourceUpdatedChanged=false) does NOT notify', () => {
  // Day rollover: the file changed (re-dated) but the operator published nothing.
  assert.deepEqual(buildNotifications([ev({ changed: true, sourceUpdatedChanged: false })]), []);
});

test('changed with sourceUpdatedChanged=true fires the silent update', () => {
  const msgs = buildNotifications([ev({ changed: true, sourceUpdatedChanged: true })]);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].silent, true);
});

test('ok -> failure is a loud message', () => {
  const msgs = buildNotifications([ev({ changed: true, prevOk: true, nowOk: false, code: 'waf_blocked' })]);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].silent, false);
  assert.match(msgs[0].text, /збій.*waf_blocked/s);
});

test('failure -> recovery is a loud message and not duplicated as an update', () => {
  const msgs = buildNotifications([ev({ changed: true, prevOk: false, nowOk: true })]);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].silent, false);
  assert.match(msgs[0].text, /відновлено/);
});

test('still-broken source stays quiet (no transition)', () => {
  assert.deepEqual(buildNotifications([ev({ changed: true, prevOk: false, nowOk: false, code: 'timeout' })]), []);
});

test('mixed: failure (loud) + update on another source (silent)', () => {
  const msgs = buildNotifications([
    ev({ name: 'ДТЕК КЕМ', changed: true, prevOk: true, nowOk: false, code: 'timeout' }),
    ev({ name: 'ДТЕК КРЕМ', changed: true, nowOk: true }),
  ]);
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].silent, false);
  assert.equal(msgs[1].silent, true);
});

test('first-ever run that fails notifies (prevOk null)', () => {
  const msgs = buildNotifications([ev({ prevOk: null, nowOk: false, code: 'waf_blocked', changed: true })]);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].silent, false);
});

// --- de-duplication of repeated failures (task: no spam while broken) ---

test('consecutive failing runs are not duplicated', () => {
  // First failure (ok -> fail) is loud, then the source stays broken: silent.
  const first = buildNotifications([ev({ changed: true, prevOk: true, nowOk: false, code: 'timeout' })]);
  assert.equal(first.length, 1);
  const second = buildNotifications([ev({ changed: false, prevOk: false, nowOk: false, code: 'timeout' })]);
  assert.deepEqual(second, []);
  const third = buildNotifications([ev({ changed: true, prevOk: false, nowOk: false, code: 'waf_blocked' })]);
  assert.deepEqual(third, []); // even if the failure code changes, no new alert
});

test('recovery fires after a run of failures even if data is unchanged', () => {
  const msgs = buildNotifications([ev({ changed: false, prevOk: false, nowOk: true })]);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].silent, false);
  assert.match(msgs[0].text, /відновлено/);
});

// --- change summary on the update message (task 2) ---

test('update message includes the change summary when present', () => {
  const msgs = buildNotifications([ev({ changed: true, changeSummary: 'змінено 2 черги, +1.5 год відключень' })]);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].silent, true);
  assert.match(msgs[0].text, /змінено 2 черги/);
  assert.match(msgs[0].text, /\+1\.5 год відключень/);
});

const doc = (over) => ({
  groups: ['1.1', '1.2'],
  schedules: {
    '1.1': { intervals: [{ start: '2026-06-29T00:00:00+03:00', end: '2026-06-29T03:00:00+03:00', kind: 'off' }] },
    '1.2': { intervals: [] },
  },
  ...over,
});

test('summarizeChange reports first collection when no previous doc', () => {
  assert.equal(summarizeChange(null, doc()), 'перший збір: 2 черги');
});

test('summarizeChange reports changed queues and net off-hours delta', () => {
  const previous = doc();
  const current = doc({
    schedules: {
      '1.1': { intervals: [{ start: '2026-06-29T00:00:00+03:00', end: '2026-06-29T05:00:00+03:00', kind: 'off' }] },
      '1.2': { intervals: [] },
    },
  });
  // 1.1 grew from 3h to 5h off -> +2 hours, one queue changed.
  assert.equal(summarizeChange(previous, current), 'змінено 1 черга, +2 год відключень');
});

test('summarizeChange reports added and removed queues', () => {
  const previous = doc();
  const current = doc({ groups: ['1.1', '2.1'], schedules: { '1.1': doc().schedules['1.1'], '2.1': { intervals: [] } } });
  const out = summarizeChange(previous, current);
  assert.match(out, /нові: 2\.1/);
  assert.match(out, /прибрано: 1\.2/);
});

test('summarizeChange: schedule appears with no outages -> "опубліковано графік" wording', () => {
  const previous = doc({ groups: [], schedules: {} });
  const current = doc({
    schedules: { '1.1': { intervals: [] }, '1.2': { intervals: [] } },
  });
  assert.equal(
    summarizeChange(previous, current),
    'опубліковано графік (2 черги), відключень наразі не заплановано',
  );
});

test('summarizeChange: schedule appears with outages -> queue count and hours', () => {
  const previous = doc({ groups: [], schedules: {} });
  const current = doc(); // 1.1 has a 3h off interval
  assert.equal(summarizeChange(previous, current), 'опубліковано графік: 2 черги, ~3 год відключень');
});

test('summarizeChange: schedule disappears entirely', () => {
  const previous = doc();
  const current = doc({ groups: [], schedules: {} });
  assert.equal(summarizeChange(previous, current), 'графік знято — відключення не заплановані');
});

test('summarizeChange returns empty string when nothing material changed', () => {
  assert.equal(summarizeChange(doc(), doc()), '');
});

test('recovery says how long the source was down', () => {
  const failedSince = '2027-01-01T10:00:00+02:00';
  const text = (to) =>
    buildNotifications([ev({ prevOk: false, groups: 12, failedSince })], null, Date.parse(to))[0].text;
  assert.match(text('2027-01-01T10:20:00+02:00'), /відновлено \(12 черг, не оновлювалось 20 хв\)/);
  assert.match(text('2027-01-01T13:00:00+02:00'), /не оновлювалось 3 год/);
  assert.match(text('2027-01-04T10:00:00+02:00'), /не оновлювалось 3 дні/);
});

test('YASNO updates are announced only while the DTEK source of that city is down', () => {
  const yasno = ev({ id: 'yasno-kyiv', name: 'YASNO Київ', sameAs: 'dtek-kem', changed: true });
  const dtek = { id: 'dtek-kem', name: 'ДТЕК КЕМ', changed: false };
  assert.deepEqual(buildNotifications([ev(dtek), yasno]), []);
  const down = ev({ ...dtek, prevOk: false, nowOk: false, code: 'timeout' });
  assert.match(buildNotifications([down, yasno])[0].text, /YASNO Київ: оновлено/);
});

test('a lost main proxy is silent, a lost spare one is loud', () => {
  const proxy = (over) => buildNotifications([], { route: 'main', ok: false, reason: 'TIMEOUT', ...over });
  assert.deepEqual(proxy({}), [{ text: '🔌 Основний проксі не відповідає (TIMEOUT)', silent: true }]);
  assert.equal(proxy({ route: 'spare', reason: 'HTTP 407' })[0].silent, false);
  assert.deepEqual(proxy({ ok: true }), [{ text: '🔌 Основний проксі знову працює', silent: true }]);
});
