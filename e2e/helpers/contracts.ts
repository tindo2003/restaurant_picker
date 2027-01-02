import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  GroundedDishChip,
  PriceLevel,
  SearchSSEEvent,
  VerifiedRestaurant,
} from '../../shared/types.js';
import type { CachedPlace } from '../../server/src/db/cache.js';

export type ContractVerifiedRestaurant = VerifiedRestaurant & {
  placesHydrated?: boolean;
};

export interface ContractPlacesHydrationPatch {
  indexerRestaurantKey: string;
  placeId: string;
  placesHydrated: boolean;
  name?: string;
  address?: string;
  city?: string;
  lat?: number;
  lng?: number;
  rating: number | null;
  ratingCount: number | null;
  priceLevel: PriceLevel | null;
  isOpenNow: boolean | null;
  todayHours: string | null;
  googleMapsUri?: string;
  websiteUri?: string | null;
  cuisineLabel?: string;
}

export interface ContractPlacesHydrateRequest {
  searchId: string;
  keys: string[];
}

export interface ContractPlacesHydrateResponse {
  patches: Record<string, ContractPlacesHydrationPatch>;
  closedKeys: string[];
}

export interface ContractHydratableLocalRestaurant {
  restaurantKey: string;
  shardId: string;
  restaurantId: number;
  placeId: string;
  name: string;
  address: string;
  city: string;
  lat: number;
  lng: number;
  phone: string | null;
  website: string | null;
  cuisine: string | null;
}

export interface ContractSearchRunHydrateDeltaEvent {
  searchId: string;
  estCostUsdDelta: number;
  placesReconcileCallsDelta: number;
  placesDetailsCallsDelta: number;
}

export interface ContractLocalWideningScanState {
  scannedRestaurantKeys: Set<string>;
  scannedCountByShard: Map<string, number>;
  priorVectorRanked: Array<Record<string, unknown>>;
  vectorCacheKey: string | null;
  queryVector: Float32Array | Int8Array | null;
  hydeText: string | null;
  canonicalTitle: string | null;
  vectorScanCapped: boolean;
}

export interface ContractLocalSearchResultExt {
  effectiveRadiusMiles?: number;
  ftsShortCircuited?: boolean;
  vectorScanCapped?: boolean;
  scannedRestaurantKeys?: Set<string>;
  rawFtsMatchCount?: number;
  usedVector: boolean;
  confirmedRestaurantCount: number;
  similarRestaurantCount: number;
  restaurants: Array<Record<string, unknown>>;
  chips: GroundedDishChip[];
}

export interface ContractVerifyCandidateWaveResult {
  results: ContractVerifiedRestaurant[];
  verifiedPlaceIds: string[];
  nextOffset: number;
  earlyStopped: boolean;
}

export interface ContractPlaceDetailsResult {
  place: CachedPlace | null;
  nationalPhoneNumber: string | null;
  transientError: boolean;
}

export interface ContractHydrateLocalResultExt {
  restaurants: ContractVerifiedRestaurant[];
  placeIdRemap: Map<string, string>;
  excludedLocalPlaceIds: Set<string>;
  closedFilteredCount: number;
  placesApiCalls: number;
  cacheHits: number;
  initialNetworkHydratedCount?: number;
  unhydratedKeys?: string[];
  verifiedConfirmedCount?: number;
}

export interface ContractHydrateByKeysResult {
  patches: Record<string, ContractPlacesHydrationPatch>;
  closedKeys: string[];
  networkAttemptedKeys: string[];
  placesApiCalls: number;
  cacheHits: number;
}

export const ALLOWED_SSE_EVENT_TYPES = new Set<SearchSSEEvent['type']>([
  'expansion',
  'chips',
  'status',
  'widened',
  'restaurant',
  'done',
  'error',
]);

/**
 * Dynamically imports an optional/in-progress module via Vite's SSR TS pipeline
 * (variable specifier without vite-ignore) so parse time never crashes while
 * missing contracts fail loudly inside test assertions.
 */
export async function loadDynamicModule(
  relativeSegmentsFromHelpers: string[],
  label: string,
): Promise<Record<string, unknown>> {
  const spec = relativeSegmentsFromHelpers.join('/');
  try {
    return (await import(spec)) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `PROJECT.md contract missing: ${label} could not be loaded (${
        err instanceof Error ? err.message : String(err)
      })`,
    );
  }
}

export async function loadClientPlacesHydrationModule(): Promise<
  Record<string, unknown>
> {
  return loadDynamicModule(
    ['..', '..', 'client', 'src', 'utils', 'placesHydration.ts'],
    'client/src/utils/placesHydration.ts',
  );
}

export function requireContractExport<T>(
  mod: Record<string, unknown>,
  exportName: string,
  moduleLabel: string,
): T {
  const value = mod[exportName];
  if (value === undefined) {
    throw new Error(
      `PROJECT.md contract violation: ${moduleLabel} does not export "${exportName}"`,
    );
  }
  return value as T;
}

export function requireContractMethod<T extends (...args: never[]) => unknown>(
  instance: object,
  methodName: string,
  ownerLabel: string,
): T {
  const record = instance as Record<string, unknown>;
  const fn = record[methodName];
  if (typeof fn !== 'function') {
    throw new Error(
      `PROJECT.md contract violation: ${ownerLabel} does not implement method "${methodName}()"`,
    );
  }
  return (fn as T).bind(instance) as T;
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
  settled: () => boolean;
}

export function createDeferred<T = void>(): Deferred<T> {
  let resolveFn!: (value: T | PromiseLike<T>) => void;
  let rejectFn!: (reason?: unknown) => void;
  let isSettled = false;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = (v) => {
      isSettled = true;
      resolve(v);
    };
    rejectFn = (err) => {
      isSettled = true;
      reject(err);
    };
  });
  return {
    promise,
    resolve: resolveFn,
    reject: rejectFn,
    settled: () => isSettled,
  };
}

export function createTempDir(prefix = 'dishmap-e2e-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function cleanupTempDir(dirPath: string): void {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
