import robotsParser from 'robots-parser';
import { config } from '../config.js';
import { assertSafeUrl, CrawlBlockedError } from '../net/guard.js';

/**
 * Per-domain politeness rate limiter (>= config.domainMinDelayMs between hits).
 */
export class DomainRateLimiter {
  private readonly nextAllowed = new Map<string, number>();

  constructor(private readonly minDelayMs = config.domainMinDelayMs) {}

  public async wait(hostname: string): Promise<void> {
    if (this.minDelayMs <= 0) return;
    const key = hostname.toLowerCase();
    const now = Date.now();
    const target = this.nextAllowed.get(key) ?? 0;
    const waitMs = Math.max(0, target - now);
    this.nextAllowed.set(key, Math.max(now, target) + this.minDelayMs);
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

/**
 * Cached RFC 9309 robots.txt checker per origin.
 */
export class RobotsCache {
  private readonly cache = new Map<
    string,
    ReturnType<typeof robotsParser> | null
  >();

  public async isAllowed(rawUrl: string): Promise<boolean> {
    let u: URL;
    try {
      u = new URL(rawUrl);
    } catch {
      return false;
    }

    const origin = u.origin;
    if (!this.cache.has(origin)) {
      const robotsUrl = `${origin}/robots.txt`;
      try {
        await assertSafeUrl(robotsUrl);
        const res = await fetch(robotsUrl, {
          headers: { 'User-Agent': config.userAgent },
          redirect: 'follow',
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          const text = await res.text();
          this.cache.set(origin, robotsParser(robotsUrl, text));
        } else {
          // 404 / 5xx -> fail-open per RFC 9309
          this.cache.set(origin, null);
        }
      } catch {
        this.cache.set(origin, null);
      }
    }

    const parser = this.cache.get(origin);
    if (!parser) return true;
    const allowedCustom = parser.isAllowed(rawUrl, config.userAgent);
    const allowedWildcard = parser.isAllowed(rawUrl, '*');
    if (allowedCustom === false || allowedWildcard === false) {
      return false;
    }
    return true;
  }
}

const WAF_SIGNATURES = [
  /just a moment\.\.\./i,
  /cf-browser-verification/i,
  /checking your browser before accessing/i,
  /enable javascript and cookies to continue/i,
  /attention required!\s*\|\s*cloudflare/i,
  /px-captcha/i,
  /perimeterx/i,
  /datadome/i,
  /access denied.*reference #/i,
  /bot detection/i,
  /verify you are (a )?human/i,
  /g-recaptcha/i,
  /hcaptcha/i,
  /challenges\.cloudflare\.com/i,
  /\.well-known\/sgcaptcha/i,
  /\bsgcaptcha\b/i,
];

function getHeaderCaseInsensitive(
  headers: Headers | Record<string, string | undefined> | undefined,
  name: string,
): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === 'function') {
    const val = (headers as Headers).get(name);
    return val ? val.trim() : null;
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === 'string' && v.trim()) {
      return v.trim();
    }
  }
  return null;
}

export function looksLikeWafChallenge(
  status: number,
  bodyText: string,
  headers?: Headers | Record<string, string | undefined>,
): boolean {
  // SiteGround CAPTCHA returns HTTP 202 with header `sg-captcha: challenge`
  if (getHeaderCaseInsensitive(headers, 'sg-captcha')) {
    return true;
  }
  const sample = bodyText.slice(0, 8000);
  if (/\.well-known\/sgcaptcha/i.test(sample)) {
    return true;
  }
  if (status === 202 || status === 403 || status === 429 || status === 503) {
    if (WAF_SIGNATURES.some((re) => re.test(sample))) return true;
    if (status === 403 && sample.length < 4000) return true;
  }
  // Sometimes Cloudflare returns 200 or 503 with challenge title
  if (
    /<title>\s*(just a moment|attention required|access denied|verify you are human)/i.test(
      sample,
    )
  ) {
    return true;
  }
  return false;
}

export interface SafeFetchResult {
  finalUrl: string;
  status: number;
  contentType: string;
  buffer: Buffer;
}

