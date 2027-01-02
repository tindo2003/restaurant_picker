/**
 * Helpers that keep DishMap's heading, submit path, and in-flight search
 * generation aligned when a user starts a new query before the previous one
 * finishes.
 */

export function isCurrentSearchGeneration(
  activeGeneration: number,
  eventGeneration: number,
): boolean {
  return activeGeneration === eventGeneration;
}

export function resolveDisplayedSearchQuery(input: {
  draftQuery: string;
  activeQuery: string | null | undefined;
  hasSearched: boolean;
  searchInFlight: boolean;
}): string {
  const active = input.activeQuery?.trim() ?? '';
  if ((input.hasSearched || input.searchInFlight) && active) {
    return active;
  }
  return input.draftQuery;
}

export function shouldAcceptSearchSubmit(input: {
  geocoding: boolean;
  query: string;
}): boolean {
  return !input.geocoding && input.query.trim().length > 0;
}

export function draftQueryDiffersFromActive(
  draftQuery: string,
  activeQuery: string | null | undefined,
): boolean {
  const active = activeQuery?.trim() ?? '';
  if (!active) return false;
  return draftQuery.trim().toLowerCase() !== active.toLowerCase();
}
