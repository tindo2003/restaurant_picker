import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  applyCancelSearchState,
  type DishSearchState,
} from '../../client/src/hooks/useDishSearch.js';
import {
  buildHeroHeading,
  DEFAULT_COMMITTED_LOCATION,
} from '../../client/src/utils/locationState.js';
import {
  draftQueryDiffersFromActive,
  isCurrentSearchGeneration,
  resolveDisplayedSearchQuery,
  shouldAcceptSearchSubmit,
} from '../../client/src/utils/searchSession.js';
import { buildSearchUrl, parseSearchUrl } from '../../client/src/utils/urlState.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');

function readRepoFile(relativePath: string): string {
  return readFileSync(resolve(repoRoot, relativePath), 'utf8');
}

describe('search submit race (Issue 66)', () => {
  it('keeps the displayed dish on the in-flight search when the draft input changes', () => {
    const displayed = resolveDisplayedSearchQuery({
      draftQuery: 'khao soi',
      activeQuery: 'súp cua',
      hasSearched: false,
      searchInFlight: true,
    });
    expect(displayed).toBe('súp cua');
    expect(
      buildHeroHeading({
        query: displayed,
        committedLocation: DEFAULT_COMMITTED_LOCATION,
        expansion: null,
        hasSearched: false,
      }),
    ).toBe('súp cua near San Jose');
    expect(draftQueryDiffersFromActive('khao soi', displayed)).toBe(true);
  });

  it('uses the draft query only before any search has started', () => {
    expect(
      resolveDisplayedSearchQuery({
        draftQuery: 'khao soi',
        activeQuery: null,
        hasSearched: false,
        searchInFlight: false,
      }),
    ).toBe('khao soi');
  });

  it('keeps the committed dish after results arrive even if the input is edited', () => {
    expect(
      resolveDisplayedSearchQuery({
        draftQuery: 'birria tacos',
        activeQuery: 'súp cua',
        hasSearched: true,
        searchInFlight: false,
      }),
    ).toBe('súp cua');
  });

  it('accepts a new submit while a search is loading, and still blocks geocoding or empty queries', () => {
    expect(shouldAcceptSearchSubmit({ geocoding: false, query: 'khao soi' })).toBe(
      true,
    );
    expect(shouldAcceptSearchSubmit({ geocoding: true, query: 'khao soi' })).toBe(
      false,
    );
    expect(shouldAcceptSearchSubmit({ geocoding: false, query: '   ' })).toBe(
      false,
    );
  });

  it('treats a superseded generation as stale so late expand/SSE updates cannot win', () => {
    expect(isCurrentSearchGeneration(4, 4)).toBe(true);
    expect(isCurrentSearchGeneration(5, 4)).toBe(false);
  });

  it('does not ignore Enter just because a search is loading', () => {
    const searchBar = readRepoFile('client/src/components/SearchBar.tsx');
    expect(searchBar).not.toMatch(/if \(geocoding \|\| loading\) return;/);
    expect(searchBar).toContain('shouldAcceptSearchSubmit');
    expect(searchBar).toContain('resolveDisplayedSearchQuery');
    expect(searchBar).toContain('disabled={geocoding || !query.trim()}');
  });

  it('guards expand and SSE handlers with a search generation token', () => {
    const hook = readRepoFile('client/src/hooks/useDishSearch.ts');
    expect(hook).toContain('searchGenerationRef');
    expect(hook).toContain('searchGenerationRef.current !== generation');
    expect(hook).toContain('eventSourceRef.current !== es');
    expect(hook).toContain('activeQuery: params.query');
  });

  it('clears the committed query when results are cleared, and keeps shareable URL query params independent of draft typing', () => {
    const streaming: DishSearchState = {
      searchId: 'search-1',
      expanding: true,
      loading: false,
      loadingMore: false,
      error: null,
      expansion: null,
      vibePicker: null,
      mockMode: true,
      searchSource: null,
      groundedChips: [],
      activeDishChipId: null,
      statusMessage: 'Understanding "súp cua"…',
      checked: 0,
      total: 0,
      effectiveRadiusMiles: 5,
      requestedRadiusMiles: 5,
      widenNotice: null,
      restaurants: [],
      stats: null,
      hasMore: false,
      nextOffset: 0,
      hasSearched: false,
      activeQuery: 'súp cua',
      locationLabel: 'San Jose, CA',
      isBayArea: true,
      hydratingKeys: new Set(),
      attemptedKeys: new Set(),
      lastHydrationSync: null,
    };
    expect(applyCancelSearchState(streaming, { clearResults: true }).activeQuery).toBeNull();
    expect(applyCancelSearchState(streaming).activeQuery).toBe('súp cua');

    const committedUrl = buildSearchUrl({
      q: 'súp cua',
      preset: 'san-jose',
      r: 5,
    });
    const parsed = parseSearchUrl(committedUrl, [
      {
        id: 'san-jose',
        label: 'San Jose, CA',
        shortLabel: 'San Jose',
        lat: 37.3382,
        lng: -121.8863,
      },
    ]);
    expect(parsed.q).toBe('súp cua');
    expect(committedUrl).not.toContain('khao');
  });
});
