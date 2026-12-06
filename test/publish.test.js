import test from 'node:test';
import assert from 'node:assert/strict';

import { reconcileDocument, reconcileIndex, buildBadge, buildOverallBadge, renderBadgeSvg } from '../src/core/publish.js';

const baseDoc = () => ({
  schemaVersion: '1.0',
  source: { id: 'x' },
  updatedAt: '2026-06-29T10:00:00+03:00',
  status: { ok: true, code: 'ok', contentHash: 'sha256:aaa' },
  groups: ['1.1'],
  schedules: { '1.1': { intervals: [] } },
  raw: { preset: {}, fact: {} },
});

test('reconcileDocument keeps previous when only the timestamp differs', () => {
  const previous = baseDoc();
  const candidate = { ...baseDoc(), updatedAt: '2026-06-29T10:05:00+03:00' };
  assert.equal(reconcileDocument(candidate, previous), previous);
});

test('reconcileDocument keeps previous when only the upstream stamp/raw ticks (ztoe)', () => {
  // Same schedule, but the operator bumped its "оновлено" label and raw snapshot.
  const previous = baseDoc();
  previous.status.sourceUpdatedAt = '30.06.2026 14:00';
  previous.status.contentHash = 'sha256:aaa';
  previous.raw = { preset: {}, fact: { update: '30.06.2026 14:00', today: 1 } };
  const candidate = baseDoc();
  candidate.updatedAt = '2026-06-30T14:30:00+03:00';
  candidate.status.sourceUpdatedAt = '30.06.2026 14:30';
  candidate.status.contentHash = 'sha256:bbb'; // would differ if raw is hashed
  candidate.raw = { preset: {}, fact: { update: '30.06.2026 14:30', today: 1 } };
  assert.equal(reconcileDocument(candidate, previous), previous);
});

test('reconcileDocument takes candidate when content changes', () => {
  const previous = baseDoc();
  const candidate = baseDoc();
  candidate.updatedAt = '2026-06-29T10:05:00+03:00';
  candidate.schedules['1.1'].intervals.push({ start: 'a', end: 'b', kind: 'off' });
  assert.equal(reconcileDocument(candidate, previous), candidate);
});

test('reconcileDocument keeps previous updatedAt on a horizon-only re-date', () => {
  // Same operator label, but schedule re-dated for the new day: publish fresh
  // content yet keep the previous "last real change" timestamp.
  const previous = baseDoc();
  previous.status.sourceUpdatedAt = '01.07.2026 20:02';
  const candidate = baseDoc();
  candidate.updatedAt = '2026-07-03T00:00:05+03:00';
  candidate.status.sourceUpdatedAt = '01.07.2026 20:02'; // operator unchanged
  candidate.schedules['1.1'].intervals.push({ start: 'x', end: 'y', kind: 'off' }); // re-dated
  const out = reconcileDocument(candidate, previous);
  assert.notEqual(out, previous); // fresh content is published
  assert.equal(out.updatedAt, previous.updatedAt); // but timestamp preserved
  assert.deepEqual(out.schedules, candidate.schedules);
});

test('reconcileDocument takes candidate when status changes (ok -> failure)', () => {
  const previous = baseDoc();
  const candidate = { ...baseDoc(), updatedAt: '2026-06-29T10:05:00+03:00', status: { ok: false, code: 'waf_blocked' } };
  assert.equal(reconcileDocument(candidate, previous), candidate);
});

test('reconcileDocument takes candidate when there is no previous', () => {
  const candidate = baseDoc();
  assert.equal(reconcileDocument(candidate, null), candidate);
});

test('buildBadge is green with group count when ok, red/code when failed', () => {
  const ok = buildBadge({ source: { id: 'dtek-krem' }, status: { ok: true, code: 'ok' }, groups: ['1.1', '1.2'] });
  assert.equal(ok.schemaVersion, 1);
  assert.equal(ok.color, 'brightgreen');
  assert.match(ok.message, /^ok · 2 груп$/);

  const bad = buildBadge({ source: { id: 'dtek-krem' }, status: { ok: false, code: 'waf_blocked' }, groups: [] });
  assert.equal(bad.color, 'orange');
  assert.equal(bad.message, 'waf_blocked');
});

test('buildOverallBadge reflects ok ratio and run time', () => {
  const green = buildOverallBadge({ stamp: '2026-06-29 14:10', okCount: 2, total: 2 });
  assert.equal(green.color, 'brightgreen');
  assert.match(green.message, /^2026-06-29 14:10 · 2\/2 ok$/);

  const partial = buildOverallBadge({ stamp: '2026-06-29 14:10', okCount: 1, total: 2 });
  assert.equal(partial.color, 'orange');

  const down = buildOverallBadge({ stamp: '2026-06-29 14:10', okCount: 0, total: 2 });
  assert.equal(down.color, 'red');
});

test('renderBadgeSvg emits standalone flat SVG with label, message and colour', () => {
  const svg = renderBadgeSvg({ label: 'dtek-krem', message: 'ok · 12 груп', color: 'brightgreen' });
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="\d+" height="20"/);
  assert.match(svg, /aria-label="dtek-krem: ok · 12 груп"/);
  assert.match(svg, /fill="#4c1"/);
  assert.ok(svg.includes('>dtek-krem</text>'));
  assert.ok(svg.includes('>ok · 12 груп</text>'));
  // unknown colour falls back to lightgrey; markup is XML-escaped
  const grey = renderBadgeSvg({ label: 'a<b', message: '&', color: 'nope' });
  assert.match(grey, /fill="#9f9f9f"/);
  assert.ok(grey.includes('a&lt;b'));
  assert.ok(!grey.includes('<b'));
});

