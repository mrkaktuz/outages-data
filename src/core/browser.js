/**
 * Playwright session management and retry orchestration.
 *
 * The DTEK sites sit behind an Imperva Incapsula challenge that only clears
 * once the browser executes its JavaScript, and they sometimes ask the visitor
 * to "wait a few minutes" while data loads. A real Chromium with light stealth
 * tweaks plus a generous wait + retry loop handles both cases.
 */

import { chromium } from 'playwright';
import { log } from './logger.js';
import { STATUS } from './schema.js';
import { CollectError, toCollectError } from './errors.js';
import { checkExit, startForwarder } from './proxy.js';

export { CollectError };

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/**
 * Whether to run a real, on-screen browser. Imperva Incapsula fingerprints
 * headless Chromium and refuses to clear its JS challenge for it, so in CI we
 * launch headful under Xvfb (HEADFUL=1 + `xvfb-run`); locally we stay headless.
 */
const HEADFUL = process.env.HEADFUL === '1' || process.env.HEADFUL === 'true';

function applyStealth() {
  // Hide the automation flag Incapsula keys on.
  Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  Object.defineProperty(navigator, 'languages', { get: () => ['uk-UA', 'uk', 'en-US', 'en'] });
  // A plausible, non-empty plugin/mime set (headless has none).
  Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
  Object.defineProperty(navigator, 'mimeTypes', { get: () => [1, 2] });
  Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 });
  Object.defineProperty(navigator, 'deviceMemory', { get: () => 8 });
  if (!window.chrome) window.chrome = { runtime: {} };
  // Notifications permission query the way a real Chrome answers it.
  try {
    const query = navigator.permissions && navigator.permissions.query;
    if (query) {
      navigator.permissions.query = (params) =>
        params && params.name === 'notifications'
          ? Promise.resolve({ state: Notification.permission })
          : query(params);
    }
  } catch {
    /* ignore */
  }
  // Spoof the WebGL vendor/renderer (headless reports "Google SwiftShader").
  try {
    const getParameter = WebGLRenderingContext.prototype.getParameter;
    WebGLRenderingContext.prototype.getParameter = function (param) {
      if (param === 37445) return 'Intel Inc.'; // UNMASKED_VENDOR_WEBGL
      if (param === 37446) return 'Intel Iris OpenGL Engine'; // UNMASKED_RENDERER_WEBGL
      return getParameter.call(this, param);
    };
  } catch {
    /* ignore */
  }
}

/** Not needed to read a schedule; skipped to spare the owner's traffic. */
const PROXY_SKIP_TYPES = new Set(['image', 'media', 'font', 'stylesheet']);
/** The sites' own scripts: 2/3 of the traffic, while the schedule is in the HTML itself. */
const PROXY_SKIP_SCRIPTS = /\/(js|assets|dist)\//;

/**
 * Open a browser context. Pass a `storageState` to reuse cleared-challenge
 * cookies between runs and reduce how often the challenge reappears.
 */
export async function createSession({ storageState } = {}) {
  const browser = await chromium.launch({
    headless: !HEADFUL,
    // Optional override for environments with a pre-provisioned Chromium.
    executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
      '--start-maximized',
    ],
  });
  log.info('browser launched', { headful: HEADFUL });
  const openContext = async (options) => {
    const opened = await browser.newContext({
      locale: 'uk-UA',
      timezoneId: 'Europe/Kyiv',
      userAgent: USER_AGENT,
      viewport: { width: 1366, height: 768 },
      ...options,
    });
    await opened.addInitScript(applyStealth);
    return opened;
  };
  const context = await openContext({ storageState: storageState || undefined });
  const proxied = [];

  return {
    context,
    /** A context whose traffic goes through `exit`, and only to `host`. */
    openProxied: async (exit, host) => {
      const forwarder = await startForwarder(exit, (name) => name === host);
      const entry = { exit, forwarder, context: null };
      proxied.push(entry);
      entry.context = await openContext({ proxy: { server: forwarder.server } });
      await entry.context.route('**/*', (route) => {
        const request = route.request();
        const { pathname } = new URL(request.url());
        // Imperva's challenge needs its script and reports back through an "image".
        const skip =
          !pathname.includes('_Incapsula_') &&
          (PROXY_SKIP_TYPES.has(request.resourceType()) ||
            (request.resourceType() === 'script' && PROXY_SKIP_SCRIPTS.test(pathname)));
        return (skip ? route.abort() : route.continue()).catch(() => {});
      });
      return entry.context;
    },
    // Only the direct context: cookies obtained through a proxy are not cached.
    saveState: (path) => context.storageState({ path }),
    close: async () => {
      for (const entry of proxied) {
        await entry.context?.close().catch(() => {});
        await entry.forwarder.close();
        log.info('proxy traffic', { exit: entry.exit.name, ...entry.forwarder.stats });
      }
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
    },
  };
}

/**
 * Run `adapter.fetch` against a fresh page, retrying with exponential backoff.
 * Throws the last {@link CollectError} when every attempt fails. Past `retryUntil`
 * (epoch ms) no further attempt starts, so slow sources can't eat the whole run.
 *
 * @param {import('playwright').BrowserContext} context
 * @param {import('./schema.js').SourceAdapter} adapter
 */
export async function fetchWithRetry(context, adapter, { attempts = 3, backoffMs = 4000, retryUntil = Infinity } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const page = await context.newPage();
    try {
      log.info('fetch attempt', { source: adapter.id, attempt });
      const raw = await adapter.fetch(page);
      return raw;
    } catch (err) {
      lastError = toCollectError(err);
      log.warn('fetch attempt failed', {
        source: adapter.id,
        attempt,
        code: lastError.code,
        message: lastError.message,
      });
    } finally {
      await page.close().catch(() => {});
    }
    if (lastError.retryable === false || Date.now() >= retryUntil) break;
    if (attempt < attempts) {
      const delay = backoffMs * attempt + Math.floor(Math.random() * 1000);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError;
}

/**
 * Fetch a source through the exits of one proxy, in order. The next exit is tried
 * only when this one is unusable (down, drops the connection, or the site refuses
 * it), not when the page opened without data.
 * Exits found dead are added to `health.dead`, so the next source skips them;
 * `health.opened` tells whether any tunnel opened, `health.reason` why not.
 */
export async function fetchViaProxies(session, adapter, exits, { health = { dead: new Set() }, retryUntil = Infinity, check = checkExit } = {}) {
  const host = new URL(adapter.url).hostname;
  let lastError = new CollectError(STATUS.TIMEOUT, 'no proxy is available');
  let tried = 0;
  for (const exit of exits) {
    if (health.dead.has(exit)) continue;
    if (tried > 0 && Date.now() >= retryUntil) break;
    const reason = await check(exit, host);
    if (reason) {
      log.warn('proxy unavailable', { source: adapter.id, exit: exit.name, reason });
      // 403: the proxy works but does not let this one site through.
      if (reason === 'HTTP 403') continue;
      health.dead.add(exit);
      health.reason = reason;
      continue;
    }
    health.opened = true;
    tried += 1;
    log.info('fetching through proxy', { source: adapter.id, exit: exit.name });
    const context = await session.openProxied(exit, host);
    try {
      return await fetchWithRetry(context, adapter, { attempts: 1 });
    } catch (err) {
      lastError = err;
      if (!err.network && err.code !== STATUS.WAF_BLOCKED) break;
    }
  }
  throw lastError;
}
