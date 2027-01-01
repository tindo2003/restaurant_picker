import { describe, expect, it, vi } from 'vitest';
import { isWithinLocalIndexBounds } from '../../client/src/hooks/useDishSearch.js';
import {
  bindHealthRefreshLifecycle,
  createHealthRefresher,
  DEFAULT_HEALTH_REFRESH_INTERVAL_MS,
  DEFAULT_HEALTH_RETRY_INTERVAL_MS,
  isValidLocalIndexStatus,
  type FocusEventTargetLike,
  type HealthFetchFn,
  type HealthFetchResponse,
  type HealthUpdate,
  type VisibilityEventTargetLike,
} from '../../client/src/utils/healthRefresh.js';
import type { LocalIndexStatus } from '../../shared/types.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockWindow(): FocusEventTargetLike & {
  emitFocus: () => void;
  listenerCount: () => number;
} {
  const listeners = new Set<() => void>();
  return {
    addEventListener(type, listener) {
      if (type === 'focus') listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'focus') listeners.delete(listener);
    },
    emitFocus() {
      for (const listener of [...listeners]) {
        listener();
      }
    },
    listenerCount() {
      return listeners.size;
    },
  };
}

function createMockDocument(
  initialState: DocumentVisibilityState | string = 'visible',
): VisibilityEventTargetLike & {
  visibilityState: DocumentVisibilityState | string;
  emitVisibilityChange: (nextState?: DocumentVisibilityState | string) => void;
  listenerCount: () => number;
} {
  const listeners = new Set<() => void>();
  const doc = {
    visibilityState: initialState,
    addEventListener(type: 'visibilitychange', listener: () => void) {
      if (type === 'visibilitychange') listeners.add(listener);
    },
    removeEventListener(type: 'visibilitychange', listener: () => void) {
      if (type === 'visibilitychange') listeners.delete(listener);
    },
    emitVisibilityChange(nextState?: DocumentVisibilityState | string) {
      if (nextState !== undefined) {
        doc.visibilityState = nextState;
      }
      for (const listener of [...listeners]) {
        listener();
      }
    },
    listenerCount() {
      return listeners.size;
    },
  };
  return doc;
}

function jsonResponse(body: unknown, ok = true): HealthFetchResponse {
  return {
    ok,
    json: async () => body,
  };
}

function makeSantaClaraOnlyStatus(): LocalIndexStatus {
  const bounds = {
    minLat: 37.2,
    maxLat: 37.45,
    minLng: -122.15,
    maxLng: -121.75,
  };
  return {
    enabled: true,
    bounds,
    restaurantCount: 1200,
    dishCount: 42000,
    embeddedDishCount: 42000,
    shards: [
      {
        id: 'bay-area',
        label: 'Bay Area',
        enabled: true,
        bounds,
        restaurantCount: 1200,
        dishCount: 42000,
        embeddedDishCount: 42000,
      },
    ],
  };
}

function makeExpandedBayAreaStatus(): LocalIndexStatus {
  const bounds = {
    minLat: 37.2,
    maxLat: 37.85,
    minLng: -122.52,
    maxLng: -121.75,
  };
  return {
    enabled: true,
    bounds,
    restaurantCount: 3400,
    dishCount: 118000,
    embeddedDishCount: 118000,
    shards: [
      {
        id: 'bay-area',
        label: 'Bay Area',
        enabled: true,
        bounds,
        restaurantCount: 3400,
        dishCount: 118000,
        embeddedDishCount: 118000,
      },
    ],
  };
}

