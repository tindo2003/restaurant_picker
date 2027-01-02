# Tier 0 Latency Optimizations (#33) & Google Places Cost Reduction (#32)

> **Shipped in:** PR #62 (`1c8b73f`, Issues [#33](https://github.com/tuenghile/restaurant_picker/issues/33) Phase 1 + L4 & [#32](https://github.com/tuenghile/restaurant_picker/issues/32) Items 1–10)  
> **Status:** Merged into `main` and verified across unit tests (`144/144`), Tier 0 offline eval ratchet (`0` regressions), production build, and isolated 4-tier E2E tests (`96/96`).

---

## 1. End-to-End Architecture

```mermaid
flowchart TD
    Req["GET /api/search (SSE)"]
    T0["Tier 0: LocalMenuIndex.searchLocalIndex"]
    L1{"L1: >= 12 exact FTS spots\n(non-vibe, no non-hours modifiers)?"}
    L4["L4: Annulus Vector Scan\n(carry queryVector + scannedKeys + per-shard budget)"]
    SB["Stage B Listwise Classifier\n(single pass; L1 fallback to vectors if < minMatches)"]
    L7a["L7a: Pre-Slice Radius Bucketing\n(bucket dedupedPool -> slice 18 -> rebuild chips)"]
    Hyd["PlacesHydrator (Two-Pass Top-K + L5 Streaming)"]
    P1["Pass 1 ($0 SQLite): warm cache, CLOSED_PERMANENTLY,\nUNMATCHED, and expired ChIJ links across all 18"]
    P2["Pass 2 (Network, C1 Two-Step + Coalescing):\nhydrate confirmed_menu top-K (default 6) + backfill;\nbypass K cap on 'open late'"]
    Stream["L5 Rank-Ordered Flusher -> SSE restaurant events\n(single post-hydration chips event)"]
    Lazy["Client C3 UX -> POST /api/places/hydrate\n(scroll-armed IO, click, chip, rating/open/sort filter)"]
    Live["Live Fallback / Keep & Backfill:\nL7b collapsed [15] wave + strict 18-cap\nL7c skip indexed spots (offset=0)\nL7d batch=3, concurrency=4, earlyStop=3 (idx 0 guaranteed)"]

    Req --> T0 --> L1
    L1 -->|"Yes ($0 embed/HyDE)"| SB
    L1 -->|"No"| L4 --> SB
    SB --> L7a --> Hyd --> P1 --> P2 --> Stream
    Stream -->|"deferred cards (placesHydrated: false)"| Lazy
    Stream -->|"confirmed < minMatches or refresh=true"| Live
```

---

## 2. Features Implemented

### Issue #33 — Tier 0 Latency Phase 1 + L4

