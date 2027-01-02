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

export interface AutoWidenTransitionKeyInput {
  searchId?: string | null;
  hasSearched: boolean;
  hasVibePicker: boolean;
  serverRequestedMiles: number;
  serverEffectiveMiles: number;
  widenNotice: WidenNoticeLike | null;
}

/**
 * Computes a stable transition key for an active server auto-widen event (or `null` when
 * no clamped auto-widen occurred). Used to reconcile the slider at most once per server
 * auto-widen transition so subsequent user keyboard/pointer edits never snap back.
 */
export function buildAutoWidenTransitionKey(
  input: AutoWidenTransitionKeyInput,
): string | null {
  if (!input.hasSearched || input.hasVibePicker) return null;

  const requested = clampRadiusMiles(input.serverRequestedMiles);
  const effective = clampRadiusMiles(input.serverEffectiveMiles);
  const noticeFrom = input.widenNotice
    ? clampRadiusMiles(input.widenNotice.fromMiles)
    : null;
  const noticeTo = input.widenNotice
    ? clampRadiusMiles(input.widenNotice.toMiles)
    : null;
  const noticeWidened =
    noticeFrom !== null && noticeTo !== null && noticeTo > noticeFrom;
  const serverWidened = effective > requested;

  if (!serverWidened && !noticeWidened) return null;

  const from = noticeWidened ? noticeFrom : requested;
  const to = noticeWidened ? noticeTo : effective;
  return `${input.searchId ?? ''}:${from}->${to}`;
}

export interface ReconcileServerRadiusInput {
  currentSliderMiles: number;
  hasSearched: boolean;
  hasVibePicker: boolean;
  serverRequestedMiles: number;
  serverEffectiveMiles: number;
  widenNotice: WidenNoticeLike | null;
  isDraggingSlider?: boolean;
  searchId?: string | null;
  lastAppliedWidenKey?: string | null;
}

export interface ReconcileServerRadiusResult {
  nextSliderMiles: number;
  effectiveMiles: number;
  wasAutoWidened: boolean;
  syncedFromAutoWiden: boolean;
  widenKey: string | null;
}

/**
 * Reconciles the local slider state with the server's reported effective radius.
 * When the server auto-widens (e.g. 2 mi -> 15 mi), syncs the slider to `serverEffectiveMiles`
 * at most once per server widen transition (unless the user is actively dragging) so slider,
 * map circle, FilterBar, and mobile tab agree without ever snapping back subsequent user edits.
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
      widenKey: null,
    };
  }

  const effective = clampRadiusMiles(input.serverEffectiveMiles);
  const widenKey = buildAutoWidenTransitionKey({
    searchId: input.searchId,
    hasSearched: input.hasSearched,
    hasVibePicker: input.hasVibePicker,
    serverRequestedMiles: input.serverRequestedMiles,
    serverEffectiveMiles: input.serverEffectiveMiles,
    widenNotice: input.widenNotice,
  });
  const wasAutoWidened = widenKey !== null;
  const alreadyApplied =
    widenKey !== null &&
    input.lastAppliedWidenKey !== undefined &&
    input.lastAppliedWidenKey !== null &&
    input.lastAppliedWidenKey === widenKey;

  if (
    wasAutoWidened &&
    !alreadyApplied &&
    !input.isDraggingSlider &&
    slider !== effective
  ) {
    return {
      nextSliderMiles: effective,
      effectiveMiles: effective,
      wasAutoWidened: true,
      syncedFromAutoWiden: true,
      widenKey,
    };
  }

  return {
    nextSliderMiles: slider,
    effectiveMiles: effective,
    wasAutoWidened,
    syncedFromAutoWiden: false,
    widenKey,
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
  const from = notice !== null ? clampRadiusMiles(notice.fromMiles) : null;
  const to = notice !== null ? clampRadiusMiles(notice.toMiles) : null;
  const showWidenedBadge =
    params.hasSearched &&
    from !== null &&
    to !== null &&
    to > from &&
    to === slider;

  if (showWidenedBadge && from !== null && to !== null) {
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
  if (widenNotice) {
    const from = clampRadiusMiles(widenNotice.fromMiles);
    const to = clampRadiusMiles(widenNotice.toMiles);
    if (to > from && to === effective) {
      return `within ${effective} mi (widened from ${from} mi)`;
    }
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
