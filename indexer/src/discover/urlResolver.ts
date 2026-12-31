import {
  BedrockRuntimeClient,
  ConverseCommand,
} from '@aws-sdk/client-bedrock-runtime';
import { config, resolveRestaurantState } from '../config.js';
import type { MenuStore } from '../db/store.js';
import type { BudgetTracker } from '../budget.js';
import { assertSafeUrl, AsyncSemaphore } from '../net/guard.js';
import {
  classifyHostSourceType,
  hostPriority,
  isCrawlableSourceType,
  isRejectedDomain,
  normalizeUrl,
} from './hostPolicy.js';
import {
  buildOvertureSpatialIndex,
  loadOverturePlaces,
  matchRestaurantToOverture,
  type OvertureSpatialIndex,
} from './overture.js';
import {
  assessPageGeoFit,
  assessUrlGeoFit,
  type GeoAssessment,
  type GeoTarget,
} from './geoValidator.js';
import type { HostSourceType, RestaurantRecord } from '../types.js';

export interface ResolveStageSummary {
  processed: number;
  resolvedOverture: number;
  resolvedGrounding: number;
  alreadySeeded: number;
  marketplaceOnly: number;
  permanentlyClosed: number;
  noWebsite: number;
  geoRejected: number;
  failed: number;
  bySourceType: Record<string, number>;
}

interface GroundingUrlResult {
  official_url: string | null;
  ordering_url: string | null;
  link_hub_url: string | null;
  fallback_url: string | null;
  citation_urls: string[];
  permanently_closed: boolean;
  inputTokens: number;
  outputTokens: number;
}

function createBedrockClient(): BedrockRuntimeClient {
  return new BedrockRuntimeClient({ region: config.awsRegion });
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as Record<
      string,
      unknown
    >;
  } catch {
    return null;
  }
}

export interface UrlProbeResult {
  reachable: boolean;
  finalUrl: string;
  geoRejected: boolean;
  geoAssessment?: GeoAssessment;
}

const DEFAULT_GEO_PROBE_MAX_BYTES = 64 * 1024;
const DEFAULT_GEO_PROBE_TIMEOUT_MS = 6000;

