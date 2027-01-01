import type {
  LocalIndexBounds,
  LocalIndexShardStatus,
  LocalIndexStatus,
} from '../../../shared/types';

export const DEFAULT_HEALTH_URL = '/api/health';
export const DEFAULT_HEALTH_REFRESH_INTERVAL_MS = 60_000;
export const DEFAULT_HEALTH_RETRY_INTERVAL_MS = 5_000;

export interface HealthResponsePayload {
  mockMode?: boolean;
  localIndex?: LocalIndexStatus;
}

export interface HealthUpdate {
  mockMode?: boolean;
  localIndex?: LocalIndexStatus;
}

export type HealthFetchResponse = Pick<Response, 'ok' | 'json'>;

export type HealthFetchFn = (
  input: string,
  init?: RequestInit,
) => Promise<HealthFetchResponse>;

export interface HealthRefreshOptions {
  onUpdate: (update: HealthUpdate) => void;
  fetchFn?: HealthFetchFn;
  now?: () => number;
  minRefreshIntervalMs?: number;
  failureRetryIntervalMs?: number;
  url?: string;
}

export interface HealthRefresher {
  refresh: (options?: { force?: boolean }) => Promise<boolean>;
  dispose: () => void;
}

export interface FocusEventTargetLike {
  addEventListener: (type: 'focus', listener: () => void) => void;
  removeEventListener: (type: 'focus', listener: () => void) => void;
}

export interface VisibilityEventTargetLike {
  readonly visibilityState?: DocumentVisibilityState | string;
  addEventListener: (type: 'visibilitychange', listener: () => void) => void;
  removeEventListener: (type: 'visibilitychange', listener: () => void) => void;
}

export interface HealthRefreshLifecycleTargets {
  windowTarget?: FocusEventTargetLike | null;
  documentTarget?: VisibilityEventTargetLike | null;
}

function isValidBounds(value: unknown): value is LocalIndexBounds {
  if (typeof value !== 'object' || value === null) return false;
  const b = value as Record<string, unknown>;
  return (
    typeof b.minLat === 'number' &&
    Number.isFinite(b.minLat) &&
    typeof b.maxLat === 'number' &&
    Number.isFinite(b.maxLat) &&
    typeof b.minLng === 'number' &&
    Number.isFinite(b.minLng) &&
    typeof b.maxLng === 'number' &&
    Number.isFinite(b.maxLng)
  );
}

function isValidShardStatus(value: unknown): value is LocalIndexShardStatus {
  if (typeof value !== 'object' || value === null) return false;
  const s = value as Record<string, unknown>;
  if (typeof s.enabled !== 'boolean') return false;
  if (s.bounds !== undefined && s.bounds !== null && !isValidBounds(s.bounds)) {
    return false;
  }
  return true;
}

export function isValidLocalIndexStatus(
  value: unknown,
): value is LocalIndexStatus {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.enabled !== 'boolean') return false;
  if (v.bounds !== undefined && v.bounds !== null && !isValidBounds(v.bounds)) {
    return false;
  }
  if (v.shards !== undefined) {
    if (!Array.isArray(v.shards) || !v.shards.every(isValidShardStatus)) {
      return false;
    }
  }
  return true;
}

function normalizeIntervalMs(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, value);
}

/**
 * Creates an isolated `/api/health` refresher with cooldown throttling,
 * short retry cooldown on failure, in-flight deduplication, monotonic
 * response sequencing, and unmount abort cleanup.
 *
 * Non-forced `refresh()` calls coalesce onto any in-flight request.
 * Forced `refresh({ force: true })` calls bypass cooldowns and supersede any
 * older in-flight request by aborting it and advancing the sequence counter.
 */
