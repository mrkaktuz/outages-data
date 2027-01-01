/**
 * Черкасиобленерго adapter: the news API of the operator's own site. Plain JSON, no
 * browser and no anti-bot. The `page` argument is ignored.
 */

import { CollectError, STATUS } from '../../core/errors.js';
import { log } from '../../core/logger.js';
import { dateKey, kyivDateOffset } from '../../core/time.js';
import { bodyLines, normalizeCherkasy, pickPosts, stampLabel } from './parse.js';

const SITE_URL = 'https://www.cherkasyoblenergo.com';
const API_URL = `${SITE_URL}/api/v1/posts`;
const REQUEST_TIMEOUT_MS = Number(process.env.CHERKASY_TIMEOUT_MS || 20000);
/** All news, newest first. 50 posts are about two weeks; the busiest day had 8 editions. */
const LIST_SIZE = 50;

async function getData(path) {
  let res;
  let body;
  try {
    res = await fetch(`${API_URL}/${path}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (outages-data collector)' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.ok) body = await res.json();
  } catch (err) {
    if (err instanceof SyntaxError) throw new CollectError(STATUS.PARSE_ERROR, 'Cherkasy API returned invalid JSON');
    throw new CollectError(STATUS.TIMEOUT, 'Cherkasy API unreachable');
  }
  if (!res.ok) throw new CollectError(STATUS.NO_DATA, `Cherkasy API -> HTTP ${res.status}`);
  return body?.data;
}

async function fetchSnapshot(now = new Date()) {
  const items = await getData(`main?lang=uk&limit=${LIST_SIZE}`);
  const yesterday = dateKey(kyivDateOffset(-1, now));
  // A list that does not reach back to yesterday may be missing today's schedule.
  if (!Array.isArray(items) || !items.some((item) => String(item?.publishedAt) < yesterday)) {
    throw new CollectError(STATUS.NO_DATA, 'Cherkasy API returned an incomplete news list');
  }
  const { days, posts, latest, unread } = pickPosts(items, now);
  const bodies = await Promise.all(posts.map((post) => getData(`${encodeURIComponent(post.slug)}?lang=uk`)));
  log.info('cherkasy fetched', { posts: posts.map((post) => post.slug), unread: unread.length });
  return {
    preset: null,
    fact: { days, posts: posts.map((post, i) => ({ ...post, lines: bodyLines(bodies[i]?.content ?? '') })), unread },
    // Newest edition for any day, so that the label does not move back at midnight.
    sourceUpdatedAt: latest && stampLabel(latest),
  };
}

/** @type {import('../../core/schema.js').SourceAdapter} */
const adapter = {
  id: 'cherkasy',
  displayName: 'Черкасиобленерго',
  region: 'Черкаська область',
  url: `${SITE_URL}/`,
  fetch: () => fetchSnapshot(),
  parse: (raw) => normalizeCherkasy(raw),
};

export default adapter;
export const __test__ = { fetchSnapshot };
