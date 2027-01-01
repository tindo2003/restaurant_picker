import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.js';
import {
  BaseCloudBrowserProvider,
  CloudBrowserAuthError,
  CloudBrowserSessionBudget,
  redactSecrets,
  type CloudBrowserErrorKind,
  type CloudBrowserProviderDeps,
  type ResolvedCloudBrowserEndpoint,
} from './cloudBrowserProvider.js';
import type { PlaywrightFetchOutcome } from './playwrightFetcher.js';
import type { DomainRateLimiter, RobotsCache } from './robots.js';

export const BrightDataSessionBudget = CloudBrowserSessionBudget;
export type BrightDataSessionBudget = CloudBrowserSessionBudget;

export interface ResolveBrightDataEndpointOptions {
  wss?: string;
  apiKey?: string;
  zone?: string;
  country?: string;
  apiBaseUrl?: string;
  credentialsPath?: string;
  fetchImpl?: typeof fetch;
  bypassCache?: boolean;
}

const endpointCache = new Map<string, ResolvedCloudBrowserEndpoint>();

export function clearBrightDataEndpointCache(): void {
  endpointCache.clear();
}

function loadBrightDataCliApiKey(credentialsPath?: string): string {
  const candidates = [
    credentialsPath,
    process.env.BRIGHTDATA_CREDENTIALS_PATH,
    path.join(os.homedir(), '.config', 'brightdata-cli', 'credentials.json'),
    path.join(
      os.homedir(),
      'Library',
      'Application Support',
      'brightdata-cli',
      'credentials.json',
    ),
    path.join(os.homedir(), '.brightdata-cli', 'credentials.json'),
  ].filter((p): p is string => typeof p === 'string' && p.trim().length > 0);

  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const candidate =
        typeof parsed.api_key === 'string'
          ? parsed.api_key
          : typeof parsed.apiKey === 'string'
            ? parsed.apiKey
            : typeof parsed.token === 'string'
              ? parsed.token
              : '';
      if (candidate.trim()) {
        return candidate.trim();
      }
    } catch {
      // Try next candidate
    }
  }
  return '';
}

