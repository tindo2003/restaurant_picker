export const MOBILE_BREAKPOINT_PX = 1024;
export const PIN_TOUCH_TARGET_PX = 44;
export const ORIGIN_TOUCH_TARGET_PX = 44;
export const MAX_MERCATOR_LATITUDE = 85.051129;
export const MAX_BOUNDS_RADIUS_MILES = 12500;

export type MobileView = 'list' | 'map';

export interface ContainerSize {
  width: number;
  height: number;
}

export interface BoundsTarget {
  centerLat: number;
  centerLng: number;
  radiusMiles: number;
}

export interface MapSizingState {
  /** Most recently observed container dimensions (0x0 when hidden). */
  lastSize: ContainerSize;
  /** True when the container was last observed as 0x0 (e.g., display: none). */
  isHidden: boolean;
  /** Latest requested search center + radius bounds target. */
  boundsTarget: BoundsTarget | null;
  /** True when boundsTarget has not yet been fitted on a visible container. */
  needsFitBounds: boolean;
}

export interface MapSizingAction {
  shouldInvalidateSize: boolean;
  fitBoundsTarget: BoundsTarget | null;
}

export interface PinIconMetrics {
  dotSize: number;
  hitSize: number;
  iconSize: [number, number];
  iconAnchor: [number, number];
  popupAnchor: [number, number];
}

export interface OriginIconMetrics {
  dotSize: number;
  hitSize: number;
  iconSize: [number, number];
  iconAnchor: [number, number];
  popupAnchor: [number, number];
  tooltipAnchor: [number, number];
}

export interface MapSizingControllerOptions {
  getContainerSize: () => ContainerSize;
  onInvalidateSize: () => void;
  onFitBounds: (target: BoundsTarget) => void;
  requestFrame?: (callback: () => void) => number;
  cancelFrame?: (frameId: number) => void;
}

export interface MapSizingController {
  setBoundsTarget: (target: BoundsTarget) => MapSizingAction;
  scheduleSync: () => void;
  syncNow: () => MapSizingAction;
  getState: () => MapSizingState;
  isVisible: () => boolean;
  dispose: () => void;
}

export interface ResizeObserverLike<TContainer = unknown> {
  observe: (target: TContainer) => void;
  disconnect: () => void;
}

export type ResizeObserverConstructorLike<TContainer = unknown> = new (
  callback: () => void,
) => ResizeObserverLike<TContainer>;

export interface ResizeEventTargetLike {
  addEventListener: (
    type: 'resize' | 'orientationchange',
    listener: () => void,
  ) => void;
  removeEventListener: (
    type: 'resize' | 'orientationchange',
    listener: () => void,
  ) => void;
}

export interface BindMapResizeLifecycleOptions<TContainer = unknown> {
  container?: TContainer | null;
  ResizeObserverCtor?: ResizeObserverConstructorLike<TContainer> | null;
  windowTarget?: ResizeEventTargetLike | null;
}

export function isNonZeroSize(size: ContainerSize): boolean {
  return (
    Number.isFinite(size.width) &&
    Number.isFinite(size.height) &&
    size.width > 0 &&
    size.height > 0
  );
}

export function isSameSize(a: ContainerSize, b: ContainerSize): boolean {
  const aValid = isNonZeroSize(a);
  const bValid = isNonZeroSize(b);
  if (!aValid && !bValid) return true;
  if (aValid !== bValid) return false;
  return (
    Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1
  );
}

export function isValidBoundsTarget(
  target: BoundsTarget | null | undefined,
): target is BoundsTarget {
  if (!target) return false;
  return (
    Number.isFinite(target.centerLat) &&
    Math.abs(target.centerLat) <= MAX_MERCATOR_LATITUDE &&
    Number.isFinite(target.centerLng) &&
    target.centerLng >= -180 &&
    target.centerLng <= 180 &&
    Number.isFinite(target.radiusMiles) &&
    target.radiusMiles > 0 &&
    target.radiusMiles <= MAX_BOUNDS_RADIUS_MILES
  );
}

export function isSameBoundsTarget(
  a: BoundsTarget | null,
  b: BoundsTarget | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.centerLat === b.centerLat &&
    a.centerLng === b.centerLng &&
    a.radiusMiles === b.radiusMiles
  );
}

