/**
 * Рівнеобленерго adapter: an HTML table in `#fetched-data-container`, no browser needed.
 *   Підчерга   | 1.1         | 1.2       | … | 6.2
 *   01.01.2027 | Очікується  | Очікується| …             <- not published yet
 * and, once published, "HH:MM-HH:MM" paragraphs in the cells.
 */

import { CollectError, STATUS } from '../../core/errors.js';
import { getText } from '../../core/http.js';
import { log } from '../../core/logger.js';
import { QUEUES, buildSchedules, isoDay, parseRanges, todayAndTomorrow } from '../../core/ranges.js';
import { blockToText } from '../dtek/notice.js';

const PAGE_URL = 'https://www.roe.vsei.ua/disconnections';
const PENDING = 'Очікується';

const dayBefore = (day) => new Date(Date.parse(day) - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

const fail = (message) => {
  throw new CollectError(STATUS.PARSE_ERROR, `Rivne: ${message}`);
};

/** Table -> rows of cell texts. */
export function tableRows(html) {
  const start = html.indexOf('id="fetched-data-container"');
  const end = html.indexOf('</table>', start);
  if (start < 0 || end < 0) fail('no schedule table on the page');
  return html
    .slice(start, end)
    .split(/<tr\b/i)
    .slice(1)
    .map((row) => [...row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]\s*>/gi)].map((cell) => blockToText(cell[1])));
}

export function normalizeRivne({ fact }) {
  const header = fact.rows.find((row) => row[0] === 'Підчерга')?.slice(1) ?? fail('no row with the queues');
  if (header.length !== QUEUES.length || QUEUES.some((queue) => !header.includes(queue))) {
    fail(`unfamiliar queues "${header.join(' ').slice(0, 80)}"`);
  }
  const seen = new Set();
  const published = [];
  // After midnight the site keeps yesterday's "Очікується" row for a couple of hours.
  const yesterday = dayBefore(fact.days[0]);
  let pendingYesterday = false;
  for (const [date, ...cells] of fact.rows) {
    const day = isoDay(date);
    if (!day) continue;
    if (seen.has(day)) fail(`${day} twice in the table`);
    seen.add(day);
    if (day === yesterday) pendingYesterday = cells.length === header.length && cells.every((cell) => cell === PENDING);
    if (!fact.days.includes(day)) continue;
    if (cells.length !== header.length) fail(`${cells.length} cells for ${day}`);
    if (cells.every((cell) => cell === PENDING)) continue;
    // A cell without hours among published ones has not been seen yet, so it is not guessed.
    published.push({ day, queues: new Map(header.map((queue, i) => [queue, parseRanges(cells[i].split(/[\n,;]+/))])) });
  }
  if (!fact.days.some((day) => seen.has(day)) && !(seen.size === 1 && pendingYesterday)) {
    fail('the table has neither today nor tomorrow');
  }
  return buildSchedules(published);
}

async function fetchSnapshot(now = new Date()) {
  const html = await getText(PAGE_URL, 'Rivne');
  const rows = tableRows(html);
  const updated = /Оновлено:\s*(\d{2}\.\d{2}\.\d{4} \d{2}:\d{2})/u.exec(html)?.[1] ?? null;
  log.info('rivne fetched', { rows: rows.map((row) => row[0]).filter(isoDay), updated });
  return { preset: null, fact: { days: todayAndTomorrow(now), rows }, sourceUpdatedAt: updated };
}

/** @type {import('../../core/schema.js').SourceAdapter} */
const adapter = {
  id: 'rivne',
  displayName: 'Рівнеобленерго',
  region: 'Рівненська область',
  url: PAGE_URL,
  fetch: () => fetchSnapshot(),
  parse: (raw) => normalizeRivne(raw),
};

export default adapter;
export const __test__ = { fetchSnapshot };
