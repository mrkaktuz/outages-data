/**
 * The address search of a DTEK site (`POST /ua/ajax`, `getHomeNum`): one answer holds
 * the schedule of every queue. While the page had no schedule on 2026-12-29..31, this
 * request kept returning it. Used only to record such a case, see `trap` in adapter.js.
 */

import { toKyivIso } from '../../core/time.js';

const REQUEST_TIMEOUT_MS = 20000;
/** Without `updateFact`, or with the current value, the answer comes without a schedule. */
const OLD_UPDATE = '01.01.2026 00:00';

/** Runs in the page, so that the request carries its cookies and CSRF token. */
async function requestInPage({ fields, timeoutMs }) {
  const token = document.querySelector('meta[name="csrf-token"]')?.content;
  if (!token) return { reason: 'no csrf token' };
  const body = new URLSearchParams({ method: 'getHomeNum' });
  fields.forEach(([name, value], i) => {
    body.append(`data[${i}][name]`, name);
    body.append(`data[${i}][value]`, value);
  });
  let res;
  try {
    res = await fetch('/ua/ajax', {
      method: 'POST',
      headers: { 'x-requested-with': 'XMLHttpRequest', 'x-csrf-token': token },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { reason: 'request failed' };
  }
  if (!res.ok) return { reason: `HTTP ${res.status}` };
  // Never return the body itself: Imperva's block page prints the visitor's IP.
  const answer = await res.json().catch(() => null);
  return answer ? { answer } : { reason: 'not JSON' };
}

/** What is left of the schedule on the page: which literals, and the display flags. */
function describePage(html) {
  const flags = {};
  for (const [, name, value] of html.matchAll(/DisconSchedule\.(show\w+)\s*=\s*(true|false)/g)) flags[name] = value === 'true';
  const has = ['preset', 'fact', 'streets'].filter((key) => new RegExp(`DisconSchedule\\.${key}\\s*=`).test(html));
  return { has, flags };
}

/**
 * @param {import('playwright').Page} page an opened DTEK page
 * @param {{city?: string, street: string}} address any existing street will do
 * @returns {Promise<Object|null>} null if this is not a schedule page at all
 */
export async function lookupSchedule(page, { city, street }, html) {
  const fields = [...(city ? [['city', city]] : []), ['street', street], ['updateFact', OLD_UPDATE]];
  const { answer, reason } = await page
    .evaluate(requestInPage, { fields, timeoutMs: REQUEST_TIMEOUT_MS })
    .catch(() => ({ reason: 'page closed' }));
  if (reason === 'no csrf token') return null;

  const fact = answer?.fact ?? null;
  return {
    foundAt: toKyivIso(new Date()),
    page: describePage(html),
    lookup: {
      reason: reason ?? (answer.result ? null : 'refused'),
      dates: Object.keys(fact?.data ?? {}).map((ts) => toKyivIso(new Date(Number(ts) * 1000)).slice(0, 10)),
      updatedAt: fact?.update ?? null,
      flags: Object.fromEntries(Object.entries(answer ?? {}).filter(([key]) => key.startsWith('show'))),
      // Why houses on this street are without power now, e.g. "Екстренні відключення (…)".
      outages: [...new Set(Object.values(answer?.data ?? {}).map((house) => house?.sub_type).filter(Boolean))],
      fact,
    },
  };
}
