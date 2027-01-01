import { config } from '../config.js';
import { isFoodRelevantThread } from './presets.js';

export type MentionProviderMode = 'auto' | 'arctic_shift' | 'reddit';

export interface MentionComment {
  id: string;
  body: string;
  score: number;
  createdUtc: number;
  author?: string;
}

export interface MentionThread {
  id: string;
  subreddit: string;
  title: string;
  selftext: string;
  createdUtc: number;
  score: number;
  numComments: number;
  linkFlairText: string | null;
  permalink: string;
  stickied?: boolean;
  comments: MentionComment[];
}

export interface StreamSubredditOptions {
  subreddit: string;
  isGeneralSub: boolean;
  foodFlairs?: string[];
  lookbackMonths: number;
  maxPostsPerSub: number;
  skipComments?: boolean;
  maxCommentsPerSub?: number;
  nowSec?: number;
  shouldStop?: () => boolean;
}

export interface StreamSubredditStats {
  subreddit: string;
  isGeneralSub: boolean;
  pagesScanned: number;
  postsScanned: number;
  threadsYielded: number;
  commentsFetched: number;
  commentFetchesSkippedZero: number;
  commentFetchesSkippedOption: number;
  commentFetchesSkippedCap: number;
  stoppedAtCutoff: boolean;
  hitScanCap: boolean;
}

export class MentionProviderAbortedError extends Error {
  constructor(message = 'Mention provider request aborted') {
    super(message);
    this.name = 'MentionProviderAbortedError';
  }
}

export interface MentionProviderDeps {
  minDelayMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  requestTimeoutMs?: number;
  createTimeoutSignal?: (ms: number) => AbortSignal;
  fetchImpl?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
  onProgress?: (msg: string) => void;
}

export interface ArcticShiftProviderDeps extends MentionProviderDeps {
  baseUrl?: string;
}

export interface RedditOAuthProviderDeps extends MentionProviderDeps {
  clientId?: string;
  clientSecret?: string;
  userAgent?: string;
  tokenUrl?: string;
  apiBaseUrl?: string;
}

export interface CreateMentionProviderDeps
  extends ArcticShiftProviderDeps,
    RedditOAuthProviderDeps {}

const DAYS_PER_MONTH = 30.4375;

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toFiniteNumber(val: unknown, fallback = 0): number {
  const n = typeof val === 'number' ? val : Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function toOptionalString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed ? trimmed : null;
}

export abstract class BaseMentionProvider {
  public abstract readonly name: 'arctic_shift' | 'reddit';

  protected readonly minDelayMs: number;
  protected readonly maxRetries: number;
  protected readonly retryBaseDelayMs: number;
  protected readonly requestTimeoutMs: number;
  protected readonly createTimeoutSignal: (ms: number) => AbortSignal;
  protected readonly fetchImpl: typeof fetch;
  protected readonly sleepFn: (ms: number) => Promise<void>;
  protected readonly nowFn: () => number;
  protected readonly onProgress?: (msg: string) => void;

  private nextAllowedAtMs = 0;

  constructor(deps: MentionProviderDeps = {}) {
    this.minDelayMs = Math.max(
      0,
      deps.minDelayMs ?? config.redditMinDelayMs,
    );
    this.maxRetries = Math.max(0, deps.maxRetries ?? 3);
    this.retryBaseDelayMs = Math.max(100, deps.retryBaseDelayMs ?? 1_000);
    this.requestTimeoutMs = Math.max(
      1,
      Math.floor(deps.requestTimeoutMs ?? 20_000),
    );
    this.createTimeoutSignal =
      deps.createTimeoutSignal ?? ((ms) => AbortSignal.timeout(ms));
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.sleepFn = deps.sleepFn ?? defaultSleep;
    this.nowFn = deps.nowFn ?? (() => Date.now());
    this.onProgress = deps.onProgress;
  }

