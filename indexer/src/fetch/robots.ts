import dns from 'node:dns/promises';
import net from 'node:net';
import robotsParser from 'robots-parser';
import { config } from '../config.js';
import type { FailureTaxonomy } from '../types.js';

export class CrawlBlockedError extends Error {
  constructor(
    public readonly taxonomy: FailureTaxonomy,
    message: string,
  ) {
    super(message);
    this.name = 'CrawlBlockedError';
  }
}

export function isPrivateIp(ip: string): boolean {
  const clean = ip.replace(/^::ffff:/i, '');
  if (net.isIPv4(clean)) {
    const parts = clean.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // Link-local / Cloud IMDS
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }
  if (net.isIPv6(clean)) {
    const lower = clean.toLowerCase();
    if (
      lower === '::1' ||
      lower === '::' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe80') ||
      lower.startsWith('ff')
    ) {
      return true;
    }
    return false;
  }
  return true;
}

export async function assertSafeUrl(rawUrl: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new CrawlBlockedError('dead_domain', `Invalid URL: ${rawUrl}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new CrawlBlockedError('ssrf_blocked', `Disallowed protocol: ${u.protocol}`);
  }
  const host = u.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new CrawlBlockedError('ssrf_blocked', `Blocked local hostname: ${host}`);
  }

  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw new CrawlBlockedError('ssrf_blocked', `Blocked private IP: ${host}`);
    }
    return u;
  }

  let addrs: Array<{ address: string }>;
  try {
    addrs = await dns.lookup(host, { all: true });
  } catch (err) {
    throw new CrawlBlockedError(
      'dead_domain',
      `DNS lookup failed for ${host}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!addrs || addrs.length === 0) {
    throw new CrawlBlockedError('dead_domain', `No DNS records for ${host}`);
  }

  for (const rec of addrs) {
    if (isPrivateIp(rec.address)) {
      throw new CrawlBlockedError(
        'ssrf_blocked',
        `Hostname ${host} resolved to private IP ${rec.address}`,
      );
    }
  }

  return u;
}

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
];

export function looksLikeWafChallenge(
  status: number,
  bodyText: string,
): boolean {
  const sample = bodyText.slice(0, 8000);
  if (status === 403 || status === 429 || status === 503) {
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
  },
): Promise<SafeFetchResult> {
  const maxBytes = options.maxBytes ?? config.maxHtmlBytes;
  const timeoutMs = options.timeoutMs ?? config.fetchTimeoutMs;
  let currentUrl = rawUrl;
  const maxRedirects = 5;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const parsed = await assertSafeUrl(currentUrl);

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
      res = await fetch(currentUrl, {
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
      const msg = err instanceof Error ? err.message : String(err);
      if (/timeout|abort/i.test(msg)) {
        throw new CrawlBlockedError('timeout', `Timeout fetching ${currentUrl}`);
      }
      throw new CrawlBlockedError(
        'dead_domain',
        `Network error fetching ${currentUrl}: ${msg}`,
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

    if (
      res.status >= 400 ||
      (contentType.includes('text/html') &&
        looksLikeWafChallenge(res.status, buffer.toString('utf8', 0, 8192)))
    ) {
      if (looksLikeWafChallenge(res.status, buffer.toString('utf8', 0, 8192))) {
        throw new CrawlBlockedError(
          'blocked_waf',
          `WAF / bot challenge (HTTP ${res.status}) at ${currentUrl}`,
        );
      }
      if (res.status === 404 || res.status === 410 || res.status >= 500) {
        throw new CrawlBlockedError(
          'dead_domain',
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
