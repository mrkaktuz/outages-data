import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';

import { checkExit, startForwarder, takeProxies } from '../src/core/proxy.js';
import { CollectError, fetchViaProxies } from '../src/core/browser.js';
import { isRecentlyRead } from '../src/core/pipeline.js';
import { redact } from '../src/core/secrets.js';
import { buildFailureDocument } from '../src/core/publish.js';
import { log } from '../src/core/logger.js';
import { sources } from '../src/sources/registry.js';

const HOST = 'www.dtek-krem.com.ua';
const basic = (text) => 'Basic ' + Buffer.from(text).toString('base64');

/** Everything written to stdout/stderr by the code under test. */
function capture(t) {
  const written = [];
  for (const stream of [process.stderr, process.stdout]) {
    const original = stream.write.bind(stream);
    t.mock.method(stream, 'write', (chunk, ...rest) => {
      written.push(String(chunk));
      return stream === process.stdout ? original(chunk, ...rest) : true;
    });
  }
  return () => written.join('');
}

/** Like the spare proxy: hangs up without valid credentials instead of a 407. */
async function fakeUpstream(auth) {
  const seen = [];
  const server = http.createServer();
  server.on('connect', (req, socket) => {
    seen.push(req.url);
    if (req.headers['proxy-authorization'] !== auth) return socket.destroy();
    socket.write('HTTP/1.1 200 OK\r\n\r\n');
    socket.on('data', (d) => socket.write('echo:' + d));
    socket.on('error', () => {});
    return undefined;
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, seen, close: () => server.close() };
}

function connect(server, target, payload) {
  return new Promise((resolve) => {
    let data = '';
    const socket = net.connect(Number(new URL(server).port), '127.0.0.1', () =>
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    socket.on('data', (d) => {
      data += d;
      if (payload && data.endsWith('\r\n\r\n')) socket.write(payload);
      if (payload && data.includes('echo:')) socket.destroy();
    });
    socket.on('error', () => {});
    socket.on('close', () => resolve(data));
  });
}

test('takeProxies: home first, then distinct random spare ports; secrets leave env', () => {
  const env = {
    DTEK_PROXY: 'http://u%40x:p%3A1@home.example:3128',
    DTEK_PROXY_SPARE: 'http://spareuser:sparepass@spare.example',
    DTEK_PROXY_SPARE_PORTS: '10000-10099',
    OTHER: '1',
  };
  const exits = takeProxies(env);
  assert.deepEqual(env, { OTHER: '1' });
  assert.deepEqual(exits[0], { name: 'home', host: 'home.example', port: 3128, auth: basic('u@x:p:1') });
  const spare = exits.slice(1);
  assert.equal(new Set(spare.map((e) => e.port)).size, 3);
  for (const e of spare) assert.ok(e.name === 'spare' && e.port >= 10000 && e.port <= 10099);
  assert.deepEqual(takeProxies({}), []);
  assert.equal(takeProxies({ DTEK_PROXY_SPARE: 'http://u:p@h.example', DTEK_PROXY_SPARE_PORTS: '10000-10001' }).length, 2);
});

test('malformed secrets are ignored and never echoed', (t) => {
  const output = capture(t);
  for (const bad of ['badhost.example:3128', 'socks5://u:badsecret@h:1', 'http://%zz:badsecret@h:1']) {
    assert.deepEqual(takeProxies({ DTEK_PROXY: bad }), []);
  }
  for (const ports of ['99999-100000', '20-10', 'badports']) {
    assert.deepEqual(takeProxies({ DTEK_PROXY_SPARE: 'http://u:p@h.example', DTEK_PROXY_SPARE_PORTS: ports }), []);
  }
  assert.match(output(), /DTEK_PROXY is set but is not a valid/);
  for (const leak of ['badhost', 'badsecret', 'badports']) assert.ok(!output().includes(leak), leak);
});

test('every part of a proxy is cut out of logs and published messages', (t) => {
  takeProxies({ DTEK_PROXY: 'http://hiddenuser:hidden%40pass@hidden.example:4567' });
  const text = 'hiddenuser hidden@pass hidden%40pass hidden.example ' + basic('hiddenuser:hidden@pass');
  const output = capture(t);
  log.info(text, { text });
  const adapter = { id: 'x', displayName: 'x', region: 'x', url: 'x' };
  for (const out of [output(), buildFailureDocument(adapter, null, 'timeout', text).status.message, redact(text)]) {
    assert.match(out, /\*\*\*/);
    assert.ok(!/hidden|aGlkZGVu/.test(out), out);
  }
});

test('GitHub is told to mask each part, with % escaped', (t) => {
  const before = process.env.GITHUB_ACTIONS;
  process.env.GITHUB_ACTIONS = 'true';
  const output = capture(t);
  takeProxies({ DTEK_PROXY: 'http://maskuser:mask%40pass@mask.example:4567' });
  if (before === undefined) delete process.env.GITHUB_ACTIONS;
  else process.env.GITHUB_ACTIONS = before;
  const masked = output().match(/::add-mask::.*/g);
  for (const part of ['maskuser', 'mask@pass', 'mask%2540pass', 'mask.example']) {
    assert.ok(masked.includes('::add-mask::' + part), part);
  }
});

test('forwarder adds credentials, tunnels the allowed host only, never logs the address', async (t) => {
  const output = capture(t);
  const auth = basic('user:topsecret');
  const up = await fakeUpstream(auth);
  const exit = { name: 'home', host: '127.0.0.1', port: up.port, auth };
  const allow = (h) => h === HOST;

  const good = await startForwarder(exit, allow);
  assert.match(await connect(good.server, `${HOST}:443`, 'hi'), /200 Connection Established[\s\S]*echo:hi/);
  assert.match(await connect(good.server, 'www.google-analytics.com:443'), /^HTTP\/1\.1 403/);
  assert.match(await connect(good.server, `${HOST}:22`), /^HTTP\/1\.1 403/);
  assert.deepEqual(up.seen, [`${HOST}:443`]);
  await good.close();

  assert.equal(await checkExit(exit, HOST), null);
  assert.equal(await checkExit({ ...exit, auth: basic('nope') }, HOST), 'ECONNRESET');
  up.close();
  assert.equal(await checkExit(exit, HOST), 'ECONNREFUSED'); // home without power

  const dead = await startForwarder(exit, allow);
  assert.match(await connect(dead.server, `${HOST}:443`), /^HTTP\/1\.1 502/);
  await dead.close();
  assert.match(output(), /proxy tunnel failed/);
  for (const leak of ['topsecret', auth.slice(6), '127.0.0.1', String(up.port)]) {
    assert.ok(!output().includes(leak), leak);
  }
});

test('a proxy that never answers is given up on', async () => {
  const server = net.createServer(() => {});
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const exit = { name: 'home', host: '127.0.0.1', port: server.address().port, auth: null };
  assert.equal(await checkExit(exit, HOST, { timeoutMs: 50 }), 'TIMEOUT');
  server.close();
});

test('fetchViaProxies: the spare is used only when the previous exit is unusable', async () => {
  const exits = [{ name: 'home' }, { name: 'spare', n: 1 }, { name: 'spare', n: 2 }];
  const run = async ({ down = [], errors = {}, dead = new Set() }) => {
    const used = [];
    const session = {
      openProxied: async (exit) => ({ newPage: async () => ({ exit, close: async () => {} }) }),
    };
    const adapter = {
      id: 'x',
      url: `https://${HOST}/ua/shutdowns`,
      fetch: async ({ exit }, { viaProxy }) => {
        assert.equal(viaProxy, true);
        const i = exits.indexOf(exit);
        used.push(i);
        if (errors[i]) throw errors[i];
        return 'ok';
      },
    };
    const check = async (exit) => (down.includes(exits.indexOf(exit)) ? 'ECONNREFUSED' : null);
    const result = await fetchViaProxies(session, adapter, exits, { dead, check }).catch((e) => e.code);
    return [result, used];
  };
  const blocked = new CollectError('waf_blocked', 'x');
  const dropped = new Error('page.goto: net::ERR_TUNNEL_CONNECTION_FAILED');

  assert.deepEqual(await run({}), ['ok', [0]]);
  const dead = new Set();
  assert.deepEqual(await run({ down: [0], dead }), ['ok', [1]]);
  assert.deepEqual([...dead], [exits[0]]); // the next source won't wait for it again
  assert.deepEqual(await run({ errors: { 0: blocked, 1: dropped } }), ['ok', [0, 1, 2]]);
  assert.deepEqual(await run({ down: [0, 1, 2] }), ['timeout', []]);
  // The page opened but had no schedule: another address would not help.
  assert.deepEqual(await run({ errors: { 0: new CollectError('timeout', 'no schedule') } }), ['timeout', [0]]);
});

test('proxied sources are read every ~15 min while healthy, and at once after a failure', () => {
  const now = Date.parse('2027-01-01T20:00:00+02:00');
  const doc = (min, ok = true) => ({
    status: { ok },
    notice: { text: '', fetchedAt: new Date(now - min * 60000).toISOString() },
  });
  const recent = (previous, interval = 15 * 60000) => isRecentlyRead(previous, now, interval);
  assert.equal(recent(doc(5)), true);
  assert.equal(recent(doc(10)), true);
  assert.equal(recent(doc(14.8)), false); // a slightly early tick still counts
  assert.equal(recent(doc(5, false)), false);
  assert.equal(recent(null), false);
  assert.equal(recent({ status: { ok: true }, notice: null }), false);
  assert.equal(recent(doc(5), 0), false);
});

test('only Kyiv and Odesa regions go through the proxies', () => {
  assert.deepEqual(sources.filter((s) => s.needsUkrainianIp).map((s) => s.id), ['dtek-krem', 'dtek-oem']);
});
