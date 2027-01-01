import { describe, expect, it, vi } from 'vitest';
import {
  bindMapResizeLifecycle,
  createMapSizingController,
  createMapSizingState,
  getOriginIconMetrics,
  getPinIconMetrics,
  isMapVisibleForViewport,
  isNonZeroSize,
  isSameBoundsTarget,
  isSameSize,
  isValidBoundsTarget,
  MAX_BOUNDS_RADIUS_MILES,
  MAX_MERCATOR_LATITUDE,
  MOBILE_BREAKPOINT_PX,
  ORIGIN_TOUCH_TARGET_PX,
  PIN_TOUCH_TARGET_PX,
  reduceBoundsTarget,
  reduceContainerSize,
  type BoundsTarget,
  type ContainerSize,
  type MapSizingController,
  type ResizeEventTargetLike,
  type ResizeObserverConstructorLike,
  type ResizeObserverLike,
} from '../../client/src/utils/mapSizing.js';

interface FakeRafHarness {
  requestFrame: (cb: () => void) => number;
  cancelFrame: (id: number) => void;
  flushNext: () => boolean;
  flushAll: () => number;
  pendingCount: () => number;
  scheduledCount: () => number;
  canceledIds: number[];
  invokeRawCallback: (id: number) => void;
}

function createFakeRaf(): FakeRafHarness {
  let nextId = 1;
  let scheduled = 0;
  const pending = new Map<number, () => void>();
  const allCallbacks = new Map<number, () => void>();
  const canceledIds: number[] = [];

  return {
    requestFrame(cb) {
      const id = nextId++;
      scheduled += 1;
      pending.set(id, cb);
      allCallbacks.set(id, cb);
      return id;
    },
    cancelFrame(id) {
      canceledIds.push(id);
      pending.delete(id);
    },
    flushNext() {
      const entry = pending.entries().next();
      if (entry.done) return false;
      const [id, cb] = entry.value;
      pending.delete(id);
      cb();
      return true;
    },
    flushAll() {
      let ran = 0;
      while (pending.size > 0) {
        const snapshot = [...pending.entries()];
        pending.clear();
        for (const [, cb] of snapshot) {
          ran += 1;
          cb();
        }
      }
      return ran;
    },
    pendingCount() {
      return pending.size;
    },
    scheduledCount() {
      return scheduled;
    },
    canceledIds,
    invokeRawCallback(id) {
      allCallbacks.get(id)?.();
    },
  };
}

interface MockResizeObserverController<TContainer> {
  Ctor: ResizeObserverConstructorLike<TContainer>;
  triggerAll: () => void;
  activeCount: () => number;
  disconnectCount: () => number;
  observedTargets: TContainer[];
}

function createMockResizeObserver<TContainer>(): MockResizeObserverController<TContainer> {
  const activeCallbacks = new Set<() => void>();
  const observedTargets: TContainer[] = [];
  let disconnects = 0;

  class MockResizeObserver implements ResizeObserverLike<TContainer> {
    private readonly cb: () => void;
    private disconnected = false;

    constructor(cb: () => void) {
      this.cb = cb;
      activeCallbacks.add(cb);
    }

    observe(target: TContainer): void {
      if (!this.disconnected) {
        observedTargets.push(target);
      }
    }

    disconnect(): void {
      if (!this.disconnected) {
        this.disconnected = true;
        disconnects += 1;
        activeCallbacks.delete(this.cb);
      }
    }
  }

  return {
    Ctor: MockResizeObserver,
    triggerAll() {
      for (const cb of [...activeCallbacks]) {
        cb();
      }
    },
    activeCount() {
      return activeCallbacks.size;
    },
    disconnectCount() {
      return disconnects;
    },
    observedTargets,
  };
}

function createMockWindowTarget(): ResizeEventTargetLike & {
  emit: (type: 'resize' | 'orientationchange') => void;
  listenerCount: (type: 'resize' | 'orientationchange') => number;
} {
  const listeners = {
    resize: new Set<() => void>(),
    orientationchange: new Set<() => void>(),
  };

  return {
    addEventListener(type, listener) {
      listeners[type].add(listener);
    },
    removeEventListener(type, listener) {
      listeners[type].delete(listener);
    },
    emit(type) {
      for (const listener of [...listeners[type]]) {
        listener();
      }
    },
    listenerCount(type) {
      return listeners[type].size;
    },
  };
}

const SAN_JOSE_5MI: BoundsTarget = {
  centerLat: 37.3382,
  centerLng: -121.8863,
  radiusMiles: 5,
};

const SAN_FRANCISCO_10MI: BoundsTarget = {
  centerLat: 37.7749,
  centerLng: -122.4194,
  radiusMiles: 10,
};

const OAKLAND_15MI: BoundsTarget = {
  centerLat: 37.8044,
  centerLng: -122.2712,
  radiusMiles: 15,
};

