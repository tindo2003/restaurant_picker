import { describe, expect, it, vi } from 'vitest';
import {
  bindMapResizeLifecycle,
  createMapSizingController,
  createMapSizingState,
  getOriginIconMetrics,
  getPinIconMetrics,
  isMapVisibleForViewport,
  isNonZeroSize,
  MOBILE_BREAKPOINT_PX,
  ORIGIN_TOUCH_TARGET_PX,
  PIN_TOUCH_TARGET_PX,
  reduceBoundsTarget,
  reduceContainerSize,
  type BoundsTarget,
  type ContainerSize,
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

    // User switches back to "Map" tab again -> re-invalidates and re-fits bounds
    containerSize = { width: 390, height: 523 };
    controller.scheduleSync();
    raf.flushAll();
    expect(onInvalidateSize).toHaveBeenCalledTimes(2);
    expect(onFitBounds).toHaveBeenCalledTimes(2);
    expect(onFitBounds).toHaveBeenLastCalledWith(SAN_JOSE_5MI);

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

    // User switches to 'map' tab at 390px (390x523) -> restores cleanly
    expect(isMapVisibleForViewport(390, 'map')).toBe(true);
    size = { width: 390, height: 523 };
    controller.scheduleSync();
    raf.flushAll();
    expect(onInvalidateSize).toHaveBeenCalledTimes(2);
    expect(onFitBounds).toHaveBeenCalledTimes(2);

    // Case B: Resize 390 -> 1280 -> 390 while visible on 'map' tab
    size = { width: 540, height: 733 };
    ro.triggerAll();
    raf.flushAll();
    expect(onInvalidateSize).toHaveBeenCalledTimes(3);
    expect(onFitBounds).toHaveBeenCalledTimes(3);

    size = { width: 390, height: 523 };
    ro.triggerAll();
    raf.flushAll();
    expect(onInvalidateSize).toHaveBeenCalledTimes(4);
    expect(onFitBounds).toHaveBeenCalledTimes(4);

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

  it('4. calls invalidateSize and re-fits bounds on resize while already visible, and no-ops when size is unchanged', () => {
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

    // Duplicate sync with identical size is a no-op (does not hijack user pan/zoom)
    controller.scheduleSync();
    raf.flushAll();
    expect(onInvalidateSize).toHaveBeenCalledTimes(0);
    expect(onFitBounds).toHaveBeenCalledTimes(1);

    // Container resizes while visible (e.g., mobile address bar collapse or split-pane resize)
    size = { width: 500, height: 640 };
    controller.scheduleSync();
    raf.flushAll();
    expect(onInvalidateSize).toHaveBeenCalledTimes(1);
    expect(onFitBounds).toHaveBeenCalledTimes(2);
    expect(onFitBounds).toHaveBeenLastCalledWith(SAN_JOSE_5MI);

    // Another identical sync is again a no-op
    controller.scheduleSync();
    raf.flushAll();
    expect(onInvalidateSize).toHaveBeenCalledTimes(1);
    expect(onFitBounds).toHaveBeenCalledTimes(2);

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
});
