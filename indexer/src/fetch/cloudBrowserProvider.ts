import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import {
  assertSafeUrl,
  AsyncSemaphore,
  CrawlBlockedError,
} from '../net/guard.js';
import { isPdfUrl, selectMenuSubLinks } from '../discover/menuLinks.js';
import type { FailureTaxonomy, FetchTier } from '../types.js';
import {
  classifyPlaywrightNavigationError,
  collectPageMenuOutcome,
  type PlaywrightFetchOutcome,
} from './playwrightFetcher.js';
import type { DomainRateLimiter, RobotsCache } from './robots.js';

export type CloudBrowserErrorKind = 'transient' | 'auth_quota' | 'waf' | 'other';

export class CloudBrowserFetchError extends CrawlBlockedError {
  constructor(
    taxonomy: FailureTaxonomy,
    message: string,
    public readonly cdpSessionRan: boolean,
  ) {
    super(taxonomy, message);
    this.name = 'CloudBrowserFetchError';
  }
}

export class CloudBrowserAuthError extends Error {
  public readonly cdpSessionRan = false;

  constructor(message: string) {
    super(message);
    this.name = 'CloudBrowserAuthError';
  }
}

export class CloudBrowserCapError extends Error {
  public readonly cdpSessionRan = false;

  constructor(message: string) {
    super(message);
    this.name = 'CloudBrowserCapError';
  }
}

export function redactSecrets(
  text: string,
  secrets: readonly string[] = [],
): string {
  if (!text) return text;
  // Scrub inline ws://user:pass@ or wss://user:pass@ credentials first (anchoring final @host)
  let out = text.replace(
    /(wss?:\/\/[^:@/\s]+:)([^\s/]+)(@[^@/\s]+)/gi,
    '$1***$3',
  );

  // Sort longest-first so a longer secret isn't partially left behind by a shorter substring
  const normalized = Array.from(
    new Set(secrets.filter((s) => typeof s === 'string' && s.length >= 4)),
  ).sort((a, b) => b.length - a.length);

  for (const secret of normalized) {
    if (out.includes(secret)) {
      out = out.split(secret).join('***');
    }
  }
  return out;
}

export class CloudBrowserSessionBudget {
  public readonly maxSessions: number;
  public sessionsUsed = 0;
  public authHalted = false;
  public haltReason: string | null = null;

  constructor(maxSessions: number) {
    this.maxSessions = Number.isFinite(maxSessions)
      ? Math.max(0, Math.floor(maxSessions))
      : 0;
  }

  public canAttempt(): boolean {
    return !this.authHalted && this.sessionsUsed < this.maxSessions;
  }

  public tryConsumeSession(): boolean {
    if (!this.canAttempt()) return false;
    this.sessionsUsed++;
    return true;
  }

  public tripAuthHalt(reason: string): void {
    this.authHalted = true;
    this.haltReason = reason;
  }
}

export interface ResolvedCloudBrowserEndpoint {
  wsEndpoint: string;
  secretsToRedact?: string[];
}

export interface CloudBrowserProviderDeps {
  budget?: CloudBrowserSessionBudget;
  maxSessions?: number;
  concurrency?: number;
  connectTimeoutMs?: number;
  navTimeoutMs?: number;
  networkIdleTimeoutMs?: number;
  settleMs?: number;
  retryBackoffMs?: number;
  skipSsrfCheck?: boolean;
  skipRobots?: boolean;
  connectOverCDP?: (
    wsEndpoint: string,
    options: { timeout: number },
  ) => Promise<Browser>;
  resolveEndpoint?: () => Promise<ResolvedCloudBrowserEndpoint>;
  collectPageFn?: typeof collectPageMenuOutcome;
  sleepFn?: (ms: number) => Promise<void>;
  onProgress?: (msg: string) => void;
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractWsPasswordSecrets(wsEndpoint: string): string[] {
  try {
    const u = new URL(wsEndpoint);
    const out: string[] = [];
    if (u.password) {
      out.push(u.password);
      try {
        const decoded = decodeURIComponent(u.password);
        if (decoded) out.push(decoded);
      } catch {
        // ignore malformed percent encoding
      }
    }
    return out;
  } catch {
    return [];
  }
}

function countPriceHits(text: string): number {
  return (text.match(/\$\s*\d{1,3}(?:\.\d{2})?/g) ?? []).length;
}

function dedupeMergedLines(blocks: string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const block of blocks) {
    if (!block) continue;
    const lines = block
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const fresh: string[] = [];
    for (const line of lines) {
      if (!seen.has(line)) {
        seen.add(line);
        fresh.push(line);
      }
    }
    if (fresh.length > 0) {
      out.push(fresh.join('\n'));
    }
  }
  return out.join('\n\n');
}

