/**
 * YASNO adapter: Kyiv city and Dnipro from YASNO's public JSON API. No browser
 * and no anti-bot, and unlike the DTEK sites it answers any country.
 */

import { CollectError, STATUS } from '../../core/errors.js';
import { log } from '../../core/logger.js';
import { coversToday, latestUpdate, normalizeYasno } from './parse.js';

const BASE_URL = 'https://app.yasno.ua/api/blackout-service/public/shutdowns';
const REQUEST_TIMEOUT_MS = Number(process.env.YASNO_TIMEOUT_MS || 20000);

const endpoint = ({ region, dso }) => `${BASE_URL}/regions/${region}/dsos/${dso}/planned-outages`;

async function getQueues(operator) {
  let res;
  let queues;
  try {
    res = await fetch(endpoint(operator), {
      headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (outages-data collector)' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.ok) queues = await res.json();
  } catch (err) {
    if (err instanceof SyntaxError) throw new CollectError(STATUS.PARSE_ERROR, 'YASNO API returned invalid JSON');
    throw new CollectError(STATUS.TIMEOUT, `YASNO API unreachable (dso ${operator.dso})`);
  }
  if (!res.ok) throw new CollectError(STATUS.NO_DATA, `YASNO API (dso ${operator.dso}) -> HTTP ${res.status}`);
  if (!queues || typeof queues !== 'object' || !Object.keys(queues).length) {
    throw new CollectError(STATUS.NO_DATA, `YASNO API returned no queues (dso ${operator.dso})`);
  }
  if (!coversToday(queues)) {
    throw new CollectError(STATUS.NO_DATA, `YASNO API has no entry for today (dso ${operator.dso})`);
  }
  return queues;
}

/**
 * @param {{id: string, displayName: string, region: string, sameAs: string, operators: {
 *   key: string, region: number, dso: number,
 *   label?: (queue: string) => string, name?: (queue: string) => string}[]}} config
 *   `sameAs`: the DTEK source of the same city (its updates are announced instead).
 * @returns {import('../../core/schema.js').SourceAdapter}
 */
export function createYasnoAdapter({ id, displayName, region, sameAs, operators }) {
  return {
    id,
    displayName,
    region,
    url: endpoint(operators[0]),
    sameAs,
    async fetch() {
      const responses = await Promise.all(operators.map(getQueues));
      log.info('yasno fetched', {
        source: id,
        queues: responses.map((q) => Object.keys(q).length),
        today: [...new Set(responses.flatMap((q) => Object.values(q).map((i) => i?.today?.status)))],
      });
      return {
        preset: null,
        fact: Object.fromEntries(operators.map((op, i) => [op.key, responses[i]])),
        sourceUpdatedAt: latestUpdate(responses),
      };
    },
    parse: (raw, now) =>
      normalizeYasno(
        operators.map(({ key, label = (q) => q, name = (q) => `Черга ${q}` }) => ({
          queues: raw.fact[key],
          label,
          name,
        })),
        now,
      ),
  };
}
