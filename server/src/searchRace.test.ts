import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  buildHeroHeading,
  DEFAULT_COMMITTED_LOCATION,
} from '../../client/src/utils/locationState.js';
import {
  createSearchRequestCoordinator,
  resolveDisplayedQuery,
} from '../../client/src/utils/searchRace.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

describe('Issue #66: Search race cancellation & heading/URL consistency', () => {
  it('cancels the prior in-flight search (signal + EventSource cleanup) when a new search begins', () => {
    const coordinator = createSearchRequestCoordinator();
    const closeFirstStream = vi.fn();
    const closeSecondStream = vi.fn();

    const first = coordinator.begin('súp cua');
    coordinator.attachCleanup(first.id, closeFirstStream);
    expect(coordinator.isCurrent(first.id)).toBe(true);
    expect(first.signal.aborted).toBe(false);

    // User types a new dish and presses Enter while first search is still loading
    const second = coordinator.begin('bún bò huế');
    coordinator.attachCleanup(second.id, closeSecondStream);

    expect(second.id).toBeGreaterThan(first.id);
    expect(closeFirstStream).toHaveBeenCalledTimes(1);
    expect(first.signal.aborted).toBe(true);
    expect(coordinator.isCurrent(first.id)).toBe(false);
    expect(coordinator.isCurrent(second.id)).toBe(true);
    expect(second.signal.aborted).toBe(false);
    expect(closeSecondStream).not.toHaveBeenCalled();

    // Explicit cancel tears down the active request too
    coordinator.cancel();
    expect(closeSecondStream).toHaveBeenCalledTimes(1);
    expect(second.signal.aborted).toBe(true);
    expect(coordinator.isCurrent(second.id)).toBe(false);
  });

  it('immediately runs cleanup when attached to an already-superseded request id', () => {
    const coordinator = createSearchRequestCoordinator();
    const staleCleanup = vi.fn();

    const first = coordinator.begin('pho');
    const second = coordinator.begin('ramen');
    coordinator.attachCleanup(first.id, staleCleanup);

    expect(staleCleanup).toHaveBeenCalledTimes(1);
    expect(coordinator.isCurrent(second.id)).toBe(true);
  });

  it('keeps heading and displayed query pinned to activeQuery while typing an unsubmitted draft', () => {
    // While "súp cua" is loading (expansion not received yet), typing "ramen" must NOT flip the heading
    expect(
      resolveDisplayedQuery({
        draftQuery: 'ramen',
        activeQuery: 'súp cua',
        hasSearched: true,
        loading: true,
      }),
    ).toBe('súp cua');

    expect(
      buildHeroHeading({
        query: 'ramen',
        activeQuery: 'súp cua',
        committedLocation: DEFAULT_COMMITTED_LOCATION,
        expansion: null,
        hasSearched: true,
        loading: true,
      }),
    ).toBe('súp cua near San Jose');

    // While expanding (hasSearched=false, loading=true), draft edits still must not leak into heading
    expect(
      buildHeroHeading({
        query: 'tacos',
        activeQuery: 'spicy noodles',
        committedLocation: DEFAULT_COMMITTED_LOCATION,
        expansion: null,
        hasSearched: false,
        loading: true,
      }),
    ).toBe('spicy noodles near San Jose');

    // Before any search has ever started, falls back to draft query
    expect(
      buildHeroHeading({
        query: 'súp cua',
        activeQuery: null,
        committedLocation: DEFAULT_COMMITTED_LOCATION,
        expansion: null,
        hasSearched: false,
        loading: false,
      }),
    ).toBe('súp cua near San Jose');
  });

  it('verifies SearchBar, useDishSearch, and App wire cancel-and-replace without blocking submit while loading', () => {
    const searchBarTsx = fs.readFileSync(
      path.join(REPO_ROOT, 'client/src/components/SearchBar.tsx'),
      'utf8',
    );
    const useDishSearchTs = fs.readFileSync(
      path.join(REPO_ROOT, 'client/src/hooks/useDishSearch.ts'),
      'utf8',
    );
    const appTsx = fs.readFileSync(
      path.join(REPO_ROOT, 'client/src/App.tsx'),
      'utf8',
    );

    // SearchBar must NOT ignore form submit during loading/geocoding
    const submitBody = searchBarTsx.match(
      /const handleFormSubmit\s*=\s*\(e:\s*FormEvent\)\s*=>\s*\{([\s\S]*?)\n  \};/,
    );
    expect(submitBody).not.toBeNull();
    expect(submitBody![1]).not.toMatch(/if\s*\([^)]*(?:loading|geocoding)[^)]*\)\s*return/);

    // Submit button must not be disabled solely because loading/geocoding is active
    expect(searchBarTsx).not.toMatch(/id="search-submit-btn"[\s\S]*?disabled=\{[^}]*loading/);

    // useDishSearch guards EventSource callbacks and tracks activeQuery + requestSeq
    expect(useDishSearchTs).toContain('createSearchRequestCoordinator');
    expect(useDishSearchTs).toContain('activeQuery:');
    expect(useDishSearchTs).toContain('prev.requestSeq !== reqId');

    // App passes activeQuery to SearchBar and guards overlapping executeSearch calls
    expect(appTsx).toContain('executeSearchSeqRef');
    expect(appTsx).toContain('activeQuery={state.activeQuery}');
  });
});
