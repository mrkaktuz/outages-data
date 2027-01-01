/**
 * What the collector remembers between runs, in a small file outside the public
 * `data` branch (CI keeps it in the Actions cache, saved only by successful runs):
 *   - whose turn it is: each run uses one route, the next run the next one;
 *   - which sources the main proxy read on its last turn: the spare one is metered,
 *     so it skips them;
 *   - how many runs in a row each source, or each proxy, has failed;
 *   - which sites open without a schedule, and when their address search was last asked.
 *
 * The turn moves on only when a run finishes, so a skipped or cancelled run does
 * not disturb the order. Without a usable file the clock picks the turn.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** The scheduler's period. */
const TICK_MS = 5 * 60 * 1000;
/** An older file means the cache is not being saved: don't repeat one route forever. */
const MAX_AGE_MS = 30 * 60 * 1000;

/** A source is broken after a whole circle of routes: one of them failing is routine. */
export const SOURCE_MISSES = 3;
/** A proxy gets one turn per circle, so this is ~30 minutes. */
export const PROXY_MISSES = 2;
/** While a site hides its schedule, ask its address search no more often than this. */
const LOOKUP_EVERY_MS = 60 * 60 * 1000;

export async function loadState(file, now = Date.now()) {
  const empty = { turn: Math.floor(now / TICK_MS), readByMain: [], misses: {}, hidden: {} };
  if (!file) return empty;
  try {
    const saved = JSON.parse(await readFile(file, 'utf8'));
    const fresh = now - Date.parse(saved.at) < MAX_AGE_MS && Number.isInteger(saved.turn);
    const kept = { misses: saved.misses ?? {}, hidden: saved.hidden ?? {} };
    return fresh ? { turn: saved.turn + 1, readByMain: saved.readByMain ?? [], ...kept } : { ...empty, ...kept };
  } catch {
    return empty;
  }
}

export async function saveState(file, state, now = Date.now()) {
  if (!file) return;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ at: new Date(now).toISOString(), ...state }));
}

/** Direct first, then each configured proxy. */
export function pickRoute(state, exits) {
  const routes = ['direct', ...new Set(exits.map((exit) => exit.name))];
  return routes[state.turn % routes.length];
}

/**
 * Count a result under `key`. `lost` / `back` are true only in the run where the
 * failures reach `limit` and where they end after that.
 */
export function track(state, key, ok, limit) {
  const before = state.misses[key] ?? 0;
  const misses = ok ? 0 : before + 1;
  if (misses) state.misses[key] = misses;
  else delete state.misses[key];
  return { misses, lost: misses === limit, back: ok && before >= limit };
}

export function lookupDue(state, id, now = Date.now()) {
  const last = state.hidden[id];
  return !last || now - Date.parse(last.at) >= LOOKUP_EVERY_MS;
}

/**
 * Note how a read of `id` went. True when this is news: the schedule has just gone
 * from the page, or the address search has started or stopped returning it.
 */
export function trackHidden(state, id, { seen, found }, ok, now = Date.now()) {
  if (found) {
    const before = state.hidden[id]?.given;
    const { dates, reason } = found.lookup;
    // A failed request tells nothing about the schedule, so it changes nothing known.
    const given = reason && before !== undefined ? before : dates.length > 0;
    const news = given !== before;
    state.hidden[id] = { at: new Date(now).toISOString(), given };
    return news;
  }
  if (ok && !seen) delete state.hidden[id];
  return false;
}
