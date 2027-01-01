/**
 * Schedules given as lists of hours ("08:00 - 10:00, 16:00 - 18:00") per queue and day.
 * Strict: hours that do not read completely are an error, never "no outages".
 */

import { CollectError } from './errors.js';
import { KIND, OUTAGE_TYPE, STATUS } from './schema.js';
import { dateKey, kyivDateOffset, kyivWallToInstant, mergeIntervals, toKyivIso } from './time.js';

/** The twelve queues most operators have: 1.1 … 6.2. */
export const QUEUES = ['1', '2', '3', '4', '5', '6'].flatMap((q) => [`${q}.1`, `${q}.2`]);

export const DAY_MINUTES = 24 * 60;

const RANGE_RE = /^(\d{1,2}):(\d{2})\s*[-–—]\s*(\d{1,2}):(\d{2})$/u;

/**
 * @param {string[]} parts  "HH:MM - HH:MM" each, in order.
 * @returns {{from: number, to: number}[]} minutes from midnight
 */
export function parseRanges(parts) {
  let cursor = 0;
  return parts.map((part) => {
    const m = RANGE_RE.exec(part.trim());
    if (!m) throw new CollectError(STATUS.PARSE_ERROR, `unreadable hours "${part.slice(0, 40)}"`);
    const [fromH, fromM, toH, toM] = m.slice(1).map(Number);
    const from = fromH * 60 + fromM;
    const to = toH * 60 + toM || DAY_MINUTES; // "00:00" closing a range is midnight
    if (fromM > 59 || toM > 59 || to > DAY_MINUTES || from >= to || from < cursor) {
      throw new CollectError(STATUS.PARSE_ERROR, `impossible hours "${part}"`);
    }
    cursor = to;
    return { from, to };
  });
}

/** "DD.MM.YYYY" -> "YYYY-MM-DD", or null. */
export function isoDay(text) {
  const m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(String(text).trim());
  return m && `${m[3]}-${m[2]}-${m[1]}`;
}

/** Today and tomorrow in Kyiv, "YYYY-MM-DD". */
export const todayAndTomorrow = (now = new Date()) => [0, 1].map((n) => dateKey(kyivDateOffset(n, now)));

/**
 * @param {{day: string, queues: Map<string, {from: number, to: number}[]>}[]} days
 *   Published days only, each naming all twelve queues.
 * @returns {{groups: string[], schedules: Object.<string, import('./schema.js').GroupSchedule>}}
 *   No groups at all when nothing is published: that is not "no outages".
 */
export function buildSchedules(days) {
  const schedules = {};
  const groups = days.length ? [...QUEUES] : [];
  for (const label of groups) {
    const segments = days.flatMap(({ day, queues }) => {
      const [year, month, date] = day.split('-').map(Number);
      return queues.get(label).map(({ from, to }) => ({
        startMs: kyivWallToInstant(year, month, date, from).getTime(),
        endMs: kyivWallToInstant(year, month, date, to).getTime(),
        kind: KIND.OFF,
        type: OUTAGE_TYPE.PLANNED,
        origin: 'fact',
      }));
    });
    const [group, subgroup] = label.split('.');
    const intervals = mergeIntervals(segments).map(({ startMs, endMs, ...rest }) => ({
      start: toKyivIso(new Date(startMs)),
      end: toKyivIso(new Date(endMs)),
      ...rest,
    }));
    schedules[label] = { group, subgroup, name: `Черга ${label}`, intervals };
  }
  return { groups, schedules };
}
