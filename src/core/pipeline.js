/**
 * Orchestration: for each source — fetch (with retries) → parse → build a
 * document → write it. One failing source never aborts the others: its published
 * document stays as it is, and only after several failed runs in a row becomes a
 * failure document that preserves the last good data. Every run also appends an
 * entry to the run log so the data branch carries its own history.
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
  saveHidden,
  writeIndex,
  writeBadge,
  buildOverallBadge,
  writeOverallBadge,
  appendRunLog,
} from './publish.js';
import { loadState, saveState, pickRoute, track, lookupDue, trackHidden, SOURCE_MISSES, PROXY_MISSES } from './rotation.js';
import { buildNotifications, buildHiddenMessage, sendNotifications, summarizeChange } from './notify.js';
import { STATUS } from './schema.js';
import { toKyivIso } from './time.js';
import { log } from './logger.js';

/**
 * Retries are allowed only this long into a run; later sources get one attempt.
 * CI kills the job at 30 min, before anything is published, so three DTEK sources
 * failing 3×3 min each used to lose the healthy sources' data too (2026-12-29).
 */
const RETRY_BUDGET_MS = Number(process.env.COLLECT_RETRY_BUDGET_MS || 8 * 60 * 1000);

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

function eventOf(adapter, doc, previous, changed) {
  // Did the operator's own "last updated" label move? At day rollover the rolling
  // horizon re-dates the schedule (so `changed` is true) even though the operator
  // published nothing new — in that case sourceUpdatedAt is unchanged and we must
  // NOT fire an "оновлено" notification. `null` label ⇒ can't gate ⇒ treat as changed.
  const now = doc.status.sourceUpdatedAt;
  const sourceUpdatedChanged = !previous || now == null || previous.status.sourceUpdatedAt !== now;
  return {
    id: doc.source.id,
    sameAs: adapter.sameAs,
    name: doc.source.name,
    changed,
    sourceUpdatedChanged,
    prevOk: previous ? previous.status.ok : null,
    nowOk: doc.status.ok,
    code: doc.status.code,
    // A failure document keeps the `updatedAt` of the run that published it.
    failedSince: previous && !previous.status.ok ? previous.updatedAt : null,
    groups: doc.groups.length,
    sourceUpdatedAt: now,
    // Only meaningful for a healthy run that actually changed; otherwise unused.
    changeSummary: changed && doc.status.ok ? summarizeChange(previous, doc) : '',
  };
}

async function notify(events, proxyEvent, hidden) {
  const configured = Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
  try {
    const messages = [...buildNotifications(events, proxyEvent), ...hidden.map(buildHiddenMessage)];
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
 * @param {string|null} [options.statePath] see rotation.js
 * @param {typeof createSession} [options.openSession] replaced in tests
 */
export async function runPipeline({ sources, outDir, attempts = 3, storageStatePath = null, statePath = null, openSession = createSession }) {
  const startedAt = new Date();
  const storageState = await readStorageState(storageStatePath);
  // Before the browser starts, so that it does not inherit the secrets.
  const exits = takeProxies();
  await hideAddresses(exits);
  const state = await loadState(statePath);
  const route = pickRoute(state, exits);
  const health = { dead: new Set() };
  log.info('run', { route });

  let session;
  let launchError;
  try {
    session = await openSession({ storageState });
  } catch (err) {
    log.error('browser launch failed; no source can be read', { message: err && err.message });
    launchError = err || new Error('browser launch failed');
  }

  const docs = [];
  const summaries = [];
  const events = [];
  const hidden = [];
  try {
    for (const adapter of sources) {
      const previous = await loadDocument(outDir, adapter.id);
      const sourceRoute = adapter.rotate ? route : 'direct';
      if (previous && sourceRoute === 'spare' && state.readByMain.includes(adapter.id)) {
        log.info('source skipped, the main proxy has just read it', { source: adapter.id });
        docs.push(previous);
        summaries.push(summarize(previous, false));
        continue;
      }
      let candidate;
      const trap = { due: lookupDue(state, adapter.id), seen: false, found: null };
      const source = { ...adapter, fetch: (page) => adapter.fetch(page, { trap }) };
      try {
        if (launchError) throw launchError;
        const retryUntil = startedAt.getTime() + RETRY_BUDGET_MS;
        const raw =
          sourceRoute === 'direct'
            ? await fetchWithRetry(session.context, source, { attempts: adapter.rotate ? 1 : attempts, retryUntil })
            : await fetchViaProxies(session, source, exits.filter((e) => e.name === route), { health, retryUntil });
        const parsed = adapter.parse(raw);
        candidate = buildSuccessDocument(adapter, parsed, raw);
        log.info('source collected', { source: adapter.id, groups: parsed.groups.length });
      } catch (err) {
        const code = err instanceof CollectError ? err.code : STATUS.PARSE_ERROR;
        candidate = buildFailureDocument(adapter, previous, code, err && err.message);
      }
      const ok = candidate.status.ok;
      if (trackHidden(state, adapter.id, trap, ok)) hidden.push({ adapter, found: trap.found });
      if (trap.found) {
        const { reason, dates, updatedAt } = trap.found.lookup;
        log.warn('page has no schedule, asked the address search', { source: adapter.id, reason, dates, updatedAt });
        await saveHidden(outDir, adapter, trap.found);
      }
      const { misses } = track(state, adapter.id, ok, SOURCE_MISSES);
      if (sourceRoute === 'main') {
        state.readByMain = state.readByMain.filter((id) => id !== adapter.id).concat(ok ? adapter.id : []);
      }
      if (!ok) {
        log.warn('source not read; keeping previous data', {
          source: adapter.id,
          code: candidate.status.code,
          misses,
          hadPrevious: Boolean(previous),
        });
        // Not a full circle yet, or already published as failed: nothing new to say.
        if (previous && (misses < SOURCE_MISSES || !previous.status.ok)) candidate = previous;
      }
      const { doc, changed } = await persistDocument(outDir, candidate, previous);
      await writeBadge(outDir, doc);
      docs.push(doc);
      summaries.push(summarize(doc, changed));
      events.push(eventOf(adapter, doc, previous, changed));
    }
    if (session && storageStatePath) await session.saveState(storageStatePath).catch(() => {});
  } finally {
    await session?.close();
  }

  let proxyEvent = null;
  if (health.opened || health.reason) {
    const { lost, back } = track(state, `proxy:${route}`, Boolean(health.opened), PROXY_MISSES);
    if (lost || back) proxyEvent = { route, ok: back, reason: health.reason };
  }
  await saveState(statePath, state);

  await persistIndex(outDir, docs);
  const allOk = docs.every((doc) => doc.status.ok);
  await writeStatusBadge(outDir, startedAt, summaries);
  await writeRunLog(outDir, startedAt, summaries, allOk);
  await notify(events, proxyEvent, hidden);
  return { docs, allOk };
}

/**
 * Save a document, keeping the previous one when nothing but the timestamp
 * changed. The DTEK banner (`notice`) may rewrite the file but is never a
 * `changed` — so it triggers no notification and no log entry.
 */
async function persistDocument(outDir, candidate, previous) {
  const reconciled = reconcileDocument(candidate, previous);
  const changed = reconciled !== previous;
  const doc = applyNotice(reconciled, candidate.notice, previous);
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
