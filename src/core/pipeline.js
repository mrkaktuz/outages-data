/**
 * Orchestration: for each source — fetch (with retries) → parse → build a
 * document → write it. One failing source never aborts the others; it just
 * gets a failure document that preserves its last good data. Every run also
 * appends an entry to the run log so the data branch carries its own history.
 */

import { readFile } from 'node:fs/promises';
import { createSession, fetchWithRetry, fetchViaProxies, CollectError } from './browser.js';
import { takeProxies, hideAddresses } from './proxy.js';
import {
  loadDocument,
  loadIndex,
  buildSuccessDocument,
  buildFailureDocument,
  reconcileDocument,
  applyNotice,
  reconcileIndex,
  buildIndex,
  saveDocument,
  writeIndex,
  writeBadge,
  buildOverallBadge,
  writeOverallBadge,
  appendRunLog,
} from './publish.js';
import { buildNotifications, sendNotifications, summarizeChange } from './notify.js';
import { STATUS } from './schema.js';
import { toKyivIso } from './time.js';
import { log } from './logger.js';

/**
 * Retries are allowed only this long into a run; later sources get one attempt.
 * CI kills the job at 30 min, before anything is published, so three DTEK sources
 * failing 3×3 min each used to lose the healthy sources' data too (2026-12-29).
 */
const RETRY_BUDGET_MS = Number(process.env.COLLECT_RETRY_BUDGET_MS || 8 * 60 * 1000);

/**
 * Sources behind the owner's proxies are polled less often than the rest: every
 * request comes from a home address the site could ban, and the spare is metered.
 */
const PROXY_INTERVAL_MS = Number(process.env.DTEK_PROXY_INTERVAL_MIN || 15) * 60 * 1000;
/** The scheduler ticks every ~5 min with some jitter; don't slip a whole tick over it. */
const PROXY_INTERVAL_SLACK_MS = 2 * 60 * 1000;

/** Was this source read successfully less than the interval ago? */
export function isRecentlyRead(previous, now = Date.now(), intervalMs = PROXY_INTERVAL_MS) {
  if (!previous?.status?.ok) return false;
  const age = now - Date.parse(previous.notice?.fetchedAt);
  return age >= 0 && age < intervalMs - PROXY_INTERVAL_SLACK_MS;
}

async function readStorageState(storageStatePath) {
  if (!storageStatePath) return undefined;
  try {
    return JSON.parse(await readFile(storageStatePath, 'utf8'));
  } catch {
    return undefined;
  }
}

function summarize(doc, changed) {
  return {
    id: doc.source.id,
    status: doc.status.code,
    ok: doc.status.ok,
    groups: doc.groups.length,
    changed,
    sourceUpdatedAt: doc.status.sourceUpdatedAt,
  };
}

function eventOf(doc, previous, changed) {
  // Did the operator's own "last updated" label move? At day rollover the rolling
  // horizon re-dates the schedule (so `changed` is true) even though the operator
  // published nothing new — in that case sourceUpdatedAt is unchanged and we must
  // NOT fire an "оновлено" notification. `null` label ⇒ can't gate ⇒ treat as changed.
  const now = doc.status.sourceUpdatedAt;
  const sourceUpdatedChanged = !previous || now == null || previous.status.sourceUpdatedAt !== now;
  return {
    name: doc.source.name,
    changed,
    sourceUpdatedChanged,
    prevOk: previous ? previous.status.ok : null,
    nowOk: doc.status.ok,
    code: doc.status.code,
    groups: doc.groups.length,
    sourceUpdatedAt: now,
    // Only meaningful for a healthy run that actually changed; otherwise unused.
    changeSummary: changed && doc.status.ok ? summarizeChange(previous, doc) : '',
  };
}

async function notify(events) {
  const configured = Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
  try {
    const messages = buildNotifications(events);
    if (!messages.length) {
      log.info('notify: nothing to send', { telegram: configured, events: events.length });
      return;
    }
    const results = await sendNotifications(messages);
    log.info('notify: sent', {
      telegram: configured,
      messages: messages.length,
      sent: results.filter((r) => r.sent).length,
      reasons: [...new Set(results.map((r) => r.reason).filter(Boolean))],
    });
  } catch (err) {
    log.warn('notify failed', { telegram: configured, message: err && err.message });
  }
}

/**
 * @param {Object} options
 * @param {import('./schema.js').SourceAdapter[]} options.sources
 * @param {string} options.outDir
 * @param {number} [options.attempts]
 * @param {string|null} [options.storageStatePath]
 */