async function readBoundedResponseText(
  res: Response,
  maxBytes: number,
): Promise<string> {
  if (!res.body) {
    try {
      const txt = await res.text();
      return txt.slice(0, maxBytes);
    } catch {
      return '';
    }
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let totalBytes = 0;
  let out = '';
  try {
    while (totalBytes < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - totalBytes;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      totalBytes += slice.byteLength;
      out += decoder.decode(slice, { stream: true });
      if (totalBytes >= maxBytes) break;
    }
    out += decoder.decode();
  } catch {
    // Return partial text read so far
  } finally {
    await reader.cancel().catch(() => {});
  }
  return out;
}

/**
 * Lightweight reachability + forward-looking geographic validation probe:
 * 1. Fast URL-only geo check (`assessUrlGeoFit`) rejects obvious wrong-city/out-of-state
 *    URLs (e.g. `phopasteurboston.net/menu-boston.html`) before making any HTTP call.
 * 2. Bounded GET (64 KB max, 6s timeout) checks HTTP reachability, final redirected URL,
 *    and homepage HTML/JSON-LD/ZIP/area-code signals via `assessPageGeoFit`.
 */
export async function probeCandidateUrl(
  rawUrl: string,
  target?: GeoTarget,
  options: {
    fetchFn?: typeof fetch;
    skipSsrfCheck?: boolean;
    timeoutMs?: number;
    maxProbeBytes?: number;
  } = {},
): Promise<UrlProbeResult> {
  if (target) {
    const urlCheck = assessUrlGeoFit(rawUrl, target);
    if (urlCheck.verdict === 'reject') {
      return {
        reachable: false,
        finalUrl: rawUrl,
        geoRejected: true,
        geoAssessment: urlCheck,
      };
    }
  }

  try {
    if (!options.skipSsrfCheck) {
      await assertSafeUrl(rawUrl);
    }
    const fetchImpl = options.fetchFn ?? fetch;
    const res = await fetchImpl(rawUrl, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': config.browserUserAgent,
        Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      },
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_GEO_PROBE_TIMEOUT_MS),
    });

    const finalUrl = res.url || rawUrl;

    if (target && finalUrl !== rawUrl) {
      const redirectCheck = assessUrlGeoFit(finalUrl, target);
      if (redirectCheck.verdict === 'reject') {
        await res.body?.cancel().catch(() => {});
        return {
          reachable: false,
          finalUrl,
          geoRejected: true,
          geoAssessment: redirectCheck,
        };
      }
    }

    // 2xx, 3xx, or 403/406 (WAF/Linktree requiring Playwright) count as live host
    const reachable = res.status < 404 || res.status === 406;
    if (!reachable) {
      await res.body?.cancel().catch(() => {});
      return { reachable: false, finalUrl, geoRejected: false };
    }

    // Do not run HTML geo-reject against WAF/challenge responses or binary media
    const contentType = (res.headers?.get?.('content-type') ?? '').toLowerCase();
    const isBinary =
      contentType.includes('application/pdf') ||
      contentType.startsWith('image/') ||
      contentType.startsWith('audio/') ||
      contentType.startsWith('video/') ||
      contentType.includes('application/octet-stream');

    if (!target || res.status === 403 || res.status === 406 || isBinary) {
      await res.body?.cancel().catch(() => {});
      return { reachable: true, finalUrl, geoRejected: false };
    }

    const snippet = await readBoundedResponseText(
      res,
      options.maxProbeBytes ?? DEFAULT_GEO_PROBE_MAX_BYTES,
    );
    if (snippet.trim().length > 0) {
      const pageCheck = assessPageGeoFit({
        url: finalUrl,
        htmlOrText: snippet,
        target,
      });
      if (pageCheck.verdict === 'reject') {
        return {
          reachable: false,
          finalUrl,
          geoRejected: true,
          geoAssessment: pageCheck,
        };
      }
      return {
        reachable: true,
        finalUrl,
        geoRejected: false,
        geoAssessment: pageCheck,
      };
    }

    return { reachable: true, finalUrl, geoRejected: false };
  } catch {
    return { reachable: false, finalUrl: rawUrl, geoRejected: false };
  }
}