test('reconcileIndex ignores generatedAt', () => {
  const previous = { schemaVersion: '1.0', generatedAt: 't1', sources: [{ id: 'x', status: 'ok' }] };
  const same = { ...previous, generatedAt: 't2' };
  assert.equal(reconcileIndex(same, previous), previous);
  const changed = { ...previous, generatedAt: 't2', sources: [{ id: 'x', status: 'waf_blocked' }] };
  assert.equal(reconcileIndex(changed, previous), changed);
});

import {
  applyNotice,
  pickNotice,
  buildSuccessDocument,
  buildFailureDocument,
} from '../src/core/publish.js';
import { buildNotifications } from '../src/core/notify.js';

const BANNER = 'За наказом НЕК Укренерго 06.12 діють стабілізаційні відключення електроенергії.';
const at = (min) => `2026-12-06T21:${String(min).padStart(2, '0')}:00+02:00`;
const notice = (text, min) => ({ text, fetchedAt: at(min) });
const MIN = 60 * 1000;

test('pickNotice keeps an unchanged banner until it is refreshMs old', () => {
  const prev = notice(BANNER, 0);
  assert.equal(pickNotice(notice(BANNER, 5), prev, { refreshMs: 15 * MIN }), prev);
  assert.deepEqual(pickNotice(notice(BANNER, 15), prev, { refreshMs: 15 * MIN }), notice(BANNER, 15));
  // New text (or banner gone) is published at once, with its own stamp.
  assert.deepEqual(pickNotice(notice('інше', 1), prev), notice('інше', 1));
  assert.deepEqual(pickNotice(notice('', 1), prev), notice('', 1));
  // A previous stamp from the "future" (clock skew) is replaced.
  assert.deepEqual(pickNotice(notice(BANNER, 0), notice(BANNER, 9)), notice(BANNER, 0));
  assert.equal(pickNotice(null, prev), null);
  assert.deepEqual(pickNotice(notice(BANNER, 1), null), notice(BANNER, 1));
});

const adapter = { id: 'dtek-krem', displayName: 'ДТЕК КРЕМ', region: 'Київщина', url: 'https://x' };
const parsed = { groups: ['1.1'], schedules: { '1.1': { intervals: [] } } };
const rawWith = (n) => ({ preset: { data: {} }, fact: null, sourceUpdatedAt: '06.12.2026 20:00', notice: n });

test('success document carries notice (null for non-DTEK) outside contentHash', () => {
  const a = buildSuccessDocument(adapter, parsed, rawWith(notice(BANNER, 0)));
  const b = buildSuccessDocument(adapter, parsed, rawWith(notice('інше', 7)));
  assert.deepEqual(a.notice, notice(BANNER, 0));
  assert.equal(a.status.contentHash, b.status.contentHash);
  assert.equal(buildSuccessDocument(adapter, parsed, { preset: {}, fact: {} }).notice, null);
});

test('failure document keeps the previous notice with its old fetchedAt', () => {
  const prev = buildSuccessDocument(adapter, parsed, rawWith(notice(BANNER, 0)));
  assert.deepEqual(buildFailureDocument(adapter, prev, 'timeout', 'x').notice, notice(BANNER, 0));
  assert.equal(buildFailureDocument(adapter, null, 'timeout', 'x').notice, null);
});

test('only the notice changed → file rewritten, but not a change: no updatedAt bump, no notification', () => {
  const previous = buildSuccessDocument(adapter, parsed, rawWith(notice(BANNER, 0)), new Date(at(0)));
  const candidate = buildSuccessDocument(adapter, parsed, rawWith(notice('Нове', 20)), new Date(at(20)));

  const reconciled = reconcileDocument(candidate, previous);
  const changed = reconciled !== previous;
  const doc = applyNotice(reconciled, candidate.notice, previous);
  assert.equal(changed, false);
  assert.deepEqual(doc.notice, notice('Нове', 20));
  assert.equal(doc.updatedAt, previous.updatedAt);
  assert.equal(doc.status.contentHash, previous.status.contentHash);
  assert.notEqual(doc, previous); // written to disk

  const events = [{ name: 'ДТЕК КРЕМ', changed, sourceUpdatedChanged: false, prevOk: true, nowOk: true, code: 'ok', groups: 1 }];
  assert.deepEqual(buildNotifications(events), []);
});

test('unchanged banner within refresh window → document untouched (no commit)', () => {
  const previous = buildSuccessDocument(adapter, parsed, rawWith(notice(BANNER, 0)), new Date(at(0)));
  const candidate = buildSuccessDocument(adapter, parsed, rawWith(notice(BANNER, 5)), new Date(at(5)));
  assert.equal(applyNotice(reconcileDocument(candidate, previous), candidate.notice, previous), previous);
});

test('a document published before notice existed gains notice: null', () => {
  const legacy = baseDoc();
  const out = applyNotice(legacy, null, legacy);
  assert.notEqual(out, legacy);
  assert.equal(out.notice, null);
  const again = applyNotice(out, null, out);
  assert.equal(again, out);
});
