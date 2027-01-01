import { chromium, type Browser, type Page, type Route } from 'playwright-core';
import { config } from '../config.js';
import {
  assertSafeUrl,
  AsyncSemaphore,
  CrawlBlockedError,
} from '../net/guard.js';
import {
  DomainRateLimiter,
  looksLikeWafChallenge,
  RobotsCache,
} from './robots.js';
import {
  classifyHostSourceType,
  isCrawlableSourceType,
  isFirstPartyOrderingUrl,
  isRejectedDomain,
} from '../discover/hostPolicy.js';
import {
  extractMenuImageUrls,
  extractPdfLinks,
  selectMenuSubLinks,
} from '../discover/menuLinks.js';

export interface PlaywrightFetchOutcome {
  finalUrl: string;
  renderedText: string;
  interceptedMenuJsonText: string;
  html: string;
  discoveredPdfUrls: string[];
  discoveredImageUrls: string[];
  discoveredMenuUrls: string[];
}

export function classifyPlaywrightNavigationError(
  err: unknown,
  url: string,
): CrawlBlockedError {
  if (err instanceof CrawlBlockedError) {
    return err;
  }
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err);
  const cause =
    err && typeof err === 'object' && 'cause' in err
      ? (err as { cause?: { code?: unknown; message?: unknown } }).cause
      : undefined;
  const code =
    typeof cause?.code === 'string'
      ? cause.code
      : err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
        ? ((err as { code?: string }).code ?? '')
        : '';
  const combined = `${name} ${msg} ${code} ${typeof cause?.message === 'string' ? cause.message : ''}`;

  if (
    /TimeoutError|AbortError|timeout|ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT/i.test(
      combined,
    )
  ) {
    return new CrawlBlockedError(
      'timeout',
      `Playwright timeout navigating to ${url}: ${code || msg || name}`,
    );
  }
  if (/ERR_NAME_NOT_RESOLVED|ENOTFOUND|EAI_NONAME|NXDOMAIN/i.test(combined)) {
    return new CrawlBlockedError(
      'dead_domain',
      `Playwright DNS error navigating to ${url}: ${code || msg || name}`,
    );
  }
  if (
    /ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_CONNECTION_REFUSED|ERR_CONNECTION_ABORTED|ERR_HTTP2_PROTOCOL_ERROR|ERR_EMPTY_RESPONSE|ERR_SSL_|ERR_CERT_|ERR_SOCKET_|ECONNRESET|ECONNREFUSED/i.test(
      combined,
    )
  ) {
    return new CrawlBlockedError(
      'probe_blocked',
      `Playwright network error navigating to ${url}: ${code || msg || name}`,
    );
  }
  return new CrawlBlockedError(
    'unknown_error',
    `Playwright navigation error at ${url}: ${msg || name}`,
  );
}

let sharedBrowser: Browser | null = null;
let browserPagesServed = 0;
let browserLaunchPromise: Promise<Browser> | null = null;
const playwrightSemaphore = new AsyncSemaphore(config.playwrightConcurrency);

async function getBrowser(): Promise<Browser> {
  if (sharedBrowser && sharedBrowser.isConnected()) {
    return sharedBrowser;
  }
  if (!browserLaunchPromise) {
    browserLaunchPromise = chromium
      .launch({
        headless: true,
        executablePath: config.chromiumExecutablePath,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
        ],
      })
      .then((b) => {
        sharedBrowser = b;
        browserPagesServed = 0;
        browserLaunchPromise = null;
        return b;
      })
      .catch((err) => {
        browserLaunchPromise = null;
        throw err;
      });
  }
  return browserLaunchPromise;
}

export async function closePlaywrightBrowser(): Promise<void> {
  if (sharedBrowser) {
    const b = sharedBrowser;
    sharedBrowser = null;
    browserPagesServed = 0;
    await b.close().catch(() => {});
  }
}

/**
 * Heuristically extracts dish-like items from intercepted XHR/fetch JSON
 * payloads returned by Menufy, Toast, Square, Clover, BentoBox, Popmenu, ChowNow, etc.
 */