  protected abstract fetchPostsPage(
    subreddit: string,
    cursor: string | null,
    limit: number,
    cutoffUtc: number,
    shouldStop?: () => boolean,
  ): Promise<{ posts: MentionThread[]; nextCursor: string | null }>;

  protected abstract fetchThreadComments(
    subreddit: string,
    postId: string,
    maxComments?: number,
    shouldStop?: () => boolean,
  ): Promise<MentionComment[]>;

  protected pushNextRequestWindow(delayMs: number): void {
    if (delayMs <= 0) return;
    const candidate = this.nowFn() + delayMs;
    if (candidate > this.nextAllowedAtMs) {
      this.nextAllowedAtMs = candidate;
    }
  }

  protected async sleepWithStop(
    ms: number,
    shouldStop?: () => boolean,
  ): Promise<boolean> {
    if (shouldStop?.()) return true;
    if (ms <= 0) return false;
    if (!shouldStop) {
      await this.sleepFn(ms);
      return false;
    }
    let remaining = ms;
    while (remaining > 0) {
      if (shouldStop()) return true;
      const chunkMs = Math.min(50, remaining);
      await this.sleepFn(chunkMs);
      remaining -= chunkMs;
      if (shouldStop()) return true;
    }
    return shouldStop();
  }

  protected async paceRequest(shouldStop?: () => boolean): Promise<void> {
    if (shouldStop?.()) {
      throw new MentionProviderAbortedError(`${this.name} request aborted`);
    }
    const now = this.nowFn();
    const waitMs = this.nextAllowedAtMs - now;
    if (waitMs > 0) {
      const aborted = await this.sleepWithStop(waitMs, shouldStop);
      if (aborted) {
        throw new MentionProviderAbortedError(`${this.name} request aborted`);
      }
    }
    this.nextAllowedAtMs =
      Math.max(this.nowFn(), this.nextAllowedAtMs) + this.minDelayMs;
  }

