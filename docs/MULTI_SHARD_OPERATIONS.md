# Multi-Shard Menu Index Architecture & Operations Guide

> **Scope:** Covers how DishMap serves multiple regional read-only SQLite menu shards (`bay-area`, `orange-county`, `la`, `nyc`, etc.) on a single `t4g.small` (`2 GB` RAM) server, how hot-reload and place-link safety work, and how to safely cut over production from a single DB to multi-shard serving.

---

## 1. Architecture Overview

Rather than merging every California and East Coast metro into one multi-gigabyte SQLite file, DishMap serves **independent read-only SQLite shards** routed by `(lat, lng, radiusMiles)`:

1. **Per-Shard Geo Routing (`server/src/services/localMenuIndex.ts`, `client/src/hooks/useDishSearch.ts`):**
   - Each shard computes its own `bounds` (`minLat`, `maxLat`, `minLng`, `maxLng`) from indexed restaurants.
   - A query only opens/scans shards whose bounding box intersects the search circle (plus a small geo buffer) and passes the Haversine density check (`>= LOCAL_INDEX_MIN_COVERAGE`, default `3` restaurants within `5 mi`).
   - Client coverage checks (`isWithinLocalIndexBounds`) evaluate each enabled shard's bounding box individually so unindexed gaps between metros (e.g., Central California between Bay Area and LA) never trigger false-positive coverage badges.

2. **Single-Pass Bedrock Spend Across Intersecting Shards:**
   - On border queries (e.g., Cerritos / Buena Park intersecting both `la` and `orange-county`), HyDE expansion, Cohere `int8` query embedding, and Stage B listwise classification run **once** across the merged candidate set rather than per shard.
   - Cross-shard FTS hits are merged by exact-match tier and ascending BM25 rank into one unified list *before* Reciprocal Rank Fusion (RRF), preventing a lone weak border-shard hit from inflating to rank `#1`.
   - Border duplicate restaurants are deduplicated by `external_id` first, then by tight distance (`<= 0.05 mi`) + Jaccard name similarity (`>= 0.75` guard when `min(tokens) <= 2`), and finally by resolved Google `placeId` during hydration (merging up to 3 unique same-tier `matchedDishes`).

3. **Shard-Safe Place Links & Rebuild Drift Detection (`server/src/db/cache.ts`, `server/src/services/localMenuIndex.ts`):**
   - `restaurant_place_links` keys rows by `<shardId>:<restaurantId>` (e.g. `bay-area:42`, `la:42`, `nyc:42`) so independent `AUTOINCREMENT` IDs never collide across shards.
   - Legacy single-DB integer keys migrate automatically and transactionally (`BEGIN IMMEDIATE`) to `bay-area:<id>` while preserving `__UNMATCHED__` and `__CLOSED_PERMANENTLY__:<placeId>` sentinels.
   - Each open shard samples up to 50 `(id -> external_id)` anchors (first 25 + last 25 restaurants). On `reloadShard()`:
     - **Append-preserving updates** (e.g. Bay Area merging SF/Peninsula while preserving existing SCC IDs) keep `restaurant_place_links` warm with zero extra Google Places calls.
     - **From-scratch rebuilds** with reassigned IDs trigger `onIdGenerationChanged` → `cache.deletePlaceLinksForShard(shardId)` so stale links never attach wrong ratings, hours, or closed sentinels to unrelated spots.

4. **Zero-Downtime Hot-Reload & Immutable `DELETE`-Mode Shards (`server/src/services/localMenuDbSync.ts`):**
   - Downloads stream to `<targetPath>.tmp`, verify SQLite schema/integrity (`validateSqliteMenuDbSchema`), convert journal mode via `PRAGMA journal_mode = DELETE`, atomically `rename()` over `<targetPath>`, and unlink any stale `-wal`/`-shm` sidecars.
   - Active queries hold ref-counted `ShardHandle` references across every `await` boundary (`try/finally`), deferring `db.close()` on the old handle until in-flight queries drain.
   - Failed `reloadShard()` calls are tracked and automatically retried on subsequent periodic ETag sync cycles (`'up_to_date'`).
   - Total SQLite page cache (`LOCAL_MENU_SQLITE_CACHE_TOTAL_MB`, default `64 MB`) is divided evenly across active shards (`Math.max(1024, Math.min(65536, budgetPerShardKb))`) to stay safely within `t4g.small` RAM.