describe('mapSizing (Issue #3: mobile visibility, resize observer, deferred fitBounds & pin anchors)', () => {
  it('1. defers fitBounds on a 0x0 hidden mobile mount and fires invalidateSize -> fitBounds on Dishes -> Map tab toggle', () => {
    const raf = createFakeRaf();
    const callOrder: string[] = [];
    let containerSize: ContainerSize = { width: 0, height: 0 };

    const onInvalidateSize = vi.fn(() => {
      callOrder.push('invalidateSize');
    });
    const onFitBounds = vi.fn((target: BoundsTarget) => {
      callOrder.push(`fitBounds:${target.centerLat},${target.radiusMiles}`);
    });

    const controller = createMapSizingController({
      getContainerSize: () => containerSize,
      onInvalidateSize,
      onFitBounds,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });

    // Mount on mobile with default mobileView === 'list' (display: none -> 0x0)
    expect(controller.isVisible()).toBe(false);
    const mountAction = controller.setBoundsTarget(SAN_JOSE_5MI);
    expect(mountAction).toEqual({
      shouldInvalidateSize: false,
      fitBoundsTarget: null,
    });
    expect(onInvalidateSize).not.toHaveBeenCalled();
    expect(onFitBounds).not.toHaveBeenCalled();
    expect(controller.getState().needsFitBounds).toBe(true);
    expect(controller.getState().isHidden).toBe(true);

    // User taps the mobile "Map" tab -> container becomes 390x523
    containerSize = { width: 390, height: 523 };
    controller.scheduleSync();
    expect(raf.pendingCount()).toBe(1);
    expect(onInvalidateSize).not.toHaveBeenCalled();

    raf.flushAll();

    expect(onInvalidateSize).toHaveBeenCalledTimes(1);
    expect(onFitBounds).toHaveBeenCalledTimes(1);
    expect(onFitBounds).toHaveBeenCalledWith(SAN_JOSE_5MI);
    expect(callOrder).toEqual(['invalidateSize', 'fitBounds:37.3382,5']);
    expect(controller.getState()).toMatchObject({
      isHidden: false,
      needsFitBounds: false,
      lastSize: { width: 390, height: 523 },
    });

    // User switches back to "Dishes" tab (0x0) -> no invalidateSize or fitBounds on 0x0
    containerSize = { width: 0, height: 0 };
    controller.scheduleSync();
    raf.flushAll();
    expect(onInvalidateSize).toHaveBeenCalledTimes(1);
    expect(onFitBounds).toHaveBeenCalledTimes(1);
    expect(controller.getState().isHidden).toBe(true);

    // User switches back to "Map" tab again without changing search target ->
    // invalidates size to restore tiles WITHOUT hijacking user pan/zoom via fitBounds
    containerSize = { width: 390, height: 523 };
    controller.scheduleSync();
    raf.flushAll();
    expect(onInvalidateSize).toHaveBeenCalledTimes(2);
    expect(onFitBounds).toHaveBeenCalledTimes(1);

    controller.dispose();
  });

  it('2. handles breakpoint resize 390 -> 1280 -> 390 for both mobile list tab and mobile map tab', () => {
    const raf = createFakeRaf();
    const ro = createMockResizeObserver<{ id: string }>();
    const win = createMockWindowTarget();

    // Case A: Starts at 390px on mobile 'list' tab (hidden 0x0)
    let size: ContainerSize = { width: 0, height: 0 };
    const onInvalidateSize = vi.fn();
    const onFitBounds = vi.fn();

    const controller = createMapSizingController({
      getContainerSize: () => size,
      onInvalidateSize,
      onFitBounds,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });
    const cleanup = bindMapResizeLifecycle(controller, {
      container: { id: 'map' },
      ResizeObserverCtor: ro.Ctor,
      windowTarget: win,
    });

    controller.setBoundsTarget(SAN_JOSE_5MI);
    expect(onInvalidateSize).not.toHaveBeenCalled();
    expect(onFitBounds).not.toHaveBeenCalled();

    // Resize 390 -> 1280 (desktop split: map becomes visible at 540x733 even though mobileView === 'list')
    expect(isMapVisibleForViewport(390, 'list')).toBe(false);
    expect(isMapVisibleForViewport(1280, 'list')).toBe(true);
    size = { width: 540, height: 733 };
    ro.triggerAll();
    win.emit('resize');
    raf.flushAll();

    expect(onInvalidateSize).toHaveBeenCalledTimes(1);
    expect(onFitBounds).toHaveBeenCalledTimes(1);
    expect(onFitBounds).toHaveBeenLastCalledWith(SAN_JOSE_5MI);

    // Resize 1280 -> 390 while mobileView is still 'list' -> map hides to 0x0
    size = { width: 0, height: 0 };
    ro.triggerAll();
    win.emit('resize');
    raf.flushAll();

    expect(onInvalidateSize).toHaveBeenCalledTimes(1);
    expect(onFitBounds).toHaveBeenCalledTimes(1);
    expect(controller.getState().isHidden).toBe(true);

    // User switches to 'map' tab at 390px (390x523) -> invalidates size without re-fitting unchanged target
    expect(isMapVisibleForViewport(390, 'map')).toBe(true);
    size = { width: 390, height: 523 };
    controller.scheduleSync();
    raf.flushAll();
    expect(onInvalidateSize).toHaveBeenCalledTimes(2);
    expect(onFitBounds).toHaveBeenCalledTimes(1);

    // Case B: Resize 390 -> 1280 -> 390 while visible on 'map' tab -> invalidateSize only (preserves pan/zoom)
    size = { width: 540, height: 733 };
    ro.triggerAll();
    raf.flushAll();
    expect(onInvalidateSize).toHaveBeenCalledTimes(3);
    expect(onFitBounds).toHaveBeenCalledTimes(1);

    size = { width: 390, height: 523 };
    ro.triggerAll();
    raf.flushAll();
    expect(onInvalidateSize).toHaveBeenCalledTimes(4);
    expect(onFitBounds).toHaveBeenCalledTimes(1);

    cleanup();
  });

  it('3. defers radius and center updates while hidden and applies the latest target when shown', () => {
    const raf = createFakeRaf();
    let size: ContainerSize = { width: 390, height: 523 };
    const onInvalidateSize = vi.fn();
    const onFitBounds = vi.fn();

    const controller = createMapSizingController({
      getContainerSize: () => size,
      onInvalidateSize,
      onFitBounds,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });

    // Initial visible mount fits San Jose 5 mi immediately without extra invalidateSize
    controller.setBoundsTarget(SAN_JOSE_5MI);
    expect(onInvalidateSize).toHaveBeenCalledTimes(0);
    expect(onFitBounds).toHaveBeenCalledTimes(1);
    expect(onFitBounds).toHaveBeenLastCalledWith(SAN_JOSE_5MI);

    // Hide map (user switches to Dishes tab)
    size = { width: 0, height: 0 };
    controller.syncNow();
    expect(controller.getState().isHidden).toBe(true);

    // User changes city and radius multiple times while map is hidden
    controller.setBoundsTarget(SAN_FRANCISCO_10MI);
    controller.setBoundsTarget(OAKLAND_15MI);
    expect(onInvalidateSize).toHaveBeenCalledTimes(0);
    expect(onFitBounds).toHaveBeenCalledTimes(1);
    expect(controller.getState().needsFitBounds).toBe(true);
    expect(controller.getState().boundsTarget).toEqual(OAKLAND_15MI);

    // User switches back to Map tab -> fires invalidateSize + fitBounds ONCE with Oakland 15 mi
    size = { width: 390, height: 523 };
    controller.scheduleSync();
    raf.flushAll();

    expect(onInvalidateSize).toHaveBeenCalledTimes(1);
    expect(onFitBounds).toHaveBeenCalledTimes(2);
    expect(onFitBounds).toHaveBeenLastCalledWith(OAKLAND_15MI);
    expect(controller.getState().needsFitBounds).toBe(false);

    controller.dispose();
  });

  it('4. calls invalidateSize ONLY (never hijacking pan/zoom via fitBounds) on visible resize, and no-ops when size is unchanged', () => {
    const raf = createFakeRaf();
    let size: ContainerSize = { width: 500, height: 700 };
    const onInvalidateSize = vi.fn();
    const onFitBounds = vi.fn();

    const controller = createMapSizingController({
      getContainerSize: () => size,
      onInvalidateSize,
      onFitBounds,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });

    controller.setBoundsTarget(SAN_JOSE_5MI);
    expect(onFitBounds).toHaveBeenCalledTimes(1);
    expect(onInvalidateSize).toHaveBeenCalledTimes(0);

    // Duplicate sync with identical size is a no-op
    controller.scheduleSync();
    raf.flushAll();
    expect(onInvalidateSize).toHaveBeenCalledTimes(0);
    expect(onFitBounds).toHaveBeenCalledTimes(1);

    // Container resizes while visible (split-pane resize) -> invalidateSize ONLY
    size = { width: 500, height: 640 };
    controller.scheduleSync();
    raf.flushAll();
    expect(onInvalidateSize).toHaveBeenCalledTimes(1);
    expect(onFitBounds).toHaveBeenCalledTimes(1);

    // Another identical sync is again a no-op
    controller.scheduleSync();
    raf.flushAll();
    expect(onInvalidateSize).toHaveBeenCalledTimes(1);
    expect(onFitBounds).toHaveBeenCalledTimes(1);

    controller.dispose();
  });

  it('5. coalesces rapid bursts of ResizeObserver, window resize, and orientationchange signals into a single rAF frame', () => {
    const raf = createFakeRaf();
    const ro = createMockResizeObserver<{ id: string }>();
    const win = createMockWindowTarget();
    let size: ContainerSize = { width: 0, height: 0 };

    const onInvalidateSize = vi.fn();
    const onFitBounds = vi.fn();

    const controller = createMapSizingController({
      getContainerSize: () => size,
      onInvalidateSize,
      onFitBounds,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });
    const cleanup = bindMapResizeLifecycle(controller, {
      container: { id: 'map' },
      ResizeObserverCtor: ro.Ctor,
      windowTarget: win,
    });

    controller.setBoundsTarget(SAN_FRANCISCO_10MI);

    // Rapid burst of events before the animation frame executes
    size = { width: 375, height: 480 };
    ro.triggerAll();
    win.emit('resize');
    size = { width: 390, height: 500 };
    ro.triggerAll();
    win.emit('orientationchange');
    size = { width: 390, height: 523 };
    controller.scheduleSync();
    ro.triggerAll();
    win.emit('resize');

    expect(raf.scheduledCount()).toBe(1);
    expect(raf.pendingCount()).toBe(1);
    expect(onInvalidateSize).not.toHaveBeenCalled();
    expect(onFitBounds).not.toHaveBeenCalled();

    // Flushing the single coalesced frame uses the latest 390x523 dimensions
    raf.flushAll();
    expect(onInvalidateSize).toHaveBeenCalledTimes(1);
    expect(onFitBounds).toHaveBeenCalledTimes(1);
    expect(onFitBounds).toHaveBeenCalledWith(SAN_FRANCISCO_10MI);
    expect(controller.getState().lastSize).toEqual({ width: 390, height: 523 });

    cleanup();
  });

  it('6. cleanup disconnects ResizeObserver, removes window listeners, cancels pending rAF, and ignores late callbacks', () => {
    const raf = createFakeRaf();
    const ro = createMockResizeObserver<{ id: string }>();
    const win = createMockWindowTarget();
    let size: ContainerSize = { width: 0, height: 0 };

    const onInvalidateSize = vi.fn();
    const onFitBounds = vi.fn();

    const controller = createMapSizingController({
      getContainerSize: () => size,
      onInvalidateSize,
      onFitBounds,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });
    const cleanup = bindMapResizeLifecycle(controller, {
      container: { id: 'map' },
      ResizeObserverCtor: ro.Ctor,
      windowTarget: win,
    });

    expect(ro.activeCount()).toBe(1);
    expect(ro.observedTargets).toHaveLength(1);
    expect(win.listenerCount('resize')).toBe(1);
    expect(win.listenerCount('orientationchange')).toBe(1);

    controller.setBoundsTarget(SAN_JOSE_5MI);
    size = { width: 400, height: 500 };
    ro.triggerAll();
    expect(raf.pendingCount()).toBe(1);

    // Unmount before rAF fires
    cleanup();

    expect(raf.canceledIds).toEqual([1]);
    expect(raf.pendingCount()).toBe(0);
    expect(ro.activeCount()).toBe(0);
    expect(ro.disconnectCount()).toBe(1);
    expect(win.listenerCount('resize')).toBe(0);
    expect(win.listenerCount('orientationchange')).toBe(0);

    // Even if a stale rAF callback fires anyway or methods are called post-dispose, nothing executes
    raf.invokeRawCallback(1);
    win.emit('resize');
    win.emit('orientationchange');
    controller.scheduleSync();
    controller.syncNow();
    controller.setBoundsTarget(OAKLAND_15MI);

    expect(onInvalidateSize).not.toHaveBeenCalled();
    expect(onFitBounds).not.toHaveBeenCalled();
    expect(raf.scheduledCount()).toBe(1);

    // Idempotent second cleanup
    cleanup();
    expect(ro.disconnectCount()).toBe(1);
  });

  it('7. gracefully falls back to window resize and orientationchange when ResizeObserver is unavailable', () => {
    const raf = createFakeRaf();
    const win = createMockWindowTarget();
    let size: ContainerSize = { width: 0, height: 0 };

    const onInvalidateSize = vi.fn();
    const onFitBounds = vi.fn();

    const controller = createMapSizingController({
      getContainerSize: () => size,
      onInvalidateSize,
      onFitBounds,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });
    const cleanup = bindMapResizeLifecycle(controller, {
      container: { id: 'map' },
      ResizeObserverCtor: null,
      windowTarget: win,
    });

    controller.setBoundsTarget(SAN_JOSE_5MI);
    size = { width: 844, height: 390 };
    win.emit('orientationchange');
    raf.flushAll();

    expect(onInvalidateSize).toHaveBeenCalledTimes(1);
    expect(onFitBounds).toHaveBeenCalledTimes(1);
    expect(onFitBounds).toHaveBeenCalledWith(SAN_JOSE_5MI);

    cleanup();
    expect(win.listenerCount('resize')).toBe(0);
    expect(win.listenerCount('orientationchange')).toBe(0);
  });

  it('8. validates pure state reducer edge cases, breakpoint visibility helper, and centered pin touch-target metrics', () => {
    // Non-zero size guard handles 0, negative, NaN, Infinity
    expect(isNonZeroSize({ width: 0, height: 0 })).toBe(false);
    expect(isNonZeroSize({ width: 390, height: 0 })).toBe(false);
    expect(isNonZeroSize({ width: -10, height: 500 })).toBe(false);
    expect(isNonZeroSize({ width: Number.NaN, height: 500 })).toBe(false);
    expect(isNonZeroSize({ width: 390, height: 523 })).toBe(true);

    // Viewport visibility breakpoint contract
    expect(MOBILE_BREAKPOINT_PX).toBe(1024);
    expect(isMapVisibleForViewport(1024, 'list')).toBe(false);
    expect(isMapVisibleForViewport(1024, 'map')).toBe(true);
    expect(isMapVisibleForViewport(1025, 'list')).toBe(true);
    expect(isMapVisibleForViewport(1025, 'map')).toBe(true);
    expect(isMapVisibleForViewport(0, 'map')).toBe(false);

    // Pure reducer transitions directly
    const s0 = createMapSizingState({ width: 0, height: 0 });
    const r1 = reduceBoundsTarget(s0, SAN_JOSE_5MI, { width: 0, height: 0 });
    expect(r1.action).toEqual({
      shouldInvalidateSize: false,
      fitBoundsTarget: null,
    });
    expect(r1.state.needsFitBounds).toBe(true);

    // If container becomes visible right before a new bounds target is applied,
    // reduceBoundsTarget invalidates size AND fits bounds in one step.
    const r2 = reduceBoundsTarget(r1.state, SAN_FRANCISCO_10MI, {
      width: 420,
      height: 540,
    });
    expect(r2.action).toEqual({
      shouldInvalidateSize: true,
      fitBoundsTarget: SAN_FRANCISCO_10MI,
    });
    expect(r2.state.needsFitBounds).toBe(false);

    // Subsequent reduceContainerSize at same size is a no-op
    const r3 = reduceContainerSize(r2.state, { width: 420, height: 540 });
    expect(r3.action).toEqual({
      shouldInvalidateSize: false,
      fitBoundsTarget: null,
    });

    // Pin & origin icon anchor/touch-target geometry (no translate(-50%,-50%) mismatch)
    const unselectedPin = getPinIconMetrics(false);
    const selectedPin = getPinIconMetrics(true);
    const originIcon = getOriginIconMetrics();

    expect(unselectedPin.hitSize).toBe(PIN_TOUCH_TARGET_PX);
    expect(unselectedPin.hitSize).toBeGreaterThanOrEqual(36);
    expect(unselectedPin.iconSize).toEqual([
      unselectedPin.hitSize,
      unselectedPin.hitSize,
    ]);
    expect(unselectedPin.iconAnchor).toEqual([
      unselectedPin.hitSize / 2,
      unselectedPin.hitSize / 2,
    ]);
    expect(unselectedPin.popupAnchor[0]).toBe(0);
    expect(unselectedPin.popupAnchor[1]).toBeLessThan(-(unselectedPin.dotSize / 2));

    expect(selectedPin.dotSize).toBeGreaterThan(unselectedPin.dotSize);
    expect(selectedPin.iconAnchor).toEqual([
      selectedPin.hitSize / 2,
      selectedPin.hitSize / 2,
    ]);
    expect(selectedPin.popupAnchor[1]).toBeLessThan(unselectedPin.popupAnchor[1]);

    expect(originIcon.hitSize).toBe(ORIGIN_TOUCH_TARGET_PX);
    expect(originIcon.hitSize).toBeGreaterThanOrEqual(36);
    expect(originIcon.iconAnchor).toEqual([
      originIcon.hitSize / 2,
      originIcon.hitSize / 2,
    ]);
    expect(originIcon.tooltipAnchor[0]).toBe(0);
    expect(originIcon.tooltipAnchor[1]).toBeLessThan(-(originIcon.dotSize / 2));
  });

  it('9. preserves user pan/zoom across mobile 62dvh address-bar height jitter (invalidateSize only, zero fitBounds)', () => {
    const raf = createFakeRaf();
    let size: ContainerSize = { width: 390, height: 480 };
    const onInvalidateSize = vi.fn();
    const onFitBounds = vi.fn();

    const controller = createMapSizingController({
      getContainerSize: () => size,
      onInvalidateSize,
      onFitBounds,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });

    controller.setBoundsTarget(SAN_JOSE_5MI);
    expect(onInvalidateSize).toHaveBeenCalledTimes(0);
    expect(onFitBounds).toHaveBeenCalledTimes(1);

    // Simulated iOS/Android 62dvh address-bar expansion/collapse sequence
    for (const height of [481, 495, 520, 480]) {
      size = { width: 390, height };
      controller.scheduleSync();
      raf.flushAll();
    }

    expect(onInvalidateSize).toHaveBeenCalledTimes(4);
    expect(onFitBounds).toHaveBeenCalledTimes(1);
    expect(controller.getState().lastSize).toEqual({ width: 390, height: 480 });

    controller.dispose();
  });

  it('10. ignores subpixel float jitter (< 1px) without triggering spurious invalidateSize or loops', () => {
    expect(
      isSameSize(
        { width: 389.5, height: 520.25 },
        { width: 389.4, height: 520.25 },
      ),
    ).toBe(true);
    expect(
      isSameSize(
        { width: 389.5, height: 520.25 },
        { width: 390.5, height: 520.25 },
      ),
    ).toBe(false);
    expect(
      isSameSize({ width: 0.5, height: 500 }, { width: 0, height: 0 }),
    ).toBe(false);

    const raf = createFakeRaf();
    let size: ContainerSize = { width: 389.5, height: 520.25 };
    const onInvalidateSize = vi.fn();
    const onFitBounds = vi.fn();

    const controller = createMapSizingController({
      getContainerSize: () => size,
      onInvalidateSize,
      onFitBounds,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });

    controller.setBoundsTarget(SAN_JOSE_5MI);
    expect(onFitBounds).toHaveBeenCalledTimes(1);

    // Alternating subpixel jitter 20 times must produce zero invalidateSize calls
    for (let i = 0; i < 20; i += 1) {
      size = { width: i % 2 === 0 ? 389.4 : 389.5, height: 520.25 };
      controller.scheduleSync();
      raf.flushAll();
    }
    expect(onInvalidateSize).toHaveBeenCalledTimes(0);
    expect(onFitBounds).toHaveBeenCalledTimes(1);

    // Genuine >= 1px resize still invalidates size cleanly
    size = { width: 391, height: 520.25 };
    controller.scheduleSync();
    raf.flushAll();
    expect(onInvalidateSize).toHaveBeenCalledTimes(1);
    expect(onFitBounds).toHaveBeenCalledTimes(1);

    controller.dispose();
  });

  it('11. validates BoundsTarget and deduplicates identical targets via isSameBoundsTarget', () => {
    expect(isValidBoundsTarget(SAN_JOSE_5MI)).toBe(true);
    expect(
      isValidBoundsTarget({
        centerLat: MAX_MERCATOR_LATITUDE,
        centerLng: -180,
        radiusMiles: MAX_BOUNDS_RADIUS_MILES,
      }),
    ).toBe(true);

    const invalidTargets: BoundsTarget[] = [
      { centerLat: Number.NaN, centerLng: -121.88, radiusMiles: 5 },
      { centerLat: 37.33, centerLng: Number.NaN, radiusMiles: 5 },
      { centerLat: 37.33, centerLng: -121.88, radiusMiles: Number.NaN },
      { centerLat: 37.33, centerLng: -121.88, radiusMiles: Number.POSITIVE_INFINITY },
      { centerLat: 37.33, centerLng: -121.88, radiusMiles: 0 },
      { centerLat: 37.33, centerLng: -121.88, radiusMiles: -5 },
      { centerLat: 37.33, centerLng: -121.88, radiusMiles: MAX_BOUNDS_RADIUS_MILES + 1 },
      { centerLat: 90, centerLng: 0, radiusMiles: 5 },
      { centerLat: -85.5, centerLng: 0, radiusMiles: 5 },
      { centerLat: 37.33, centerLng: 181, radiusMiles: 5 },
    ];
    for (const bad of invalidTargets) {
      expect(isValidBoundsTarget(bad)).toBe(false);
    }

    let size: ContainerSize = { width: 420, height: 540 };
    const onInvalidateSize = vi.fn();
    const onFitBounds = vi.fn();

    const controller = createMapSizingController({
      getContainerSize: () => size,
      onInvalidateSize,
      onFitBounds,
    });

    // Valid target fits once
    controller.setBoundsTarget(SAN_JOSE_5MI);
    expect(onFitBounds).toHaveBeenCalledTimes(1);
    expect(controller.getState().boundsTarget).toEqual(SAN_JOSE_5MI);

    // Invalid targets are ignored without clobbering stored target or calling onFitBounds
    for (const bad of invalidTargets) {
      const action = controller.setBoundsTarget(bad);
      expect(action).toEqual({
        shouldInvalidateSize: false,
        fitBoundsTarget: null,
      });
    }
    expect(controller.getState().boundsTarget).toEqual(SAN_JOSE_5MI);
    expect(onFitBounds).toHaveBeenCalledTimes(1);

    // Identical target repeated 3x while visible is deduplicated
    expect(isSameBoundsTarget(SAN_JOSE_5MI, { ...SAN_JOSE_5MI })).toBe(true);
    controller.setBoundsTarget({ ...SAN_JOSE_5MI });
    controller.setBoundsTarget({ ...SAN_JOSE_5MI });
    expect(onInvalidateSize).toHaveBeenCalledTimes(0);
    expect(onFitBounds).toHaveBeenCalledTimes(1);

    // Hide container, re-pass identical target -> must NOT flip needsFitBounds back to true
    size = { width: 0, height: 0 };
    controller.syncNow();
    expect(controller.getState().isHidden).toBe(true);
    expect(controller.getState().needsFitBounds).toBe(false);

    controller.setBoundsTarget({ ...SAN_JOSE_5MI });
    expect(controller.getState().needsFitBounds).toBe(false);

    // Reveal container and call setBoundsTarget with identical target before syncNow ->
    // runs invalidateSize without redundant fitBounds
    size = { width: 420, height: 540 };
    const revealAction = controller.setBoundsTarget({ ...SAN_JOSE_5MI });
    expect(revealAction).toEqual({
      shouldInvalidateSize: true,
      fitBoundsTarget: null,
    });
    expect(onInvalidateSize).toHaveBeenCalledTimes(1);
    expect(onFitBounds).toHaveBeenCalledTimes(1);

    controller.dispose();
  });

  it('12. guards re-entrancy, disposal, container collapse, and exceptions in createMapSizingController', () => {
    // 12A: onInvalidateSize calls dispose() -> never invokes onFitBounds post-dispose
    {
      let size: ContainerSize = { width: 0, height: 0 };
      const events: string[] = [];
      let controller!: MapSizingController;
      controller = createMapSizingController({
        getContainerSize: () => size,
        onInvalidateSize: () => {
          events.push('invalidateSize->dispose');
          controller.dispose();
        },
        onFitBounds: () => {
          events.push('fitBounds_AFTER_DISPOSE');
        },
      });
      controller.setBoundsTarget(SAN_JOSE_5MI);
      size = { width: 390, height: 520 };
      controller.syncNow();
      expect(events).toEqual(['invalidateSize->dispose']);
    }

    // 12B: onInvalidateSize calls setBoundsTarget(newTarget) -> newer target is not clobbered by stale target
    {
      let size: ContainerSize = { width: 0, height: 0 };
      const events: string[] = [];
      let controller!: MapSizingController;
      controller = createMapSizingController({
        getContainerSize: () => size,
        onInvalidateSize: () => {
          events.push('invalidateSize');
          controller.setBoundsTarget(SAN_FRANCISCO_10MI);
        },
        onFitBounds: (target) => {
          events.push(`fitBounds:${target.radiusMiles}`);
        },
      });
      controller.setBoundsTarget(SAN_JOSE_5MI);
      size = { width: 390, height: 520 };
      controller.syncNow();
      expect(events).toEqual(['invalidateSize', 'fitBounds:10']);
      expect(controller.getState().boundsTarget).toEqual(SAN_FRANCISCO_10MI);
      controller.dispose();
    }

    // 12C: onInvalidateSize collapses container to 0x0 -> never calls onFitBounds on 0x0, retries on reveal
    {
      let size: ContainerSize = { width: 0, height: 0 };
      const events: string[] = [];
      let collapseOnce = true;
      const controller = createMapSizingController({
        getContainerSize: () => size,
        onInvalidateSize: () => {
          events.push(`invalidateSize@${size.width}x${size.height}`);
          if (collapseOnce) {
            collapseOnce = false;
            size = { width: 0, height: 0 };
          }
        },
        onFitBounds: (target) => {
          events.push(`fitBounds:${target.radiusMiles}@${size.width}x${size.height}`);
        },
      });
      controller.setBoundsTarget(SAN_JOSE_5MI);
      size = { width: 390, height: 520 };
      controller.syncNow();
      expect(events).toEqual(['invalidateSize@390x520']);
      expect(controller.getState()).toMatchObject({
        isHidden: true,
        needsFitBounds: true,
        lastSize: { width: 0, height: 0 },
      });

      // Next reveal retries cleanly
      size = { width: 390, height: 520 };
      controller.syncNow();
      expect(events).toEqual([
        'invalidateSize@390x520',
        'invalidateSize@390x520',
        'fitBounds:5@390x520',
      ]);
      controller.dispose();
    }

    // 12D: synchronous rAF fallback + re-entrant size change -> fits bounds ONCE at final size
    {
      let size: ContainerSize = { width: 0, height: 0 };
      const events: string[] = [];
      let resizeOnce = true;
      let controller!: MapSizingController;
      controller = createMapSizingController({
        getContainerSize: () => size,
        onInvalidateSize: () => {
          events.push(`invalidateSize@${size.width}x${size.height}`);
          if (resizeOnce) {
            resizeOnce = false;
            size = { width: 375, height: 520 };
            controller.scheduleSync();
          }
        },
        onFitBounds: (target) => {
          events.push(`fitBounds:${target.radiusMiles}@${size.width}x${size.height}`);
        },
        requestFrame: (cb) => {
          cb();
          return 0;
        },
      });
      controller.setBoundsTarget(SAN_JOSE_5MI);
      size = { width: 390, height: 520 };
      controller.syncNow();
      expect(events).toEqual([
        'invalidateSize@390x520',
        'invalidateSize@375x520',
        'fitBounds:5@375x520',
      ]);
      expect(controller.getState().needsFitBounds).toBe(false);
      controller.dispose();
    }

    // 12E: transient throw in onInvalidateSize preserves isHidden & needsFitBounds for retry
    {
      let size: ContainerSize = { width: 0, height: 0 };
      let shouldThrow = true;
      const onInvalidateSize = vi.fn(() => {
        if (shouldThrow) {
          shouldThrow = false;
          throw new Error('transient invalidateSize failure');
        }
      });
      const onFitBounds = vi.fn();
      const controller = createMapSizingController({
        getContainerSize: () => size,
        onInvalidateSize,
        onFitBounds,
      });
      controller.setBoundsTarget(SAN_JOSE_5MI);
      size = { width: 390, height: 520 };
      expect(() => controller.syncNow()).toThrow('transient invalidateSize failure');
      expect(controller.getState()).toMatchObject({
        isHidden: true,
        needsFitBounds: true,
        lastSize: { width: 0, height: 0 },
      });
      expect(onFitBounds).not.toHaveBeenCalled();

      // Retry succeeds cleanly
      controller.syncNow();
      expect(onInvalidateSize).toHaveBeenCalledTimes(2);
      expect(onFitBounds).toHaveBeenCalledTimes(1);
      expect(onFitBounds).toHaveBeenCalledWith(SAN_JOSE_5MI);
      expect(controller.getState().needsFitBounds).toBe(false);
      controller.dispose();
    }

    // 12F: transient throw in onFitBounds restores needsFitBounds: true for retry
    {
      const size: ContainerSize = { width: 390, height: 520 };
      let shouldThrow = true;
      const onFitBounds = vi.fn(() => {
        if (shouldThrow) {
          shouldThrow = false;
          throw new Error('transient fitBounds failure');
        }
      });
      const controller = createMapSizingController({
        getContainerSize: () => size,
        onInvalidateSize: vi.fn(),
        onFitBounds,
      });

      expect(() => controller.setBoundsTarget(SAN_JOSE_5MI)).toThrow(
        'transient fitBounds failure',
      );
      expect(controller.getState().needsFitBounds).toBe(true);

      controller.syncNow();
      expect(onFitBounds).toHaveBeenCalledTimes(2);
      expect(controller.getState().needsFitBounds).toBe(false);
      controller.dispose();
    }

    // 12G: isVisible() returns false after dispose() without calling getContainerSize()
    {
      let sizeCalls = 0;
      const controller = createMapSizingController({
        getContainerSize: () => {
          sizeCalls += 1;
          return { width: 390, height: 520 };
        },
        onInvalidateSize: vi.fn(),
        onFitBounds: vi.fn(),
      });
      expect(sizeCalls).toBe(1);
      expect(controller.isVisible()).toBe(true);
      expect(sizeCalls).toBe(2);

      controller.dispose();
      expect(controller.isVisible()).toBe(false);
      expect(sizeCalls).toBe(2);
    }
  });

  it('13. falls back cleanly when ResizeObserver throws and suppresses post-cleanup callbacks', () => {
    // 13A: Throwing ResizeObserver constructor still binds window listeners
    {
      const raf = createFakeRaf();
      const win = createMockWindowTarget();
      let size: ContainerSize = { width: 0, height: 0 };
      const onInvalidateSize = vi.fn();
      const onFitBounds = vi.fn();

      const ThrowingCtor = class {
        constructor() {
          throw new Error('ResizeObserver blocked in sandbox');
        }
        observe(): void {}
        disconnect(): void {}
      } as unknown as ResizeObserverConstructorLike<{ id: string }>;

      const controller = createMapSizingController({
        getContainerSize: () => size,
        onInvalidateSize,
        onFitBounds,
        requestFrame: raf.requestFrame,
        cancelFrame: raf.cancelFrame,
      });

      const cleanup = bindMapResizeLifecycle(controller, {
        container: { id: 'map' },
        ResizeObserverCtor: ThrowingCtor,
        windowTarget: win,
      });

      expect(win.listenerCount('resize')).toBe(1);
      expect(win.listenerCount('orientationchange')).toBe(1);

      controller.setBoundsTarget(SAN_JOSE_5MI);
      size = { width: 390, height: 520 };
      win.emit('resize');
      raf.flushAll();

      expect(onInvalidateSize).toHaveBeenCalledTimes(1);
      expect(onFitBounds).toHaveBeenCalledTimes(1);

      cleanup();
      expect(win.listenerCount('resize')).toBe(0);
      expect(win.listenerCount('orientationchange')).toBe(0);
    }

    // 13B: Throwing ResizeObserver.observe() disconnects observer and falls back to window listeners
    {
      const raf = createFakeRaf();
      const win = createMockWindowTarget();
      let size: ContainerSize = { width: 0, height: 0 };
      const disconnectSpy = vi.fn();
      const onInvalidateSize = vi.fn();
      const onFitBounds = vi.fn();

      class ThrowingObserveRO implements ResizeObserverLike<{ id: string }> {
        observe(): void {
          throw new TypeError('observe failed');
        }
        disconnect(): void {
          disconnectSpy();
        }
      }

      const controller = createMapSizingController({
        getContainerSize: () => size,
        onInvalidateSize,
        onFitBounds,
        requestFrame: raf.requestFrame,
        cancelFrame: raf.cancelFrame,
      });

      const cleanup = bindMapResizeLifecycle(controller, {
        container: { id: 'map' },
        ResizeObserverCtor: ThrowingObserveRO,
        windowTarget: win,
      });

      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(win.listenerCount('resize')).toBe(1);
      expect(win.listenerCount('orientationchange')).toBe(1);

      controller.setBoundsTarget(SAN_FRANCISCO_10MI);
      size = { width: 844, height: 390 };
      win.emit('orientationchange');
      raf.flushAll();

      expect(onInvalidateSize).toHaveBeenCalledTimes(1);
      expect(onFitBounds).toHaveBeenCalledWith(SAN_FRANCISCO_10MI);

      cleanup();
    }

    // 13C: Late ResizeObserver callback after cleanup() does NOT call controller.scheduleSync()
    {
      let capturedCallback: (() => void) | null = null;
      class CapturingRO implements ResizeObserverLike<{ id: string }> {
        constructor(cb: () => void) {
          capturedCallback = cb;
        }
        observe(): void {}
        disconnect(): void {
          throw new Error('disconnect error ignored');
        }
      }

      const scheduleSync = vi.fn();
      const dispose = vi.fn();
      const spyController: MapSizingController = {
        setBoundsTarget: vi.fn(),
        scheduleSync,
        syncNow: vi.fn(),
        getState: vi.fn(),
        isVisible: vi.fn(),
        dispose,
      };
      const win = createMockWindowTarget();

      const cleanup = bindMapResizeLifecycle(spyController, {
        container: { id: 'map' },
        ResizeObserverCtor: CapturingRO,
        windowTarget: win,
      });

      expect(capturedCallback).not.toBeNull();
      capturedCallback!();
      expect(scheduleSync).toHaveBeenCalledTimes(1);

      // Cleanup swallows disconnect error and removes window listeners + disposes controller
      expect(() => cleanup()).not.toThrow();
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(win.listenerCount('resize')).toBe(0);

      // Late ResizeObserver callback post-cleanup is suppressed before reaching controller
      capturedCallback!();
      expect(scheduleSync).toHaveBeenCalledTimes(1);
    }
  });
});