function extractWssSecrets(wss: string): string[] {
  const secrets: string[] = [];
  try {
    const u = new URL(wss);
    if (u.password) {
      secrets.push(u.password);
      try {
        const decoded = decodeURIComponent(u.password);
        if (decoded) secrets.push(decoded);
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return secrets;
}

async function fetchJsonChecked(
  url: string,
  apiKey: string,
  fetchImpl: typeof fetch,
  label: string,
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const cause =
      err && typeof err === 'object' && 'cause' in err
        ? (err as { cause?: { code?: unknown; message?: unknown } }).cause
        : undefined;
    const causePart = [
      typeof cause?.code === 'string' ? cause.code : '',
      typeof cause?.message === 'string' ? cause.message : '',
    ]
      .filter(Boolean)
      .join(' ');
    const sanitized = redactSecrets(
      causePart ? `${rawMsg} (${causePart})` : rawMsg,
      [apiKey],
    );
    const wrapped = new Error(
      `Bright Data ${label} request failed: ${sanitized}`,
    );
    if (err instanceof Error && err.name) {
      wrapped.name = err.name;
    }
    throw wrapped;
  }

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    const snippet = redactSecrets(bodyText.slice(0, 240), [apiKey]);
    throw new Error(
      `Bright Data ${label} failed: HTTP ${res.status}${snippet ? ` (${snippet})` : ''}`,
    );
  }

  return res.json();
}

export async function resolveBrightDataCdpEndpoint(
  options: ResolveBrightDataEndpointOptions = {},
): Promise<ResolvedCloudBrowserEndpoint> {
  // Design A: explicit WSS endpoint
  const rawWss =
    options.wss !== undefined
      ? options.wss.trim()
      : options.apiKey !== undefined
        ? ''
        : config.brightDataBrowserWss;

  if (rawWss) {
    let parsed: URL;
    try {
      parsed = new URL(rawWss);
    } catch {
      throw new CloudBrowserAuthError(
        `Invalid Bright Data WSS URL: ${redactSecrets(rawWss)}`,
      );
    }
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      throw new CloudBrowserAuthError(
        `Invalid Bright Data WSS protocol (${parsed.protocol})`,
      );
    }
    return {
      wsEndpoint: rawWss,
      secretsToRedact: extractWssSecrets(rawWss),
    };
  }

  // Design B: API key (config/env or brightdata-cli/credentials.json)
  const apiKey = (
    options.apiKey ??
    config.brightDataApiKey ??
    ''
  ).trim() || loadBrightDataCliApiKey(options.credentialsPath);

  if (!apiKey) {
    throw new CloudBrowserAuthError(
      'Bright Data credentials not configured (set BRIGHTDATA_BROWSER_WSS or BRIGHTDATA_API_KEY)',
    );
  }

  const zoneOverride = (
    options.zone ??
    config.brightDataBrowserZone ??
    ''
  ).trim();
  const country =
    (options.country ?? config.brightDataCountry ?? 'us')
      .trim()
      .toLowerCase() || 'us';
  const apiBaseUrl = (
    options.apiBaseUrl ?? 'https://api.brightdata.com'
  ).replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;

  const cacheKey = `${apiBaseUrl}::${apiKey}::${zoneOverride || 'auto'}::${country}`;
  if (!options.bypassCache) {
    const cached = endpointCache.get(cacheKey);
    if (cached) {
      return {
        wsEndpoint: cached.wsEndpoint,
        secretsToRedact: [...(cached.secretsToRedact ?? [])],
      };
    }
  }

  const statusPayload = (await fetchJsonChecked(
    `${apiBaseUrl}/status`,
    apiKey,
    fetchImpl,
    '/status',
  )) as Record<string, unknown>;
  const customerRaw =
    statusPayload?.customer ??
    statusPayload?.customer_id ??
    statusPayload?.account_id ??
    statusPayload?.id;
  const customer =
    typeof customerRaw === 'string' || typeof customerRaw === 'number'
      ? String(customerRaw).trim()
      : '';
  if (!customer) {
    throw new CloudBrowserAuthError(
      'Bright Data /status did not return a customer ID',
    );
  }

  const zonesPayload = await fetchJsonChecked(
    `${apiBaseUrl}/zone/get_active_zones`,
    apiKey,
    fetchImpl,
    '/zone/get_active_zones',
  );
  const zonesList = Array.isArray(zonesPayload)
    ? zonesPayload
    : Array.isArray((zonesPayload as Record<string, unknown>)?.zones)
      ? ((zonesPayload as Record<string, unknown>).zones as unknown[])
      : Array.isArray((zonesPayload as Record<string, unknown>)?.data)
        ? ((zonesPayload as Record<string, unknown>).data as unknown[])
        : [];

  let selectedZone = '';
  for (const entry of zonesList) {
    if (!entry || typeof entry !== 'object') continue;
    const z = entry as Record<string, unknown>;
    const zName =
      typeof z.name === 'string'
        ? z.name.trim()
        : typeof z.zone === 'string'
          ? z.zone.trim()
          : '';
    const zType =
      typeof z.type === 'string'
        ? z.type.trim().toLowerCase()
        : typeof z.zone_type === 'string'
          ? z.zone_type.trim().toLowerCase()
          : '';
    if (!zName) continue;
    if (zoneOverride) {
      if (zName === zoneOverride) {
        selectedZone = zName;
        break;
      }
    } else if (zType === 'browser_api') {
      selectedZone = zName;
      break;
    }
  }

  if (!selectedZone) {
    throw new CloudBrowserAuthError(
      zoneOverride
        ? `zone_not_found: Bright Data zone "${zoneOverride}" is not active`
        : 'zone_not_found: no active browser_api zone found',
    );
  }

  const pwPayload = await fetchJsonChecked(
    `${apiBaseUrl}/zone/passwords?zone=${encodeURIComponent(selectedZone)}`,
    apiKey,
    fetchImpl,
    '/zone/passwords',
  );

  let password = '';
  if (Array.isArray(pwPayload)) {
    const first = pwPayload.find(
      (p): p is string => typeof p === 'string' && p.trim().length > 0,
    );
    if (first) password = first.trim();
  } else if (pwPayload && typeof pwPayload === 'object') {
    const obj = pwPayload as Record<string, unknown>;
    if (Array.isArray(obj.passwords)) {
      const first = obj.passwords.find(
        (p): p is string => typeof p === 'string' && p.trim().length > 0,
      );
      if (first) password = first.trim();
    } else if (typeof obj.password === 'string' && obj.password.trim()) {
      password = obj.password.trim();
    }
  }

  if (!password) {
    throw new CloudBrowserAuthError(
      `wrong_password: Bright Data /zone/passwords returned no password for zone "${selectedZone}"`,
    );
  }

  const wsEndpoint = `wss://brd-customer-${encodeURIComponent(customer)}-zone-${encodeURIComponent(selectedZone)}-country-${encodeURIComponent(country)}:${encodeURIComponent(password)}@brd.superproxy.io:9222`;
  const result: ResolvedCloudBrowserEndpoint = {
    wsEndpoint,
    secretsToRedact: [apiKey, password, encodeURIComponent(password)],
  };

  endpointCache.set(cacheKey, result);
  return {
    wsEndpoint: result.wsEndpoint,
    secretsToRedact: [...(result.secretsToRedact ?? [])],
  };
}

