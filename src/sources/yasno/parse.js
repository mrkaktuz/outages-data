/**
 * YASNO "planned-outages" JSON -> normalized schedule.
 *
 * One response per grid operator (DSO), keyed by queue:
 *   { "1.1": { today: Day, tomorrow: Day, updatedOn: ISO } , … }
 *   Day  = { date: "2027-01-01T00:00:00+02:00", status, slots: Slot[] }
 *   Slot = { start, end, type } — minutes from Kyiv midnight,
 *          type: NotPlanned | Definite | Possible
 *   status: ScheduleApplies | WaitingForSchedule (no slots yet) |
 *           EmergencyShutdowns (the schedule is not in force; slots may be empty)
 *
 * An emergency day must never look like "power is on": everything outside its
 * planned slots becomes `possible` / `emergency`.
 */

import { KIND, OUTAGE_TYPE } from '../../core/schema.js';
import { kyivWallToInstant, kyivDateOffset, dateKey, mergeIntervals, toKyivIso } from '../../core/time.js';

const DAY_MINUTES = 24 * 60;

const SLOT_TYPES = {
  Definite: { kind: KIND.OFF, type: OUTAGE_TYPE.PLANNED },
  Possible: { kind: KIND.POSSIBLE, type: OUTAGE_TYPE.POSSIBLE },
};

const dayKey = (day) => String((day && day.date) || '').slice(0, 10);

/** `[from, to, kind, type]` pieces of one day, in minutes from midnight. */
function dayPieces(day) {
  if (day.status === 'WaitingForSchedule') return [];
  const pieces = (Array.isArray(day.slots) ? day.slots : [])
    .filter((s) => SLOT_TYPES[s.type] && s.start >= 0 && s.end > s.start && s.end <= DAY_MINUTES)
    .map((s) => ({ from: s.start, to: s.end, ...SLOT_TYPES[s.type] }))
    .sort((a, b) => a.from - b.from);
  if (day.status !== 'EmergencyShutdowns') return pieces;

  const filled = [];
  const gap = (from, to) => {
    if (to > from) filled.push({ from, to, kind: KIND.POSSIBLE, type: OUTAGE_TYPE.EMERGENCY });
  };
  let cursor = 0;
  for (const piece of pieces) {
    gap(cursor, piece.from);
    filled.push(piece);
    cursor = Math.max(cursor, piece.to);
  }
  gap(cursor, DAY_MINUTES);
  return filled;
}

/** Does at least one queue describe today? Otherwise the API is serving stale days. */
export function coversToday(queues, now = new Date()) {
  const today = dateKey(kyivDateOffset(0, now));
  return Object.values(queues || {}).some((q) => q && [q.today, q.tomorrow].some((d) => dayKey(d) === today));
}

/** Latest `updatedOn` over all responses, as a Kyiv "DD.MM.YYYY HH:mm" label. */
export function latestUpdate(responses) {
  const stamps = responses
    .flatMap((queues) => Object.values(queues || {}).map((q) => Date.parse(q && q.updatedOn)))
    .filter(Number.isFinite);
  if (!stamps.length) return null;
  const [date, time] = toKyivIso(new Date(Math.max(...stamps))).split('T');
  return `${date.split('-').reverse().join('.')} ${time.slice(0, 5)}`;
}

/**
 * @param {{queues: Object, label: (queue: string) => string, name: (queue: string) => string}[]} parts
 *   One entry per operator; `label` maps its queue to the published group label.
 * @param {Date} [now] Injectable clock for deterministic tests.
 */
export function normalizeYasno(parts, now = new Date()) {
  const today = dateKey(kyivDateOffset(0, now));
  const schedules = {};
  for (const { queues, label, name } of parts) {
    for (const [queue, info] of Object.entries(queues)) {
      if (!/^\d+\.\d+$/.test(queue)) continue;
      const segments = [];
      for (const day of [info.today, info.tomorrow]) {
        const key = dayKey(day);
        if (!key || key < today) continue; // around midnight the API may still serve yesterday
        const [year, month, date] = key.split('-').map(Number);
        for (const { from, to, kind, type } of dayPieces(day)) {
          segments.push({
            startMs: kyivWallToInstant(year, month, date, from).getTime(),
            endMs: kyivWallToInstant(year, month, date, to).getTime(),
            kind,
            type,
            origin: 'fact',
          });
        }
      }
      const groupLabel = label(queue);
      const [group, subgroup] = groupLabel.split('.');
      schedules[groupLabel] = {
        group,
        subgroup,
        name: name(queue),
        intervals: mergeIntervals(segments).map(({ startMs, endMs, kind, type, origin }) => ({
          start: toKyivIso(new Date(startMs)),
          end: toKyivIso(new Date(endMs)),
          kind,
          type,
          origin,
        })),
      };
    }
  }
  const groups = Object.keys(schedules).sort((a, b) => {
    const [ag, as] = a.split('.').map(Number);
    const [bg, bs] = b.split('.').map(Number);
    return ag - bg || as - bs;
  });
  return { groups, schedules: Object.fromEntries(groups.map((g) => [g, schedules[g]])) };
}