5. **Post-Hydration `confirmed_menu` Gating (`server/src/services/searchEngine.ts`):**
   - Tier 0 hydrates winning restaurants *before* comparing against `LOCAL_INDEX_MIN_MATCHES` (default `3`). If `CLOSED_PERMANENTLY` filtering or cross-shard `placeId` dedupe drops surviving `confirmed_menu` hits below `minMatches`, surviving hits stream immediately, seed `seenPlaceIds`, and fall through cleanly to Keep & Backfill (or full live pipeline if `0` survive).

6. **Multi-Region Geocoding (`server/src/services/geocode.ts`, `server/src/routes/geocode.ts`):**
   - Instant preset matching covers Bay Area, Greater LA, Orange County, and NYC (`MULTI_REGION_LOOKUP_PRESETS`, keeping `BAY_AREA_PRESETS` exported for existing UI presets).
   - Free-text OpenStreetMap Nominatim lookups run US-wide without appending `, California` and prioritize candidates inside active loaded shard bounds first, then supported metros.

---

## 2. Configuration Reference

Set these environment variables in `.env` (or `/opt/dishmap/.env` on EC2):

| Variable | Default | Description |
| :--- | :--- | :--- |
| `LOCAL_MENU_SHARDS` | _(unset)_ | Multi-shard definition in compact CSV or JSON array format. Takes precedence over `LOCAL_MENU_DB_S3_URI`. Set to `none` or `false` to disable Tier 0. |
| `LOCAL_MENU_DB_PATH` | Auto-detect | Legacy single-shard local path (`data/bay-area-menus-compact.db`, then `data/scc-menus-compact.db`). Set to `none` or `false` to disable Tier 0 (overrides `LOCAL_MENU_SHARDS`). |
| `LOCAL_MENU_DB_S3_URI` | _(unset)_ | Legacy single-shard S3 URI (ignored when `LOCAL_MENU_SHARDS` is set). |
| `LOCAL_MENU_DATA_DIR` | `<repoRoot>/data` | Local directory where synced shard `.db` and `.etag` files are stored. |
| `LOCAL_MENU_SQLITE_CACHE_TOTAL_MB` | `64` | Total SQLite page cache budget (clamped `16..256` MB) split across active shards. |
| `LOCAL_MENU_DB_SYNC_INTERVAL_MS` | `0` | Optional periodic S3 ETag hot-reload interval in ms (`0` = startup-only; minimum `60000` when enabled, e.g. `900000` for 15 min). |
| `LOCAL_MENU_MAX_VECTOR_SCAN_RESTAURANTS` | `3000` | Per-shard cap on nearest restaurants scanned during pure-Node `Int8Array` cosine search. |

### `LOCAL_MENU_SHARDS` Formats

**Compact CSV (recommended for `.env`):**
```bash
LOCAL_MENU_SHARDS=bay-area=s3://dishmap-menu-index-236553837104/bay-area-menus-compact.db,orange-county=s3://dishmap-menu-index-236553837104/orange-county-menus-compact.db?optional,la=s3://dishmap-menu-index-236553837104/la-menus-compact.db?optional,nyc=s3://dishmap-menu-index-236553837104/nyc-menus-compact.db?optional
```

Supported query parameters per CSV entry:
- `?optional` or `?optional=true` — Missing S3 objects (`404 NoSuchKey`) are logged cleanly and skipped without failing startup or marking the shard `'failed'`.
- `?label=Custom%20Name` — Custom human-readable shard label (malformed `%` sequences fall back safely without throwing `URIError`).

