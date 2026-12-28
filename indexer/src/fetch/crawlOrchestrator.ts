import fs from 'node:fs';
import { config } from '../config.js';
import type { MenuStore } from '../db/store.js';
import {
  classifyHostSourceType,
  getRegistrableHost,
  isCrawlableSourceType,
  isLinkHubUrl,
  isSpaLikelyUrl,
} from '../discover/hostPolicy.js';
import { normalizeBrandKey } from '../seed/filters.js';
import {
  extractMenuImageUrls,
  extractPdfLinks,
  selectMenuSubLinks,
} from '../discover/menuLinks.js';
import type { BudgetTracker } from '../utils/budget.js';
import { sha256 } from '../utils/text.js';
import {
  CrawlBlockedError,
  DomainRateLimiter,
  RobotsCache,
} from './robots.js';
import { fetchStatic } from './staticFetcher.js';
import { closePlaywrightBrowser, fetchWithPlaywright } from './playwrightFetcher.js';
import { closeVisionOcrClient, ocrImageFile, ocrPdfFile } from './visionOcr.js';
import type {
  FailureTaxonomy,
  FetchTier,
  HostSourceType,
  RestaurantRecord,
} from '../types.js';

export interface CrawlStageSummary {
  processed: number;
  succeeded: number;
  clonedFromSibling: number;
  failed: number;
  snapshotsSaved: number;
  ocrPagesProcessed: number;
  byTier: Record<string, number>;
  byFailure: Record<string, number>;
}

function computeBrandDomainKey(
  r: Pick<RestaurantRecord, 'name' | 'website_url' | 'source_type'>,
): string | null {
  if (!r.website_url || r.source_type !== 'official_site') return null;
  const brand = normalizeBrandKey(r.name);
  if (brand.length < 4) return null;
  try {
    const host = getRegistrableHost(new URL(r.website_url).hostname);
    return host && host.includes('.') ? `${brand}::${host}` : null;
  } catch {
    return null;
  }
}

function textLooksLikeMenu(text: string): boolean {
  if (text.length < 180) return false;
  const priceHits = (text.match(/\$\s*\d{1,3}(?:\.\d{2})?/g) ?? []).length;
  const lineCount = text.split('\n').filter((l) => l.trim().length > 2).length;
  return priceHits >= 3 || (lineCount >= 12 && text.length >= 450);
}

interface SingleRestaurantCrawlResult {
  snapshotsSaved: number;
  ocrPagesProcessed: number;
  tiersUsed: FetchTier[];
  failureTaxonomy?: FailureTaxonomy;
  failureMessage?: string;
}

function buildDirectMenuProbes(rawUrl: string): string[] {
  try {
    const u = new URL(rawUrl);
    const httpsOrigin = `https://${u.host}`;
    const probes: string[] = [];
    if (u.pathname !== '/' && u.pathname !== '') {
      probes.push(`${httpsOrigin}/`);
    }
    probes.push(
      `${httpsOrigin}/menu`,
      `${httpsOrigin}/menus`,
      `${httpsOrigin}/restaurantmenu/`,
      `${httpsOrigin}/order`,
    );
    return Array.from(new Set(probes));
  } catch {
    return [];
  }
}