| Feature | Files | Behavior & Key Invariants |
| :--- | :--- | :--- |
| **L1 (FTS5 Exact-Match Short-Circuit)** | `server/src/services/localMenuIndex.ts` | Skips HyDE + Cohere embedding + `Int8Array` vector scan when `!isVibe`, no non-hours modifiers (hours modifiers like `"open late"` are allowed via `HOURS_ONLY_MODIFIERS`), and `>= LOCAL_INDEX_FTS_SHORT_CIRCUIT_MIN` (default `12`) distinct restaurants survive in `unifiedFtsRanked` with exact matches. Automatically falls back to vector search if Stage B rejects enough candidates to drop confirmed matches `< minMatches`. Never marks restaurants as vector-scanned when short-circuited. |
| **L4 (Incremental Annulus Widening)** | `server/src/services/localMenuIndex.ts`, `server/src/services/searchEngine.ts` | Carries `LocalWideningScanState` (`scannedRestaurantKeys`, `scannedCountByShard`, `priorVectorRanked`, `vectorCacheKey`, `queryVector`, `hydeText`, `canonicalTitle`) across `5 → 10 → 15 mi` steps. Reuses the locked `queryVector` across widening steps (or resets prior ring hits if `vectorCacheKey` flips), preserves per-shard `maxVectorScanRestaurants` (`3000`) equivalence, seeds `minTopScore` from the carried 50th entry, and hydrates carried `priorVectorRanked` dishes even when remaining shard budget is `0`. |
| **L5 (Warm-First Rank-Ordered Streaming)** | `server/src/services/placesHydrator.ts`, `server/src/services/searchEngine.ts` | Emits warm SQLite Pass 1 hits immediately via a `nextEmitIdx` ordered flusher while cold Pass 2 rows resolve concurrently. Deduplicates by resolved `placeId` inside the flusher, merges already-settled cross-shard duplicate dishes (up to 3) before emitting, seeds `seenPlaceIds` inside `onHydrated` (preventing Keep-and-Backfill duplicates), suppresses premature `similar_dish` streaming if `confirmed_menu` exists until Pass 2 settles, emits neutral initial status (`"Loading local menu matches…"`), emits grounded chips once post-hydration, and buffers on `"open late"` so late-night sorting runs first. |
| **L7a (0-FTS 15 mi Jump & Pre-Slice Bucketing)** | `server/src/services/localMenuIndex.ts`, `server/src/services/searchEngine.ts` | When a `< 15 mi` Tier 0 search gets `0` raw FTS matches at the initial radius, jumps straight to `autoWidenMaxMiles` (`15 mi`) with `radiusBucketSteps` (`[5, 10, 15]`). Buckets `dedupedPool` to the tightest step with `>= minMatches` confirmed matches **before** `.slice(0, maxRestaurants)` and rebuilds `groundedChips` on the trimmed list. Guards `requestedRadius < autoWidenMaxMiles` so a `20 mi` search is never shrunk. |
| **L7b (Collapsed Live Fallback & Strict Wave Cap)** | `server/src/services/searchEngine.ts` | When Tier 0 already exhausted up to `15 mi` inside indexed coverage, collapses live fallback to a single `[15]` wave with strict `waveSize` (`18`) cap and emits `widened` whenever `currentRadius > emittedWidenedUpTo` (including `stepIdx === 0`). For non-indexed progressive widening (`radiusSteps.length > 1`, e.g. San Mateo `[5, 10, 15]`), partitions the `18`-cap across steps so Step 0 never starves Steps 1–2. |
| **L7c (Skip Already-Indexed Spots in Live Fallback)** | `server/src/db/cache.ts`, `server/src/services/localMenuIndex.ts`, `server/src/services/searchEngine.ts` | Adds reverse index `idx_restaurant_place_links_google_place_id` (created **after** `migrateRestaurantPlaceLinks()`) and skips live candidates that match an indexed restaurant with `>= 5` non-addon dishes (`is_addon = 0`), either via reverse link (supporting multi-shard border duplicates) or geo+name Jaccard overlap (`<= 0.05 mi`, guarding 1-token generic stop-names like `"Cafe"`, `"Pho"`, `"Grill"`). Filters **before** applying `stepCap`, respects `vectorScanCapped` via `scannedRestaurantKeys`, and is gated strictly to `req.offset === 0` (disabled on `refresh=true`, Load More `offset > 0`, broad cuisines, and mock mode). |
| **L7d (Streaming Grounding Concurrency & Early-Stop)** | `server/src/services/verifier.ts`, `server/src/services/searchEngine.ts` | Wires Stage 4 grounding to `config.groundingBatchSize` (`3`) and `config.groundingConcurrency` (`4`). Early-stops queuing new grounding batches once `>= LIVE_EARLY_STOP_MIN_VERIFIED` (`3`) `confirmed_menu`/`mentioned` matches arrive, while preserving already-computed `$0` Stage 3 matches and guaranteeing candidate index `0` completes (`nextOffset >= 1`). Returns exact first-unverified `nextOffset` and marks only actually-verified candidates in `seenPlaceIds`/`liveSeenPlaceIds`. Disables early-stop on Load More (`req.offset > 0`) so cached hits never loop pagination. |

### Issue #32 — Google Places Cost Reduction (Items 1–10)