/**
 * Mirrors the CSS layout contract:
 * - Desktop (> 1024px): map side is always shown regardless of mobileView.
 * - Mobile (<= 1024px): map side is shown only when mobileView === 'map'.
 */
export function isMapVisibleForViewport(
  viewportWidth: number,
  mobileView: MobileView,
): boolean {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return false;
  return viewportWidth > MOBILE_BREAKPOINT_PX || mobileView === 'map';
}

/**
 * Computes centered Leaflet DivIcon geometry for restaurant pins so the visual
 * dot sits at the exact iconAnchor center inside a generous mobile touch target.
 */
export function getPinIconMetrics(selected: boolean): PinIconMetrics {
  const dotSize = selected ? 20 : 14;
  const hitSize = PIN_TOUCH_TARGET_PX;
  const halfHit = hitSize / 2;
  const popupOffsetY = -(Math.ceil(dotSize / 2) + 4);
  return {
    dotSize,
    hitSize,
    iconSize: [hitSize, hitSize],
    iconAnchor: [halfHit, halfHit],
    popupAnchor: [0, popupOffsetY],
  };
}

/**
 * Computes centered Leaflet DivIcon geometry for the search-center origin dot.
 */
export function getOriginIconMetrics(): OriginIconMetrics {
  const dotSize = 15;
  const hitSize = ORIGIN_TOUCH_TARGET_PX;
  const halfHit = hitSize / 2;
  const anchorOffsetY = -(Math.ceil(dotSize / 2) + 5);
  return {
    dotSize,
    hitSize,
    iconSize: [hitSize, hitSize],
    iconAnchor: [halfHit, halfHit],
    popupAnchor: [0, anchorOffsetY],
    tooltipAnchor: [0, anchorOffsetY],
  };
}

function normalizeSize(size: ContainerSize): ContainerSize {
  if (!isNonZeroSize(size)) {
    return { width: 0, height: 0 };
  }
  return { width: size.width, height: size.height };
}

export function createMapSizingState(
  initialSize: ContainerSize = { width: 0, height: 0 },
): MapSizingState {
  const normalized = normalizeSize(initialSize);
  const visible = isNonZeroSize(normalized);
  return {
    lastSize: normalized,
    isHidden: !visible,
    boundsTarget: null,
    needsFitBounds: false,
  };
}

/**
 * Pure state transition when center/radius bounds target changes.
 * Never fits bounds on a 0x0 container; defers until the container is visible.
 */
export function reduceBoundsTarget(
  state: MapSizingState,
  target: BoundsTarget,
  currentSize: ContainerSize,
): { state: MapSizingState; action: MapSizingAction } {
  if (!isValidBoundsTarget(target)) {
    return {
      state,
      action: {
        shouldInvalidateSize: false,
        fitBoundsTarget: null,
      },
    };
  }

  const normalized = normalizeSize(currentSize);
  const nextTarget: BoundsTarget = {
    centerLat: target.centerLat,
    centerLng: target.centerLng,
    radiusMiles: target.radiusMiles,
  };
  const sameTarget = isSameBoundsTarget(state.boundsTarget, nextTarget);

  if (!isNonZeroSize(normalized)) {
    return {
      state: {
        lastSize: { width: 0, height: 0 },
        isHidden: true,
        boundsTarget: nextTarget,
        needsFitBounds: sameTarget ? state.needsFitBounds : true,
      },
      action: {
        shouldInvalidateSize: false,
        fitBoundsTarget: null,
      },
    };
  }

  const shouldInvalidateSize =
    state.isHidden || !isSameSize(state.lastSize, normalized);
  const shouldFitBounds = !sameTarget || state.needsFitBounds;

  return {
    state: {
      lastSize: shouldInvalidateSize ? normalized : state.lastSize,
      isHidden: false,
      boundsTarget: nextTarget,
      needsFitBounds: false,
    },
    action: {
      shouldInvalidateSize,
      fitBoundsTarget: shouldFitBounds ? nextTarget : null,
    },
  };
}