  protected async requestWithRetry(
    url: string,
    init?: RequestInit,
    shouldStop?: () => boolean,
  ): Promise<Response> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (shouldStop?.()) {
        throw new MentionProviderAbortedError(`${this.name} request aborted`);
      }
      await this.paceRequest(shouldStop);
      if (shouldStop?.()) {
        throw new MentionProviderAbortedError(`${this.name} request aborted`);
      }
      try {
        const timeoutSignal = this.createTimeoutSignal(this.requestTimeoutMs);
        const signal = init?.signal
          ? AbortSignal.any([init.signal, timeoutSignal])
          : timeoutSignal;
        const res = await this.fetchImpl(url, { ...init, signal });
        if (res.status === 429 || (res.status >= 500 && res.status <= 599)) {
          if (attempt < this.maxRetries) {
            if (shouldStop?.()) {
              throw new MentionProviderAbortedError(
                `${this.name} request aborted`,
              );
            }
            const retryAfterRaw = res.headers?.get?.('retry-after');
            const retryAfterSec = retryAfterRaw ? Number(retryAfterRaw) : NaN;
            const backoffMs =
              Number.isFinite(retryAfterSec) && retryAfterSec > 0
                ? Math.min(60_000, Math.ceil(retryAfterSec * 1000))
                : this.retryBaseDelayMs * 2 ** attempt;
            this.onProgress?.(
              `[${this.name}] HTTP ${res.status} on ${url}; retrying in ${backoffMs}ms (attempt ${attempt + 1}/${this.maxRetries})`,
            );
            const aborted = await this.sleepWithStop(backoffMs, shouldStop);
            if (aborted) {
              throw new MentionProviderAbortedError(
                `${this.name} request aborted`,
              );
            }
            continue;
          }
          const snippet = await res.text().catch(() => '');
          throw new Error(
            `${this.name} HTTP ${res.status}: ${snippet.slice(0, 200)}`,
          );
        }
        return res;
      } catch (err) {
        if (err instanceof MentionProviderAbortedError) {
          throw err;
        }
        if (shouldStop?.()) {
          throw new MentionProviderAbortedError(`${this.name} request aborted`);
        }
        const message = err instanceof Error ? err.message : String(err);
        // Do not retry explicit non-429/5xx HTTP errors thrown above
        if (message.startsWith(`${this.name} HTTP `)) {
          throw err;
        }
        lastError = err instanceof Error ? err : new Error(message);
        if (attempt < this.maxRetries) {
          const backoffMs = this.retryBaseDelayMs * 2 ** attempt;
          this.onProgress?.(
            `[${this.name}] request error on ${url} (${lastError.message}); retrying in ${backoffMs}ms`,
          );
          const aborted = await this.sleepWithStop(backoffMs, shouldStop);
          if (aborted) {
            throw new MentionProviderAbortedError(
              `${this.name} request aborted`,
            );
          }
          continue;
        }
      }
    }

    throw lastError ?? new Error(`${this.name} request failed: ${url}`);
  }

  public async streamSubredditThreads(
    options: StreamSubredditOptions,
    onThread: (thread: MentionThread) => Promise<void> | void,
  ): Promise<StreamSubredditStats> {
    const nowSec = options.nowSec ?? Math.floor(this.nowFn() / 1000);
    const cutoffUtc =
      nowSec - options.lookbackMonths * DAYS_PER_MONTH * 86_400;
    const maxPostsPerSub = Math.max(1, options.maxPostsPerSub);
    const scanCap = options.isGeneralSub ? maxPostsPerSub * 4 : maxPostsPerSub;
    const pageLimit = Math.min(100, scanCap);

    const stats: StreamSubredditStats = {
      subreddit: options.subreddit,
      isGeneralSub: options.isGeneralSub,
      pagesScanned: 0,
      postsScanned: 0,
      threadsYielded: 0,
      commentsFetched: 0,
      commentFetchesSkippedZero: 0,
      commentFetchesSkippedOption: 0,
      commentFetchesSkippedCap: 0,
      stoppedAtCutoff: false,
      hitScanCap: false,
    };

    let cursor: string | null = null;

    try {
      while (
        !options.shouldStop?.() &&
        stats.threadsYielded < maxPostsPerSub &&
        stats.postsScanned < scanCap
      ) {
        const remainingScanBudget = scanCap - stats.postsScanned;
        const requestLimit = Math.min(pageLimit, remainingScanBudget);
        const page = await this.fetchPostsPage(
          options.subreddit,
          cursor,
          requestLimit,
          cutoffUtc,
          options.shouldStop,
        );
        stats.pagesScanned++;

        if (page.posts.length === 0) {
          break;
        }

        let hitCutoffStop = false;

        for (const post of page.posts) {
          if (options.shouldStop?.()) break;
          if (stats.postsScanned >= scanCap) {
            if (stats.threadsYielded < maxPostsPerSub) {
              stats.hitScanCap = true;
            }
            break;
          }
          stats.postsScanned++;

          if (post.createdUtc < cutoffUtc) {
            if (!post.stickied) {
              hitCutoffStop = true;
              stats.stoppedAtCutoff = true;
              break;
            }
            // Old stickied/pinned posts sit at the top of listings; skip without stopping pagination.
            continue;
          }

          if (
            options.isGeneralSub &&
            !isFoodRelevantThread(
              post.title,
              post.linkFlairText,
              options.foodFlairs,
            )
          ) {
            continue;
          }

          let comments: MentionComment[] = [];
          if (options.skipComments) {
            stats.commentFetchesSkippedOption++;
          } else if (post.numComments <= 0) {
            stats.commentFetchesSkippedZero++;
          } else if (
            options.maxCommentsPerSub !== undefined &&
            stats.commentsFetched >= options.maxCommentsPerSub
          ) {
            stats.commentFetchesSkippedCap++;
          } else {
            const remainingCommentBudget =
              options.maxCommentsPerSub !== undefined
                ? Math.max(0, options.maxCommentsPerSub - stats.commentsFetched)
                : undefined;
            const fetched = await this.fetchThreadComments(
              options.subreddit,
              post.id,
              remainingCommentBudget,
              options.shouldStop,
            );
            comments =
              remainingCommentBudget !== undefined
                ? fetched.slice(0, remainingCommentBudget)
                : fetched;
            stats.commentsFetched += comments.length;
          }

          stats.threadsYielded++;
          await onThread({ ...post, comments });

          if (stats.threadsYielded >= maxPostsPerSub) {
            break;
          }
        }

        if (
          stats.postsScanned >= scanCap &&
          !hitCutoffStop &&
          stats.threadsYielded < maxPostsPerSub
        ) {
          stats.hitScanCap = true;
        }

        if (
          hitCutoffStop ||
          !page.nextCursor ||
          page.nextCursor === cursor ||
          stats.postsScanned >= scanCap ||
          stats.threadsYielded >= maxPostsPerSub
        ) {
          break;
        }

        cursor = page.nextCursor;
      }
    } catch (err) {
      if (!(err instanceof MentionProviderAbortedError)) {
        throw err;
      }
    }

    return stats;
  }
}