async function crawlSingleRestaurant(
  store: MenuStore,
  restaurant: RestaurantRecord,
  rateLimiter: DomainRateLimiter,
  robots: RobotsCache,
  budget: BudgetTracker,
  keepMedia: boolean,
  deadlineMs: number,
  onProgress?: (msg: string) => void,
): Promise<SingleRestaurantCrawlResult> {
  const deadlineAt = Date.now() + deadlineMs;
  // Never crawl third-party marketplaces (DoorDash/UberEats/Grubhub/Yelp/Facebook)
  const primaryUrl = restaurant.website_url;
  const primaryType = primaryUrl
    ? (restaurant.source_type ?? classifyHostSourceType(primaryUrl))
    : null;

  if (!primaryUrl || !isCrawlableSourceType(primaryType)) {
    return {
      snapshotsSaved: 0,
      ocrPagesProcessed: 0,
      tiersUsed: [],
      failureTaxonomy: restaurant.fallback_url ? 'marketplace_only' : 'no_website',
      failureMessage: restaurant.fallback_url
        ? `Only third-party marketplace fallback available (${restaurant.fallback_url})`
        : 'No crawlable website URL',
    };
  }

  let snapshotsSaved = 0;
  let ocrPagesProcessed = 0;
  let ocrBudgetRemaining = config.maxOcrPagesPerRestaurant;
  const tiersUsed = new Set<FetchTier>();
  let primaryTaxonomy: FailureTaxonomy | undefined;
  let primaryErrorMsg: string | undefined;

  const saveSnapshot = (params: {
    sourceUrl: string;
    sourceType: HostSourceType;
    tier: FetchTier;
    text: string;
    cachePath?: string;
    pageCount?: number;
  }) => {
    const cleaned = params.text.trim();
    if (cleaned.length < 80) return;
    // Never persist pure Linktree hub text as a menu snapshot (we follow its child links instead)
    if (params.sourceType === 'link_hub') return;
    store.upsertSnapshot({
      restaurant_id: restaurant.id,
      source_url: params.sourceUrl,
      source_type: params.sourceType,
      fetch_tier: params.tier,
      raw_text: cleaned,
      content_hash: sha256(cleaned),
      cache_path: params.cachePath ?? null,
      page_count: params.pageCount ?? 1,
    });
    snapshotsSaved++;
    tiersUsed.add(params.tier);
  };

  const visitedUrls = new Set<string>();
  const queue: Array<{
    url: string;
    depth: number;
    isMenuTarget: boolean;
    isProbe?: boolean;
  }> = [
    {
      url: primaryUrl,
      depth: 0,
      isMenuTarget: /\/(menu|menus|restaurantmenu|order|food)|\.pdf/i.test(primaryUrl),
    },
  ];
  let pagesVisited = 0;
  let addedDirectProbes = false;

  const maybeEnqueueDirectProbes = () => {
    if (addedDirectProbes || primaryType !== 'official_site') return;
    addedDirectProbes = true;
    for (const probeUrl of buildDirectMenuProbes(primaryUrl)) {
      if (!visitedUrls.has(probeUrl)) {
        queue.push({
          url: probeUrl,
          depth: 0,
          isMenuTarget: /\/(menu|order)/i.test(probeUrl),
          isProbe: true,
        });
      }
    }
  };

  // Allow up to maxMenuPages + 4 visits to accommodate depth-2 location/ordering hops
  const maxVisits = config.maxMenuPagesPerRestaurant + 4;

  while (queue.length > 0 && pagesVisited < maxVisits) {
    if (Date.now() >= deadlineAt) {
      if (snapshotsSaved === 0 && !primaryTaxonomy) {
        primaryTaxonomy = 'timeout';
        primaryErrorMsg = `Per-restaurant crawl deadline (${Math.round(deadlineMs / 1000)}s) exceeded`;
      }
      break;
    }
    const item = queue.shift()!;
    if (visitedUrls.has(item.url)) continue;

    const currentSourceType = classifyHostSourceType(item.url);
    if (!isCrawlableSourceType(currentSourceType)) continue;

    visitedUrls.add(item.url);
    pagesVisited++;

    const preferPlaywrightFirst = isSpaLikelyUrl(item.url);
    const onLinkHub = isLinkHubUrl(item.url);

    try {
      let htmlForDiscovery = '';
      let finalUrl = item.url;
      let capturedCleanText = false;
      const pwDiscoveredLinks: string[] = [];

      // Tier 1: Static HTTP + Cheerio + pdf-parse
      if (!preferPlaywrightFirst) {
        const staticRes = await fetchStatic(
          restaurant.id,
          item.url,
          rateLimiter,
          robots,
        );
        finalUrl = staticRes.finalUrl;
        visitedUrls.add(finalUrl);

        if (staticRes.kind === 'pdf') {
          if (!staticRes.needsVisionOcr && staticRes.text.length >= 200) {
            saveSnapshot({
              sourceUrl: finalUrl,
              sourceType: currentSourceType,
              tier: 'static_pdf',
              text: staticRes.text,
              cachePath: keepMedia ? staticRes.cachePath : undefined,
              pageCount: staticRes.pageCount,
            });
            if (!keepMedia && staticRes.cachePath) {
              fs.rmSync(staticRes.cachePath, { force: true });
            }
            capturedCleanText = true;
          } else if (staticRes.cachePath && ocrBudgetRemaining > 0) {
            onProgress?.(
              `  [tier3:ocr-pdf] ${restaurant.name} -> ${finalUrl} (budget=${ocrBudgetRemaining}p)`,
            );
            const ocrRes = await ocrPdfFile(
              restaurant.id,
              staticRes.cachePath,
              ocrBudgetRemaining,
              budget,
              { keepMedia },
            );
            ocrBudgetRemaining -= ocrRes.pagesProcessed;
            ocrPagesProcessed += ocrRes.pagesProcessed;
            if (ocrRes.transcript.length >= 80) {
              saveSnapshot({
                sourceUrl: finalUrl,
                sourceType: currentSourceType,
                tier: 'vision_ocr',
                text: ocrRes.transcript,
                cachePath: keepMedia ? staticRes.cachePath : undefined,
                pageCount: ocrRes.pagesProcessed,
              });
              capturedCleanText = true;
            }
          } else if (!keepMedia && staticRes.cachePath) {
            fs.rmSync(staticRes.cachePath, { force: true });
          }
          continue;
        }

        if (
          staticRes.kind === 'jpeg' ||
          staticRes.kind === 'png' ||
          staticRes.kind === 'webp'
        ) {
          if (staticRes.cachePath && ocrBudgetRemaining > 0) {
            onProgress?.(`  [tier3:ocr-img] ${restaurant.name} -> ${finalUrl}`);
            const ocrRes = await ocrImageFile(
              restaurant.id,
              staticRes.cachePath,
              staticRes.kind,
              budget,
              { keepMedia },
            );
            ocrBudgetRemaining -= ocrRes.pagesProcessed;
            ocrPagesProcessed += ocrRes.pagesProcessed;
            if (ocrRes.transcript.length >= 80) {
              saveSnapshot({
                sourceUrl: finalUrl,
                sourceType: currentSourceType,
                tier: 'vision_ocr',
                text: ocrRes.transcript,
                cachePath: keepMedia ? staticRes.cachePath : undefined,
                pageCount: 1,
              });
            }
          } else if (!keepMedia && staticRes.cachePath) {
            fs.rmSync(staticRes.cachePath, { force: true });
          }
          continue;
        }

        htmlForDiscovery = staticRes.html ?? '';
        if (
          !staticRes.needsPlaywright &&
          (textLooksLikeMenu(staticRes.text) ||
            (item.isMenuTarget && staticRes.text.length >= 300))
        ) {
          saveSnapshot({
            sourceUrl: finalUrl,
            sourceType: currentSourceType,
            tier: 'static_html',
            text: staticRes.text,
          });
          capturedCleanText = true;
        }

        // Escalate to Tier 2 Playwright if SPA shell, sparse menu page, or depth-0 homepage with no prices
        const shouldEscalatePlaywright =
          staticRes.needsPlaywright ||
          (!capturedCleanText && item.isMenuTarget) ||
          (item.depth === 0 && !capturedCleanText && !item.isProbe);

        if (shouldEscalatePlaywright) {
          onProgress?.(`  [tier2:playwright] ${restaurant.name} -> ${finalUrl}`);
          const pwRes = await fetchWithPlaywright(finalUrl, rateLimiter, robots);
          finalUrl = pwRes.finalUrl;
          htmlForDiscovery = pwRes.html || htmlForDiscovery;
          pwDiscoveredLinks.push(...pwRes.discoveredMenuUrls);

          if (pwRes.interceptedMenuJsonText.length >= 250) {
            saveSnapshot({
              sourceUrl: finalUrl,
              sourceType: classifyHostSourceType(finalUrl),
              tier: 'playwright_json',
              text: pwRes.interceptedMenuJsonText,
            });
            capturedCleanText = true;
          } else if (
            !onLinkHub &&
            (textLooksLikeMenu(pwRes.renderedText) ||
              (item.isMenuTarget && pwRes.renderedText.length >= 250))
          ) {
            saveSnapshot({
              sourceUrl: finalUrl,
              sourceType: classifyHostSourceType(finalUrl),
              tier: 'playwright',
              text: pwRes.renderedText,
            });
            capturedCleanText = true;
          }

          for (const pdfUrl of pwRes.discoveredPdfUrls) {
            if (!visitedUrls.has(pdfUrl)) {
              queue.unshift({ url: pdfUrl, depth: item.depth + 1, isMenuTarget: true });
            }
          }
          if (!capturedCleanText && ocrBudgetRemaining > 0) {
            for (const imgUrl of pwRes.discoveredImageUrls.slice(0, ocrBudgetRemaining)) {
              if (!visitedUrls.has(imgUrl)) {
                queue.push({ url: imgUrl, depth: item.depth + 1, isMenuTarget: true });
              }
            }
          }
        }
      } else {
        // Direct Tier 2 Playwright for known SPA ordering hosts & Linktree link hubs
        onProgress?.(`  [tier2:spa] ${restaurant.name} -> ${item.url}`);
        const pwRes = await fetchWithPlaywright(item.url, rateLimiter, robots);
        finalUrl = pwRes.finalUrl;
        visitedUrls.add(finalUrl);
        htmlForDiscovery = pwRes.html;
        pwDiscoveredLinks.push(...pwRes.discoveredMenuUrls);

        if (pwRes.interceptedMenuJsonText.length >= 250) {
          saveSnapshot({
            sourceUrl: finalUrl,
            sourceType: classifyHostSourceType(finalUrl),
            tier: 'playwright_json',
            text: pwRes.interceptedMenuJsonText,
          });
          capturedCleanText = true;
        } else if (!onLinkHub && pwRes.renderedText.length >= 250) {
          saveSnapshot({
            sourceUrl: finalUrl,
            sourceType: classifyHostSourceType(finalUrl),
            tier: 'playwright',
            text: pwRes.renderedText,
          });
          capturedCleanText = true;
        }

        for (const pdfUrl of pwRes.discoveredPdfUrls) {
          if (!visitedUrls.has(pdfUrl)) {
            queue.unshift({ url: pdfUrl, depth: item.depth + 1, isMenuTarget: true });
          }
        }
        if (!capturedCleanText && ocrBudgetRemaining > 0) {
          for (const imgUrl of pwRes.discoveredImageUrls.slice(0, ocrBudgetRemaining)) {
            if (!visitedUrls.has(imgUrl)) {
              queue.push({ url: imgUrl, depth: item.depth + 1, isMenuTarget: true });
            }
          }
        }
      }

      // Enqueue any popup/button-discovered first-party ordering or menu URLs (depth <= 2!)
      for (const discoveredUrl of pwDiscoveredLinks) {
        if (!visitedUrls.has(discoveredUrl) && item.depth < 2) {
          const isOrder =
            classifyHostSourceType(discoveredUrl) === 'first_party_ordering';
          const entry = {
            url: discoveredUrl,
            depth: item.depth + 1,
            isMenuTarget: true,
          };
          if (isOrder) queue.unshift(entry);
          else queue.push(entry);
        }
      }

      // Depth-0 & Depth-1 multi-step menu/ordering discovery (Homepage -> /locations or /ordering -> Toast/Square/PDF)
      if (htmlForDiscovery && item.depth <= 1) {
        const subLinks = selectMenuSubLinks(
          finalUrl,
          htmlForDiscovery,
          config.maxMenuPagesPerRestaurant,
        );
        for (const link of subLinks) {
          if (!visitedUrls.has(link.url)) {
            const entry = {
              url: link.url,
              depth: item.depth + 1,
              isMenuTarget: true,
            };
            if (link.kind === 'first_party_ordering' || link.kind === 'pdf') {
              queue.unshift(entry);
            } else {
              queue.push(entry);
            }
          }
        }

        // Hop-2 PDF links inside /menu pages
        const pdfLinks = extractPdfLinks(finalUrl, htmlForDiscovery);
        for (const pdfUrl of pdfLinks) {
          if (!visitedUrls.has(pdfUrl)) {
            queue.unshift({ url: pdfUrl, depth: item.depth + 1, isMenuTarget: true });
          }
        }

        // Menu image candidates (for Vision OCR when page is image-based)
        const imgUrls = extractMenuImageUrls(
          finalUrl,
          htmlForDiscovery,
          item.isMenuTarget && !capturedCleanText,
        );
        for (const imgUrl of imgUrls.slice(0, Math.min(8, ocrBudgetRemaining))) {
          if (!visitedUrls.has(imgUrl)) {
            queue.push({ url: imgUrl, depth: item.depth + 1, isMenuTarget: true });
          }
        }
      }

      // If depth-0 homepage produced no snapshots AND no queued links, probe /menu, /order, root origin
      if (item.depth === 0 && !item.isProbe && snapshotsSaved === 0 && queue.length === 0) {
        maybeEnqueueDirectProbes();
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'BudgetCapError') {
        throw err;
      }
      // Preserve PRIMARY entry failure taxonomy; never let secondary probe errors mask it
      if (!item.isProbe && !primaryTaxonomy) {
        if (err instanceof CrawlBlockedError) {
          primaryTaxonomy = err.taxonomy;
          primaryErrorMsg = err.message;
        } else {
          primaryTaxonomy = 'unknown_error';
          primaryErrorMsg = err instanceof Error ? err.message : String(err);
        }
      }

      // If primary non-root path failed (e.g. backayard.net/sanjose/index.html), probe origin root & /menu!
      if (item.depth === 0 && !item.isProbe) {
        maybeEnqueueDirectProbes();
      }
    }
  }

  return {
    snapshotsSaved,
    ocrPagesProcessed,
    tiersUsed: Array.from(tiersUsed),
    failureTaxonomy:
      snapshotsSaved === 0 ? (primaryTaxonomy ?? 'empty_menu') : undefined,
    failureMessage:
      snapshotsSaved === 0
        ? (primaryErrorMsg ?? 'No menu content captured')
        : undefined,
  };
}