const ERROR_URL_RE = /\b(?:https?|wss?):\/\/[^\s"'<>)]+/gi;

const BRIGHTDATA_AUTH_QUOTA_RE =
  /wrong_password|zone_not_found|insufficient_balance|account_suspended|ERR_PROXY_AUTH_REQUESTED|proxy\s+auth(?:entication)?(?:\s+required)?|\b(?:http(?:\/\d(?:\.\d)?)?\s+|status(?:\s*code)?\s*[:=]?\s*|unexpected\s+server\s+response\s*[:=]?\s*|proxy\s+)(?:401|403|407)\b|\b(?:401\s+unauthorized|403\s+forbidden|407\s+proxy)\b|\b(?:unauthorized|forbidden)\b/i;

export function classifyBrightDataError(err: unknown): CloudBrowserErrorKind {
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err);
  const cause =
    err && typeof err === 'object' && 'cause' in err
      ? (err as { cause?: { code?: unknown; message?: unknown } }).cause
      : undefined;
  const rawCombined = `${name} ${msg} ${typeof cause?.code === 'string' ? cause.code : ''} ${typeof cause?.message === 'string' ? cause.message : ''}`;
  const combined = rawCombined.replace(ERROR_URL_RE, ' ');

  if (BRIGHTDATA_AUTH_QUOTA_RE.test(combined)) {
    return 'auth_quota';
  }
  if (
    /Timeout|client_timeout|no_free_workers|browser_disconnected|worker_disconnect|job_killed|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i.test(
      combined,
    )
  ) {
    return 'transient';
  }
  if (/blocked_waf|captcha|challenge/i.test(combined)) {
    return 'waf';
  }
  return 'other';
}

export interface BrightDataBrowserProviderOptions
  extends CloudBrowserProviderDeps,
    ResolveBrightDataEndpointOptions {}

export class BrightDataBrowserProvider extends BaseCloudBrowserProvider {
  public readonly name = 'brightdata';
  public readonly browserTier = 'brightdata_browser' as const;
  public readonly jsonTier = 'brightdata_json' as const;
  public readonly missTag = 'brightdata_miss';

  private readonly bdOptions: ResolveBrightDataEndpointOptions;

  constructor(options: BrightDataBrowserProviderOptions = {}) {
    super({
      ...options,
      maxSessions: options.maxSessions ?? config.brightDataMaxSessions,
      concurrency: options.concurrency ?? config.brightDataConcurrency,
      connectTimeoutMs:
        options.connectTimeoutMs ?? config.brightDataConnectTimeoutMs,
      navTimeoutMs: options.navTimeoutMs ?? config.brightDataNavTimeoutMs,
    });
    this.bdOptions = {
      wss: options.wss,
      apiKey: options.apiKey,
      zone: options.zone,
      country: options.country,
      apiBaseUrl: options.apiBaseUrl,
      credentialsPath: options.credentialsPath,
      fetchImpl: options.fetchImpl,
      bypassCache: options.bypassCache,
    };
  }

  protected override getStaticSecretsToRedact(): string[] {
    const out: string[] = [];
    if (this.bdOptions.apiKey) out.push(this.bdOptions.apiKey);
    if (config.brightDataApiKey) out.push(config.brightDataApiKey);
    if (this.bdOptions.wss) out.push(...extractWssSecrets(this.bdOptions.wss));
    if (config.brightDataBrowserWss) {
      out.push(...extractWssSecrets(config.brightDataBrowserWss));
    }
    return out;
  }

  protected override async resolveEndpointImpl(): Promise<ResolvedCloudBrowserEndpoint> {
    return resolveBrightDataCdpEndpoint(this.bdOptions);
  }

  protected override classifyProviderError(
    err: unknown,
  ): CloudBrowserErrorKind {
    return classifyBrightDataError(err);
  }
}

export async function fetchWithBrightDataBrowser(
  url: string,
  rateLimiter: DomainRateLimiter,
  robots: RobotsCache,
  budget?: CloudBrowserSessionBudget,
  deps: Omit<BrightDataBrowserProviderOptions, 'budget'> = {},
): Promise<PlaywrightFetchOutcome> {
  const provider = new BrightDataBrowserProvider({
    ...deps,
    budget,
  });
  return provider.fetch(url, rateLimiter, robots);
}
