import test from 'node:test';
import assert from 'node:assert/strict';

import { __test__ } from '../src/sources/dtek/adapter.js';
import { sources } from '../src/sources/registry.js';

const MIDNIGHT = Date.parse('2026-12-30T00:00:00+02:00') / 1000;
const ANSWER = {
  result: true,
  data: { 1: { sub_type: 'Екстренні відключення' }, 2: { sub_type: '' }, 3: { sub_type: 'Екстренні відключення' } },
  fact: { update: '30.12.2026 07:39', data: { [MIDNIGHT]: { 'GPV1.1': { 1: 'no' } } } },
  showTableFact: false,
  updateTimestamp: '10:00 30.12.2026',
};
const HTML =
  '<html><script>DisconSchedule.streets = {};DisconSchedule.showTableFact = false\nDisconSchedule.showCurOutage = true</script>' +
  'x'.repeat(3000) + '</html>';

/** A page that opened without a schedule; in-page functions run here against stubs. */
function setup(t, { html = HTML, token = 'csrf', respond = () => Response.json(ANSWER) } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-30T10:00:00Z') });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, token: init.headers['x-csrf-token'], body: Object.fromEntries(init.body) });
    return respond();
  });
  globalThis.window = {};
  globalThis.document = { body: { innerText: '' }, querySelector: () => (token ? { content: token } : null) };
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const main = {};
  const page = {
    goto: async () => {},
    reload: async () => {},
    waitForTimeout: async (ms) => t.mock.timers.tick(ms),
    locator: () => ({ first: () => ({ click: async () => {} }) }),
    content: async () => html,
    mainFrame: () => main,
    frames: () => [main],
    $$eval: async () => [],
    evaluate: async (fn, arg) => fn(arg),
  };
  const read = (trap) => __test__.fetchSnapshot(page, 'https://example/ua/shutdowns', { address: { city: 'м. Місто', street: 'вул. Вулиця' }, trap });
  return { read, requests };
}
const newTrap = (due = true) => ({ due, seen: false, found: null });

test('a page without a schedule: one address search, and the read still fails', async (t) => {
  const { read, requests } = setup(t);
  const trap = newTrap();
  await assert.rejects(read(trap), { code: 'timeout' });
  assert.equal(requests.length, 1);
  assert.deepEqual([requests[0].url, requests[0].token], ['/ua/ajax', 'csrf']);
  assert.deepEqual(requests[0].body, {
    method: 'getHomeNum',
    'data[0][name]': 'city', 'data[0][value]': 'м. Місто',
    'data[1][name]': 'street', 'data[1][value]': 'вул. Вулиця',
    'data[2][name]': 'updateFact', 'data[2][value]': '01.01.2026 00:00',
  });
  await assert.rejects(read(trap)); // the pipeline tries again in the same run
  assert.equal(requests.length, 1);
  assert.equal(trap.seen, true);
  assert.deepEqual(trap.found.page, { notice: '', has: ['streets'], flags: { showTableFact: false, showCurOutage: true } });
  assert.deepEqual(trap.found.lookup, {
    reason: null,
    dates: ['2026-12-30'],
    updatedAt: '30.12.2026 07:39',
    flags: { showTableFact: false },
    outages: ['Екстренні відключення'],
    fact: ANSWER.fact,
  });
});

test('a page whose schedule is there but empty springs the trap too', async (t) => {
  const { read, requests } = setup(t, { html: HTML.replace('DisconSchedule.streets', 'DisconSchedule.preset = {"data":[]};DisconSchedule.fact = {"data":[]};DisconSchedule.streets') });
  const trap = newTrap();
  await read(trap);
  assert.equal(requests.length, 1);
  assert.deepEqual(trap.found.page.has, ['preset', 'fact', 'streets']);
});

test('no search when it is not due, on a foreign page, on a stub, or when the schedule is there', async (t) => {
  for (const [name, options, due, seen] of [
    ['not due', {}, false, true],
    ['no form', { token: null }, true, false],
    ['stub', { html: '<html><script src="/_Incapsula_Resource?x"></script></html>' }, true, false],
    ['schedule', { html: HTML.replace('DisconSchedule.streets', 'DisconSchedule.preset = {"data":{"GPV1.1":{}}};DisconSchedule.streets') }, true, false],
  ]) {
    await t.test(name, async (st) => {
      const { read, requests } = setup(st, options);
      const trap = newTrap(due);
      await read(trap).catch(() => {});
      assert.deepEqual([requests.length, trap.seen, trap.found], [0, seen, null]);
    });
  }
});

test('a refused search leaves only a reason: a block page would show our address', async (t) => {
  for (const [respond, reason] of [
    [() => new Response('<html>Your IP: 192.0.2.1</html>', { status: 403 }), 'HTTP 403'],
    [() => new Response('<html>Your IP: 192.0.2.1</html>'), 'not JSON'],
    [() => { throw new Error('192.0.2.1'); }, 'request failed'],
    [() => Response.json({ result: false, text: '' }), 'refused'],
  ]) {
    await t.test(reason, async (st) => {
      const { read } = setup(st, { respond });
      const trap = newTrap();
      await assert.rejects(read(trap));
      assert.equal(trap.found.lookup.reason, reason);
      assert.deepEqual(trap.found.lookup.dates, []);
      assert.ok(!JSON.stringify(trap.found).includes('192.0.2.1'));
    });
  }
});

test('every DTEK site has an address to search for', () => {
  for (const source of sources.filter((s) => s.id.startsWith('dtek-'))) assert.ok(source.address?.street, source.id);
});