/**
 * Pure state transition when container size or visibility is re-checked
 * (ResizeObserver, window resize, orientationchange, or mobile tab toggle).
 *
 * Only fits bounds when a bounds target is still pending (needsFitBounds === true),
 * so visible resizes (including mobile 62dvh address-bar jitter) and Map -> Dishes -> Map
 * toggles without target changes call invalidateSize alone and preserve user pan/zoom.
 */
export function reduceContainerSize(
  state: MapSizingState,
  currentSize: ContainerSize,
): { state: MapSizingState; action: MapSizingAction } {
  const normalized = normalizeSize(currentSize);

  if (!isNonZeroSize(normalized)) {
    return {
      state: {
        ...state,
        lastSize: { width: 0, height: 0 },
        isHidden: true,
      },
      action: {
        shouldInvalidateSize: false,
        fitBoundsTarget: null,
      },
    };
  }

  const becameVisible = state.isHidden;
  const sizeChanged = !state.isHidden && !isSameSize(state.lastSize, normalized);
  const shouldInvalidateSize = becameVisible || sizeChanged;
  const shouldFitBounds =
    isValidBoundsTarget(state.boundsTarget) && state.needsFitBounds;

  return {
    state: {
      ...state,
      lastSize: shouldInvalidateSize ? normalized : state.lastSize,
      isHidden: false,
      needsFitBounds: shouldFitBounds ? false : state.needsFitBounds,
    },
    action: {
      shouldInvalidateSize,
      fitBoundsTarget:
        shouldFitBounds && state.boundsTarget
          ? { ...state.boundsTarget }
          : null,
    },
  };
}

function defaultRequestFrame(callback: () => void): number {
  if (typeof globalThis.requestAnimationFrame === 'function') {
    return globalThis.requestAnimationFrame(() => callback());
  }
  callback();
  return 0;
}

function defaultCancelFrame(frameId: number): void {
  if (typeof globalThis.cancelAnimationFrame === 'function') {
    globalThis.cancelAnimationFrame(frameId);
  }
}

/**
 * Creates a rAF-coalescing controller for Leaflet map sizing, hidden-mount
 * deferred fitBounds, visibility transitions, and clean unmount teardown.
 */
