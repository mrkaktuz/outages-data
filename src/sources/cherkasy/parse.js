/**
 * Черкасиобленерго news posts -> normalized schedule.
 *
 * Each edition of a day's schedule is a separate post: "Графік погодинних відключень
 * (ГПВ) на 2 січня", then any number of "Оновлено графік … на 2 січня". The body is
 * text typed by a person:
 *   Години відсутності електропостачання для всіх споживачів Черкаської області:
 *   1.1 17:00 - 19:00, 23:00 - 24:00
 * A queue missing from the list has no outages. Updates during the day also leave out
 * hours that have already passed, so editions are laid over each other (`layEditions`).
 *
 * Whatever does not read completely is an error, never "no outages": the pipeline then
 * keeps the previous data and reports the failure.
 */

import { CollectError, STATUS } from '../../core/errors.js';
import { KIND, OUTAGE_TYPE } from '../../core/schema.js';
import { dateKey, kyivDateOffset, kyivWallToInstant, mergeIntervals, toKyivIso } from '../../core/time.js';
import { blockToText } from '../dtek/notice.js';

export const QUEUES = ['1', '2', '3', '4', '5', '6'].flatMap((q) => [`${q}.1`, `${q}.2`]);

const DAY_MINUTES = 24 * 60;
const MONTHS = [
  'січня', 'лютого', 'березня', 'квітня', 'травня', 'червня',
  'липня', 'серпня', 'вересня', 'жовтня', 'листопада', 'грудня',
];

const TITLE_RE = /^(?:оновлено\s+)?графік\s+погодинних\s+відключень\s+\(ГПВ\)\s+на\s+(\d{1,2})\s+(\p{L}+)$/iu;
// Same subject, unfamiliar wording. Posts about limits for industry say "(ГОП)" instead.
const LOOKS_LIKE_SCHEDULE_RE = /ГПВ|графік\S*\s+погодинних\s+відключень.*\d/iu;

const LIST_RE = /^години\s+відсутності\s+електропостачання/iu;
const MAIN_LIST_RE = /^години\s+відсутності\s+електропостачання(?:\s+для\s+всіх\s+споживачів\s+черкаської\s+області|\s+по\s+області(?:\s+\(крім .+\))?)?:?$/iu;
// A second list, for some branches only (Uman area, 17–24.11.2026).
const LOCAL_LIST_RE = /^тимчасові\s+індивідуальні\s+графіки/iu;
const ROW_RE = /^([1-6]\.[12])\s*:?\s+(\d.*)$/u;
const RANGE_RE = /^(\d{1,2}):(\d{2})\s*[-–—]\s*(\d{1,2}):(\d{2})$/u;
const HAS_TIME_RE = /\d\s*[:.]\s*\d{2}\b/u;
const DATE_RE = new RegExp(`(\\d{1,2})\\s+(${MONTHS.join('|')})`, 'giu');

const fail = (message) => {
  throw new CollectError(STATUS.PARSE_ERROR, `Cherkasy: ${message}`);
};

/** "2027-01-01T19:26:00" (Kyiv time, no offset) -> parts, or null. */
function stampParts(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(value));
  if (!m) return null;
  const [year, month, day, hour, minute] = m.slice(1).map(Number);
  return { year, month, day, minutes: hour * 60 + minute };
}

/** The same stamp as the schema's "DD.MM.YYYY HH:mm" label. */
export function stampLabel(value) {
  const [date, time] = String(value).split('T');
  return `${date.split('-').reverse().join('.')} ${time.slice(0, 5)}`;
}

/** Day a title speaks of, "YYYY-MM-DD". Titles have no year: take the one nearest to publication. */
export function titleDay(title, publishedAt) {
  const m = TITLE_RE.exec(String(title).replace(/\s+/g, ' ').trim());
  const published = stampParts(publishedAt);
  const month = m ? MONTHS.indexOf(m[2].toLowerCase()) + 1 : 0;
  if (!month || !published) return null;
  const day = Number(m[1]);
  const at = Date.UTC(published.year, published.month - 1, published.day);
  const [year] = [published.year - 1, published.year, published.year + 1].sort(
    (a, b) => Math.abs(Date.UTC(a, month - 1, day) - at) - Math.abs(Date.UTC(b, month - 1, day) - at),
  );
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCDate() === day ? dateKey({ year, month, day }) : null;
}

/**
 * Sort the news list out: schedule posts for today and tomorrow (oldest first), the
 * newest schedule post of all, and posts about a schedule whose title we cannot read.
 * The latter stop mattering once a readable edition comes out after them.
 */
export function pickPosts(items, now = new Date()) {
  const days = [0, 1].map((n) => dateKey(kyivDateOffset(n, now)));
  const yesterday = dateKey(kyivDateOffset(-1, now));
  const known = [];
  const unread = [];
  for (const { title, slug, publishedAt } of items) {
    const day = titleDay(title, publishedAt);
    if (day) known.push({ day, title, slug, publishedAt });
    else if (LOOKS_LIKE_SCHEDULE_RE.test(title)) unread.push({ title, publishedAt });
  }
  // The list is newest first; reversing keeps the order of posts of the same minute.
  known.reverse().sort((a, b) => (a.publishedAt < b.publishedAt ? -1 : a.publishedAt > b.publishedAt ? 1 : 0));
  const latest = known.at(-1)?.publishedAt ?? null;
  return {
    days,
    posts: known.filter((p) => days.includes(p.day)),
    latest,
    unread: unread.filter((p) => p.publishedAt >= yesterday && !(latest && p.publishedAt <= latest)),
  };
}