function isSameOriginMenuOrOrderSubLink(
  candidateUrl: string,
  landingOrigin: string,
  landingFinalUrl: string,
): boolean {
  try {
    const u = new URL(candidateUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (u.origin !== landingOrigin) return false;
    u.hash = '';
    const clean = u.toString();
    if (clean === landingFinalUrl) return false;
    if (isPdfUrl(clean)) return false;
    if (/\.(jpe?g|png|webp|gif|svg|css|js)(\?|$)/i.test(u.pathname)) {
      return false;
    }
    return /\b(menu|menus|restaurantmenu|order|ordering|food|lunch|dinner|brunch|breakfast|dishes)\b/i.test(
      `${u.pathname} ${u.search}`,
    );
  } catch {
    return false;
  }
}

function selectSameOriginSubLinks(
  landingOutcome: PlaywrightFetchOutcome,
  limit = 2,
): string[] {
  let landingOrigin: string;
  try {
    landingOrigin = new URL(landingOutcome.finalUrl).origin;
  } catch {
    return [];
  }

  const candidates: string[] = [];
  const seen = new Set<string>();

  const addIfEligible = (rawUrl: string) => {
    try {
      const u = new URL(rawUrl, landingOutcome.finalUrl);
      u.hash = '';
      const clean = u.toString();
      if (seen.has(clean)) return;
      if (
        isSameOriginMenuOrOrderSubLink(
          clean,
          landingOrigin,
          landingOutcome.finalUrl,
        )
      ) {
        seen.add(clean);
        candidates.push(clean);
      }
    } catch {
      // ignore invalid URLs
    }
  };

  for (const link of selectMenuSubLinks(
    landingOutcome.finalUrl,
    landingOutcome.html,
    10,
  )) {
    addIfEligible(link.url);
  }
  for (const discovered of landingOutcome.discoveredMenuUrls) {
    addIfEligible(discovered);
  }

  return candidates.slice(0, limit);
}

export abstract class BaseCloudBrowserProvider {
  public abstract readonly name: string;
  public abstract readonly browserTier: FetchTier;
  public abstract readonly jsonTier: FetchTier;
  public abstract readonly missTag: string;

  public readonly budget: CloudBrowserSessionBudget;
  public readonly semaphore: AsyncSemaphore;

  protected readonly deps: CloudBrowserProviderDeps;
  protected readonly connectTimeoutMs: number;
  protected readonly navTimeoutMs: number;
  protected readonly networkIdleTimeoutMs: number;
  protected readonly settleMs: number;
  protected readonly retryBackoffMs: number;
  protected readonly skipSsrfCheck: boolean;
  protected readonly skipRobots: boolean;
  protected readonly connectOverCDP: (
    wsEndpoint: string,
    options: { timeout: number },
  ) => Promise<Browser>;
  protected readonly collectPageFn: typeof collectPageMenuOutcome;
  protected readonly sleepFn: (ms: number) => Promise<void>;

  constructor(deps: CloudBrowserProviderDeps = {}) {
    this.deps = deps;
    this.budget =
      deps.budget ?? new CloudBrowserSessionBudget(deps.maxSessions ?? 100);
    const concurrency = Math.max(1, Math.floor(deps.concurrency ?? 2));
    this.semaphore = new AsyncSemaphore(concurrency);
    this.connectTimeoutMs = deps.connectTimeoutMs ?? 60_000;
    this.navTimeoutMs = deps.navTimeoutMs ?? 45_000;
    this.networkIdleTimeoutMs = deps.networkIdleTimeoutMs ?? 12_000;
    this.settleMs = deps.settleMs ?? 2_500;
    this.retryBackoffMs = deps.retryBackoffMs ?? 3_000;
    this.skipSsrfCheck = deps.skipSsrfCheck ?? false;
    this.skipRobots = deps.skipRobots ?? false;
    this.connectOverCDP =
      deps.connectOverCDP ??
      ((wsEndpoint, options) => chromium.connectOverCDP(wsEndpoint, options));
    this.collectPageFn = deps.collectPageFn ?? collectPageMenuOutcome;
    this.sleepFn = deps.sleepFn ?? defaultSleep;
  }

  public get sessionsUsed(): number {
    return this.budget.sessionsUsed;
  }

  public get maxSessions(): number {
    return this.budget.maxSessions;
  }

  public get authHalted(): boolean {
    return this.budget.authHalted;
  }

  public canAttempt(): boolean {
    return this.budget.canAttempt();
  }

  protected abstract resolveEndpointImpl(): Promise<ResolvedCloudBrowserEndpoint>;
  protected abstract classifyProviderError(err: unknown): CloudBrowserErrorKind;

  protected getStaticSecretsToRedact(): string[] {
    return [];
  }

  private redact(text: string, dynamicSecrets: readonly string[] = []): string {
    return redactSecrets(text, [
      ...this.getStaticSecretsToRedact(),
      ...dynamicSecrets,
    ]);
  }

  private logProgress(
    msg: string,
    dynamicSecrets: readonly string[] = [],
  ): void {
    this.deps.onProgress?.(this.redact(msg, dynamicSecrets));
  }

  private assertCanAttemptOrThrow(secrets: readonly string[] = []): void {
    if (this.budget.authHalted) {
      throw new CloudBrowserAuthError(
        this.redact(
          this.budget.haltReason ??
            `${this.name} auth/quota circuit breaker tripped`,
          secrets,
        ),
      );
    }
    if (!this.budget.canAttempt()) {
      throw new CloudBrowserCapError(
        `${this.name} session cap reached (${this.budget.sessionsUsed}/${this.budget.maxSessions})`,
      );
    }
  }

  public async fetch(
    url: string,
    rateLimiter: DomainRateLimiter,
    robots: RobotsCache,
  ): Promise<PlaywrightFetchOutcome> {
    this.assertCanAttemptOrThrow();

    // Pre-session SSRF, robots.txt, and rate-limiter checks BEFORE consuming a session slot
    const parsed = this.skipSsrfCheck
      ? new URL(url)
      : await assertSafeUrl(url);
    if (!this.skipRobots) {
      const allowed = await robots.isAllowed(url);
      if (!allowed) {
        throw new CloudBrowserFetchError(
          'blocked_robots',
          `Disallowed by robots.txt: ${url}`,
          false,
        );
      }
    }
    await rateLimiter.wait(parsed.hostname);

    return this.semaphore.use(async () => {
      this.assertCanAttemptOrThrow();

      let resolved: ResolvedCloudBrowserEndpoint;
      try {
        resolved = this.deps.resolveEndpoint
          ? await this.deps.resolveEndpoint()
          : await this.resolveEndpointImpl();
      } catch (err) {
        if (err instanceof CloudBrowserAuthError) {
          const msg = this.redact(err.message);
          this.budget.tripAuthHalt(msg);
          throw new CloudBrowserAuthError(msg);
        }
        const rawMsg = err instanceof Error ? err.message : String(err);
        const msg = this.redact(rawMsg);
        const kind = this.classifyProviderError(err);
        if (kind === 'auth_quota') {
          this.budget.tripAuthHalt(msg);
          throw new CloudBrowserAuthError(msg);
        }
        throw new CloudBrowserFetchError(
          kind === 'transient' ? 'timeout' : 'probe_blocked',
          `${this.name} endpoint resolution failed: ${msg}`,
          false,
        );
      }

      const secrets = [
        ...(resolved.secretsToRedact ?? []),
        ...extractWsPasswordSecrets(resolved.wsEndpoint),
      ];

      if (!this.budget.tryConsumeSession()) {
        this.assertCanAttemptOrThrow(secrets);
        throw new CloudBrowserCapError(
          `${this.name} session cap reached (${this.budget.sessionsUsed}/${this.budget.maxSessions})`,
        );
      }

      let browser: Browser | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          browser = await this.connectOverCDP(resolved.wsEndpoint, {
            timeout: this.connectTimeoutMs,
          });
          break;
        } catch (err) {
          const rawMsg = err instanceof Error ? err.message : String(err);
          const msg = this.redact(rawMsg, secrets);
          const kind = this.classifyProviderError(err);

          if (kind === 'auth_quota') {
            this.budget.tripAuthHalt(msg);
            throw new CloudBrowserAuthError(msg);
          }

          if (kind === 'transient' && attempt === 0) {
            this.logProgress(
              `  [${this.name}:retry] transient CDP connect failure (${msg}); retrying in ${this.retryBackoffMs}ms`,
              secrets,
            );
            await this.sleepFn(this.retryBackoffMs);
            continue;
          }

          throw new CloudBrowserFetchError(
            kind === 'transient' ? 'timeout' : 'probe_blocked',
            `${this.name} CDP connect failed for ${url}: ${msg}`,
            false,
          );
        }
      }

      if (!browser) {
        throw new CloudBrowserFetchError(
          'probe_blocked',
          `${this.name} CDP connect returned no browser for ${url}`,
          false,
        );
      }

      let createdContext: BrowserContext | null = null;

      try {
        const contexts =
          typeof browser.contexts === 'function' ? browser.contexts() : [];
        let page: Page;
        if (contexts.length > 0) {
          const existingCtx = contexts[0];
          const pages =
            typeof existingCtx.pages === 'function' ? existingCtx.pages() : [];
          page = pages.length > 0 ? pages[0] : await existingCtx.newPage();
        } else {
          createdContext = await browser.newContext();
          page = await createdContext.newPage();
        }

        const mapNavigationError = (err: unknown, targetUrl: string): Error => {
          const rawMsg = err instanceof Error ? err.message : String(err);
          const redactedMsg = this.redact(rawMsg, secrets);
          const kind = this.classifyProviderError(err);
          if (kind === 'auth_quota') {
            this.budget.tripAuthHalt(redactedMsg);
            return new CloudBrowserAuthError(redactedMsg);
          }
          const classified = classifyPlaywrightNavigationError(err, targetUrl);
          return new CloudBrowserFetchError(
            classified.taxonomy,
            this.redact(classified.message, secrets),
            true,
          );
        };

        const runCollect = async (
          targetUrl: string,
        ): Promise<PlaywrightFetchOutcome> => {
          try {
            return await this.collectPageFn(page, targetUrl, {
              navTimeoutMs: this.navTimeoutMs,
              networkIdleTimeoutMs: this.networkIdleTimeoutMs,
              settleMs: this.settleMs,
              blockMediaAndFonts: false,
              skipSsrfCheck: this.skipSsrfCheck,
              mapNavigationError,
            });
          } catch (err) {
            if (err instanceof CloudBrowserAuthError) {
              const msg = this.redact(err.message, secrets);
              this.budget.tripAuthHalt(msg);
              throw new CloudBrowserAuthError(msg);
            }
            if (err instanceof CloudBrowserFetchError) {
              throw new CloudBrowserFetchError(
                err.taxonomy,
                this.redact(err.message, secrets),
                err.cdpSessionRan,
              );
            }
            if (err instanceof CrawlBlockedError) {
              throw new CloudBrowserFetchError(
                err.taxonomy,
                this.redact(err.message, secrets),
                true,
              );
            }
            const rawMsg = err instanceof Error ? err.message : String(err);
            const msg = this.redact(rawMsg, secrets);
            const kind = this.classifyProviderError(err);
            if (kind === 'auth_quota') {
              this.budget.tripAuthHalt(msg);
              throw new CloudBrowserAuthError(msg);
            }
            throw new CloudBrowserFetchError(
              kind === 'transient' ? 'timeout' : 'unknown_error',
              msg,
              true,
            );
          }
        };

        const landingOutcome = await runCollect(url);

        const visitedInternalUrls = new Set<string>([landingOutcome.finalUrl]);
        const domBlocks: string[] = [landingOutcome.renderedText];
        const jsonBlocks: string[] = landingOutcome.interceptedMenuJsonText
          ? [landingOutcome.interceptedMenuJsonText]
          : [];
        const pdfUrls = new Set<string>(landingOutcome.discoveredPdfUrls);
        const imageUrls = new Set<string>(landingOutcome.discoveredImageUrls);
        const discoveredMenuUrls = new Set<string>(
          landingOutcome.discoveredMenuUrls,
        );
        let mergedHtml = landingOutcome.html;

        const landingCombinedText = `${landingOutcome.renderedText}\n${landingOutcome.interceptedMenuJsonText}`;
        if (countPriceHits(landingCombinedText) < 3) {
          const sameOriginSubLinks = selectSameOriginSubLinks(landingOutcome, 2);
          for (const subUrl of sameOriginSubLinks) {
            try {
              if (!this.skipSsrfCheck) {
                await assertSafeUrl(subUrl);
              }
              if (!this.skipRobots) {
                const subAllowed = await robots.isAllowed(subUrl);
                if (!subAllowed) continue;
              }
              visitedInternalUrls.add(subUrl);
              this.logProgress(
                `  [${this.name}:sub-link] same-session hop -> ${subUrl}`,
                secrets,
              );
              const subOutcome = await runCollect(subUrl);
              visitedInternalUrls.add(subOutcome.finalUrl);

              if (subOutcome.renderedText) {
                domBlocks.push(subOutcome.renderedText);
              }
              if (subOutcome.interceptedMenuJsonText) {
                jsonBlocks.push(subOutcome.interceptedMenuJsonText);
              }
              if (subOutcome.html) {
                mergedHtml = `${mergedHtml}\n${subOutcome.html}`;
              }
              for (const pdf of subOutcome.discoveredPdfUrls) {
                pdfUrls.add(pdf);
              }
              for (const img of subOutcome.discoveredImageUrls) {
                imageUrls.add(img);
              }
              for (const menuUrl of subOutcome.discoveredMenuUrls) {
                discoveredMenuUrls.add(menuUrl);
              }
            } catch (subErr) {
              if (subErr instanceof CloudBrowserAuthError) {
                throw subErr;
              }
              // Swallow non-auth sub-link errors so landing content is preserved
            }
          }
        }

        // Exclude landing finalUrl and any same-session visitedInternalUrls from discoveredMenuUrls
        for (const visited of visitedInternalUrls) {
          discoveredMenuUrls.delete(visited);
        }
        discoveredMenuUrls.delete(landingOutcome.finalUrl);

        return {
          finalUrl: landingOutcome.finalUrl,
          renderedText: dedupeMergedLines(domBlocks),
          interceptedMenuJsonText: Array.from(new Set(jsonBlocks))
            .filter(Boolean)
            .join('\n\n'),
          html: mergedHtml,
          discoveredPdfUrls: Array.from(pdfUrls),
          discoveredImageUrls: Array.from(imageUrls),
          discoveredMenuUrls: Array.from(discoveredMenuUrls),
        };
      } finally {
        if (createdContext) {
          await createdContext.close().catch(() => {});
        }
        await browser.close().catch(() => {});
      }
    });
  }
}