export function createHealthRefresher(
  options: HealthRefreshOptions,
): HealthRefresher {
  const { onUpdate } = options;
  const fetchFn: HealthFetchFn =
    options.fetchFn ?? ((input, init) => fetch(input, init));
  const now = options.now ?? (() => Date.now());
  const url = options.url ?? DEFAULT_HEALTH_URL;
  const minRefreshIntervalMs = normalizeIntervalMs(
    options.minRefreshIntervalMs,
    DEFAULT_HEALTH_REFRESH_INTERVAL_MS,
  );
  const failureRetryIntervalMs = normalizeIntervalMs(
    options.failureRetryIntervalMs,
    DEFAULT_HEALTH_RETRY_INTERVAL_MS,
  );

  let disposed = false;
  let lastSuccessAt: number | null = null;
  let lastFailureAt: number | null = null;
  let latestRequestSeq = 0;
  let inFlight: Promise<boolean> | null = null;
  let inFlightController: AbortController | null = null;

  const refresh = (refreshOptions?: { force?: boolean }): Promise<boolean> => {
    if (disposed) return Promise.resolve(false);

    const force = refreshOptions?.force === true;

    if (inFlight) {
      if (!force) {
        return inFlight;
      }
      inFlightController?.abort();
      inFlightController = null;
      inFlight = null;
    }

    if (!force) {
      const currentTime = now();
      if (
        lastSuccessAt !== null &&
        currentTime - lastSuccessAt < minRefreshIntervalMs
      ) {
        return Promise.resolve(false);
      }
      if (
        lastFailureAt !== null &&
        currentTime - lastFailureAt < failureRetryIntervalMs
      ) {
        return Promise.resolve(false);
      }
    }

    const seq = ++latestRequestSeq;
    const controller = new AbortController();
    inFlightController = controller;

    let settled = false;
    const requestPromise = (async (): Promise<boolean> => {
      try {
        const response = await fetchFn(url, {
          cache: 'no-store',
          signal: controller.signal,
        });

        if (disposed || seq !== latestRequestSeq || controller.signal.aborted) {
          return false;
        }

        if (!response || !response.ok) {
          lastFailureAt = now();
          return false;
        }

        const data: unknown = await response.json();

        if (disposed || seq !== latestRequestSeq || controller.signal.aborted) {
          return false;
        }

        if (typeof data !== 'object' || data === null) {
          lastFailureAt = now();
          return false;
        }

        const payload = data as Record<string, unknown>;
        if (
          payload.localIndex !== undefined &&
          !isValidLocalIndexStatus(payload.localIndex)
        ) {
          lastFailureAt = now();
          return false;
        }

        const update: HealthUpdate = {};
        if (typeof payload.mockMode === 'boolean') {
          update.mockMode = payload.mockMode;
        }
        if (payload.localIndex !== undefined) {
          update.localIndex = payload.localIndex as LocalIndexStatus;
        }

        if (update.mockMode === undefined && update.localIndex === undefined) {
          lastFailureAt = now();
          return false;
        }

        lastSuccessAt = now();
        lastFailureAt = null;
        onUpdate(update);
        return true;
      } catch {
        if (!disposed && seq === latestRequestSeq && !controller.signal.aborted) {
          lastFailureAt = now();
        }
        return false;
      } finally {
        settled = true;
        if (seq === latestRequestSeq) {
          inFlight = null;
          inFlightController = null;
        }
      }
    })();

    if (!settled && seq === latestRequestSeq && !disposed) {
      inFlight = requestPromise;
    }

    return requestPromise;
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    latestRequestSeq += 1;
    inFlightController?.abort();
    inFlightController = null;
    inFlight = null;
  };

  return { refresh, dispose };
}

/**
 * Triggers an initial forced `/api/health` fetch and refreshes whenever the
 * tab regains focus or becomes visible. Returns a cleanup function that
 * unbinds listeners and disposes the refresher.
 */
export function bindHealthRefreshLifecycle(
  refresher: HealthRefresher,
  targets?: HealthRefreshLifecycleTargets,
): () => void {
  const windowTarget =
    targets && 'windowTarget' in targets
      ? targets.windowTarget
      : typeof window !== 'undefined'
        ? window
        : null;
  const documentTarget =
    targets && 'documentTarget' in targets
      ? targets.documentTarget
      : typeof document !== 'undefined'
        ? document
        : null;

  const handleFocus = (): void => {
    if (documentTarget && documentTarget.visibilityState === 'hidden') {
      return;
    }
    void refresher.refresh();
  };

  const handleVisibilityChange = (): void => {
    if (documentTarget?.visibilityState === 'visible') {
      void refresher.refresh();
    }
  };

  windowTarget?.addEventListener('focus', handleFocus);
  documentTarget?.addEventListener('visibilitychange', handleVisibilityChange);

  void refresher.refresh({ force: true });

  let cleanedUp = false;
  return () => {
    if (cleanedUp) return;
    cleanedUp = true;
    windowTarget?.removeEventListener('focus', handleFocus);
    documentTarget?.removeEventListener(
      'visibilitychange',
      handleVisibilityChange,
    );
    refresher.dispose();
  };
}