export async function runPipeline({ sources, outDir, attempts = 3, storageStatePath = null }) {
  const startedAt = new Date();
  const storageState = await readStorageState(storageStatePath);
  // Before the browser starts, so that it does not inherit the secrets.
  const exits = takeProxies();
  await hideAddresses(exits);
  const deadExits = new Set();

  let session;
  try {
    session = await createSession({ storageState });
  } catch (err) {
    // Browser could not even start — still refresh statuses without losing data.
    log.error('browser launch failed; preserving previous data for all sources', {
      message: err && err.message,
    });
    const docs = [];
    const summaries = [];
    const events = [];
    for (const adapter of sources) {
      const previous = await loadDocument(outDir, adapter.id);
      const candidate = buildFailureDocument(adapter, previous, STATUS.PARSE_ERROR, err && err.message);
      const { doc, changed } = await persistDocument(outDir, candidate, previous);
      await writeBadge(outDir, doc);
      docs.push(doc);
      summaries.push(summarize(doc, changed));
      events.push(eventOf(doc, previous, changed));
    }
    await persistIndex(outDir, docs);
    await writeStatusBadge(outDir, startedAt, summaries);
    await writeRunLog(outDir, startedAt, summaries, false);
    await notify(events);
    return { docs, allOk: false };
  }

  const docs = [];
  const summaries = [];
  const events = [];
  try {
    for (const adapter of sources) {
      const previous = await loadDocument(outDir, adapter.id);
      const viaProxy = Boolean(adapter.needsUkrainianIp) && exits.length > 0;
      if (viaProxy && isRecentlyRead(previous)) {
        log.info('source skipped, read recently', { source: adapter.id });
        docs.push(previous);
        summaries.push(summarize(previous, false));
        continue;
      }
      let candidate;
      try {
        const retryUntil = startedAt.getTime() + RETRY_BUDGET_MS;
        const raw = viaProxy
          ? await fetchViaProxies(session, adapter, exits, { dead: deadExits, retryUntil })
          : await fetchWithRetry(session.context, adapter, { attempts, retryUntil });
        const parsed = adapter.parse(raw);
        candidate = buildSuccessDocument(adapter, parsed, raw);
        log.info('source collected', { source: adapter.id, groups: parsed.groups.length });
      } catch (err) {
        const code = err instanceof CollectError ? err.code : STATUS.PARSE_ERROR;
        candidate = buildFailureDocument(adapter, previous, code, err && err.message);
        log.error('source failed; kept previous data', {
          source: adapter.id,
          code,
          hadPrevious: Boolean(previous),
        });
      }
      // A proxied source is read rarely, so its every read may stamp the banner.
      const { doc, changed } = await persistDocument(outDir, candidate, previous, viaProxy ? { refreshMs: 0 } : undefined);
      await writeBadge(outDir, doc);
      docs.push(doc);
      summaries.push(summarize(doc, changed));
      events.push(eventOf(doc, previous, changed));
    }
    if (storageStatePath) await session.saveState(storageStatePath).catch(() => {});
  } finally {
    await session.close();
  }

  await persistIndex(outDir, docs);
  const allOk = docs.every((doc) => doc.status.ok);
  await writeStatusBadge(outDir, startedAt, summaries);
  await writeRunLog(outDir, startedAt, summaries, allOk);
  await notify(events);
  return { docs, allOk };
}

/**
 * Save a document, keeping the previous one when nothing but the timestamp
 * changed. The DTEK banner (`notice`) may rewrite the file but is never a
 * `changed` — so it triggers no notification and no log entry.
 */
async function persistDocument(outDir, candidate, previous, noticeOptions) {
  const reconciled = reconcileDocument(candidate, previous);
  const changed = reconciled !== previous;
  const doc = applyNotice(reconciled, candidate.notice, previous, noticeOptions);
  await saveDocument(outDir, doc);
  return { doc, changed };
}

/** Write the index only when the source set/state actually changed. */
async function persistIndex(outDir, docs) {
  const previous = await loadIndex(outDir);
  const index = reconcileIndex(buildIndex(docs), previous);
  await writeIndex(outDir, index);
}

/**
 * Write the overall "last updated" badge (run time + ok count).
 *
 * The run time is rounded down to the hour on purpose: at minute precision the
 * badge changed on every poll, and since the data branch commits every change,
 * that alone produced a commit per run. Hourly granularity is plenty for a
 * README badge and keeps uneventful runs commit-free.
 */
async function writeStatusBadge(outDir, startedAt, summaries) {
  const stamp = toKyivIso(startedAt).slice(0, 13).replace('T', ' ') + ':00';
  const okCount = summaries.filter((s) => s.ok).length;
  await writeOverallBadge(outDir, buildOverallBadge({ stamp, okCount, total: summaries.length }));
}

/** Append one entry to the run-history log. */
async function writeRunLog(outDir, startedAt, sources, ok) {
  await appendRunLog(outDir, {
    runAt: toKyivIso(startedAt),
    durationMs: Date.now() - startedAt.getTime(),
    ok,
    changed: sources.some((s) => s.changed),
    sources,
  });
}