export async function runCrawlStage(
  store: MenuStore,
  budget: BudgetTracker,
  options: {
    limit?: number;
    onlyGolden?: boolean;
    onlyFailed?: boolean;
    force?: boolean;
    concurrency?: number;
    keepMedia?: boolean;
    deadlineMs?: number;
    restaurantIds?: number[];
    shouldStop?: () => boolean;
    onProgress?: (msg: string) => void;
  } = {},
): Promise<CrawlStageSummary> {
  const recovered = store.recoverStuckRunningJobs('crawl');
  if (recovered > 0) {
    options.onProgress?.(
      `Recovered ${recovered} interrupted crawl job(s) back to pending.`,
    );
  }

  const targets = store.getRestaurantsForStage('crawl', {
    limit: options.limit,
    onlyGolden: options.onlyGolden,
    onlyFailed: options.onlyFailed,
    force: options.force,
    restaurantIds: options.restaurantIds,
  });

  const summary: CrawlStageSummary = {
    processed: 0,
    succeeded: 0,
    clonedFromSibling: 0,
    failed: 0,
    snapshotsSaved: 0,
    ocrPagesProcessed: 0,
    byTier: {},
    byFailure: {},
  };

  if (targets.length === 0) return summary;

  const rateLimiter = new DomainRateLimiter();
  const robots = new RobotsCache();
  const keepMedia = options.keepMedia ?? config.keepMediaCache;
  const deadlineMs = options.deadlineMs ?? config.crawlRestaurantDeadlineMs;
  const concurrency = Math.max(
    1,
    Math.min(options.concurrency ?? config.crawlConcurrency, targets.length),
  );

  let cursor = 0;
  let budgetTripped: Error | null = null;
  const inFlightBrandDomains = new Map<string, Promise<void>>();

  const worker = async () => {
    while (true) {
      if (budgetTripped || options.shouldStop?.()) return;
      const idx = cursor++;
      if (idx >= targets.length) return;

      const r = targets[idx];
      summary.processed++;

      // Coalesce concurrent sibling crawls for the exact same (brand, official_domain)
      const siblingKey = !options.force ? computeBrandDomainKey(r) : null;
      if (siblingKey) {
        const pendingSibling = inFlightBrandDomains.get(siblingKey);
        if (pendingSibling) {
          await pendingSibling;
        }
      }

      // $0 regional chain reuse: clone extracted dishes or snapshots from sibling sharing brand + official domain
      if (siblingKey) {
        const sibling = store.findReusableSibling(r);
        if (sibling) {
          if (sibling.crawlStatus === 'extracted') {
            const clonedDishes = store.cloneDishesFromRestaurant(
              r.id,
              sibling.sourceRestaurantId,
            );
            if (clonedDishes > 0) {
              summary.succeeded++;
              summary.clonedFromSibling++;
              summary.snapshotsSaved++;
              summary.byTier['chain_clone'] =
                (summary.byTier['chain_clone'] ?? 0) + 1;
              store.updateRestaurantCrawlStatus(r.id, 'extracted', null);
              store.updateJob(r.id, 'crawl', 'done');
              store.updateJob(r.id, 'extract', 'done');
              options.onProgress?.(
                `[crawl:clone-dishes] ${r.name} -> ${clonedDishes} dishes ($0 cloned from ${sibling.sourceName})`,
              );
              continue;
            }
          } else {
            const clonedSnaps = store.cloneSnapshotsFromSibling(
              r.id,
              sibling.sourceRestaurantId,
            );
            if (clonedSnaps > 0) {
              summary.succeeded++;
              summary.clonedFromSibling++;
              summary.snapshotsSaved += clonedSnaps;
              summary.byTier['chain_clone'] =
                (summary.byTier['chain_clone'] ?? 0) + 1;
              store.updateRestaurantCrawlStatus(r.id, 'crawled', null);
              store.updateJob(r.id, 'crawl', 'done');
              options.onProgress?.(
                `[crawl:clone-snaps] ${r.name} -> ${clonedSnaps} snapshot(s) ($0 cloned from ${sibling.sourceName})`,
              );
              continue;
            }
          }
        }
      }

      const siblingLock: { release?: () => void } = {};
      if (siblingKey && !inFlightBrandDomains.has(siblingKey)) {
        const lockPromise = new Promise<void>((resolve) => {
          siblingLock.release = resolve;
        });
        inFlightBrandDomains.set(siblingKey, lockPromise);
      }

      store.updateJob(r.id, 'crawl', 'running');

      try {
        const res = await crawlSingleRestaurant(
          store,
          r,
          rateLimiter,
          robots,
          budget,
          keepMedia,
          deadlineMs,
          options.onProgress,
        );
        summary.snapshotsSaved += res.snapshotsSaved;
        summary.ocrPagesProcessed += res.ocrPagesProcessed;

        for (const t of res.tiersUsed) {
          summary.byTier[t] = (summary.byTier[t] ?? 0) + 1;
        }

        if (res.snapshotsSaved > 0) {
          summary.succeeded++;
          store.updateRestaurantCrawlStatus(r.id, 'crawled', null);
          store.updateJob(r.id, 'crawl', 'done');
          options.onProgress?.(
            `[crawl:ok] ${r.name} -> ${res.snapshotsSaved} snapshot(s) [${res.tiersUsed.join(',')}]`,
          );
        } else {
          summary.failed++;
          const tax = res.failureTaxonomy ?? 'empty_menu';
          summary.byFailure[tax] = (summary.byFailure[tax] ?? 0) + 1;
          const reason = `${tax}: ${(res.failureMessage ?? '').slice(0, 180)}`;
          store.updateRestaurantCrawlStatus(
            r.id,
            tax === 'marketplace_only' || tax === 'no_website'
              ? 'no_website'
              : 'failed',
            reason,
          );
          store.updateJob(
            r.id,
            'crawl',
            tax === 'marketplace_only' || tax === 'no_website' ? 'done' : 'failed',
            reason,
          );
          options.onProgress?.(`[crawl:fail] ${r.name} -> ${reason}`);
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'BudgetCapError') {
          budgetTripped = err;
          store.updateJob(r.id, 'crawl', 'failed', 'budget_cap_reached');
          summary.failed++;
          summary.byFailure['budget_cap_reached'] =
            (summary.byFailure['budget_cap_reached'] ?? 0) + 1;
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        summary.failed++;
        summary.byFailure['unknown_error'] =
          (summary.byFailure['unknown_error'] ?? 0) + 1;
        store.updateRestaurantCrawlStatus(
          r.id,
          'failed',
          `unknown_error: ${msg.slice(0, 180)}`,
        );
        store.updateJob(r.id, 'crawl', 'failed', msg.slice(0, 200));
        options.onProgress?.(`[crawl:error] ${r.name} -> ${msg.slice(0, 140)}`);
      } finally {
        if (siblingLock.release && siblingKey) {
          inFlightBrandDomains.delete(siblingKey);
          siblingLock.release();
        }
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } finally {
    await closePlaywrightBrowser();
    closeVisionOcrClient();
  }

  if (budgetTripped) {
    throw budgetTripped;
  }

  return summary;
}