export class ArcticShiftProvider extends BaseMentionProvider {
  public readonly name = 'arctic_shift' as const;
  private readonly baseUrl: string;

  constructor(deps: ArcticShiftProviderDeps = {}) {
    super(deps);
    this.baseUrl = (deps.baseUrl ?? config.arcticShiftBaseUrl).replace(
      /\/+$/,
      '',
    );
  }

  protected async fetchPostsPage(
    subreddit: string,
    cursor: string | null,
    limit: number,
    cutoffUtc: number,
    shouldStop?: () => boolean,
  ): Promise<{ posts: MentionThread[]; nextCursor: string | null }> {
    const clampedLimit = Math.max(1, Math.min(100, limit));
    const params = new URLSearchParams({
      subreddit,
      limit: String(clampedLimit),
      sort: 'desc',
      after: String(Math.max(0, Math.floor(cutoffUtc))),
    });
    if (cursor) {
      params.set('before', cursor);
    }

    const url = `${this.baseUrl}/api/posts/search?${params.toString()}`;
    const res = await this.requestWithRetry(
      url,
      {
        headers: { Accept: 'application/json' },
      },
      shouldStop,
    );
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`arctic_shift HTTP ${res.status}: ${body.slice(0, 200)}`);
    }

    const payload = (await res.json()) as unknown;
    const rawItems = Array.isArray(payload)
      ? payload
      : Array.isArray((payload as { data?: unknown })?.data)
        ? ((payload as { data: unknown[] }).data ?? [])
        : [];

    const posts: MentionThread[] = [];
    for (const item of rawItems) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const rawId =
        typeof rec.id === 'string'
          ? rec.id
          : typeof rec.name === 'string'
            ? rec.name.replace(/^t3_/, '')
            : '';
      if (!rawId) continue;

      const createdUtc = toFiniteNumber(rec.created_utc ?? rec.createdUtc, 0);
      posts.push({
        id: rawId,
        subreddit:
          typeof rec.subreddit === 'string' && rec.subreddit.trim()
            ? rec.subreddit.trim()
            : subreddit,
        title: typeof rec.title === 'string' ? rec.title : '',
        selftext: typeof rec.selftext === 'string' ? rec.selftext : '',
        createdUtc,
        score: toFiniteNumber(rec.score, 0),
        numComments: Math.max(
          0,
          Math.floor(toFiniteNumber(rec.num_comments ?? rec.numComments, 0)),
        ),
        linkFlairText: toOptionalString(
          rec.link_flair_text ?? rec.linkFlairText,
        ),
        permalink:
          typeof rec.permalink === 'string'
            ? rec.permalink
            : `/r/${subreddit}/comments/${rawId}/`,
        stickied: Boolean(rec.stickied ?? rec.pinned),
        comments: [],
      });
    }

    const lastPost = posts[posts.length - 1];
    const nextCursor =
      rawItems.length >= clampedLimit && lastPost && lastPost.createdUtc > 0
        ? String(Math.floor(lastPost.createdUtc))
        : null;

    return { posts, nextCursor };
  }

  protected async fetchThreadComments(
    _subreddit: string,
    postId: string,
    maxComments?: number,
    shouldStop?: () => boolean,
  ): Promise<MentionComment[]> {
    const cleanId = postId.replace(/^t3_/, '');
    const limitParam =
      maxComments !== undefined && maxComments <= 100
        ? String(Math.max(1, Math.floor(maxComments)))
        : 'auto';
    const params = new URLSearchParams({
      link_id: cleanId,
      limit: limitParam,
    });
    const url = `${this.baseUrl}/api/comments/search?${params.toString()}`;
    const res = await this.requestWithRetry(
      url,
      {
        headers: { Accept: 'application/json' },
      },
      shouldStop,
    );
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`arctic_shift HTTP ${res.status}: ${body.slice(0, 200)}`);
    }

    const payload = (await res.json()) as unknown;
    const rawItems = Array.isArray(payload)
      ? payload
      : Array.isArray((payload as { data?: unknown })?.data)
        ? ((payload as { data: unknown[] }).data ?? [])
        : [];

    const comments: MentionComment[] = [];
    for (const item of rawItems) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const body = typeof rec.body === 'string' ? rec.body : '';
      if (!body || body === '[deleted]' || body === '[removed]') continue;
      const id =
        typeof rec.id === 'string'
          ? rec.id
          : typeof rec.name === 'string'
            ? rec.name.replace(/^t1_/, '')
            : `${cleanId}-${comments.length}`;
      comments.push({
        id,
        body,
        score: toFiniteNumber(rec.score, 0),
        createdUtc: toFiniteNumber(rec.created_utc ?? rec.createdUtc, 0),
        author: typeof rec.author === 'string' ? rec.author : undefined,
      });
    }

    return maxComments !== undefined ? comments.slice(0, maxComments) : comments;
  }
}

