import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadState, lookupDue, pickRoute, saveState, trackHidden } from '../src/core/rotation.js';
import { runPipeline } from '../src/core/pipeline.js';
import { CollectError } from '../src/core/errors.js';

const MIN = 60000;
const tempDir = async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rotation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

test('the turn moves only after a finished run; the clock takes over without a usable file', async (t) => {
  const file = path.join(await tempDir(t), 'cache', 'rotation.json');
  const now = Date.parse('2027-01-01T20:00:00Z');
  const clock = Math.floor(now / (5 * MIN));
  assert.equal((await loadState(file, now)).turn, clock);
  assert.equal((await loadState(null, now)).turn, clock);

  await saveState(file, { turn: 7, readByMain: ['a'], misses: { a: 2 }, hidden: { a: 1 } }, now);
  // However many runs are cancelled in between, the next one is number 8.
  for (const later of [5, 10, 25]) {
    assert.deepEqual(await loadState(file, now + later * MIN), { turn: 8, readByMain: ['a'], misses: { a: 2 }, hidden: { a: 1 } });
  }
  const stale = await loadState(file, now + 31 * MIN);
  assert.deepEqual([stale.turn, stale.readByMain, stale.misses, stale.hidden], [clock + 6, [], { a: 2 }, { a: 1 }]);
  await writeFile(file, 'broken');
  assert.equal((await loadState(file, now)).turn, clock);

  const exits = [{ name: 'main' }, { name: 'spare' }, { name: 'spare' }];
  assert.deepEqual([0, 1, 2, 3].map((turn) => pickRoute({ turn }, exits)), ['direct', 'main', 'spare', 'direct']);
  assert.equal(pickRoute({ turn: 5 }, []), 'direct');
});