export function extractDishesFromJsonPayload(payload: unknown): string[] {
  const lines: string[] = [];
  const visited = new Set<object>();

  const walk = (node: unknown, currentSection = '', depth = 0): void => {
    if (depth > 12 || !node || typeof node !== 'object') return;
    if (visited.has(node as object)) return;
    visited.add(node as object);

    if (Array.isArray(node)) {
      for (const el of node) walk(el, currentSection, depth + 1);
      return;
    }

    const obj = node as Record<string, unknown>;
    const nameCandidate =
      typeof obj.name === 'string'
        ? obj.name
        : typeof obj.title === 'string'
          ? obj.title
          : typeof obj.itemName === 'string'
            ? obj.itemName
            : typeof obj.dishName === 'string'
              ? obj.dishName
              : '';

    const childListKey = [
      'items',
      'menuItems',
      'menu_items',
      'products',
      'dishes',
      'entries',
    ].find((k) => Array.isArray(obj[k]) && (obj[k] as unknown[]).length > 0);

    if (childListKey && nameCandidate.trim()) {
      const nextSec = nameCandidate.trim();
      lines.push(`\n## ${nextSec}`);
      walk(obj[childListKey], nextSec, depth + 1);
      return;
    }

    const rawPrice =
      obj.price ??
      obj.basePrice ??
      obj.base_price ??
      obj.unitPrice ??
      obj.priceMoney ??
      obj.displayPrice ??
      obj.formattedPrice;

    const desc =
      typeof obj.description === 'string'
        ? obj.description.trim()
        : typeof obj.shortDescription === 'string'
          ? obj.shortDescription.trim()
          : '';

    let priceStr = '';
    if (typeof rawPrice === 'number' && Number.isFinite(rawPrice) && rawPrice > 0) {
      const dollars =
        Number.isInteger(rawPrice) && rawPrice >= 100
          ? rawPrice / 100
          : rawPrice;
      if (dollars > 0 && dollars < 500) {
        priceStr = `$${dollars.toFixed(2)}`;
      }
    } else if (typeof rawPrice === 'string' && rawPrice.trim()) {
      priceStr = rawPrice.trim();
    } else if (
      rawPrice &&
      typeof rawPrice === 'object' &&
      typeof (rawPrice as Record<string, unknown>).amount === 'number'
    ) {
      const amt = (rawPrice as Record<string, unknown>).amount as number;
      if (amt > 0 && amt < 50_000) {
        priceStr = `$${(amt / 100).toFixed(2)}`;
      }
    }

    if (
      nameCandidate.trim().length >= 2 &&
      nameCandidate.trim().length <= 140 &&
      (priceStr || (desc.length >= 10 && desc.length <= 400))
    ) {
      lines.push(
        [nameCandidate.trim(), priceStr, desc].filter(Boolean).join(' — '),
      );
      return;
    }

    for (const val of Object.values(obj)) {
      if (val && typeof val === 'object') {
        walk(val, currentSection, depth + 1);
      }
    }
  };

  walk(payload);
  return lines;
}

export interface CollectPageMenuOutcomeOptions {
  navTimeoutMs?: number;
  networkIdleTimeoutMs?: number;
  settleMs?: number;
  blockMediaAndFonts?: boolean;
  skipSsrfCheck?: boolean;
  maxClicks?: number;
  mapNavigationError?: (err: unknown, url: string) => Error;
}

