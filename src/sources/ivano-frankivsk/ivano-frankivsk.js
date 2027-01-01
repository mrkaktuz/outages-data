/**
 * Прикарпаттяобленерго adapter: open JSON, one request per queue.
 *   GET /schedule-by-queue?queue=1.1 ->
 *   [{ eventDate: "22.12.2026", queues: { "1.1": [{ from: "08:00", to: "10:00", status: 1, … }] },
 *      createdAt: "21.12.2026 21:07", scheduleApprovedSince: "22.12.2026 14:09" }]
 * Each answer has the whole day. `[]` = nothing published; a day with an empty list = no
 * outages for the queue that day.
 */

import { CollectError, STATUS } from '../../core/errors.js';
import { getJson } from '../../core/http.js';
import { log } from '../../core/logger.js';
import { QUEUES, buildSchedules, isoDay, parseRanges, todayAndTomorrow } from '../../core/ranges.js';

const API_URL = 'https://be-svitlo.oe.if.ua/schedule-by-queue';
const PARALLEL = 3;
const STAMP_RE = /^(\d{2})\.(\d{2})\.(\d{4}) (\d{2}:\d{2})$/;

const fail = (message) => {
  throw new CollectError(STATUS.PARSE_ERROR, `Ivano-Frankivsk: ${message}`);
};

async function getQueue(queue) {
  const days = await getJson(`${API_URL}?queue=${queue}`, 'Ivano-Frankivsk API');
  if (!Array.isArray(days)) fail(`queue ${queue} is not a list of days`);
  return days;
}

/** Which days and editions an answer has; the same for every queue unless one came out meanwhile. */
const editionsOf = (days) => JSON.stringify(days.map((d) => [d?.eventDate, d?.createdAt, d?.scheduleApprovedSince]));

const stampKey = (stamp) => {
  const m = STAMP_RE.exec(stamp);
  return m ? `${m[3]}-${m[2]}-${m[1]} ${m[4]}` : '';
};

export function latestStamp(days) {
  const stamps = days.flatMap((d) => [d.createdAt, d.scheduleApprovedSince]).filter(stampKey);
  return stamps.sort((a, b) => (stampKey(a) < stampKey(b) ? 1 : -1))[0] ?? null;
}

async function fetchSnapshot(now = new Date()) {
  const [first, ...rest] = QUEUES;
  const queues = { [first]: await getQueue(first) };
  if (queues[first].length) {
    for (let i = 0; i < rest.length; i += PARALLEL) {
      const part = rest.slice(i, i + PARALLEL);
      const answers = await Promise.all(part.map(getQueue));
      part.forEach((queue, n) => (queues[queue] = answers[n]));
    }
    if (new Set(Object.values(queues).map(editionsOf)).size > 1) {
      throw new CollectError(STATUS.NO_DATA, 'Ivano-Frankivsk: the schedule changed while it was being read');
    }
  }
  log.info('ivano-frankivsk fetched', { days: queues[first].map((d) => d.eventDate) });
  return { preset: null, fact: { days: todayAndTomorrow(now), queues }, sourceUpdatedAt: latestStamp(queues[first]) };
}

function queueRanges(list, where) {
  if (!Array.isArray(list)) fail(`no hours for ${where}`);
  for (const { status } of list) if (status !== 1) fail(`unknown status ${status} for ${where}`);
  return parseRanges(list.map(({ from, to }) => `${from}-${to}`));
}

export function normalizeIvanoFrankivsk({ fact }) {
  const byDay = new Map();
  for (const [queue, days] of Object.entries(fact.queues)) {
    for (const item of days) {
      const day = isoDay(item.eventDate) ?? fail(`unreadable date "${item.eventDate}"`);
      if (!fact.days.includes(day)) continue;
      const queues = byDay.get(day) ?? new Map();
      if (queues.has(queue)) fail(`${day} twice for queue ${queue}`);
      byDay.set(day, queues.set(queue, queueRanges(item.queues?.[queue], `queue ${queue} on ${day}`)));
    }
  }
  for (const [day, queues] of byDay) if (queues.size !== QUEUES.length) fail(`only ${queues.size} queues for ${day}`);
  return buildSchedules([...byDay].map(([day, queues]) => ({ day, queues })));
}

/** @type {import('../../core/schema.js').SourceAdapter} */
const adapter = {
  id: 'ivano-frankivsk',
  displayName: 'Прикарпаттяобленерго',
  region: 'Івано-Франківська область',
  url: 'https://svitlo.oe.if.ua/',
  fetch: () => fetchSnapshot(),
  parse: (raw) => normalizeIvanoFrankivsk(raw),
};

export default adapter;
export const __test__ = { fetchSnapshot };
