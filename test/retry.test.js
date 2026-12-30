import test from 'node:test';
import assert from 'node:assert/strict';

import { fetchWithRetry } from '../src/core/browser.js';

const context = { newPage: async () => ({ close: async () => {} }) };
const failing = () => {
  const adapter = { id: 'x', calls: 0, fetch: async () => { adapter.calls += 1; throw new Error('boom'); } };
  return adapter;
};

test('fetchWithRetry uses every attempt within the retry budget', async () => {
  const adapter = failing();
  await assert.rejects(fetchWithRetry(context, adapter, { attempts: 2, backoffMs: 0, retryUntil: Date.now() + 60000 }));
  assert.equal(adapter.calls, 2);
});

test('fetchWithRetry still makes one attempt, but no retries, past the budget', async () => {
  const adapter = failing();
  await assert.rejects(fetchWithRetry(context, adapter, { attempts: 3, backoffMs: 0, retryUntil: Date.now() - 1 }));
  assert.equal(adapter.calls, 1);
});