export async function collectPageMenuOutcome(
  page: Page,
  url: string,
  opts: CollectPageMenuOutcomeOptions = {},
): Promise<PlaywrightFetchOutcome> {
  const navTimeoutMs = opts.navTimeoutMs ?? config.playwrightTimeoutMs;
  const networkIdleTimeoutMs = opts.networkIdleTimeoutMs ?? 6500;
  const settleMs = opts.settleMs ?? 1200;
  const blockMediaAndFonts = opts.blockMediaAndFonts !== false;
  const skipSsrfCheck = opts.skipSsrfCheck === true;
  const maxClicks = opts.maxClicks ?? 6;
  const mapNavigationError =
    opts.mapNavigationError ?? classifyPlaywrightNavigationError;

  const jsonSnippets: string[] = [];
  const discoveredMenuUrls = new Set<string>();

  const recordDiscoveredUrl = (candidate: string) => {
    if (!candidate || candidate === url) return;
    try {
      const u = new URL(candidate);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
      if (isRejectedDomain(u.toString())) return;
      const st = classifyHostSourceType(u.toString());
      if (isCrawlableSourceType(st)) {
        discoveredMenuUrls.add(u.toString());
      }
    } catch {
      // ignore
    }
  };

  const context =
    typeof page.context === 'function' ? page.context() : null;

  // Capture popup tabs opened by JS "Order Online" / "Ordering" buttons (e.g. Toast/Square)
  const popupHandler = async (popup: Page) => {
    try {
      await popup
        .waitForLoadState('domcontentloaded', { timeout: 5000 })
        .catch(() => {});
      const popupUrl = popup.url();
      if (popupUrl && popupUrl !== 'about:blank') {
        recordDiscoveredUrl(popupUrl);
      }
    } finally {
      await popup.close().catch(() => {});
    }
  };

  const routeHandler = (route: Route) => {
    const rt = route.request().resourceType();
    if (rt === 'media' || rt === 'font') {
      return route.abort();
    }
    return route.continue();
  };

  const responseHandler = async (response: {
    headers: () => Record<string, string>;
    url: () => string;
    text: () => Promise<string>;
  }) => {
    try {
      const ct = (response.headers()['content-type'] ?? '').toLowerCase();
      if (!ct.includes('application/json') && !ct.includes('+json')) return;
      const reqUrl = response.url();
      if (
        /(google-analytics|sentry|segment|facebook|doubleclick|gtag)/i.test(
          reqUrl,
        )
      ) {
        return;
      }
      const len = Number(response.headers()['content-length'] ?? '0');
      if (len > 4_000_000) return;
      const body = await response.text();
      if (body.length < 200 || body.length > 4_000_000) return;
      if (!/(menu|item|dish|product|category|price|entree)/i.test(body)) return;
      const parsedJson = JSON.parse(body);
      const extracted = extractDishesFromJsonPayload(parsedJson);
      if (extracted.length >= 5) {
        jsonSnippets.push(extracted.join('\n'));
      }
    } catch {
      // ignore
    }
  };

  let routeAttached = false;
  let popupAttached = false;
  let responseAttached = false;

  try {
    if (context && typeof context.on === 'function') {
      context.on('page', popupHandler);
      popupAttached = true;
    }

    if (blockMediaAndFonts && typeof page.route === 'function') {
      await page.route('**/*', routeHandler);
      routeAttached = true;
    }

    if (typeof page.on === 'function') {
      page.on('response', responseHandler);
      responseAttached = true;
    }

    let navRes: Awaited<ReturnType<typeof page.goto>>;
    try {
      navRes = await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: navTimeoutMs,
      });
    } catch (err) {
      throw mapNavigationError(err, url);
    }

    const finalUrl = page.url();
    if (!skipSsrfCheck) {
      await assertSafeUrl(finalUrl);
    }

    await page
      .waitForLoadState('networkidle', { timeout: networkIdleTimeoutMs })
      .catch(() => {});
    if (settleMs > 0) {
      await page.waitForTimeout(settleMs);
    }

    const status = navRes?.status() ?? 200;
    const navHeaders = navRes?.headers();
    let html = await page.content();

    if (looksLikeWafChallenge(status, html, navHeaders)) {
      throw new CrawlBlockedError(
        'blocked_waf',
        `WAF / bot challenge detected in Playwright (HTTP ${status}) at ${finalUrl}`,
      );
    }

    const tabTexts: string[] = [];
    const mainText = await page.evaluate(() => {
      const clone = document.body?.cloneNode(true) as HTMLElement | null;
      if (!clone) return '';
      clone
        .querySelectorAll('script, style, noscript, svg')
        .forEach((el) => el.remove());
      return (clone.innerText || '').trim();
    });
    tabTexts.push(mainText);

    // Harvest any live rendered links pointing to first-party ordering hosts or menu pages
    for (const link of selectMenuSubLinks(
      finalUrl,
      html,
      config.maxMenuPagesPerRestaurant,
    )) {
      recordDiscoveredUrl(link.url);
    }

    // Click JS menu tabs AND multi-step Ordering / Order Online / View Menu buttons
    const interactiveLocators = page.locator(
      [
        '[role="tab"]',
        'button:has-text("Ordering")',
        'button:has-text("Order Online")',
        'button:has-text("Order Now")',
        'button:has-text("View Menu")',
        'button:has-text("Full Menu")',
        'button:has-text("Dinner")',
        'button:has-text("Lunch")',
        'button:has-text("Menu")',
        'button:has-text("Dessert")',
        'a:has-text("Ordering")',
        'a:has-text("Order Online")',
        'a:has-text("Order Now")',
      ].join(', '),
    );

    const clickCount = Math.min(
      await interactiveLocators.count().catch(() => 0),
      maxClicks,
    );
    for (let i = 0; i < clickCount; i++) {
      try {
        const el = interactiveLocators.nth(i);
        const visible = await el.isVisible().catch(() => false);
        if (!visible) continue;
        const label = ((await el.innerText()) || '').trim();
        if (
          !label ||
          label.length > 45 ||
          /(wine|beer|cocktail|bar|catering|gift|cart|checkout|login|sign in|doordash|ubereats|grubhub)/i.test(
            label,
          )
        ) {
          continue;
        }

        // If it's an anchor with an href, record it directly without even losing the current page
        const hrefAttr = await el.getAttribute('href').catch(() => null);
        if (
          hrefAttr &&
          !hrefAttr.startsWith('#') &&
          !hrefAttr.startsWith('javascript:')
        ) {
          const resolvedHref = new URL(hrefAttr, page.url()).toString();
          recordDiscoveredUrl(resolvedHref);
          if (isFirstPartyOrderingUrl(resolvedHref)) {
            continue;
          }
        }

        const beforeUrl = page.url();
        await el.click({ timeout: 2500 });
        await page.waitForTimeout(900);

        const afterUrl = page.url();
        if (afterUrl !== beforeUrl) {
          recordDiscoveredUrl(afterUrl);
          // Capture any newly revealed links on the navigated page too
          const navHtml = await page.content().catch(() => '');
          if (navHtml) {
            for (const link of selectMenuSubLinks(afterUrl, navHtml, 6)) {
              recordDiscoveredUrl(link.url);
            }
          }
          // Return to original page so remaining buttons can still be inspected
          await page
            .goto(finalUrl, { waitUntil: 'domcontentloaded', timeout: 8000 })
            .catch(() => {});
          continue;
        }

        // Same-page modal/dropdown/tab opened: harvest any newly revealed ordering links + text
        const afterHtml = await page.content().catch(() => '');
        if (afterHtml) {
          html = afterHtml;
          for (const link of selectMenuSubLinks(finalUrl, afterHtml, 8)) {
            recordDiscoveredUrl(link.url);
          }
        }
        const afterText = await page.evaluate(
          () => (document.body?.innerText || '').trim(),
        );
        if (afterText && afterText !== mainText) {
          tabTexts.push(`\n--- TAB: ${label} ---\n${afterText}`);
        }
      } catch {
        // Ignore unclickable controls
      }
    }

    const combinedDomText = dedupeTextBlocks(tabTexts).join('\n\n');
    const discoveredPdfUrls = extractPdfLinks(finalUrl, html);
    const isMenuUrl = /\/(menu|order|food)/i.test(finalUrl);
    const discoveredImageUrls = extractMenuImageUrls(finalUrl, html, isMenuUrl);

    return {
      finalUrl,
      renderedText: combinedDomText,
      interceptedMenuJsonText: Array.from(new Set(jsonSnippets)).join('\n\n'),
      html,
      discoveredPdfUrls,
      discoveredImageUrls,
      discoveredMenuUrls: Array.from(discoveredMenuUrls),
    };
  } finally {
    if (responseAttached && typeof page.off === 'function') {
      page.off('response', responseHandler);
    }
    if (popupAttached && context && typeof context.off === 'function') {
      context.off('page', popupHandler);
    }
    if (routeAttached && typeof page.unroute === 'function') {
      await page.unroute('**/*', routeHandler).catch(() => {});
    }
  }
}

