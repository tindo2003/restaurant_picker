export interface MobileHeaderSummaryInput {
  query: string;
  locationLabel: string;
  radiusMiles: number;
}

export interface MobileHeaderSummary {
  queryText: string;
  locationShort: string;
  radiusText: string;
  metaText: string;
  fullSummary: string;
  ariaLabel: string;
}

export type MobileHeaderAction =
  | { type: 'toggle' }
  | { type: 'expand' }
  | { type: 'collapse' }
  | { type: 'search_submitted' }
  | { type: 'preset_selected' }
  | { type: 'example_chip_selected' }
  | { type: 'sync_has_searched'; hasSearched: boolean };

const DEFAULT_LOCATION_LABEL = 'Bay Area';
const DEFAULT_QUERY_LABEL = 'Search dishes';
const DEFAULT_MAX_LOCATION_LENGTH = 24;

const CURRENT_LOCATION_PATTERN =
  /^(?:current|my)\s+location(?:\s*\([^)]*\))?$/i;
const BARE_ZIP_PATTERN = /^\d{5}(?:-\d{4})?$/;
const COUNTRY_SEGMENT_PATTERN =
  /^(?:us|u\.s\.|usa|u\.s\.a\.|united states(?: of america)?)$/i;
const STATE_OR_ZIP_SEGMENT_PATTERN =
  /^(?:[A-Z]{2}(?:\s+\d{5}(?:-\d{4})?)?|california(?:\s+\d{5}(?:-\d{4})?)?|\d{5}(?:-\d{4})?)$/i;
const INLINE_STATE_ZIP_SUFFIX_PATTERN =
  /\s+(?:[A-Z]{2}\s+\d{5}(?:-\d{4})?|CA)$/;

function truncateWithEllipsis(value: string, maxLength: number): string {
  const effectiveMax = Number.isFinite(maxLength)
    ? maxLength
    : DEFAULT_MAX_LOCATION_LENGTH;
  const safeMax = Math.max(4, Math.floor(effectiveMax));
  const codePoints = Array.from(value);
  if (codePoints.length <= safeMax) {
    return value;
  }
  const sliced = codePoints
    .slice(0, safeMax - 1)
    .join('')
    .trimEnd();
  return `${sliced}…`;
}

/**
 * Shorten a Bay Area city, street address, ZIP code, or GPS label so it fits
 * cleanly on a single-line compact mobile header pill.
 */
export function shortenMobileLocation(
  locationLabel: string,
  maxLength = DEFAULT_MAX_LOCATION_LENGTH,
): string {
  const normalized = locationLabel.trim().replace(/\s+/g, ' ');
  if (!normalized) {
    return DEFAULT_LOCATION_LABEL;
  }

  if (CURRENT_LOCATION_PATTERN.test(normalized)) {
    return truncateWithEllipsis('Near you', maxLength);
  }

  if (BARE_ZIP_PATTERN.test(normalized)) {
    return truncateWithEllipsis(normalized, maxLength);
  }

  const rawParts = normalized
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  if (rawParts.length === 0) {
    return DEFAULT_LOCATION_LABEL;
  }

  let candidate: string;
  if (rawParts.length === 1) {
    candidate = rawParts[0].replace(INLINE_STATE_ZIP_SUFFIX_PATTERN, '').trim();
  } else {
    const parts = [...rawParts];
    let strippedRegionSegment = false;

    while (parts.length > 1 && COUNTRY_SEGMENT_PATTERN.test(parts[parts.length - 1])) {
      parts.pop();
      strippedRegionSegment = true;
    }

    while (
      parts.length > 1 &&
      STATE_OR_ZIP_SEGMENT_PATTERN.test(parts[parts.length - 1])
    ) {
      parts.pop();
      strippedRegionSegment = true;
    }

    // For street addresses like "123 Main St, San Jose, CA 95112", the city is
    // the segment immediately preceding the stripped state/ZIP/country suffix.
    // Otherwise fall back to the leading segment.
    candidate = strippedRegionSegment ? parts[parts.length - 1] : parts[0];
  }

  if (!candidate) {
    return DEFAULT_LOCATION_LABEL;
  }

  return truncateWithEllipsis(candidate, maxLength);
}

/**
 * Format the compact mobile sticky header summary pill and its accessible label.
 */
export function formatMobileHeaderSummary(
  params: MobileHeaderSummaryInput,
): MobileHeaderSummary {
  const normalizedQuery = params.query.trim().replace(/\s+/g, ' ');
  const queryText = normalizedQuery || DEFAULT_QUERY_LABEL;
  const locationShort = shortenMobileLocation(params.locationLabel);
  const radiusValue =
    Number.isFinite(params.radiusMiles) && params.radiusMiles > 0
      ? params.radiusMiles
      : 5;
  const radiusText = `${radiusValue} mi`;
  const metaText = `${locationShort} · ${radiusText}`;
  const fullSummary = `${queryText} · ${locationShort} · ${radiusText}`;
  const radiusUnit = radiusValue === 1 ? 'mile' : 'miles';
  const ariaLabel = `Edit search: ${queryText}, ${locationShort}, ${radiusValue} ${radiusUnit}`;

  return {
    queryText,
    locationShort,
    radiusText,
    metaText,
    fullSummary,
    ariaLabel,
  };
}

/**
 * Before the first search, keep the mobile search form expanded so users can
 * immediately type or pick a dish. Once results exist, collapse to a compact bar.
 */
export function getInitialMobileFormExpanded(hasSearched: boolean): boolean {
  return !hasSearched;
}

/**
 * Pure state transition reducer for the collapsible mobile search header.
 */
export function reduceMobileFormExpanded(
  expanded: boolean,
  action: MobileHeaderAction,
): boolean {
  switch (action.type) {
    case 'toggle':
      return !expanded;
    case 'expand':
      return true;
    case 'collapse':
    case 'search_submitted':
    case 'preset_selected':
    case 'example_chip_selected':
      return false;
    case 'sync_has_searched':
      return !action.hasSearched;
  }
}

/**
 * Only render the compact single-row mobile summary bar once a search has been
 * initiated and the expandable form drawer is collapsed.
 */
export function shouldShowCompactMobileBar(
  hasSearched: boolean,
  mobileFormExpanded: boolean,
): boolean {
  return hasSearched && !mobileFormExpanded;
}