export async function pickBestLiveCandidate(
  explicitUrls: Array<string | null | undefined>,
  citationUrls: Array<string | null | undefined> = [],
  options: {
    target?: GeoTarget;
    fetchFn?: typeof fetch;
    skipSsrfCheck?: boolean;
    onGeoReject?: (url: string, assessment: GeoAssessment) => void;
  } = {},
): Promise<{
  primaryUrl: string | null;
  primaryType: HostSourceType | null;
  fallbackUrl: string | null;
  geoRejectedCount: number;
}> {
  const marketplaces: string[] = [];
  const seen = new Set<string>();
  let geoRejectedCount = 0;

  const collectGroup = (rawList: Array<string | null | undefined>) => {
    const crawlable: Array<{ url: string; type: HostSourceType; prio: number }> = [];
    for (const raw of rawList) {
      const normalized = normalizeUrl(raw);
      if (!normalized || seen.has(normalized) || isRejectedDomain(normalized)) {
        continue;
      }
      seen.add(normalized);

      if (options.target) {
        const urlCheck = assessUrlGeoFit(normalized, options.target);
        if (urlCheck.verdict === 'reject') {
          geoRejectedCount++;
          options.onGeoReject?.(normalized, urlCheck);
          continue;
        }
      }

      const type = classifyHostSourceType(normalized);
      if (isCrawlableSourceType(type)) {
        crawlable.push({ url: normalized, type, prio: hostPriority(type) });
      } else if (type === 'third_party_marketplace') {
        marketplaces.push(normalized);
      }
    }
    crawlable.sort((a, b) => b.prio - a.prio);
    return crawlable;
  };

  // Probe explicit official/ordering/link_hub URLs first; only fall back to raw citations if none are live
  const explicitCrawlable = collectGroup(explicitUrls);
  const citationCrawlable = collectGroup(citationUrls);
  const ordered = [...explicitCrawlable, ...citationCrawlable].slice(0, 4);

  // Pick the highest-priority LIVE & geo-valid crawlable URL (capped at 4 probes to avoid sequential stalls)
  for (const cand of ordered) {
    const probe = await probeCandidateUrl(cand.url, options.target, {
      fetchFn: options.fetchFn,
      skipSsrfCheck: options.skipSsrfCheck,
    });
    if (probe.geoRejected) {
      geoRejectedCount++;
      if (probe.geoAssessment) {
        options.onGeoReject?.(cand.url, probe.geoAssessment);
      }
      continue;
    }
    if (probe.reachable) {
      return {
        primaryUrl: cand.url,
        primaryType: cand.type,
        fallbackUrl: marketplaces[0] ?? null,
        geoRejectedCount,
      };
    }
    // If a deep path failed (e.g. /sanjose/index.html), test the root origin too (with geo-guard)
    try {
      const u = new URL(cand.url);
      if (u.pathname !== '/' && cand.type === 'official_site') {
        const rootUrl = `${u.origin}/`;
        if (!seen.has(rootUrl)) {
          seen.add(rootUrl);
          const rootProbe = await probeCandidateUrl(rootUrl, options.target, {
            fetchFn: options.fetchFn,
            skipSsrfCheck: options.skipSsrfCheck,
          });
          if (rootProbe.geoRejected) {
            geoRejectedCount++;
            if (rootProbe.geoAssessment) {
              options.onGeoReject?.(rootUrl, rootProbe.geoAssessment);
            }
            continue;
          }
          if (rootProbe.reachable) {
            return {
              primaryUrl: rootUrl,
              primaryType: cand.type,
              fallbackUrl: marketplaces[0] ?? null,
              geoRejectedCount,
            };
          }
        }
      }
    } catch {
      // ignore
    }
  }

  return {
    primaryUrl: null,
    primaryType: marketplaces.length > 0 ? 'third_party_marketplace' : null,
    fallbackUrl: marketplaces[0] ?? null,
    geoRejectedCount,
  };
}

export type GroundingRestaurantTarget = Pick<
  RestaurantRecord,
  'name' | 'address' | 'city' | 'postal_code' | 'phone'
> &
  Partial<Pick<RestaurantRecord, 'lat' | 'lng' | 'source'>>;

export function buildNovaGroundingPrompt(
  restaurant: GroundingRestaurantTarget,
): string {
  const stateCode = resolveRestaurantState(restaurant);
  const cityLabel = restaurant.city?.trim() || '';
  const locationLabel = [cityLabel, stateCode].filter(Boolean).join(', ');
  const addressTail = [
    cityLabel,
    [stateCode, restaurant.postal_code?.trim()].filter(Boolean).join(' '),
  ]
    .filter(Boolean)
    .join(', ');
  const addressLine = [restaurant.address?.trim(), addressTail]
    .filter(Boolean)
    .join(', ');
  const otherCities =
    stateCode === 'NY'
      ? 'Boston, Los Angeles, Houston, or Seattle'
      : 'Boston, New York, Houston, or Seattle';

  return [
    locationLabel
      ? `Find the LIVE website or first-party online menu URL for this ${locationLabel} restaurant:`
      : 'Find the LIVE website or first-party online menu URL for this restaurant:',
    `Name: ${restaurant.name}`,
    addressLine ? `Address: ${addressLine}` : '',
    restaurant.phone ? `Phone: ${restaurant.phone}` : '',
    '',
    'Search the web and return ONLY a JSON object with these exact keys:',
    '{',
    '  "official_url": "https://... or null (restaurant own custom domain)",',
    '  "ordering_url": "https://... or null (first-party Toast/Square/Menufy/Clover/ChowNow/BentoBox/Popmenu/EzCater menu URL)",',
    '  "link_hub_url": "https://... or null (Linktree/Beacons bio link hub like https://linktr.ee/... if used)",',
    '  "fallback_url": "https://... or null (DoorDash/UberEats/Grubhub/Yelp ONLY as last-resort metadata)",',
    '  "permanently_closed": false',
    '}',
    'Rules:',
    '- Prioritize official websites, Toast/Square/Menufy/Clover/ChowNow/EzCater ordering links, and Linktree pages.',
    '- Do NOT put DoorDash, UberEats, Grubhub, Yelp, or Facebook in official_url or ordering_url.',
    '- Set permanently_closed to true ONLY if search results explicitly indicate this location is permanently closed.',
    locationLabel
      ? `- Verify the website belongs to the ${locationLabel} location (NOT a same-named restaurant in another city or state such as ${otherCities}).`
      : '- Verify the website belongs to this exact city and state (NOT a same-named restaurant in another city or state).',
    '- Only return URLs verified in search results for THIS specific business. Never invent a domain.',
  ]
    .filter(Boolean)
    .join('\n');
}

