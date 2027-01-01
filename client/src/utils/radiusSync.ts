export const MIN_RADIUS_MILES = 1;
export const MAX_RADIUS_MILES = 25;
export const DEFAULT_RADIUS_MILES = 5;

export interface WidenNoticeLike {
  fromMiles: number;
  toMiles: number;
  reason?: string | null;
}

export function clampRadiusMiles(miles: number): number {
  if (!Number.isFinite(miles)) return DEFAULT_RADIUS_MILES;
  return Math.max(MIN_RADIUS_MILES, Math.min(MAX_RADIUS_MILES, Math.round(miles)));
}

export interface ReconcileServerRadiusInput {
  currentSliderMiles: number;
  hasSearched: boolean;
  hasVibePicker: boolean;
  serverRequestedMiles: number;
  serverEffectiveMiles: number;
  widenNotice: WidenNoticeLike | null;
  isDraggingSlider?: boolean;
}

export interface ReconcileServerRadiusResult {
  nextSliderMiles: number;
  effectiveMiles: number;
  wasAutoWidened: boolean;
  syncedFromAutoWiden: boolean;
}

/**
 * Reconciles the local slider state with the server's reported effective radius.
 * When the server auto-widens (e.g. 2 mi -> 15 mi), syncs the slider to `serverEffectiveMiles`
 * (unless the user is actively dragging) so slider, map circle, FilterBar, and mobile tab
 * never contradict each other.
 */
export function reconcileServerRadius(
  input: ReconcileServerRadiusInput,
): ReconcileServerRadiusResult {
  const slider = clampRadiusMiles(input.currentSliderMiles);
  if (!input.hasSearched || input.hasVibePicker) {
    return {
      nextSliderMiles: slider,
      effectiveMiles: slider,
      wasAutoWidened: false,
      syncedFromAutoWiden: false,
    };
  }

  const requested = clampRadiusMiles(input.serverRequestedMiles);
  const effective = clampRadiusMiles(input.serverEffectiveMiles);
  const wasAutoWidened =
    effective > requested ||
    Boolean(input.widenNotice && input.widenNotice.toMiles > input.widenNotice.fromMiles);

  if (wasAutoWidened && !input.isDraggingSlider && slider !== effective) {
    return {
      nextSliderMiles: effective,
      effectiveMiles: effective,
      wasAutoWidened: true,
      syncedFromAutoWiden: true,
    };
  }

  return {
    nextSliderMiles: slider,
    effectiveMiles: effective,
    wasAutoWidened,
    syncedFromAutoWiden: false,
  };
}

export interface AutoResearchCommitInput {
  hasSearched: boolean;
  hasVibePicker: boolean;
  query: string;
  nextRadiusMiles: number;
  activeEffectiveRadiusMiles: number;
  syncedFromServerRadiusMiles: number | null;
}

/**
 * Determines whether a user slider commit/change should trigger an automatic re-search.
 * Guards against triggering before the first search, during the vibe picker, on empty
 * queries, when radius did not change, or when the value matches a programmatic
 * server auto-widen sync (preventing any infinite re-search loop).
 */
export function shouldAutoResearchOnRadiusCommit(
  input: AutoResearchCommitInput,
): boolean {
  if (!input.hasSearched || input.hasVibePicker) return false;
  if (!input.query.trim()) return false;

  const next = clampRadiusMiles(input.nextRadiusMiles);
  const active = clampRadiusMiles(input.activeEffectiveRadiusMiles);
  if (next === active) return false;

  if (
    input.syncedFromServerRadiusMiles !== null &&
    clampRadiusMiles(input.syncedFromServerRadiusMiles) === next
  ) {
    return false;
  }

  return true;
}

export interface RadiusSliderLabel {
  valueText: string;
  badgeText: string | null;
  ariaValueText: string;
}

/**
 * Formats the slider's visible value, auto-widen badge, and accessible `aria-valuetext`.
 */
export function formatRadiusSliderLabel(params: {
  sliderMiles: number;
  widenNotice: WidenNoticeLike | null;
  hasSearched: boolean;
}): RadiusSliderLabel {
  const slider = clampRadiusMiles(params.sliderMiles);
  const notice = params.widenNotice;
  const showWidenedBadge =
    params.hasSearched &&
    notice !== null &&
    notice.toMiles > notice.fromMiles &&
    clampRadiusMiles(notice.toMiles) === slider;

  if (showWidenedBadge && notice) {
    const from = clampRadiusMiles(notice.fromMiles);
    const to = clampRadiusMiles(notice.toMiles);
    return {
      valueText: `${slider} mi`,
      badgeText: `Widened from ${from} mi to ${to} mi`,
      ariaValueText: `${slider} miles, widened from ${from} miles`,
    };
  }

  return {
    valueText: `${slider} mi`,
    badgeText: null,
    ariaValueText: `${slider} ${slider === 1 ? 'mile' : 'miles'}`,
  };
}

/**
 * Formats the ProgressBanner widen notice using the dynamic server `reason`
 * rather than hardcoding a static "(15 mi cap)" string.
 */
export function formatWidenNoticeText(notice: WidenNoticeLike): string {
  const from = clampRadiusMiles(notice.fromMiles);
  const to = clampRadiusMiles(notice.toMiles);
  const prefix = `Widened from ${from} mi to ${to} mi`;
  const reason = notice.reason?.trim() ?? '';

  if (!reason) {
    return `Widened straight-line radius from ${from} mi to ${to} mi to find more verified matches.`;
  }

  const hasFrom = new RegExp(`\\b${from}\\s*mi\\b`, 'i').test(reason);
  const hasTo = new RegExp(`\\b${to}\\s*mi\\b`, 'i').test(reason);
  if (hasFrom && hasTo) {
    return reason;
  }

  return `${prefix} — ${reason}`;
}

/**
 * Formats the FilterBar radius sub-label so it always matches the active effective radius
 * and clarifies auto-widening when applicable.
 */
export function formatFilterRadiusLabel(
  effectiveRadiusMiles: number,
  widenNotice: WidenNoticeLike | null,
): string {
  const effective = clampRadiusMiles(effectiveRadiusMiles);
  if (
    widenNotice &&
    widenNotice.toMiles > widenNotice.fromMiles &&
    clampRadiusMiles(widenNotice.toMiles) === effective
  ) {
    return `within ${effective} mi (widened from ${clampRadiusMiles(widenNotice.fromMiles)} mi)`;
  }
  return `within ${effective} mi`;
}

/**
 * Produces the next search parameters for `refreshLive`, applying any updated slider
 * radius instead of reusing a stale `lastParams.radiusMiles`.
 */
export function resolveRefreshLiveParams<T extends { radiusMiles: number }>(
  lastParams: T,
  radiusOverride?: number,
): T {
  if (radiusOverride === undefined || !Number.isFinite(radiusOverride)) {
    return lastParams;
  }
  return {
    ...lastParams,
    radiusMiles: clampRadiusMiles(radiusOverride),
  };
}