/** Post body (HTML) -> its non-empty lines. */
export function bodyLines(html) {
  return blockToText(String(html).replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, ''))
    .split('\n')
    .filter(Boolean);
}

function parseRanges(text, where) {
  let cursor = 0;
  return text.replace(/[.;,]$/, '').split(/\s*[,;]\s*/).map((part) => {
    const m = RANGE_RE.exec(part);
    if (!m) fail(`unreadable hours "${part.slice(0, 40)}" ${where}`);
    const [fromH, fromM, toH, toM] = m.slice(1).map(Number);
    const from = fromH * 60 + fromM;
    const to = toH * 60 + toM || DAY_MINUTES; // "00:00" closing a range is midnight
    if (fromM > 59 || toM > 59 || to > DAY_MINUTES || from >= to || from < cursor) {
      fail(`impossible hours "${part}" ${where}`);
    }
    cursor = to;
    return { from, to };
  });
}

/** One post -> Map(queue -> [{from, to}], minutes from midnight) for the whole region. */
export function parseEdition({ day, title, lines }) {
  const where = `in "${title}"`;
  const [, month, date] = day.split('-').map(Number);
  const queues = new Map();
  let list = null; // null: before the hours, 'main', 'local'
  let localAhead = false;

  for (const line of lines) {
    if (LIST_RE.test(line)) {
      if (list === null && !localAhead && MAIN_LIST_RE.test(line)) list = 'main';
      else if (list === 'main' && localAhead) list = 'local';
      else fail(`unfamiliar list "${line.slice(0, 120)}" ${where}`);
      continue;
    }
    if (LOCAL_LIST_RE.test(line)) {
      localAhead = true;
      continue;
    }
    if (list === 'local') continue;
    if (list === null) {
      for (const [, d, name] of line.matchAll(DATE_RE)) {
        if (Number(d) !== date || MONTHS.indexOf(name.toLowerCase()) + 1 !== month) fail(`text is about ${d} ${name} ${where}`);
      }
      if (/^\d/.test(line)) fail(`hours before the list ${where}`);
      continue;
    }
    const row = localAhead ? null : ROW_RE.exec(line);
    if (row) {
      if (queues.has(row[1])) fail(`queue ${row[1]} listed twice ${where}`);
      queues.set(row[1], parseRanges(row[2], where));
    } else if (/^\d/.test(line) || HAS_TIME_RE.test(line)) {
      fail(`unreadable line "${line.slice(0, 80)}" ${where}`);
    }
  }
  if (!queues.size) fail(`no hours ${where}`);
  return queues;
}

/**
 * Lay a day's editions over each other, oldest first. An update replaces the schedule
 * from the half-hour after it came out; earlier hours stay as they had been announced,
 * because updates no longer list them.
 */
function layEditions(editions) {
  let day = new Map();
  for (const { queues, since } of editions) {
    day = new Map(
      QUEUES.map((queue) => [
        queue,
        [
          ...(day.get(queue) || []).filter((r) => r.from < since).map((r) => ({ from: r.from, to: Math.min(r.to, since) })),
          ...(queues.get(queue) || []),
        ],
      ]),
    );
  }
  return day;
}

/** Minutes of `day` already passed when the post came out, up to the next half-hour. */
function minutesPassed(day, publishedAt) {
  const p = stampParts(publishedAt);
  const published = dateKey(p);
  if (published < day) return 0;
  return published > day ? DAY_MINUTES : Math.ceil(p.minutes / 30) * 30;
}

/**
 * @param {{fact: {days: string[], unread: Array, posts: {day: string, title: string,
 *   publishedAt: string, lines: string[]}[]}}} raw  `posts` oldest first.
 * @returns {{groups: string[], schedules: Object.<string, import('../../core/schema.js').GroupSchedule>}}
 *   No groups at all when neither day has a schedule.
 */
export function normalizeCherkasy({ fact }) {
  if (fact.unread.length) fail(`unfamiliar post "${fact.unread[0].title}"`);

  const segments = new Map(QUEUES.map((queue) => [queue, []]));
  for (const day of fact.days) {
    const [year, month, date] = day.split('-').map(Number);
    const editions = fact.posts
      .filter((post) => post.day === day)
      .map((post) => ({ queues: parseEdition(post), since: minutesPassed(day, post.publishedAt) }));
    for (const [queue, ranges] of layEditions(editions)) {
      for (const { from, to } of ranges) {
        segments.get(queue).push({
          startMs: kyivWallToInstant(year, month, date, from).getTime(),
          endMs: kyivWallToInstant(year, month, date, to).getTime(),
          kind: KIND.OFF,
          type: OUTAGE_TYPE.PLANNED,
          origin: 'fact',
        });
      }
    }
  }

  const groups = fact.posts.length ? QUEUES : [];
  const schedules = {};
  for (const label of groups) {
    const [group, subgroup] = label.split('.');
    const intervals = mergeIntervals(segments.get(label)).map(({ startMs, endMs, ...rest }) => ({
      start: toKyivIso(new Date(startMs)),
      end: toKyivIso(new Date(endMs)),
      ...rest,
    }));
    schedules[label] = { group, subgroup, name: `Черга ${label}`, intervals };
  }
  return { groups: [...groups], schedules };
}