export async function lookupWebsiteWithNovaGrounding(
  client: BedrockRuntimeClient,
  restaurant: GroundingRestaurantTarget,
  budget: BudgetTracker,
): Promise<GroundingUrlResult> {
  budget.assertWithinBudget();

  const prompt = buildNovaGroundingPrompt(restaurant);

  const cmd = new ConverseCommand({
    modelId: config.bedrockModelId,
    messages: [{ role: 'user', content: [{ text: prompt }] }],
    toolConfig: {
      tools: [{ systemTool: { name: 'nova_grounding' } } as never],
    },
    inferenceConfig: {
      maxTokens: 450,
      temperature: 0,
    },
  });

  const execute = async () =>
    client.send(cmd, {
      abortSignal: AbortSignal.timeout(config.bedrockTimeoutMs),
    });

  let response;
  const maxRetries = config.groundingMaxRetries;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      response = await execute();
      break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/throttl|too many requests|429/i.test(msg) && attempt < maxRetries) {
        const delayMs =
          Math.min(60_000, 2_500 * 2 ** attempt) + Math.random() * 1_500;
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    }
  }
  if (!response) {
    throw new Error('nova_grounding failed after retries');
  }

  const inputTokens = response.usage?.inputTokens ?? 0;
  const outputTokens = response.usage?.outputTokens ?? 0;
  budget.recordUsage(inputTokens, outputTokens, 1);

  const contentBlocks = response.output?.message?.content ?? [];
  const textBlocks = contentBlocks
    .map((block) => ('text' in block && block.text ? block.text : ''))
    .filter(Boolean)
    .join('\n');

  const citationUrls: string[] = [];
  for (const block of contentBlocks) {
    const raw = block as unknown as Record<string, unknown>;
    const cit = raw.citationsContent as
      | { citations?: Array<{ location?: { web?: { url?: string } } }> }
      | undefined;
    if (cit?.citations) {
      for (const c of cit.citations) {
        const u = c.location?.web?.url;
        if (typeof u === 'string' && u.startsWith('http')) {
          citationUrls.push(u);
        }
      }
    }
  }

  const parsed = extractJsonObject(textBlocks);
  const strOrNull = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() && v.trim().toLowerCase() !== 'null'
      ? v.trim()
      : null;

  return {
    official_url: strOrNull(parsed?.official_url),
    ordering_url: strOrNull(parsed?.ordering_url),
    link_hub_url: strOrNull(parsed?.link_hub_url),
    fallback_url: strOrNull(parsed?.fallback_url),
    citation_urls: citationUrls,
    permanently_closed: Boolean(parsed?.permanently_closed),
    inputTokens,
    outputTokens,
  };
}

export type GroundingLookupFn = (
  restaurant: GroundingRestaurantTarget,
  budget: BudgetTracker,
) => Promise<GroundingUrlResult>;