export async function safeFetchBuffer(
  rawUrl: string,
  options: {
    rateLimiter: DomainRateLimiter;
    robots: RobotsCache;
    maxBytes?: number;
    timeoutMs?: number;
    userAgent?: string;
    skipRobots?: boolean;
    fetchFn?: typeof fetch;
    skipSsrfCheck?: boolean;
  },
): Promise<SafeFetchResult> {
  const maxBytes = options.maxBytes ?? config.maxHtmlBytes;
  const timeoutMs = options.timeoutMs ?? config.fetchTimeoutMs;
  const fetchImpl = options.fetchFn ?? fetch;
  let currentUrl = rawUrl;
  const maxRedirects = 5;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const parsed = options.skipSsrfCheck
      ? new URL(currentUrl)
      : await assertSafeUrl(currentUrl);

    if (!options.skipRobots) {
      const allowed = await options.robots.isAllowed(currentUrl);
      if (!allowed) {
        throw new CrawlBlockedError(
          'blocked_robots',
          `Disallowed by robots.txt: ${currentUrl}`,
        );
      }
    }

    await options.rateLimiter.wait(parsed.hostname);

    let res: Response;
    try {
      res = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': options.userAgent ?? config.browserUserAgent,
          Accept:
            'text/html,application/xhtml+xml,application/pdf,image/webp,image/png,image/jpeg,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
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
      if (/timeout|abort|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT/i.test(combined)) {
        throw new CrawlBlockedError('timeout', `Timeout fetching ${currentUrl}`);
      }
      if (/ENOTFOUND|EAI_NONAME|NXDOMAIN/i.test(combined)) {
        throw new CrawlBlockedError(
          'dead_domain',
          `DNS error fetching ${currentUrl}: ${msg || name}`,
        );
      }
      // DNS already resolved via assertSafeUrl; TCP resets / closed connections (e.g. SiteGround/EC2 blocks)
      // should remain probe_blocked rather than dead_domain so SerpApi backfill still prioritizes them.
      throw new CrawlBlockedError(
        'probe_blocked',
        `Network error fetching ${currentUrl}: ${code || msg || name}`,
      );
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) {
        throw new CrawlBlockedError(
          'dead_domain',
          `Redirect ${res.status} without location on ${currentUrl}`,
        );
      }
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }

    const contentLength = Number(res.headers.get('content-length') ?? '0');
    if (contentLength > maxBytes) {
      throw new CrawlBlockedError(
        'empty_menu',
        `Response exceeds ${maxBytes} bytes (${contentLength}) at ${currentUrl}`,
      );
    }

    const chunks: Buffer[] = [];
    let total = 0;
    if (res.body) {
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            total += value.byteLength;
            if (total > maxBytes) {
              await reader.cancel();
              break;
            }
            chunks.push(Buffer.from(value));
          }
        }
      } catch (err) {
        if (chunks.length === 0) {
          throw new CrawlBlockedError(
            'timeout',
            `Stream read error on ${currentUrl}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    const buffer = Buffer.concat(chunks);
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    const headText =
      contentType.includes('text/html') ||
      res.status === 202 ||
      res.status >= 400 ||
      Boolean(res.headers.get('sg-captcha'))
        ? buffer.toString('utf8', 0, 8192)
        : '';
    const isWaf = looksLikeWafChallenge(res.status, headText, res.headers);

    if (res.status >= 400 || isWaf) {
      if (isWaf) {
        throw new CrawlBlockedError(
          'blocked_waf',
          `WAF / bot challenge (HTTP ${res.status}) at ${currentUrl}`,
        );
      }
      if (res.status === 404 || res.status === 410) {
        throw new CrawlBlockedError(
          'dead_domain',
          `HTTP ${res.status} at ${currentUrl}`,
        );
      }
      if (res.status >= 500) {
        throw new CrawlBlockedError(
          'probe_blocked',
          `HTTP ${res.status} at ${currentUrl}`,
        );
      }
      if (res.status === 403 || res.status === 429) {
        throw new CrawlBlockedError(
          'blocked_waf',
          `HTTP ${res.status} access denied at ${currentUrl}`,
        );
      }
    }

    return {
      finalUrl: currentUrl,
      status: res.status,
      contentType,
      buffer,
    };
  }

  throw new CrawlBlockedError(
    'dead_domain',
    `Too many redirects starting from ${rawUrl}`,
  );
}