| Feature | Files | Behavior & Key Invariants |
| :--- | :--- | :--- |
| **C1 Two-Step Lookup (`$0.035 → $0.020`)** | `server/src/services/placesHydrator.ts`, `server/src/utils/geo.ts` | Replaces single Enterprise `places:searchText` (`$0.035`) with: (1) `places:searchText` masked strictly to `places.id` (`$0` unlimited SKU, `maxResultCount: 2`) inside a true `0.35 mi` `locationRestriction.rectangle` via `circleToBoundingBox(..., minRadiusMiles = 0.1)`; (2) for up to 2 candidate IDs, checks `6h` `places_cache` first at `$0`, then calls `fetchLightweightPlaceDetails` (`$0.020` Enterprise SKU with `nationalPhoneNumber` included at `$0` extra). Distinguishes `transientError: true` so 5xx/timeouts never poison `UNMATCHED_PLACE_LINK_SENTINEL`. |
| **C1 Per-`linkKey` In-Flight Coalescing** | `server/src/services/placesHydrator.ts` | Scopes an in-flight promise map per `DishCacheStore` via `WeakMap` (bypassed when a custom `fetchImpl` is injected for test isolation), keying `refresh=true` separately (`refresh:<linkKey>`). Decouples upstream `fetch` from individual caller `AbortSignal`s while racing waiters against their own signals. Runs the leading upstream call inside an isolated child telemetry context so if the leader aborts mid-flight, the late `$0.020` Place Details call is still flushed to the sink rather than dropped. |
| **Two-Pass Configurable Top-K Hydration** | `server/src/services/placesHydrator.ts`, `server/src/config.ts` | Pass 1 runs `$0` SQLite checks across all 18 rows (applying warm `places_cache` hits, `CLOSED_PERMANENTLY`, fresh `UNMATCHED`, and expired known `ChIJ...` links for `$0` cross-shard dedupe and accurate `seenPlaceIds`). Pass 2 hydrates only cold/expired `confirmed_menu` rows up to `max(K, minMatches)` (default `K = 6`; `similar_dish` deferred), automatically backfilling from the next `confirmed_menu` row when a top-K spot resolves `CLOSED_PERMANENTLY` or deduplicates onto an already-counted `ChIJ...`. Bypasses the `K` cap on `"open late"` queries. |
| **Public `POST /api/places/hydrate` Endpoint** | `server/src/routes/search.ts`, `server/src/services/localMenuIndex.ts`, `server/src/services/placesHydrator.ts` | Accepts `{ searchId, keys }` (`1..10` keys matching `/^([a-z0-9][a-z0-9_-]{0,31}):([1-9]\d{0,11})$/i` -> `400` on invalid input), enforces per-IP sliding-window rate limiting (`30 req/min` -> `429`), looks up authoritative metadata via `localIndex.getRestaurantsByKeys(keys)` (ignoring any client-supplied fields), and restricts network calls strictly to keys registered in `hydrateSessionRegistry` (bounded `500` entries, `30 min` TTL) within cumulative cap `localIndexMaxHydrate` (`18`). Pass 1 SQLite cache checks run across all requested keys before enforcing `maxNetworkCalls`, so warm hits never starve trailing cold keys. Unknown/expired `searchId` serves SQLite cache-only (`$0`, zero telemetry pollution). Entire handler is wrapped in `try/catch`. |
| **Client C3 Lazy Hydration UX** | `shared/types.ts`, `client/src/utils/placesHydration.ts`, `client/src/hooks/useDishSearch.ts`, `client/src/App.tsx`, `client/src/components/{ResultList,RestaurantCard,FilterBar,MapView}.tsx`, `client/src/index.css` | Uses explicit `VerifiedRestaurant.placesHydrated?: boolean` plus per-`searchId` `attemptedKeys`/`hydratingKeys`. Triggers lazy hydration on: (a) scroll-armed `IntersectionObserver` (`rootMargin: '0px'`, `150 ms` debounce, `6` keys/batch with automatic follow-up flush when `> 6` intersect, cached stable per-key ref callbacks); (b) card or map-pin click; (c) dish chip click; (d) active `Open now`, `minRating`, or `Sort: Highest rated` filters (`<= 10` keys/batch, `confirmed_menu` prioritized). Uses React 19 concurrent-safe `lastHydrationSync` state + `useEffect` to update `selectedPlaceId` and preserve Leaflet popups across `local:` → `ChIJ...` remaps. Mirrors server-side `CLOSED_PERMANENTLY` removal, cross-shard `ChIJ` dedupe (merging up to 3 same-tier dishes), `priceLevel` preservation (`patch.priceLevel ?? existing.priceLevel`), `>= 2` chips invariant, pending-only `minRating` exemption, and `prefers-reduced-motion: reduce` for `.meta-shimmer`. |
| **Telemetry & Spend Attribution** | `server/src/telemetry/{pricing,context,types,sink,sqliteSink}.ts` | Adds `$0` `places_search_ids_only` SKU to `pricing.ts` and `api_usage_events`. Records lazy hydration `api_usage_events` and ordered `search_run_hydrate_delta` updates honoring `x-dishmap-canary: 1` / `telemetry=0`. Buffers 0-row `UPDATE search_runs` deltas in a bounded TTL `pendingHydrateDeltas` map (`500` entries, `5 min` TTL) inside `SqliteTelemetrySink` so fast lazy hydrations that flush before `GET /api/search`'s `finally` still merge cleanly when `search_runs` arrives. |

---

## 3. Configuration Knobs (`.env` / `server/src/config.ts`)