export async function runResolveStage(
  store: MenuStore,
  budget: BudgetTracker,
  options: {
    limit?: number;
    onlyGolden?: boolean;
    onlyFailed?: boolean;
    force?: boolean;
    skipOverture?: boolean;
    skipGrounding?: boolean;
    concurrency?: number;
    preloadedOvertureIndex?: OvertureSpatialIndex | null;
    restaurantIds?: number[];
    fetchFn?: typeof fetch;
    skipSsrfCheck?: boolean;
    lookupGroundingFn?: GroundingLookupFn;
    shouldStop?: () => boolean;
    onProgress?: (msg: string) => void;
  } = {},
): Promise<ResolveStageSummary> {
  const recovered = store.recoverStuckRunningJobs('resolve');
  if (recovered > 0) {
    options.onProgress?.(
      `Recovered ${recovered} interrupted resolve job(s) back to pending.`,
    );
  }

  const targets = store.getRestaurantsForStage('resolve', {
    limit: options.limit,
    onlyGolden: options.onlyGolden,
    onlyFailed: options.onlyFailed,
    force: options.force,
    restaurantIds: options.restaurantIds,
  });

  const summary: ResolveStageSummary = {
    processed: 0,
    resolvedOverture: 0,
    resolvedGrounding: 0,
    alreadySeeded: 0,
    marketplaceOnly: 0,
    permanentlyClosed: 0,
    noWebsite: 0,
    geoRejected: 0,
    failed: 0,
    bySourceType: {},
  };

  if (targets.length === 0) {
    return summary;
  }

  let overtureIndex: OvertureSpatialIndex | null =
    options.preloadedOvertureIndex ?? null;
  const hasNonOvertureTargets = targets.some((t) => t.source !== 'overture');
  if (!options.skipOverture && !overtureIndex && hasNonOvertureTargets) {
    try {
      options.onProgress?.(
        `Loading Overture Maps Places (${config.overtureRelease}) for Santa Clara County...`,
      );
      const places = await loadOverturePlaces({ scope: 'scc' });
      overtureIndex = buildOvertureSpatialIndex(places);
      options.onProgress?.(
        `Loaded & spatially indexed ${places.length} Overture Santa Clara County places with URLs.`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      options.onProgress?.(
        `Warning: Overture Maps lookup unavailable (${msg}); falling back to Bedrock nova_grounding.`,
      );
    }
  }

  const bedrockClient =
    options.skipGrounding || options.lookupGroundingFn
      ? null
      : createBedrockClient();
  const hasGrounding = Boolean(options.lookupGroundingFn || bedrockClient);
  const groundingSemaphore = new AsyncSemaphore(config.groundingConcurrency);
  let lastGroundingStartMs = 0;

  const recordType = (t: HostSourceType | null) => {
    const key = t ?? 'none';
    summary.bySourceType[key] = (summary.bySourceType[key] ?? 0) + 1;
  };

  const concurrency = Math.max(
    1,
    Math.min(options.concurrency ?? config.resolveConcurrency, targets.length),
  );
  let cursor = 0;
  let budgetTripped: Error | null = null;

  const worker = async () => {
    while (true) {
      if (budgetTripped || options.shouldStop?.()) return;
      const idx = cursor++;
      if (idx >= targets.length) return;
      const r = targets[idx];
      summary.processed++;

      if (r.website_url && (r.website_source === 'golden_seed' || !options.force)) {
        summary.alreadySeeded++;
        store.updateJob(r.id, 'resolve', 'done');
        recordType(r.source_type);
        continue;
      }

      store.updateJob(r.id, 'resolve', 'running');

      const geoTarget: GeoTarget = {
        name: r.name,
        address: r.address,
        city: r.city,
        postal_code: r.postal_code,
        phone: r.phone,
        lat: r.lat,
        lng: r.lng,
        source: r.source,
        state: resolveRestaurantState(r) || 'CA',
      };
      const onGeoReject = (url: string, assessment: GeoAssessment) => {
        summary.geoRejected++;
        options.onProgress?.(
          `[resolve:geo-reject] ${r.name} (${r.city}) rejected ${url} [${assessment.reasons.join(', ')}]`,
        );
      };

      // 1. Try Overture Maps first for non-Overture-seeded rows (free, zero ToS caching conflict, O(1) spatial grid lookup)
      const ovMatch =
        overtureIndex && r.source !== 'overture'
          ? matchRestaurantToOverture(r, overtureIndex)
          : null;
      let ovGeoRejected = false;

      if (ovMatch && ovMatch.website_url && isCrawlableSourceType(ovMatch.source_type)) {
        const verifiedOv = await pickBestLiveCandidate(
          [ovMatch.website_url, ovMatch.fallback_url],
          [],
          {
            target: geoTarget,
            fetchFn: options.fetchFn,
            skipSsrfCheck: options.skipSsrfCheck,
            onGeoReject,
          },
        );
        if (verifiedOv.geoRejectedCount > 0 && !verifiedOv.primaryUrl) {
          ovGeoRejected = true;
        }
        if (verifiedOv.primaryUrl) {
          store.updateRestaurantResolution(r.id, {
            overture_id: ovMatch.overture_id,
            website_url: verifiedOv.primaryUrl,
            website_source: 'overture',
            source_type: verifiedOv.primaryType,
            fallback_url: verifiedOv.fallbackUrl ?? r.fallback_url ?? null,
            crawl_status: 'resolved',
          });
          store.updateJob(r.id, 'resolve', 'done');
          summary.resolvedOverture++;
          recordType(verifiedOv.primaryType);
          options.onProgress?.(
            `[resolve:overture] ${r.name} -> ${verifiedOv.primaryUrl} (${verifiedOv.primaryType})`,
          );
          continue;
        }
      }

      // 2. Fallback to Bedrock nova_grounding when Overture missed, was dead, geo-rejected, or only had marketplace
      if (hasGrounding) {
        try {
          const grounded = await groundingSemaphore.use(async () => {
            if (!options.lookupGroundingFn && config.groundingMinDelayMs > 0) {
              const waitMs =
                lastGroundingStartMs + config.groundingMinDelayMs - Date.now();
              if (waitMs > 0) {
                await new Promise((resolve) => setTimeout(resolve, waitMs));
              }
              lastGroundingStartMs = Date.now();
            }
            return options.lookupGroundingFn
              ? options.lookupGroundingFn(r, budget)
              : lookupWebsiteWithNovaGrounding(bedrockClient!, r, budget);
          });

          const picked = await pickBestLiveCandidate(
            [
              grounded.official_url,
              grounded.ordering_url,
              grounded.link_hub_url,
              grounded.fallback_url,
              ovGeoRejected ? null : (ovMatch?.website_url ?? null),
              ovGeoRejected ? null : (ovMatch?.fallback_url ?? null),
              r.fallback_url,
            ],
            grounded.citation_urls,
            {
              target: geoTarget,
              fetchFn: options.fetchFn,
              skipSsrfCheck: options.skipSsrfCheck,
              onGeoReject,
            },
          );

          if (picked.primaryUrl) {
            store.updateRestaurantResolution(r.id, {
              overture_id: ovMatch?.overture_id ?? r.overture_id ?? null,
              website_url: picked.primaryUrl,
              website_source: 'nova_grounding',
              source_type: picked.primaryType,
              fallback_url: picked.fallbackUrl ?? r.fallback_url ?? null,
              crawl_status: 'resolved',
            });
            store.updateJob(r.id, 'resolve', 'done');
            summary.resolvedGrounding++;
            recordType(picked.primaryType);
            options.onProgress?.(
              `[resolve:grounding] ${r.name} -> ${picked.primaryUrl} (${picked.primaryType})`,
            );
            continue;
          }

          if (grounded.permanently_closed) {
            store.updateRestaurantResolution(r.id, {
              overture_id: ovMatch?.overture_id ?? r.overture_id ?? null,
              website_url: null,
              website_source: 'nova_grounding',
              source_type: null,
              fallback_url: picked.fallbackUrl ?? r.fallback_url ?? null,
              crawl_status: 'failed',
              error_reason: 'permanently_closed',
            });
            store.updateJob(r.id, 'resolve', 'done');
            summary.permanentlyClosed++;
            recordType(null);
            options.onProgress?.(`[resolve:closed] ${r.name}`);
            continue;
          }

          if (picked.fallbackUrl) {
            store.updateRestaurantResolution(r.id, {
              overture_id: ovMatch?.overture_id ?? r.overture_id ?? null,
              website_url: null,
              website_source: 'nova_grounding',
              source_type: 'third_party_marketplace',
              fallback_url: picked.fallbackUrl,
              crawl_status: 'no_website',
              error_reason: 'marketplace_only',
            });
            store.updateJob(r.id, 'resolve', 'done');
            summary.marketplaceOnly++;
            recordType('third_party_marketplace');
            options.onProgress?.(
              `[resolve:marketplace-only] ${r.name} (fallback=${picked.fallbackUrl})`,
            );
            continue;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (err instanceof Error && err.name === 'BudgetCapError') {
            store.updateJob(r.id, 'resolve', 'failed', 'budget_cap_reached');
            summary.failed++;
            budgetTripped = err;
            return;
          }
          options.onProgress?.(
            `[resolve:grounding-error] ${r.name}: ${msg.slice(0, 140)}`,
          );
          store.updateRestaurantResolution(r.id, {
            overture_id: ovMatch?.overture_id ?? r.overture_id ?? null,
            website_url: null,
            website_source: 'none',
            source_type: null,
            fallback_url: ovMatch?.fallback_url ?? r.fallback_url ?? null,
            crawl_status: 'failed',
            error_reason: `resolve_error: ${msg.slice(0, 160)}`,
          });
          store.updateJob(r.id, 'resolve', 'failed', msg.slice(0, 200));
          summary.failed++;
          continue;
        }
      }

      // 3. Overture had only third-party marketplace (do not crawl DoorDash/Yelp/FB)
      const fallbackOnlyUrl =
        ovMatch?.website_url && !isCrawlableSourceType(ovMatch.source_type)
          ? ovMatch.website_url
          : r.fallback_url;
      if (fallbackOnlyUrl) {
        const fbGeo = assessUrlGeoFit(fallbackOnlyUrl, geoTarget);
        if (fbGeo.verdict !== 'reject') {
          store.updateRestaurantResolution(r.id, {
            overture_id: ovMatch?.overture_id ?? r.overture_id ?? null,
            website_url: null,
            website_source: 'overture',
            source_type: 'third_party_marketplace',
            fallback_url: fallbackOnlyUrl,
            crawl_status: 'no_website',
            error_reason: 'marketplace_only',
          });
          store.updateJob(r.id, 'resolve', 'done');
          summary.marketplaceOnly++;
          recordType('third_party_marketplace');
          options.onProgress?.(
            `[resolve:marketplace-only] ${r.name} (overture fallback=${fallbackOnlyUrl})`,
          );
          continue;
        }
        onGeoReject(fallbackOnlyUrl, fbGeo);
      }

      // 4. Truly no website found
      store.updateRestaurantResolution(r.id, {
        overture_id: ovMatch?.overture_id ?? r.overture_id ?? null,
        website_url: null,
        website_source: 'none',
        source_type: null,
        fallback_url: r.fallback_url ?? null,
        crawl_status: 'no_website',
        error_reason: 'no_website',
      });
      store.updateJob(r.id, 'resolve', 'done');
      summary.noWebsite++;
      recordType(null);
      options.onProgress?.(`[resolve:none] ${r.name}`);
    }
  };

  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } finally {
    bedrockClient?.destroy();
  }

  if (budgetTripped) {
    throw budgetTripped;
  }

  return summary;
}
