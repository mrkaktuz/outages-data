// Temporary: does the address search answer through the real route? Publishes nothing.
import { createSession, fetchViaProxies } from '../src/core/browser.js';
import { hideAddresses, takeProxies } from '../src/core/proxy.js';
import { lookupSchedule } from '../src/sources/dtek/lookup.js';
import krem from '../src/sources/dtek/dtek-krem.js';
import { log } from '../src/core/logger.js';

const exits = takeProxies();
await hideAddresses(exits);
const session = await createSession();
try {
  await fetchViaProxies(session, {
    ...krem,
    fetch: async (page) => {
      const raw = await krem.fetch(page);
      const found = await lookupSchedule(page, krem.address, '');
      const { fact, ...rest } = found?.lookup ?? {};
      const same = JSON.stringify(fact?.data) === JSON.stringify(raw.fact?.data);
      log.info('trial', { found: Boolean(found), ...rest, sameAsPage: same });
      return raw;
    },
  }, exits.filter((exit) => exit.name === 'main'));
} catch (err) {
  log.error('trial failed', { code: err?.code ?? null });
} finally {
  await session.close();
}
