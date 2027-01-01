/**
 * The owner's HTTP proxies in Ukraine, for DTEK sites that refuse other countries.
 *
 * Secrets: `DTEK_PROXY` (home), `DTEK_PROXY_SPARE` + `DTEK_PROXY_SPARE_PORTS`
 * (a port range, each port is another exit). Order: home, then a few random spare
 * ports. Chromium only ever sees a local forwarder on 127.0.0.1, which
 *   - adds `Proxy-Authorization` itself: some proxies drop an unauthenticated
 *     CONNECT instead of answering 407, and Chromium then gives up;
 *   - tunnels ONLY the allowed hosts, so nothing else uses the home connection;
 *   - keeps the real address out of browser errors.
 *
 * Nothing here may log or throw an address, port or credentials: only the exit's
 * name ("home"/"spare"), error codes and HTTP statuses.
 */

import http from 'node:http';
import { lookup } from 'node:dns/promises';
import { log } from './logger.js';
import { hideSecret } from './secrets.js';

const CONNECT_TIMEOUT_MS = 15000;
/** How many random ports of the spare range to try in one run. */
const SPARE_TRIES = 3;

function parseProxyUrl(value, variable) {
  const text = String(value || '').trim();
  if (!text) return null;
  hideSecret(text);
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' || !url.hostname) throw new Error();
    const user = decodeURIComponent(url.username);
    const pass = decodeURIComponent(url.password);
    const auth = user || pass ? Buffer.from(`${user}:${pass}`).toString('base64') : null;
    for (const part of [url.hostname, url.username, url.password, user, pass, auth]) hideSecret(part);
    return { host: url.hostname, port: Number(url.port) || null, auth: auth && `Basic ${auth}` };
  } catch {
    log.warn(`${variable} is set but is not a valid http:// URL; ignoring it`);
    return null;
  }
}

/** "10000-10099" (or a single port) -> up to `count` distinct random ports. */
function pickPorts(range, count) {
  const match = /^\s*(\d{1,5})(?:\s*-\s*(\d{1,5}))?\s*$/.exec(range || '');
  const from = match ? Number(match[1]) : 0;
  const to = match ? Number(match[2] ?? match[1]) : 0;
  if (from < 1 || to > 65535 || to < from) return [];
  const ports = new Set();
  while (ports.size < Math.min(count, to - from + 1)) {
    ports.add(from + Math.floor(Math.random() * (to - from + 1)));
  }
  return [...ports];
}

/**
 * Read the proxies and remove them from `env`, so the browser process does not
 * inherit them. Returns exits in the order to try; empty when none is configured.
 * @returns {{name: 'home'|'spare', host: string, port: number, auth: string|null}[]}
 */
export function takeProxies(env = process.env) {
  const { DTEK_PROXY, DTEK_PROXY_SPARE, DTEK_PROXY_SPARE_PORTS } = env;
  for (const key of ['DTEK_PROXY', 'DTEK_PROXY_SPARE', 'DTEK_PROXY_SPARE_PORTS']) delete env[key];

  const exits = [];
  const home = parseProxyUrl(DTEK_PROXY, 'DTEK_PROXY');
  if (home) exits.push({ name: 'home', ...home, port: home.port ?? 80 });

  const spare = parseProxyUrl(DTEK_PROXY_SPARE, 'DTEK_PROXY_SPARE');
  if (spare) {
    hideSecret(String(DTEK_PROXY_SPARE_PORTS || '').trim());
    const ports = DTEK_PROXY_SPARE_PORTS ? pickPorts(DTEK_PROXY_SPARE_PORTS, SPARE_TRIES) : [spare.port ?? 80];
    if (!ports.length) log.warn('DTEK_PROXY_SPARE_PORTS is not a valid port range; ignoring the spare proxy');
    for (const port of ports) exits.push({ name: 'spare', ...spare, port });
  }
  return exits;
}

/** Proxy host names resolve to addresses that must stay private too. */
export async function hideAddresses(exits) {
  for (const host of new Set(exits.map((exit) => exit.host))) {
    const found = await lookup(host, { all: true }).catch(() => []);
    for (const { address } of found) hideSecret(address);
  }
}

/**
 * CONNECT to `target` ("host:443") through an exit. Resolves with the raw tunnel
 * socket; rejects with an Error whose message is only a code ("ECONNREFUSED",
 * "TIMEOUT", "HTTP 407"). Node's own messages carry the address, so they are dropped.
 */
function openTunnel(exit, target, timeoutMs) {
  return new Promise((resolve, reject) => {
    const headers = { Host: target };
    if (exit.auth) headers['Proxy-Authorization'] = exit.auth;
    const req = http.request({
      host: exit.host,
      port: exit.port,
      method: 'CONNECT',
      path: target,
      headers,
      agent: false,
    });
    const timer = setTimeout(() => fail('TIMEOUT'), timeoutMs);
    const fail = (code) => {
      clearTimeout(timer);
      req.destroy();
      reject(new Error(code));
    };
    req.on('error', (err) => fail(err.code || 'ERROR'));
    req.on('response', (res) => fail(`HTTP ${res.statusCode}`));
    req.on('connect', (res, socket, head) => {
      socket.on('error', () => socket.destroy());
      if (res.statusCode !== 200) {
        socket.destroy();
        fail(`HTTP ${res.statusCode}`);
        return;
      }
      clearTimeout(timer);
      resolve({ socket, head });
    });
    req.end();
  });
}

/** Can this exit reach `host` right now? Returns null, or a short reason why not. */
export async function checkExit(exit, host, { timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  try {
    const { socket } = await openTunnel(exit, `${host}:443`, timeoutMs);
    socket.destroy();
    return null;
  } catch (err) {
    return err.message;
  }
}

/** Local proxy for the browser in front of one exit. */
export async function startForwarder(exit, allowHost, { timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  const stats = { bytes: 0, tunnels: 0, refused: 0, failed: 0 };
  const sockets = new Set();
  const track = (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  };

  // Plain-HTTP requests are never needed: the allowed sites are HTTPS.
  const server = http.createServer((req, res) => res.writeHead(403).end());
  server.on('connection', track);
  server.on('connect', async (req, client, head) => {
    const match = /^([a-z0-9.-]+):443$/i.exec(req.url);
    if (!match || !allowHost(match[1].toLowerCase())) {
      stats.refused += 1;
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    let tunnel;
    try {
      tunnel = await openTunnel(exit, req.url, timeoutMs);
    } catch (err) {
      stats.failed += 1;
      log.warn('proxy tunnel failed', { exit: exit.name, reason: err.message });
      client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      return;
    }
    const remote = tunnel.socket;
    track(remote);
    if (client.destroyed) {
      remote.destroy();
      return;
    }
    stats.tunnels += 1;
    remote.on('data', (chunk) => {
      stats.bytes += chunk.length;
    });
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (tunnel.head.length) client.write(tunnel.head);
    if (head.length) remote.write(head);
    remote.pipe(client);
    client.pipe(remote);
    remote.on('close', () => client.destroy());
    client.on('close', () => remote.destroy());
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    server: `http://127.0.0.1:${server.address().port}`,
    stats,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
}