export async function fetchWithPlaywright(
  url: string,
  rateLimiter: DomainRateLimiter,
  robots: RobotsCache,
): Promise<PlaywrightFetchOutcome> {
  const parsed = await assertSafeUrl(url);
  const allowed = await robots.isAllowed(url);
  if (!allowed) {
    throw new CrawlBlockedError(
      'blocked_robots',
      `Disallowed by robots.txt: ${url}`,
    );
  }
  await rateLimiter.wait(parsed.hostname);

  await playwrightSemaphore.acquire();
  let context: Awaited<ReturnType<Browser['newContext']>> | null = null;

  try {
    const browser = await getBrowser();
    browserPagesServed++;
    context = await browser.newContext({
      userAgent: config.browserUserAgent,
      viewport: { width: 1366, height: 900 },
      locale: 'en-US',
    });

    const page = await context.newPage();
    return await collectPageMenuOutcome(page, url, {
      blockMediaAndFonts: true,
    });
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
    const shouldRecycle =
      browserPagesServed >= config.playwrightRecycleEveryPages &&
      playwrightSemaphore.inFlight <= 1;
    if (shouldRecycle) {
      await closePlaywrightBrowser();
    }
    playwrightSemaphore.release();
  }
}

function dedupeTextBlocks(blocks: string[]): string[] {
  const seenLines = new Set<string>();
  const out: string[] = [];
  for (const b of blocks) {
    const lines = b.split('\n').map((l) => l.trim()).filter(Boolean);
    const fresh = lines.filter((l) => {
      if (seenLines.has(l)) return false;
      seenLines.add(l);
      return true;
    });
    if (fresh.length > 0) {
      out.push(fresh.join('\n'));
    }
  }
  return out;
}