export function createMapSizingController(
  options: MapSizingControllerOptions,
): MapSizingController {
  const { getContainerSize, onInvalidateSize, onFitBounds } = options;
  const requestFrame = options.requestFrame ?? defaultRequestFrame;
  const cancelFrame = options.cancelFrame ?? defaultCancelFrame;

  let state = createMapSizingState(getContainerSize());
  let pendingFrameId: number | null = null;
  let disposed = false;
  let revision = 0;

  function runTransition(
    prevState: MapSizingState,
    nextState: MapSizingState,
    action: MapSizingAction,
  ): MapSizingAction {
    revision += 1;
    const actionRevision = revision;

    // Keep needsFitBounds true until onInvalidateSize() completes so a re-entrant
    // syncNow() inside onInvalidateSize() still knows bounds have not been fitted yet.
    state =
      action.shouldInvalidateSize && action.fitBoundsTarget !== null
        ? { ...nextState, needsFitBounds: true }
        : nextState;

    if (action.shouldInvalidateSize) {
      try {
        onInvalidateSize();
      } catch (err) {
        if (!disposed && revision === actionRevision) {
          state = {
            lastSize: { ...prevState.lastSize },
            isHidden: prevState.isHidden,
            boundsTarget: nextState.boundsTarget
              ? { ...nextState.boundsTarget }
              : null,
            needsFitBounds:
              prevState.needsFitBounds || action.fitBoundsTarget !== null,
          };
        }
        throw err;
      }
    }

    if (action.fitBoundsTarget) {
      if (disposed || revision !== actionRevision) {
        return {
          shouldInvalidateSize: action.shouldInvalidateSize,
          fitBoundsTarget: null,
        };
      }

      if (action.shouldInvalidateSize) {
        const liveSize = getContainerSize();
        if (!isNonZeroSize(liveSize)) {
          revision += 1;
          state = {
            ...state,
            lastSize: { width: 0, height: 0 },
            isHidden: true,
            needsFitBounds: true,
          };
          return {
            shouldInvalidateSize: action.shouldInvalidateSize,
            fitBoundsTarget: null,
          };
        }
        state = {
          ...state,
          needsFitBounds: false,
        };
      }

      try {
        onFitBounds(action.fitBoundsTarget);
      } catch (err) {
        if (!disposed && revision === actionRevision) {
          state = {
            ...state,
            needsFitBounds: true,
          };
        }
        throw err;
      }
    }

    return action;
  }

  function syncNow(): MapSizingAction {
    if (disposed) {
      return { shouldInvalidateSize: false, fitBoundsTarget: null };
    }
    const prevState = state;
    const result = reduceContainerSize(prevState, getContainerSize());
    return runTransition(prevState, result.state, result.action);
  }

  function setBoundsTarget(target: BoundsTarget): MapSizingAction {
    if (disposed || !isValidBoundsTarget(target)) {
      return { shouldInvalidateSize: false, fitBoundsTarget: null };
    }
    const prevState = state;
    const result = reduceBoundsTarget(prevState, target, getContainerSize());
    return runTransition(prevState, result.state, result.action);
  }

  function scheduleSync(): void {
    if (disposed || pendingFrameId !== null) return;
    let firedSync = false;
    const frameId = requestFrame(() => {
      firedSync = true;
      pendingFrameId = null;
      if (disposed) return;
      syncNow();
    });
    if (!firedSync && !disposed) {
      pendingFrameId = frameId;
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    revision += 1;
    if (pendingFrameId !== null) {
      const id = pendingFrameId;
      pendingFrameId = null;
      cancelFrame(id);
    }
  }

  return {
    setBoundsTarget,
    scheduleSync,
    syncNow,
    getState: () => ({
      lastSize: { ...state.lastSize },
      isHidden: state.isHidden,
      boundsTarget: state.boundsTarget ? { ...state.boundsTarget } : null,
      needsFitBounds: state.needsFitBounds,
    }),
    isVisible: () => !disposed && isNonZeroSize(getContainerSize()),
    dispose,
  };
}

function getDefaultResizeObserverCtor<TContainer>():
  | ResizeObserverConstructorLike<TContainer>
  | null {
  if (typeof globalThis.ResizeObserver === 'function') {
    return globalThis.ResizeObserver as unknown as ResizeObserverConstructorLike<TContainer>;
  }
  return null;
}

function getDefaultWindowTarget(): ResizeEventTargetLike | null {
  if (
    typeof globalThis.window !== 'undefined' &&
    typeof globalThis.window.addEventListener === 'function' &&
    typeof globalThis.window.removeEventListener === 'function'
  ) {
    return globalThis.window as unknown as ResizeEventTargetLike;
  }
  return null;
}

/**
 * Attaches ResizeObserver (when available) plus window resize and
 * orientationchange fallback listeners to a MapSizingController.
 * Returns a cleanup callback that disconnects observers, removes listeners,
 * and disposes the controller (canceling any pending rAF).
 */
export function bindMapResizeLifecycle<TContainer = unknown>(
  controller: MapSizingController,
  options: BindMapResizeLifecycleOptions<TContainer> = {},
): () => void {
  const container = options.container ?? null;
  const ObserverCtor =
    options.ResizeObserverCtor !== undefined
      ? options.ResizeObserverCtor
      : getDefaultResizeObserverCtor<TContainer>();
  const windowTarget =
    options.windowTarget !== undefined
      ? options.windowTarget
      : getDefaultWindowTarget();

  let cleanedUp = false;

  const handleResize = () => {
    if (cleanedUp) return;
    controller.scheduleSync();
  };

  let observer: ResizeObserverLike<TContainer> | null = null;
  if (ObserverCtor && container !== null) {
    try {
      observer = new ObserverCtor(handleResize);
      observer.observe(container);
    } catch {
      try {
        observer?.disconnect();
      } catch {
        // Ignore cleanup errors from a partially initialized ResizeObserver
      }
      observer = null;
    }
  }

  windowTarget?.addEventListener('resize', handleResize);
  windowTarget?.addEventListener('orientationchange', handleResize);

  return () => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      observer?.disconnect();
    } catch {
      // Ignore ResizeObserver disconnect errors during teardown
    }
    windowTarget?.removeEventListener('resize', handleResize);
    windowTarget?.removeEventListener('orientationchange', handleResize);
    controller.dispose();
  };
}
