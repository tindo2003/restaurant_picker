import type {
  TelemetryClientBatchRequest,
  TelemetryClientEventInput,
  TelemetryClientEventType,
} from '../../../shared/types';

const SESSION_STORAGE_KEY = 'dishmap_anon_session_id';
const TELEMETRY_ENDPOINT = '/api/telemetry/events';
const MAX_BATCH_SIZE = 20;
const FLUSH_DELAY_MS = 3_000;

let fallbackSessionId: string | null = null;
let eventQueue: TelemetryClientEventInput[] = [];
let flushTimer: number | null = null;
let lifecycleBound = false;

function generateUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Anonymous per-tab session ID stored exclusively in `sessionStorage` (no cookies, no PII).
 */
export function getTelemetrySessionId(): string {
  try {
    const existing = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (existing && existing.length <= 64) return existing;
    const next = generateUuid();
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, next);
    return next;
  } catch {
    if (!fallbackSessionId) {
      fallbackSessionId = generateUuid();
    }
    return fallbackSessionId;
  }
}

export function createClientSearchId(): string {
  return generateUuid();
}

function sendBatch(batch: TelemetryClientEventInput[], preferBeacon: boolean): void {
  if (batch.length === 0) return;
  const payload: TelemetryClientBatchRequest = {
    sessionId: getTelemetrySessionId(),
    events: batch,
  };
  let serialized: string;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    return;
  }

  try {
    if (preferBeacon && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const blob = new Blob([serialized], { type: 'text/plain;charset=UTF-8' });
      const sent = navigator.sendBeacon(TELEMETRY_ENDPOINT, blob);
      if (sent) return;
    }
  } catch {
    // Fall through to keepalive fetch
  }

  try {
    void fetch(TELEMETRY_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: serialized,
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Fail-open
  }
}

export function flushClientTelemetry(preferBeacon = false): void {
  if (flushTimer !== null) {
    window.clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (eventQueue.length === 0) return;
  const batch = eventQueue.splice(0, MAX_BATCH_SIZE);
  sendBatch(batch, preferBeacon);
  if (eventQueue.length > 0) {
    flushClientTelemetry(preferBeacon);
  }
}

function bindLifecycleFlush(): void {
  if (lifecycleBound || typeof window === 'undefined') return;
  lifecycleBound = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      flushClientTelemetry(true);
    }
  });
  window.addEventListener('pagehide', () => {
    flushClientTelemetry(true);
  });
}

export function trackClientEvent(
  eventType: TelemetryClientEventType,
  payload: Record<string, unknown> = {},
  searchId?: string | null,
): void {
  try {
    bindLifecycleFlush();
    eventQueue.push({
      eventType,
      searchId: searchId ?? null,
      payload,
      createdAt: Date.now(),
    });

    // Flush outbound navigation clicks immediately via sendBeacon so tab switches don't drop them
    if (eventType === 'outbound_click') {
      flushClientTelemetry(true);
      return;
    }

    if (eventQueue.length >= MAX_BATCH_SIZE) {
      flushClientTelemetry(false);
      return;
    }

    if (flushTimer === null) {
      flushTimer = window.setTimeout(() => {
        flushTimer = null;
        flushClientTelemetry(false);
      }, FLUSH_DELAY_MS);
    }
  } catch {
    // Fail-open
  }
}
