/** Plain HTTPS requests for sources that need no browser. */

import { CollectError, STATUS } from './errors.js';

const TIMEOUT_MS = Number(process.env.HTTP_TIMEOUT_MS || 20000);

async function request(url, name, accept, read) {
  let res;
  let body;
  try {
    res = await fetch(url, {
      headers: { Accept: accept, 'User-Agent': 'Mozilla/5.0 (outages-data collector)' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) body = await read(res);
  } catch (err) {
    if (err instanceof SyntaxError) throw new CollectError(STATUS.PARSE_ERROR, `${name}: invalid JSON`);
    throw new CollectError(STATUS.TIMEOUT, `${name}: site unreachable`);
  }
  if (!res.ok) throw new CollectError(STATUS.NO_DATA, `${name}: HTTP ${res.status}`);
  return body;
}

/** @param {string} name  Shown in error messages. */
export const getJson = (url, name) => request(url, name, 'application/json', (res) => res.json());
export const getText = (url, name) => request(url, name, 'text/html', (res) => res.text());
