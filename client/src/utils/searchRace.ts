export interface SearchRequestToken {
  readonly id: number;
  readonly query: string;
  readonly signal: AbortSignal;
}

export interface SearchRequestCoordinator {
  /**
   * Cancels any active in-flight search request (aborting its signal and closing
   * any registered cleanup handle) and mints a fresh monotonic request token.
   */
  begin: (query: string, onCancelPrevious?: () => void) => SearchRequestToken;
  /**
   * Registers a cleanup callback (such as `EventSource.close`) for a specific
   * request id. If the request has already been superseded, runs cleanup immediately.
   */
  attachCleanup: (id: number, cleanup: () => void) => void;
  /**
   * Cancels the currently active search request without starting a new one.
   */
  cancel: () => number;
  /**
   * Returns true iff `id` is still the latest active request and was not aborted.
   */
  isCurrent: (id: number) => boolean;
  /**
   * Returns the latest issued request id (0 before any request).
   */
  currentId: () => number;
}

/**
 * Monotonic request-id + AbortController coordinator for DishMap searches.
 * Ensures that submitting a new search while an older one is expanding or streaming
 * immediately cancels the older request and discards any late events from it.
 */
export function createSearchRequestCoordinator(): SearchRequestCoordinator {
  let latestId = 0;
  let activeController: AbortController | null = null;
  let activeCleanup: (() => void) | null = null;

  const teardownActive = () => {
    const cleanup = activeCleanup;
    activeCleanup = null;
    if (cleanup) {
      try {
        cleanup();
      } catch {
        // Best-effort cleanup (e.g. closing an already-closed EventSource)
      }
    }
    const controller = activeController;
    activeController = null;
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }
  };

  return {
    begin(query: string, onCancelPrevious?: () => void): SearchRequestToken {
      teardownActive();
      if (onCancelPrevious) {
        onCancelPrevious();
      }
      latestId += 1;
      const controller = new AbortController();
      activeController = controller;
      return {
        id: latestId,
        query: query.trim(),
        signal: controller.signal,
      };
    },

    attachCleanup(id: number, cleanup: () => void) {
      if (id !== latestId || activeController?.signal.aborted) {
        try {
          cleanup();
        } catch {
          // ignore
        }
        return;
      }
      const prev = activeCleanup;
      activeCleanup = () => {
        if (prev) prev();
        cleanup();
      };
    },

    cancel(): number {
      teardownActive();
      latestId += 1;
      return latestId;
    },

    isCurrent(id: number): boolean {
      return (
        id > 0 &&
        id === latestId &&
        Boolean(activeController) &&
        !activeController!.signal.aborted
      );
    },

    currentId(): number {
      return latestId;
    },
  };
}

/**
 * Resolves the dish query that should be displayed in the heading, subtitle,
 * mobile summary pill, and shareable URL so unsubmitted draft text never
 * contradicts the results currently shown or loading.
 */
export function resolveDisplayedQuery(params: {
  draftQuery: string;
  activeQuery?: string | null;
  hasSearched: boolean;
  loading?: boolean;
}): string {
  const active = (params.activeQuery ?? '').trim();
  if (active && (params.hasSearched || params.loading)) {
    return active;
  }
  return params.draftQuery.trim();
}