export class RedditOAuthProvider extends BaseMentionProvider {
  public readonly name = 'reddit' as const;

  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly userAgent: string;
  private readonly tokenUrl: string;
  private readonly apiBaseUrl: string;

  private cachedToken: string | null = null;
  private tokenExpiresAtMs = 0;

  constructor(deps: RedditOAuthProviderDeps = {}) {
    // Keep Reddit OAuth default pacing safely under 100 QPM (>= 650ms between calls)
    super({
      ...deps,
      minDelayMs: Math.max(650, deps.minDelayMs ?? config.redditMinDelayMs),
    });
    this.clientId = (deps.clientId ?? config.redditClientId).trim();
    this.clientSecret = (deps.clientSecret ?? config.redditClientSecret).trim();
    this.userAgent = (deps.userAgent ?? config.redditUserAgent).trim();
    this.tokenUrl = (
      deps.tokenUrl ?? 'https://www.reddit.com/api/v1/access_token'
    ).trim();
    this.apiBaseUrl = (deps.apiBaseUrl ?? 'https://oauth.reddit.com').replace(
      /\/+$/,
      '',
    );

    if (!this.clientId || !this.clientSecret) {
      throw new Error(
        'RedditOAuthProvider requires REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET.',
      );
    }
  }

  private async ensureAccessToken(
    forceRefresh = false,
    shouldStop?: () => boolean,
  ): Promise<string> {
    if (
      !forceRefresh &&
      this.cachedToken &&
      this.nowFn() < this.tokenExpiresAtMs - 30_000
    ) {
      return this.cachedToken;
    }

    const basic = Buffer.from(
      `${this.clientId}:${this.clientSecret}`,
      'utf8',
    ).toString('base64');

    const res = await this.requestWithRetry(
      this.tokenUrl,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basic}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': this.userAgent,
        },
        body: 'grant_type=client_credentials',
      },
      shouldStop,
    );

    if (!res.ok) {
      const snippet = await res.text().catch(() => '');
      throw new Error(
        `Reddit OAuth token request failed (HTTP ${res.status}): ${snippet.slice(0, 200)}`,
      );
    }

    const data = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!data.access_token) {
      throw new Error('Reddit OAuth response missing access_token.');
    }

    const expiresInSec = toFiniteNumber(data.expires_in, 3600);
    this.cachedToken = data.access_token;
    this.tokenExpiresAtMs = this.nowFn() + expiresInSec * 1000;
    return this.cachedToken;
  }

  private applyRateLimitHeaders(headers?: Headers): void {
    if (!headers?.get) return;
    const remRaw = headers.get('x-ratelimit-remaining');
    const resetRaw = headers.get('x-ratelimit-reset');
    const remaining = remRaw !== null ? Number(remRaw) : NaN;
    const resetSec = resetRaw !== null ? Number(resetRaw) : NaN;
    if (!Number.isFinite(remaining) || !Number.isFinite(resetSec) || resetSec <= 0) {
      return;
    }

    if (remaining < 1) {
      this.pushNextRequestWindow(Math.ceil(resetSec * 1000) + 100);
    } else if (remaining <= 10) {
      const spreadMs = Math.ceil((resetSec * 1000) / remaining);
      if (spreadMs > this.minDelayMs) {
        this.pushNextRequestWindow(spreadMs);
      }
    }
  }

  private async fetchAuthorizedJson(
    url: string,
    shouldStop?: () => boolean,
  ): Promise<unknown> {
    let token = await this.ensureAccessToken(false, shouldStop);
    let res = await this.requestWithRetry(
      url,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          'User-Agent': this.userAgent,
          Accept: 'application/json',
        },
      },
      shouldStop,
    );
    this.applyRateLimitHeaders(res.headers);

    if (res.status === 401) {
      token = await this.ensureAccessToken(true, shouldStop);
      res = await this.requestWithRetry(
        url,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            'User-Agent': this.userAgent,
            Accept: 'application/json',
          },
        },
        shouldStop,
      );
      this.applyRateLimitHeaders(res.headers);
    }

    if (!res.ok) {
      const snippet = await res.text().catch(() => '');
      throw new Error(`reddit HTTP ${res.status}: ${snippet.slice(0, 200)}`);
    }

    return res.json();
  }

  protected async fetchPostsPage(
    subreddit: string,
    cursor: string | null,
    limit: number,
    _cutoffUtc: number,
    shouldStop?: () => boolean,
  ): Promise<{ posts: MentionThread[]; nextCursor: string | null }> {
    const clampedLimit = Math.max(1, Math.min(100, limit));
    const params = new URLSearchParams({
      limit: String(clampedLimit),
      raw_json: '1',
    });
    if (cursor) {
      params.set('after', cursor);
    }

    const url = `${this.apiBaseUrl}/r/${encodeURIComponent(subreddit)}/new.json?${params.toString()}`;
    const payload = (await this.fetchAuthorizedJson(url, shouldStop)) as {
      data?: {
        after?: string | null;
        children?: Array<{ data?: Record<string, unknown> }>;
      };
    };

    const children = payload?.data?.children ?? [];
    const posts: MentionThread[] = [];
    for (const child of children) {
      const rec = child?.data;
      if (!rec) continue;
      const rawId = typeof rec.id === 'string' ? rec.id : '';
      if (!rawId) continue;
      posts.push({
        id: rawId,
        subreddit:
          typeof rec.subreddit === 'string' && rec.subreddit.trim()
            ? rec.subreddit.trim()
            : subreddit,
        title: typeof rec.title === 'string' ? rec.title : '',
        selftext: typeof rec.selftext === 'string' ? rec.selftext : '',
        createdUtc: toFiniteNumber(rec.created_utc, 0),
        score: toFiniteNumber(rec.score, 0),
        numComments: Math.max(0, Math.floor(toFiniteNumber(rec.num_comments, 0))),
        linkFlairText: toOptionalString(rec.link_flair_text),
        permalink:
          typeof rec.permalink === 'string'
            ? rec.permalink
            : `/r/${subreddit}/comments/${rawId}/`,
        stickied: Boolean(rec.stickied || rec.pinned),
        comments: [],
      });
    }

    const nextCursor = toOptionalString(payload?.data?.after ?? null);
    return { posts, nextCursor };
  }

  protected async fetchThreadComments(
    subreddit: string,
    postId: string,
    maxComments?: number,
    shouldStop?: () => boolean,
  ): Promise<MentionComment[]> {
    const cleanId = postId.replace(/^t3_/, '');
    const limit = Math.max(
      1,
      Math.min(500, maxComments !== undefined ? maxComments : 500),
    );
    const params = new URLSearchParams({
      limit: String(limit),
      raw_json: '1',
      depth: '6',
    });
    const url = `${this.apiBaseUrl}/r/${encodeURIComponent(subreddit)}/comments/${encodeURIComponent(cleanId)}.json?${params.toString()}`;
    const payload = (await this.fetchAuthorizedJson(url, shouldStop)) as unknown;

    const listings = Array.isArray(payload) ? payload : [];
    const commentListing = listings[1] as
      | { data?: { children?: Array<{ kind?: string; data?: Record<string, unknown> }> } }
      | undefined;
    const out: MentionComment[] = [];

    const visit = (
      children: Array<{ kind?: string; data?: Record<string, unknown> }> | undefined,
    ) => {
      if (!children) return;
      for (const node of children) {
        if (maxComments !== undefined && out.length >= maxComments) return;
        if (!node || node.kind === 'more' || !node.data) continue;
        const rec = node.data;
        const body = typeof rec.body === 'string' ? rec.body : '';
        if (body && body !== '[deleted]' && body !== '[removed]') {
          out.push({
            id:
              typeof rec.id === 'string'
                ? rec.id
                : `${cleanId}-${out.length}`,
            body,
            score: toFiniteNumber(rec.score, 0),
            createdUtc: toFiniteNumber(rec.created_utc, 0),
            author: typeof rec.author === 'string' ? rec.author : undefined,
          });
        }
        const replies = rec.replies as
          | {
              data?: {
                children?: Array<{
                  kind?: string;
                  data?: Record<string, unknown>;
                }>;
              };
            }
          | string
          | undefined;
        if (replies && typeof replies === 'object' && replies.data?.children) {
          visit(replies.data.children);
        }
      }
    };

    visit(commentListing?.data?.children);
    return maxComments !== undefined ? out.slice(0, maxComments) : out;
  }
}

export function createMentionProvider(
  mode: MentionProviderMode = 'auto',
  deps: CreateMentionProviderDeps = {},
): BaseMentionProvider {
  const clientId = (deps.clientId ?? config.redditClientId).trim();
  const clientSecret = (deps.clientSecret ?? config.redditClientSecret).trim();

  if (mode === 'arctic_shift') {
    return new ArcticShiftProvider(deps);
  }
  if (mode === 'reddit') {
    if (!clientId || !clientSecret) {
      throw new Error(
        'Cannot select "reddit" provider: REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET must be set.',
      );
    }
    return new RedditOAuthProvider({ ...deps, clientId, clientSecret });
  }
  if (mode === 'auto') {
    if (clientId && clientSecret) {
      return new RedditOAuthProvider({ ...deps, clientId, clientSecret });
    }
    return new ArcticShiftProvider(deps);
  }

  throw new Error(
    `Invalid mention provider "${String(mode)}". Expected auto, arctic_shift, or reddit.`,
  );
}