/** Runs the real pipeline again and again against a fake site and two fake proxies. */
async function setup(t) {
  const dir = await tempDir(t);
  const out = path.join(dir, 'data');
  const statePath = path.join(dir, 'rotation.json');
  await saveState(statePath, { turn: -1, misses: {} }); // the next run is turn 0, direct
  const servers = {};
  for (const name of ['main', 'spare']) {
    servers[name] = { up: true };
    const server = http.createServer();
    server.on('connect', (_req, socket) => {
      socket.on('error', () => {});
      if (servers[name].up) socket.write('HTTP/1.1 200 OK\r\n\r\n');
      else socket.destroy();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    servers[name].url = `http://u:p@127.0.0.1:${server.address().port}`;
  }
  const site = { direct: false, main: true, spare: true, hours: 1 };
  const used = [];
  const page = (route) => ({ route, close: async () => {} });
  const openSession = async () => ({
    context: { newPage: async () => page('direct') },
    openProxied: async (exit) => ({ newPage: async () => page(exit.name) }),
    saveState: async () => {},
    close: async () => {},
  });
  const adapter = {
    id: 'x', displayName: 'X', region: 'X', url: 'https://x.example/', rotate: true,
    fetch: async ({ route }, { trap }) => {
      used.push(route);
      if (site.hidden && route !== 'direct') {
        trap.seen = true;
        if (trap.due) trap.found = { foundAt: 'now', page: {}, lookup: { reason: null, dates: ['2026-12-30'], updatedAt: '30.12.2026 07:39', fact: {} } };
        throw new CollectError('timeout', 'no schedule');
      }
      if (!site[route]) throw Object.assign(new CollectError('waf_blocked', 'no'), { retryable: false });
      return { sourceUpdatedAt: String(site.hours) };
    },
    parse: () => ({
      groups: ['1.1'],
      schedules: { 1.1: { intervals: [{ start: '2027-01-01T00:00:00Z', end: `2027-01-01T0${site.hours}:00:00Z`, kind: 'off' }] } },
    }),
  };
  const sent = [];
  process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_CHAT_ID = 'test';
  t.after(() => ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID'].forEach((k) => delete process.env[k]));
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    sent.push(JSON.parse(body).text);
    return new Response('{}');
  });
  const run = async (count) => {
    used.length = sent.length = 0;
    const seen = [];
    for (let i = 0; i < count; i += 1) {
      process.env.DTEK_PROXY = servers.main.url;
      process.env.DTEK_PROXY_SPARE = servers.spare.url;
      const { docs } = await runPipeline({ sources: [adapter], outDir: out, statePath, openSession });
      seen.push(docs[0].status.ok);
    }
    return { used: [...used], ok: seen, sent: [...sent] };
  };
  const file = () => readFile(path.join(out, 'x.json'), 'utf8');
  return { run, site, servers, file, out };
}

test('pipeline: direct, main, and the spare only when main has not read the source', async (t) => {
  const { run, site, servers, file } = await setup(t);
  await run(2); // the very first read
  const published = await file();

  // spare skipped, direct refused, main reads again: no change, no message, no failure.
  assert.deepEqual(await run(3), { used: ['direct', 'main'], ok: [true, true, true], sent: [] });
  assert.equal(await file(), published);

  // The main proxy goes down: the spare one covers, and this is said once.
  servers.main.up = false;
  const covered = await run(9); // spare skipped, d, m✗, spare, d, m✗, spare, d, m✗
  assert.deepEqual(covered.used, ['direct', 'spare', 'direct', 'spare', 'direct']);
  assert.ok(covered.ok.every(Boolean));
  assert.deepEqual(covered.sent, ['🔌 Основний проксі не відповідає (ECONNRESET)']);

  // The spare one fails too, after direct and main: a whole circle. Announced once, data kept.
  site.spare = false;
  const broken = await run(6);
  assert.ok(broken.ok.every((ok) => !ok));
  assert.equal(broken.sent.length, 1);
  assert.match(broken.sent[0], /X: збій/);
  assert.deepEqual(JSON.parse(await file()).groups, ['1.1']);

  // Everything is back: one recovery, one note about the proxy.
  servers.main.up = true;
  site.spare = true;
  const back = await run(3);
  assert.equal(back.ok.at(-1), true);
  assert.equal(back.sent.filter((m) => /X: відновлено/.test(m)).length, 1);
  assert.equal(back.sent.filter((m) => /Основний проксі знову працює/.test(m)).length, 1);
});

test('pipeline: a hidden schedule is saved apart, announced once, and never published', async (t) => {
  const { run, site, file, out } = await setup(t);
  await run(2);
  const published = await file();

  site.hidden = true;
  const first = await run(3); // spare skipped, direct refused, main: no schedule on the page
  const about = first.sent.filter((m) => m.includes('на сторінці немає графіка'));
  assert.equal(about.length, 1);
  assert.match(about[0], /віддає: на 30\.12, оновлено 30\.12\.2026 07:39/);
  const saved = JSON.parse(await readFile(path.join(out, 'hidden', 'x.json'), 'utf8'));
  assert.deepEqual([saved.source.id, saved.lookup.dates], ['x', ['2026-12-30']]);
  assert.equal(await file(), published);

  // Still hidden: the source is reported as failed as usual, nothing more about the page.
  const later = await run(6);
  assert.ok(later.sent.every((m) => !m.includes('на сторінці немає графіка')));
  assert.deepEqual(JSON.parse(await file()).schedules, JSON.parse(published).schedules);
  assert.ok(!(await readFile(path.join(out, 'index.json'), 'utf8')).includes('hidden'));

  // The schedule is back on the page and then disappears again: news once more.
  site.hidden = false;
  await run(3);
  site.hidden = true;
  const again = await run(3);
  assert.equal(again.sent.filter((m) => m.includes('на сторінці немає графіка')).length, 1);
});

test('the address search is asked at most once an hour, news is a change of its answer', () => {
  const state = { hidden: {} };
  const now = Date.parse('2026-12-30T10:00:00Z');
  const found = (dates) => ({ seen: true, found: { lookup: { dates } } });
  assert.equal(lookupDue(state, 'x', now), true);
  assert.equal(trackHidden(state, 'x', found([]), false, now), true);
  assert.equal(lookupDue(state, 'x', now + 59 * MIN), false);
  assert.equal(lookupDue(state, 'x', now + 60 * MIN), true);
  assert.equal(trackHidden(state, 'x', found(['2026-12-30']), false, now), true);
  assert.equal(trackHidden(state, 'x', found(['2026-12-31']), false, now), false);
  assert.equal(trackHidden(state, 'x', { seen: true, found: { lookup: { dates: [], reason: 'HTTP 403' } } }, false, now), false);
  assert.equal(state.hidden.x.given, true);
  // A failed read says nothing about the page; neither does an empty page that reads as ok.
  trackHidden(state, 'x', { seen: false }, false, now);
  trackHidden(state, 'x', { seen: true }, true, now);
  assert.ok(state.hidden.x);
  trackHidden(state, 'x', { seen: false }, true, now);
  assert.deepEqual(state.hidden, {});
});
