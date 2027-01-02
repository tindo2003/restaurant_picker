import type {
  GroundedDishChip,
  SearchSSEEvent,
} from '../../shared/types.js';
import type { ContractVerifiedRestaurant } from './contracts.js';

export interface SseFrame {
  event: SearchSSEEvent;
  receivedAtMs: number;
  elapsedMs: number;
  raw: string;
}

export interface ConsumeSseOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /**
   * Invoked immediately when each SSE frame arrives (BEFORE `done`), enabling
   * mid-stream assertions or concurrent `POST /api/places/hydrate` requests.
   */
  onEvent?: (
    event: SearchSSEEvent,
    meta: { receivedAtMs: number; elapsedMs: number },
  ) => void | Promise<void>;
}

export interface ConsumedSseResult {
  status: number;
  contentType: string;
  startedAtMs: number;
  finishedAtMs: number;
  totalMs: number;
  firstEventMs: number | null;
  ttfrMs: number | null;
  frames: SseFrame[];
  events: SearchSSEEvent[];
  eventsByType: <T extends SearchSSEEvent['type']>(
    type: T,
  ) => Array<Extract<SearchSSEEvent, { type: T }>>;
  restaurants: ContractVerifiedRestaurant[];
  done: Extract<SearchSSEEvent, { type: 'done' }> | null;
  expansion: Extract<SearchSSEEvent, { type: 'expansion' }> | null;
  expansions: Array<Extract<SearchSSEEvent, { type: 'expansion' }>>;
  widened: Array<Extract<SearchSSEEvent, { type: 'widened' }>>;
  chips: Array<Extract<SearchSSEEvent, { type: 'chips' }>>;
  latestChips: GroundedDishChip[];
  statuses: Array<Extract<SearchSSEEvent, { type: 'status' }>>;
  errors: Array<Extract<SearchSSEEvent, { type: 'error' }>>;
}

/**
 * Incrementally consumes `GET /api/search` SSE frames via ReadableStream
 * (never buffers entire response via `res.text()`), recording exact per-frame
 * arrival timestamps for TTFR and warm-first streaming assertions.
 */
export async function consumeSseSearch(
  baseUrl: string,
  queryParams: Record<string, string | number | boolean | undefined>,
  options: ConsumeSseOptions = {},
): Promise<ConsumedSseResult> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(queryParams)) {
    if (v !== undefined) {
      qs.set(k, String(v));
    }
  }
  const url = `${baseUrl}/api/search?${qs.toString()}`;
  const startedAtMs = Date.now();

  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'text/event-stream',
      ...(options.headers ?? {}),
    },
    signal: options.signal,
  });

  const status = response.status;
  const contentType = response.headers.get('content-type') ?? '';
  const frames: SseFrame[] = [];
  const pendingCallbacks: Array<Promise<void>> = [];

  if (response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const flushFrame = (rawFrame: string) => {
      const trimmed = rawFrame.trim();
      if (!trimmed || trimmed.startsWith(':')) return;
      const dataLines = trimmed
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length).trim());
      if (dataLines.length === 0) return;

      const jsonStr = dataLines.join('\n');
      const parsed = JSON.parse(jsonStr) as SearchSSEEvent;
      const receivedAtMs = Date.now();
      const elapsedMs = receivedAtMs - startedAtMs;
      frames.push({
        event: parsed,
        receivedAtMs,
        elapsedMs,
        raw: trimmed,
      });

      if (options.onEvent) {
        const res = options.onEvent(parsed, { receivedAtMs, elapsedMs });
        if (res && typeof (res as Promise<void>).then === 'function') {
          pendingCallbacks.push(res as Promise<void>);
        }
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundaryIdx = buffer.indexOf('\n\n');
        while (boundaryIdx !== -1) {
          const rawFrame = buffer.slice(0, boundaryIdx);
          buffer = buffer.slice(boundaryIdx + 2);
          flushFrame(rawFrame);
          boundaryIdx = buffer.indexOf('\n\n');
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        flushFrame(buffer);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // already released
      }
    }
  }

  if (pendingCallbacks.length > 0) {
    await Promise.all(pendingCallbacks);
  }

  const finishedAtMs = Date.now();
  const events = frames.map((f) => f.event);
  const eventsByType = <T extends SearchSSEEvent['type']>(
    type: T,
  ): Array<Extract<SearchSSEEvent, { type: T }>> =>
    events.filter((e): e is Extract<SearchSSEEvent, { type: T }> => e.type === type);

  const firstRestaurantFrame = frames.find((f) => f.event.type === 'restaurant');
  const expansions = eventsByType('expansion');
  const chipsEvents = eventsByType('chips');
  const doneEvents = eventsByType('done');

  return {
    status,
    contentType,
    startedAtMs,
    finishedAtMs,
    totalMs: finishedAtMs - startedAtMs,
    firstEventMs: frames.length > 0 ? frames[0].elapsedMs : null,
    ttfrMs: firstRestaurantFrame ? firstRestaurantFrame.elapsedMs : null,
    frames,
    events,
    eventsByType,
    restaurants: eventsByType('restaurant').map(
      (e) => e.restaurant as ContractVerifiedRestaurant,
    ),
    done: doneEvents.length > 0 ? doneEvents[doneEvents.length - 1] : null,
    expansion: expansions.length > 0 ? expansions[expansions.length - 1] : null,
    expansions,
    widened: eventsByType('widened'),
    chips: chipsEvents,
    latestChips:
      chipsEvents.length > 0 ? chipsEvents[chipsEvents.length - 1].chips : [],
    statuses: eventsByType('status'),
    errors: eventsByType('error'),
  };
}
