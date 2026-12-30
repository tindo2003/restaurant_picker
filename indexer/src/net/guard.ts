import dns from 'node:dns/promises';
import net from 'node:net';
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
    throw new CrawlBlockedError(
      'ssrf_blocked',
      `Disallowed protocol: ${u.protocol}`,
    );
  }
  const host = u.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new CrawlBlockedError(
      'ssrf_blocked',
      `Blocked local hostname: ${host}`,
    );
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
 * Extracts the registrable domain (eTLD+1) from a hostname for same-brand
 * sibling matching and host policy checks.
 */
export function getRegistrableHost(hostname: string): string {
  const clean = hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  const parts = clean.split('.');
  if (parts.length <= 2) return clean;
  const lastTwo = parts.slice(-2).join('.');
  if (['co.uk', 'com.au', 'co.jp', 'com.tw', 'com.vn'].includes(lastTwo)) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

/**
 * Simple FIFO async semaphore used to strictly cap concurrent operations
 * (such as headless Playwright pages or Bedrock grounding calls).
 */
export class AsyncSemaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly maxConcurrent: number) {}

  public get inFlight(): number {
    return this.active;
  }

  public async acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active++;
  }

  public release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) next();
  }

  public async use<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}