**JSON Array (alternative for complex paths/labels):**
```json
[
  { "id": "bay-area", "label": "Bay Area Menu Index", "s3Uri": "s3://dishmap-menu-index-236553837104/bay-area-menus-compact.db" },
  { "id": "orange-county", "label": "Orange County Menu Index", "s3Uri": "s3://dishmap-menu-index-236553837104/orange-county-menus-compact.db", "optional": true }
]
```

---

## 3. Health Endpoint (`/api/health`)

`/api/health` preserves backward-compatible top-level aggregate fields (`localIndex.enabled`, `restaurantCount`, `dishCount`, `embeddedDishCount`, `bounds`) while exposing per-shard status:

- **`localIndex.shards[]`**: `id`, `label`, `enabled`, `bounds`, `restaurantCount`, `dishCount`, `embeddedDishCount`, `syncStatus`, `etag`, `lastSyncedAt`, `error`.
- **`localIndexSync.status`**:
  - `'up_to_date'` — All configured non-optional shards match S3 ETag.
  - `'downloaded'` — At least one shard downloaded/reloaded cleanly and zero shards failed.
  - `'partial_failure'` — At least one shard failed (`403`/`5xx`/corrupt DB) while other shards succeeded (surfaced explicitly so monitoring never misses degraded regions).
  - `'failed'` — All configured shards failed to sync.
  - `'missing'` / `'disabled'` — No shards available or sync disabled.

---

## 4. Production EC2 Cutover Runbook (`t4g.small`, `i-097c6f8a89623e58b`)

> **Important:** Perform this cutover only after target regional `.db` artifacts are verified in `s3://dishmap-menu-index-236553837104/` and cutover is explicitly approved. Never overwrite `scc-menus-compact.db`.

1. **Verify disk headroom on EC2** (each compacted metro DB is ~`250–600 MB`, plus brief `.tmp` headroom during atomic swap):
   ```bash
   df -h /opt/dishmap/data
   ```
2. **Pull latest `main` and rebuild via `deploy/ec2-redeploy.sh`:**
   - First deploy the multi-shard server code while keeping existing `LOCAL_MENU_DB_S3_URI=s3://dishmap-menu-index-236553837104/scc-menus-compact.db` unchanged.
   - Verify `/api/health` reports `bay-area` enabled (`scc-menus-compact.db`), existing `restaurant_place_links` migrated cleanly to `bay-area:<id>`, and memory stays healthy (`free -m`).
3. **Enable multi-shard serving in `/opt/dishmap/.env`:**
   ```bash
   # Replace LOCAL_MENU_DB_S3_URI with LOCAL_MENU_SHARDS (keep scc-menus-compact.db until bay-area-menus-compact.db is verified):
   LOCAL_MENU_SHARDS=bay-area=s3://dishmap-menu-index-236553837104/scc-menus-compact.db,orange-county=s3://dishmap-menu-index-236553837104/orange-county-menus-compact.db?optional,la=s3://dishmap-menu-index-236553837104/la-menus-compact.db?optional,nyc=s3://dishmap-menu-index-236553837104/nyc-menus-compact.db?optional
   LOCAL_MENU_SQLITE_CACHE_TOTAL_MB=64
   LOCAL_MENU_DB_SYNC_INTERVAL_MS=900000
   ```
4. **Restart and verify:**
   ```bash
   sudo systemctl restart dishmap
   curl -s http://127.0.0.1:3001/api/health | jq '{localIndex: {enabled: .localIndex.enabled, restaurants: .localIndex.restaurantCount, shards: [.localIndex.shards[] | {id, enabled, restaurantCount, syncStatus}]}, sync: .localIndexSync.status}'
   ```
   - Smoke-test one query per active shard (`San Jose`, `Irvine`, `Los Angeles`, `Manhattan`) plus an unindexed gap query (e.g., `Fresno, CA` → must fall back to `live_pipeline`).
5. **Instant Rollback:**
   - Remove `LOCAL_MENU_SHARDS` from `/opt/dishmap/.env`, keep `LOCAL_MENU_DB_S3_URI=s3://dishmap-menu-index-236553837104/scc-menus-compact.db`, and run `sudo systemctl restart dishmap`. Existing `bay-area:<id>` links remain intact.