| Env Var | Default | Clamp / Bounds | Disable / Notes |
| :--- | :---: | :---: | :--- |
| `LOCAL_INDEX_FTS_SHORT_CIRCUIT_MIN` | `12` | `0..50` | `0` disables L1 FTS short-circuit |
| `LOCAL_INDEX_INITIAL_HYDRATE_K` | `6` | `0..30` | `0` defers all cold hydration; `> 0` enforces floor `max(K, LOCAL_INDEX_MIN_MATCHES)`; bypassed on `"open late"` |
| `LOCAL_INDEX_MAX_HYDRATE` | `18` | `5..30` | Cumulative per-search cap across initial Pass 2 + lazy `POST /api/places/hydrate` |
| `LOCAL_MENU_MAX_VECTOR_SCAN_RESTAURANTS` | `3000` | `500..15000` | Per-shard nearest-restaurant cap for `Int8Array` cosine scan |
| `LIVE_FALLBACK_SKIP_INDEXED` | `true` | boolean | `false` disables L7c skip |
| `LIVE_FALLBACK_SKIP_INDEXED_MIN_DISHES` | `5` | `1..100` | Minimum `is_addon = 0` dishes required to skip an indexed spot on `offset = 0` |
| `LIVE_EARLY_STOP_MIN_VERIFIED` | `3` | `0..18` | `0` disables L7d early-stop (also automatically disabled on Load More `offset > 0`) |
| `GROUNDING_BATCH_SIZE` | `3` | `1..3` | Stage 4 `nova_grounding` batch size |
| `GROUNDING_CONCURRENCY` | `4` | `1..6` | Stage 4 `nova_grounding` parallel workers |
| `MAX_CANDIDATES_PER_WAVE` | `18` | `5..30` | Strict live fallback wave cap |
| `AUTO_WIDEN_MAX_MILES` | `15` | `5..25` | Maximum auto-widening radius |

---

## 4. Explicit Exclusions (Kept Untouched by Design)

- **`C2` (Offline `indexer/` `google_place_id` seeding):** Deliberately excluded from PR #62 (`indexer/` untouched); candidate for a separate offline-indexer PR.
- **`C4` (Extending Places TTL to 7 days):** Skipped for Google Maps Platform ToS §3.2.3 compliance; `placesHydrationTtlMs` remains strictly `6h`.
- **`C5` (Pro-tier FieldMask dropping ratings/hours upfront):** Skipped to preserve initial UX quality on top-K cards; full Enterprise `PLACE_DETAILS_FIELD_MASK` kept.
- **`L2` / `L3` (Phase 3 IVF / 1-bit quantization):** Deferred until shard scale exceeds pure-Node `Int8Array` scan headroom.
- **`L6` (Phase 2 two-phase SSE `restaurant_update`/`restaurant_remove` events):** Deferred; `SearchSSEEvent` remains strictly the existing 7 variants.

---

## 5. Verification & 4-Tier E2E Suite (`e2e/`)

All checks run completely offline (`$0` API spend):

```bash
# 1. Typecheck server + client + shared
npm run typecheck

# 2. Server unit & integration tests (9 files, 144 tests)
npm test

# 3. Production build (server tsc + client tsc -b && vite build)
npm run build

# 4. Tier 0 offline evaluation ratchet (23 fixture queries, 0 regressions)
npm run eval:tier0:ci

# 5. Isolated 4-tier E2E test suite (4 files, 96 tests)
npx --workspace=server vitest run --config ../e2e/vitest.config.ts
```

The isolated `e2e/` suite uses temp-directory SQLite fixtures and mock Google Places / Bedrock controllers without touching production data or `server/package.json`:
- **`e2e/tier1.e2e.test.ts` (30 tests):** Feature contracts for L1, L4, L5, L7a–d, C1 two-step & coalescing, Top-K two-pass, `POST /api/places/hydrate`, C3 client utils, telemetry SKUs, and explicit exclusions (`6h` TTL, 7 SSE variants, Enterprise FieldMask).
- **`e2e/tier2.e2e.test.ts` (48 tests):** Boundary, fault, security, and PR #62 review regressions (`T2-REV-01`..`T2-REV-06`: crafted key 400s, L7d index-0 / Load More guarantees, cross-batch telemetry buffering, leader-abort telemetry preservation, warm-hit cap non-starvation, scroll-observer follow-up batching & React 19 sync).
- **`e2e/tier3.e2e.test.ts` (12 tests):** Cross-feature pairwise interactions between `#33` and `#32` (L5 × Top-K, Keep-and-Backfill × Pass 1 expired `ChIJ` links, L1 × `"open late"` bypass, L7a × Top-K, L7c × multi-shard border dupes, concurrent `/places/hydrate` coalescing, rare-dish waterfall).
- **`e2e/tier4.e2e.test.ts` (6 tests):** Full-stack HTTP + SSE + Admin Telemetry end-to-end user journeys across indexed cities, non-indexed progressive widening (San Mateo), multi-shard LA/OC borders, server restart cache-only recovery, and client disconnect cleanup.