function makeDisabledStatus(): LocalIndexStatus {
  return {
    enabled: false,
    bounds: null,
    restaurantCount: 0,
    dishCount: 0,
    embeddedDishCount: 0,
    shards: [],
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

const SAN_FRANCISCO = { lat: 37.7749, lng: -122.4194 };
const SAN_JOSE = { lat: 37.3382, lng: -121.8863 };

describe('healthRefresh (Issue #27)', () => {
  it('1. refreshes stale Santa Clara bounds to expanded Bay Area bounds after cooldown so SF flips into local coverage', async () => {
    let clock = 1_000;
    let latestStatus: LocalIndexStatus | null = null;
    let latestMockMode = true;

    const responses = [
      jsonResponse({ mockMode: false, localIndex: makeSantaClaraOnlyStatus() }),
      jsonResponse({ mockMode: false, localIndex: makeExpandedBayAreaStatus() }),
    ];
    let callIndex = 0;
    const fetchFn = vi.fn<HealthFetchFn>(async () => responses[callIndex++]!);

    const win = createMockWindow();
    const doc = createMockDocument('visible');

    const refresher = createHealthRefresher({
      fetchFn,
      now: () => clock,
      onUpdate: (update) => {
        if (typeof update.mockMode === 'boolean') latestMockMode = update.mockMode;
        if (update.localIndex) latestStatus = update.localIndex;
      },
    });

    const cleanup = bindHealthRefreshLifecycle(refresher, {
      windowTarget: win,
      documentTarget: doc,
    });

    await flushMicrotasks();

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(latestMockMode).toBe(false);
    expect(isWithinLocalIndexBounds(SAN_JOSE.lat, SAN_JOSE.lng, latestStatus)).toBe(true);
    expect(
      isWithinLocalIndexBounds(SAN_FRANCISCO.lat, SAN_FRANCISCO.lng, latestStatus),
    ).toBe(false);

    // Server hot-reloads expanded shard while tab is idle in background; user returns past cooldown
    clock += DEFAULT_HEALTH_REFRESH_INTERVAL_MS;
    doc.emitVisibilityChange('visible');
    await flushMicrotasks();

    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(
      isWithinLocalIndexBounds(SAN_FRANCISCO.lat, SAN_FRANCISCO.lng, latestStatus),
    ).toBe(true);

    cleanup();
  });

  it('2. always calls fetch with /api/health, cache: no-store, and an AbortSignal', async () => {
    let clock = 0;
    const fetchFn = vi.fn<HealthFetchFn>(async () =>
      jsonResponse({ mockMode: false, localIndex: makeSantaClaraOnlyStatus() }),
    );
    const win = createMockWindow();
    const doc = createMockDocument('visible');

    const refresher = createHealthRefresher({
      fetchFn,
      now: () => clock,
      onUpdate: () => {},
    });
    const cleanup = bindHealthRefreshLifecycle(refresher, {
      windowTarget: win,
      documentTarget: doc,
    });
    await flushMicrotasks();

    clock += DEFAULT_HEALTH_REFRESH_INTERVAL_MS;
    win.emitFocus();
    await flushMicrotasks();

    expect(fetchFn).toHaveBeenCalledTimes(2);
    for (const call of fetchFn.mock.calls) {
      expect(call[0]).toBe('/api/health');
      expect(call[1]).toEqual({
        cache: 'no-store',
        signal: expect.any(AbortSignal),
      });
    }

    cleanup();
  });

  it('3. coalesces back-to-back visibilitychange and focus events into a single in-flight fetch', async () => {
    let clock = 10_000;
    const mountDeferred = createDeferred<HealthFetchResponse>();
    const refreshDeferred = createDeferred<HealthFetchResponse>();
    let callCount = 0;

    const fetchFn = vi.fn<HealthFetchFn>(() => {
      callCount += 1;
      return callCount === 1 ? mountDeferred.promise : refreshDeferred.promise;
    });

    const updates: HealthUpdate[] = [];
    const win = createMockWindow();
    const doc = createMockDocument('visible');

    const refresher = createHealthRefresher({
      fetchFn,
      now: () => clock,
      onUpdate: (u) => updates.push(u),
    });
    const cleanup = bindHealthRefreshLifecycle(refresher, {
      windowTarget: win,
      documentTarget: doc,
    });

    // Complete initial mount fetch
    mountDeferred.resolve(
      jsonResponse({ mockMode: false, localIndex: makeSantaClaraOnlyStatus() }),
    );
    await flushMicrotasks();
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // Advance past cooldown and fire visibilitychange + focus + direct refresh back-to-back
    clock += DEFAULT_HEALTH_REFRESH_INTERVAL_MS;
    doc.emitVisibilityChange('visible');
    win.emitFocus();
    const coalescedPromise = refresher.refresh();

    expect(fetchFn).toHaveBeenCalledTimes(2);

    refreshDeferred.resolve(
      jsonResponse({ mockMode: false, localIndex: makeExpandedBayAreaStatus() }),
    );
    expect(await coalescedPromise).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(updates).toHaveLength(2);

    cleanup();
  });

  it('4. throttles focus and visibilitychange events within minRefreshIntervalMs and refreshes once elapsed', async () => {
    let clock = 5_000;
    const fetchFn = vi.fn<HealthFetchFn>(async () =>
      jsonResponse({ mockMode: false, localIndex: makeSantaClaraOnlyStatus() }),
    );
    const win = createMockWindow();
    const doc = createMockDocument('visible');

    const refresher = createHealthRefresher({
      fetchFn,
      now: () => clock,
      minRefreshIntervalMs: 60_000,
      onUpdate: () => {},
    });
    const cleanup = bindHealthRefreshLifecycle(refresher, {
      windowTarget: win,
      documentTarget: doc,
    });
    await flushMicrotasks();
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // Within cooldown window
    win.emitFocus();
    doc.emitVisibilityChange('visible');
    clock += 30_000;
    win.emitFocus();
    clock += 29_999; // elapsed = 59_999ms
    doc.emitVisibilityChange('visible');
    await flushMicrotasks();
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // Exactly at cooldown boundary (60_000ms)
    clock += 1;
    win.emitFocus();
    await flushMicrotasks();
    expect(fetchFn).toHaveBeenCalledTimes(2);

    cleanup();
  });

  it('5. suppresses refreshes when document is hidden or prerender', async () => {
    let clock = 1_000;
    const fetchFn = vi.fn<HealthFetchFn>(async () =>
      jsonResponse({ mockMode: false, localIndex: makeSantaClaraOnlyStatus() }),
    );
    const win = createMockWindow();
    const doc = createMockDocument('visible');

    const refresher = createHealthRefresher({
      fetchFn,
      now: () => clock,
      onUpdate: () => {},
    });
    const cleanup = bindHealthRefreshLifecycle(refresher, {
      windowTarget: win,
      documentTarget: doc,
    });
    await flushMicrotasks();
    expect(fetchFn).toHaveBeenCalledTimes(1);

    clock += DEFAULT_HEALTH_REFRESH_INTERVAL_MS * 2;
    doc.emitVisibilityChange('hidden');
    win.emitFocus(); // focus while hidden must not refresh
    doc.emitVisibilityChange('prerender');
    await flushMicrotasks();
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // Transitioning back to visible refreshes cleanly
    doc.emitVisibilityChange('visible');
    await flushMicrotasks();
    expect(fetchFn).toHaveBeenCalledTimes(2);

    cleanup();
  });

  it('6. preserves prior good state on transient errors (503, network reject, sync throw, bad JSON, malformed payload) and retries after failureRetryIntervalMs without 60s lockout', async () => {
    let clock = 0;
    let latestStatus: LocalIndexStatus | null = null;
    let latestMockMode = true;
    let updateCount = 0;

    const initialStatus = makeSantaClaraOnlyStatus();
    const expandedStatus = makeExpandedBayAreaStatus();

    const scriptedSteps: Array<() => Promise<HealthFetchResponse>> = [
      // 1. Initial mount succeeds
      () => Promise.resolve(jsonResponse({ mockMode: false, localIndex: initialStatus })),
      // 2. HTTP 503
      () => Promise.resolve(jsonResponse({ error: 'service unavailable' }, false)),
      // 3. Network rejection
      () => Promise.reject(new Error('ECONNRESET')),
      // 4. Synchronous throw from fetchFn (must clear inFlight and stamp lastFailureAt)
      () => {
        throw new TypeError('Failed to fetch');
      },
      // 5. Malformed JSON
      () =>
        Promise.resolve({
          ok: true,
          json: async () => {
            throw new SyntaxError('Unexpected token < in JSON');
          },
        }),
      // 6. Malformed localIndex payload (non-finite bounds)
      () =>
        Promise.resolve(
          jsonResponse({
            mockMode: false,
            localIndex: {
              enabled: true,
              bounds: {
                minLat: Number.NaN,
                maxLat: 37.5,
                minLng: -122.2,
                maxLng: -121.7,
              },
            },
          }),
        ),
      // 7. Empty / invalid object payload
      () => Promise.resolve(jsonResponse({ ok: true })),
      // 8. Recovery with expanded bounds
      () => Promise.resolve(jsonResponse({ mockMode: false, localIndex: expandedStatus })),
    ];

    let stepIdx = 0;
    const fetchFn = vi.fn<HealthFetchFn>(() => scriptedSteps[stepIdx++]!());

    const refresher = createHealthRefresher({
      fetchFn,
      now: () => clock,
      minRefreshIntervalMs: 60_000,
      failureRetryIntervalMs: 5_000,
      onUpdate: (update) => {
        updateCount += 1;
        if (typeof update.mockMode === 'boolean') latestMockMode = update.mockMode;
        if (update.localIndex) latestStatus = update.localIndex;
      },
    });

    // Step 1: initial success at t = 0
    expect(await refresher.refresh({ force: true })).toBe(true);
    expect(updateCount).toBe(1);
    expect(latestMockMode).toBe(false);
    expect(latestStatus).toEqual(initialStatus);

    // Advance past 60s success cooldown -> Step 2 (503) fails
    clock = 60_000;
    expect(await refresher.refresh()).toBe(false);
    expect(updateCount).toBe(1);
    expect(latestStatus).toEqual(initialStatus);

    // Immediately after failure (within 5s retry window), throttled -> 0 extra calls
    clock += 100;
    expect(await refresher.refresh()).toBe(false);
    expect(fetchFn).toHaveBeenCalledTimes(2);

    // Advance past 5s failure retry interval (still well before +60s) -> Steps 3..7 all fail cleanly
    for (let expectedCalls = 3; expectedCalls <= 7; expectedCalls++) {
      clock += DEFAULT_HEALTH_RETRY_INTERVAL_MS;
      expect(await refresher.refresh()).toBe(false);
      expect(fetchFn).toHaveBeenCalledTimes(expectedCalls);
      expect(updateCount).toBe(1);
      expect(latestStatus).toEqual(initialStatus);
      expect(latestMockMode).toBe(false);
    }

    // Advance another 5s (total elapsed since first failure: 30s < 60s) -> Step 8 recovers!
    clock += DEFAULT_HEALTH_RETRY_INTERVAL_MS;
    expect(await refresher.refresh()).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(8);
    expect(updateCount).toBe(2);
    expect(latestStatus).toEqual(expandedStatus);
  });

  it('7. recovers cleanly after a failed initial mount fetch once failureRetryIntervalMs elapses', async () => {
    let clock = 10_000;
    let latestStatus: LocalIndexStatus | null = null;
    let callCount = 0;

    const fetchFn = vi.fn<HealthFetchFn>(async () => {
      callCount += 1;
      if (callCount === 1) {
        return jsonResponse({ error: 'restarting' }, false);
      }
      return jsonResponse({
        mockMode: false,
        localIndex: makeExpandedBayAreaStatus(),
      });
    });

    const win = createMockWindow();
    const doc = createMockDocument('visible');

    const refresher = createHealthRefresher({
      fetchFn,
      now: () => clock,
      onUpdate: (update) => {
        if (update.localIndex) latestStatus = update.localIndex;
      },
    });
    const cleanup = bindHealthRefreshLifecycle(refresher, {
      windowTarget: win,
      documentTarget: doc,
    });

    await flushMicrotasks();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(latestStatus).toBeNull();

    // Immediate focus within retry interval is suppressed
    clock += 1_000;
    win.emitFocus();
    await flushMicrotasks();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(latestStatus).toBeNull();

    // After failureRetryIntervalMs elapses, returning to tab succeeds and populates bounds
    clock += DEFAULT_HEALTH_RETRY_INTERVAL_MS;
    doc.emitVisibilityChange('visible');
    await flushMicrotasks();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(
      isWithinLocalIndexBounds(SAN_FRANCISCO.lat, SAN_FRANCISCO.lng, latestStatus),
    ).toBe(true);

    cleanup();
  });

  it('8. applies legitimate localIndex.enabled === false transitions and validates LocalIndexStatus strictly', async () => {
    let clock = 0;
    let latestStatus: LocalIndexStatus | null = null;
    let callCount = 0;

    const fetchFn = vi.fn<HealthFetchFn>(async () => {
      callCount += 1;
      if (callCount === 1) {
        return jsonResponse({
          mockMode: false,
          localIndex: makeExpandedBayAreaStatus(),
        });
      }
      return jsonResponse({
        mockMode: false,
        localIndex: makeDisabledStatus(),
      });
    });

    const refresher = createHealthRefresher({
      fetchFn,
      now: () => clock,
      onUpdate: (update) => {
        if (update.localIndex) latestStatus = update.localIndex;
      },
    });

    expect(await refresher.refresh({ force: true })).toBe(true);
    expect(
      isWithinLocalIndexBounds(SAN_FRANCISCO.lat, SAN_FRANCISCO.lng, latestStatus),
    ).toBe(true);

    clock += DEFAULT_HEALTH_REFRESH_INTERVAL_MS;
    expect(await refresher.refresh()).toBe(true);
    expect(latestStatus).toEqual(makeDisabledStatus());
    expect(
      isWithinLocalIndexBounds(SAN_FRANCISCO.lat, SAN_FRANCISCO.lng, latestStatus),
    ).toBe(false);

    // Direct isValidLocalIndexStatus guard checks
    expect(isValidLocalIndexStatus(makeDisabledStatus())).toBe(true);
    expect(isValidLocalIndexStatus(makeExpandedBayAreaStatus())).toBe(true);
    expect(isValidLocalIndexStatus(null)).toBe(false);
    expect(isValidLocalIndexStatus(undefined)).toBe(false);
    expect(isValidLocalIndexStatus('enabled')).toBe(false);
    expect(isValidLocalIndexStatus({})).toBe(false);
    expect(isValidLocalIndexStatus({ enabled: 'true' })).toBe(false);
    expect(
      isValidLocalIndexStatus({
        enabled: true,
        bounds: { minLat: 37, maxLat: Infinity, minLng: -122, maxLng: -121 },
      }),
    ).toBe(false);
    expect(
      isValidLocalIndexStatus({
        enabled: true,
        bounds: null,
        shards: [{ enabled: true, bounds: { minLat: 'bad' } }],
      }),
    ).toBe(false);
  });

  it('9. unbinds listeners, aborts in-flight fetch, ignores late/out-of-order responses on cleanup and forced supersede', async () => {
    const clock = 1_000;
    const mountDeferred = createDeferred<HealthFetchResponse>();
    let capturedSignal: AbortSignal | undefined;

    const fetchFn = vi.fn<HealthFetchFn>((_url, init) => {
      capturedSignal = init?.signal ?? undefined;
      return mountDeferred.promise;
    });

    const onUpdate = vi.fn<(update: HealthUpdate) => void>();
    const win = createMockWindow();
    const doc = createMockDocument('visible');

    const refresher = createHealthRefresher({
      fetchFn,
      now: () => clock,
      onUpdate,
    });
    const cleanup = bindHealthRefreshLifecycle(refresher, {
      windowTarget: win,
      documentTarget: doc,
    });

    expect(win.listenerCount()).toBe(1);
    expect(doc.listenerCount()).toBe(1);
    expect(capturedSignal?.aborted).toBe(false);

    // Unmount while fetch is still in-flight
    cleanup();
    expect(win.listenerCount()).toBe(0);
    expect(doc.listenerCount()).toBe(0);
    expect(capturedSignal?.aborted).toBe(true);

    // Late resolution ignoring AbortSignal must NOT invoke onUpdate
    mountDeferred.resolve(
      jsonResponse({ mockMode: false, localIndex: makeExpandedBayAreaStatus() }),
    );
    await flushMicrotasks();
    expect(onUpdate).not.toHaveBeenCalled();

    // Subsequent events or explicit refresh after dispose are no-ops
    win.emitFocus();
    doc.emitVisibilityChange('visible');
    expect(await refresher.refresh({ force: true })).toBe(false);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // Out-of-order / forced supersede guard: older slow request resolves AFTER newer forced request
    const slowStale = createDeferred<HealthFetchResponse>();
    const fastFresh = createDeferred<HealthFetchResponse>();
    const signals: Array<AbortSignal | undefined> = [];
    let callIdx = 0;

    let latestStatus: LocalIndexStatus | null = null;
    const supersededRefresher = createHealthRefresher({
      fetchFn: (_url, init) => {
        signals.push(init?.signal ?? undefined);
        callIdx += 1;
        return callIdx === 1 ? slowStale.promise : fastFresh.promise;
      },
      now: () => 50_000,
      onUpdate: (update) => {
        if (update.localIndex) latestStatus = update.localIndex;
      },
    });

    const p1 = supersededRefresher.refresh({ force: true });
    const p2 = supersededRefresher.refresh({ force: true });

    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    // Request #2 resolves FIRST with expanded SF bounds
    fastFresh.resolve(
      jsonResponse({ mockMode: false, localIndex: makeExpandedBayAreaStatus() }),
    );
    expect(await p2).toBe(true);
    expect(
      isWithinLocalIndexBounds(SAN_FRANCISCO.lat, SAN_FRANCISCO.lng, latestStatus),
    ).toBe(true);

    // Request #1 resolves LATE with stale Santa Clara bounds (even ignoring abort) -> must be ignored!
    slowStale.resolve(
      jsonResponse({ mockMode: false, localIndex: makeSantaClaraOnlyStatus() }),
    );
    expect(await p1).toBe(false);
    expect(
      isWithinLocalIndexBounds(SAN_FRANCISCO.lat, SAN_FRANCISCO.lng, latestStatus),
    ).toBe(true);
  });

  it('10. isolates instances cleanly under React StrictMode double-mount with zero shared cooldown state', async () => {
    const clock = 12_345;
    const firstMountDeferred = createDeferred<HealthFetchResponse>();
    const secondMountDeferred = createDeferred<HealthFetchResponse>();
    const signals: Array<AbortSignal | undefined> = [];

    let callIdx = 0;
    const fetchFn = vi.fn<HealthFetchFn>((_url, init) => {
      signals.push(init?.signal ?? undefined);
      callIdx += 1;
      return callIdx === 1
        ? firstMountDeferred.promise
        : secondMountDeferred.promise;
    });

    const win = createMockWindow();
    const doc = createMockDocument('visible');
    let latestStatus: LocalIndexStatus | null = null;
    const onUpdate = vi.fn<(update: HealthUpdate) => void>((update) => {
      if (update.localIndex) latestStatus = update.localIndex;
    });

    // StrictMode mount #1 -> immediate cleanup while in-flight
    const refresher1 = createHealthRefresher({ fetchFn, now: () => clock, onUpdate });
    const cleanup1 = bindHealthRefreshLifecycle(refresher1, {
      windowTarget: win,
      documentTarget: doc,
    });
    cleanup1();

    expect(signals[0]?.aborted).toBe(true);
    expect(win.listenerCount()).toBe(0);
    expect(doc.listenerCount()).toBe(0);

    // StrictMode mount #2 at identical timestamp
    const refresher2 = createHealthRefresher({ fetchFn, now: () => clock, onUpdate });
    const cleanup2 = bindHealthRefreshLifecycle(refresher2, {
      windowTarget: win,
      documentTarget: doc,
    });

    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(signals[1]?.aborted).toBe(false);
    expect(win.listenerCount()).toBe(1);
    expect(doc.listenerCount()).toBe(1);

    // First (disposed) mount resolves late with stale bounds -> ignored
    firstMountDeferred.resolve(
      jsonResponse({ mockMode: false, localIndex: makeSantaClaraOnlyStatus() }),
    );
    await flushMicrotasks();
    expect(onUpdate).not.toHaveBeenCalled();

    // Second (active) mount resolves with expanded bounds -> applied cleanly
    secondMountDeferred.resolve(
      jsonResponse({ mockMode: false, localIndex: makeExpandedBayAreaStatus() }),
    );
    await flushMicrotasks();
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(
      isWithinLocalIndexBounds(SAN_FRANCISCO.lat, SAN_FRANCISCO.lng, latestStatus),
    ).toBe(true);

    cleanup2();
  });
});
