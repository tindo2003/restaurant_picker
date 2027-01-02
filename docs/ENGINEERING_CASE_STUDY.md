# DishMap Bay Area — Engineering Case Study

> **Scope:** End-to-end architecture, empirical benchmarks, and measured Santa Clara County production results for DishMap's offline menu indexer (`indexer/`) and Grounded Hybrid search engine (`server/` + `client/`).  
> **Branch:** `feat/standalone-menu-indexer` · **Production App:** https://dishmap-50-112-93-136.sslip.io

---

## 1. Executive Summary & Measured Production Scorecard

Google Maps indexes restaurants by business name and broad cuisine category rather than structured menu items. Finding a specific regional dish (*súp cua*, *bún đậu mắm tôm*, *khao soi*, *臭豆腐*) or a descriptive craving (*"something noodle soup and spicy"*, *"crispy savory Vietnamese drinking snacks"*) forces diners to manually inspect dozens of low-resolution menu photos.

**DishMap** solves this with a two-part architecture:
1. **Standalone Offline Menu Indexer (`indexer/`):** Discovers restaurants from public county permits (Santa Clara County DEH `vuw7-jmjk`), resolves websites via Overture Maps + Bedrock web grounding, crawls menus across an escalating 3-tier waterfall (Static HTML/PDF → Playwright Chromium + XHR interception → Bedrock Nova 2 Lite Vision OCR), backfills high-ROI gaps via a 1–2 call `--maps-first --verified-only` SerpApi flow, extracts strictly factual structured dishes, and embeds all main dishes with **Cohere Multilingual v3 (`int8`, 1024-D)** into a single portable SQLite database.
2. **Option 4 Grounded Hybrid Runtime (`server/` + `client/`):** Serves sub-second geo-filtered **FTS5 + pure-Node `Int8Array` vector RRF** search directly from read-only SQLite on a single **AWS EC2 `t4g.small` (2 GB RAM)** with `$0/mo` external database cost, hydrates live hours/ratings from Google Places *only* for winning spots, surfaces instant results with grounded dish filter chips (**Choice C3 UX**), and falls back seamlessly to the 4-stage live verification pipeline outside indexed coverage.

### Santa Clara County Production Scorecard

| Stage / Metric | Measured Production Result | Notes |
| :--- | :--- | :--- |
| **Seed Pool (`vuw7-jmjk`)** | **5,738** SCC DEH restaurants | Filtered from ~9,730 raw county health-permit rows (non-restaurants, tech campuses, stadiums, top-25 national chains stripped; 75 m dedupe) |
| **Waves 1–2 (Tiers 1–3 only, 0 SerpApi)** | **2,208** extracted (**38.5%** of raw DEH / **~49%** of real open spots) · **123,806** dishes | **15.2 hrs** unattended on EC2 `t3.large` · **$48.96** Bedrock (**$0.0222/indexed spot**) |
| **Wave 3 (`--maps-first --verified-only`)** | **+71/74** extracted (**95.9%** extract rate) | **~200** free SerpApi calls · **~73%** Maps photo hit rate · 1-call skip on closed/grocery stores · lifted open golden coverage to **16/17 (94.1%)** |
| **Final SCC Index Totals** | **2,292** restaurants · **129,656** total dishes (**126,643** main) | **$51.30** Bedrock + **~$0.40** Cohere Multilingual v3 `int8` embeddings |
| **Automated Verification** | **27/27** `indexer/` tests · **18/18** `server/` tests | Clean `client/` production build (`tsc -b && vite build`) |

---

## 2. System Architecture (Option 4 — Grounded Hybrid)

```mermaid
flowchart TB
    subgraph Offline["Offline Indexing Pipeline (indexer/ on temporary EC2 t3.large)"]
        S1["1. Seed & Hygiene\nSCC DEH vuw7-jmjk (5,738 spots)"]
        S2["2. Resolve URLs\nOverture Maps S3 (DuckDB) -> Bedrock nova_grounding"]
        S3["3. Crawl Waterfall (Waves 1-2)\nT1 Static/PDF -> T2 Playwright/XHR -> T3 Nova 2 Lite OCR\n+ $0 regional sibling cloning"]
        S4["4. Wave 3 ROI Backfill\n--maps-first --verified-only (1-2 SerpApi calls/spot)\n1-call closed/grocery skip -> Maps Menu Photos OCR"]
        S5["5. Extract & Index\nNova 2 Lite factual JSON -> Dual FTS5 (Đ->D + CJK bigrams)"]
        S6["6. Embed Main Dishes\nCohere Multilingual v3 int8 (1024-D, 96/batch, SHA-256 hash-gated)"]
        S1 --> S2 --> S3 --> S4 --> S5 --> S6
    end

    DB[("scc-menus-compact.db\nRead-only SQLite\n2,292 spots · 129,656 dishes\nDual FTS5 + 126,643 int8 vectors")]
    S6 -->|"VACUUM INTO + S3 upload"| DB

    subgraph Online["Online Serving (server/ + client/ on AWS EC2 t4g.small, 2 GB RAM)"]
        Req["GET /api/search (SSE)\nq, lat, lng, radius, filters"]
        Cov{"Inside dynamic DB\ncoverage bounds?"}
        T0["Tier 0 Local Hybrid Index\nSQLite geo bbox + FTS5 + HyDE + pure-Node Int8Array cosine RRF"]
        Hyd["Places Live Hydrator\nReconcile once (restaurant_place_links)\nFetch live openNow / rating / hours (0 photo calls)"]
        Live["4-Stage Live Fallback\nPlaces Text Search -> Cache/HTML/PDF -> OCR -> nova_grounding"]
        UI["Choice C3 Client UX\nInstant dish-first clippings + grounded dish filter chips"]

        Req --> Cov
        Cov -->|"Yes"| T0
        T0 -->|">= 3 local hits"| Hyd --> UI
        T0 -->|"< 3 hits"| Live --> UI
        Cov -->|"No (SF, Oakland, etc.)"| Live
    end

    DB -.->|"Read-only DatabaseSync"| T0
```

### Core Architectural Constraints & Decisions
- **Zero External Database Cost:** Production runs on a single Ubuntu 24.04 ARM64 `t4g.small` (2 GB RAM) with Caddy automatic Let's Encrypt HTTPS. Both the live cache (`data/cache.db`) and the menu index (`scc-menus-compact.db`) use Node 22's built-in `node:sqlite` (`DatabaseSync`) — zero C++ native addon build failures on ARM64, zero Postgres/managed vector DB fees, and atomic single-file `VACUUM INTO` deployments via S3.
- **Pure-Node `Int8Array` Vector Scoring over `sqlite-vec`:** After a SQLite `(lat, lng)` bounding-box pre-filter narrows candidates to restaurants inside the search radius, scoring 1024-D `int8` BLOBs with precomputed L2 norms in pure Node takes **38.2 ms** for 10,000 dishes and **149.6 ms** for 35,000 dishes (dense 5-mile San Jose radius). That eliminates native extension maintenance while keeping RSS comfortably inside 2 GB RAM.
- **Strict Anti-Hallucination & Zero Places Photo Charges:** Offline extraction records only verbatim menu items with `source_url` provenance; live fallback `nova_grounding` enforces deterministic `findVariantInText` verification and `citationsContent`-only URL validation; Google Places FieldMasks strictly exclude photo fields to avoid per-photo billing.

---

## 3. Offline Indexing Pipeline: Key Engineering Decisions

### 3.1 Seed Pool Hygiene (`vuw7-jmjk` → 5,738 Spots)
Raw county health-department datasets contain thousands of non-dining permits (grocery aisles, school cafeterias, hospital kitchens, Stanford dorms/fraternities, stadium suites, corporate micro-kitchens, hotel pantries) plus multi-permit duplicates at the same address.
- `indexer/src/seed/filters.ts` strips non-restaurants, corporate micro-kitchens, out-of-county ZIPs, and the top ~25 national fast-food/coffee chains (preserving Bay Area/California/Asian regional chains), then merges multi-permit duplicates within **75 m** using `O(N)` ZIP buckets.
- Result: **~9,730 raw SCC DEH rows → 5,738 eligible Santa Clara County restaurants**.

### 3.2 Escalating 3-Tier Crawl Waterfall & `$0` Deduplication (Waves 1–2)
1. **Open-Data-First URL Resolution:** DuckDB S3 queries prune Overture Maps Places to the Santa Clara County bbox, caching locally and loading into an in-memory `0.01°` spatial grid + phone map for `O(1)` matching before spending a single Bedrock `nova_grounding` call.
2. **Tier 1 (Static) → Tier 2 (Playwright) → Tier 3 (Vision OCR):**
   - **Tier 1:** `fetch` + `cheerio` (including Schema.org JSON-LD) + `pdf-parse` with SSRF guards, `robots.txt` compliance, and per-domain rate limiting.
   - **Tier 2:** `playwright-core` Chromium guarded by an async semaphore (`PLAYWRIGHT_CONCURRENCY=3`) with periodic browser recycling (`PLAYWRIGHT_RECYCLE_EVERY=100`), XHR/JSON interception (capturing Toast/Menufy/Square/Clover payloads), and menu tab clicking.
   - **Tier 3:** `pdftoppm` PDF page splitting + AWS Bedrock Nova 2 Lite Vision OCR with disk transcript caching and automatic cleanup of rendered JPEGs/media binaries (`0` leftover binaries on disk).
3. **`$0` Cost-Control Gates:**
   - **Regional sibling cloning (`chain_clone`):** Sibling locations sharing a canonical brand and official registrable domain reuse snapshots or extracted dishes at `$0` (while distinct first-party ordering store slugs are still crawled individually).
   - **Pre-extraction menu-likeness gate & 4-chunk cap:** Rejects cookie/navigation stubs and bare POS vendor roots before invoking Bedrock; prioritizes menu-like chunks and caps per-restaurant extraction to 4 chunks.
   - **Brand-safe `combined_hash` reuse:** Reuses previously extracted dishes when normalized menu snapshots match identically within the same brand.
4. **Waves 1–2 Production Outcome (0 SerpApi):**
   - **2,208 restaurants extracted** (**38.5%** of raw DEH / **~49%** of real open restaurants)
   - **123,806 dishes** indexed in **15.2 hrs** unattended inside `tmux` on EC2 `t3.large`
   - **$48.96** total Bedrock spend (**$0.0222/indexed restaurant**)

### 3.3 Wave 3: Redesigning SerpApi Backfill (`--maps-first --verified-only`)
After Waves 1–2, remaining unindexed DEH rows fell into two very different buckets:
- **High-value real restaurants** blocked by WAF/robots (`blocked_waf`, `blocked_robots`), marketplace-only storefronts (`marketplace_only`), or Overture-verified spots without an official website.
- **Unverified DEH noise** (permanently closed businesses, misclassified grocery/convenience/liquor/hardware stores, ghost permits).

Running a naive `google`-first SerpApi flow wastes 2–3 calls per dead DEH record before discovering there is no menu. In commit `f13b171`, we redesigned Wave 3 around two flags (`indexer/src/fetch/serpapiFallback.ts` & `indexer/src/db/store.ts`):
- **`--verified-only` ROI priority ordering:** Filters out unverified DEH noise and orders targets strictly by expected yield: `is_golden` → `blocked_waf` → `blocked_robots` → `marketplace_only` → Overture-verified `no_website` → Overture-verified `empty_menu`.
- **`--maps-first` 1–2 call strategy:** Starts directly with `engine=google_maps` (Call 1). If `open_state` / `business_status` signals `CLOSED_PERMANENTLY` or Maps types match non-food stores (`grocery store`, `supermarket`, `convenience store`, `pharmacy`, etc., while preserving food allowlist types), the spot is marked and skipped in **1 call**. Otherwise, Call 2 fetches Google Maps Menu Photos (`engine=google_maps_photos`, `category_id=CgIYIQ`) and runs Bedrock Nova 2 Lite Vision OCR on up to 4 menu photos.

**Wave 3 Production Outcome (~200 free SerpApi calls):**
- **+71/74 restaurants extracted** (**95.9%** extract rate)
- **~73%** Google Maps menu photo hit rate
- Instant **1-call skip** on permanently closed spots and grocery/non-food stores
- Lifted open golden edge-case coverage to **16/17 (94.1%)**

### 3.4 Multilingual FTS5 & The Vietnamese `Đ`/`đ` Edge Case
SQLite's `unicode61 remove_diacritics 2` strips combining diacritics (`Ú` → `U`, `Ậ` → `A`), but Unicode treats Vietnamese `Đ`/`đ` (`U+0110`/`U+0111`) as distinct base letters rather than decomposed `D` + combining stroke. Without intervention, searching `"bun dau mam tom"` or `"pho dac biet"` silently misses `"Bún Đậu Mắm Tôm"` and `"Phở Đặc Biệt"`.
- **Fix:** `foldVietnameseD()` applied deterministically on both FTS5 write/delete (`indexer/src/db/store.ts`) and query execution (`server/src/services/localMenuIndex.ts`), paired with a separate CJK bigram FTS5 index so unaccented Vietnamese, English, and CJK (`臭豆腐`) queries all execute in `< 15 ms`.

---

## 4. Empirical Vector Search & Sparse-Menu Benchmark

Audit of the Wave 0 cross-county canary DB revealed a critical data characteristic: **51.2%** of extracted dishes across all restaurants—and **65.9%** of native-script ethnic dishes—have no menu description (`description IS NULL` or `< 15` chars).

We ran a controlled A/B benchmark on **1,086 main dishes** across 10 diverse golden restaurants (69.4% sparse menus) comparing extraction-time LLM `vibe_cues` against raw multilingual embeddings + query-time HyDE:

| Approach | Result on 10 Sparse/Abstract Vibe Queries | Engineering Verdict |
| :--- | :--- | :--- |
| **Extraction-time Nova 2 Lite `vibe_cues`** | Hallucinated ingredients on unaccented Vietnamese names (`Hot Vit Lon` balut → *"steamed chicken"*; `Bap Xao Tep Kho` stir-fried corn → *"fried rice with eggs"*) | **Rejected.** Keeps `extract` strictly factual and avoids ~$14/county in extra tokens and index pollution. |
| **Amazon Titan Text V2 (`512-D`)** | Good vectors, but **1 text/request only**; throttled at ~76 RPM on Bedrock (~41 hrs online at county scale) | **Deferred** (viable only via Bedrock Batch Inference at multi-million dish scale). |
| **Cohere Multilingual v3 (`int8`, 1024-D) + Query-Time HyDE + FTS5 RRF (`k=60`)** | Rescued **8/10** abstract/sparse vibe queries with zero re-extraction; **96 texts/request** with **0 throttles** | **Selected.** Embedded all **126,643** SCC main dishes for **~$0.40**, hash-gated by SHA-256 `text_hash`. |

### Measured Embedding & Retrieval Characteristics
- **Embedding input construction (`indexer/src/embed/dishEmbedder.ts`):** Concatenates `raw_name`, distinct `canonical_name` (crucial for bridging native dish names with English terms), `native_name`, `[category]`, `description`, `flavor_tags`, `dietary_tags`, and `@ restaurant_name`, hashed with SHA-256 (`text_hash`) so incremental re-runs skip unchanged rows at `$0`.
- **Latency budget on `t4g.small`:**
  - FTS5 lexical query: `~10 ms`
  - Geo-filtered pure-Node `Int8Array` cosine scan: `38.2 ms` (10k dishes) – `149.6 ms` (35k dishes)
  - Cohere `search_query` embedding: `~209 ms`
  - Query-time HyDE expansion: `~1.0 s` cold (`0 ms` on cached normalized queries, 7-day TTL)
  - **Total Tier 0 latency:** `~0.3 s` cached / `~1.3 s` cold HyDE (vs. 10–25 s for live web crawling & grounding).

---

## 5. Online Integration, Live Hydration & Choice C3 UX

### Tier 0 Local Index (`server/src/services/localMenuIndex.ts`)
- Opens `scc-menus-compact.db` in read-only mode (`readOnly: true`) and computes **dynamic coverage bounds** directly from indexed restaurant coordinates rather than relying on hardcoded bounding boxes.
- Preserves **Reciprocal Rank Fusion (`k = 60`)** relevance order across FTS5 (with relaxed `OR` fallback when strict `AND` returns `< 5` hits) and `Int8Array` cosine similarity.
- Groups top matching dishes by restaurant (deduping variants, retaining top matched dishes with exact prices and `source_url`) and falls back automatically to the 4-stage live pipeline if the query falls outside indexed bounds or yields `< 3` local restaurant matches.

### Lightweight Live Hydration (`server/src/services/placesHydrator.ts`)
- Reconciles winning indexed restaurants to Google Places **once** in a persistent `restaurant_place_links` table (also caching unmatched Places misses so dead/unlisted spots are not repeatedly re-queried).
- Fetches live `rating`, `userRatingCount`, `currentOpeningHours` / `openNow`, and `priceLevel` only for top winners—honoring `"open now"` / `"open late"` filters without running Places Text Search or `nova_grounding`.

### Choice C3 Client UX (`client/`)
- **Inside indexed coverage:** Renders matching restaurants immediately on submit with top 1–3 matched dishes and real extracted prices, paired with a horizontal bar of **grounded dish filter chips** (`All (18)` · `Bún Bò Huế (5)` · `Phở Gà (4)` · `Laksa (3)`) guaranteed to have local matches—eliminating mandatory intermediate modal clicks.
- **Outside indexed coverage (SF, Oakland, etc.):** Preserves the two-step vibe picker and 4-stage live SSE streaming pipeline with zero regression.

---

## 6. Final Unit Economics & Statewide Scaling Path

### Santa Clara County Cost Breakdown
- **Waves 1–2 (Tiers 1–3, 2,208 spots / 123,806 dishes):** `$48.96` Bedrock (`$0.0222/indexed spot`, 15.2 hrs)
- **Wave 3 (`--maps-first --verified-only`, +71/74 spots):** `~200` free-tier SerpApi calls + `$2.34` incremental Bedrock OCR/extraction (bringing total Bedrock spend to **`$51.30`** across **2,292** indexed restaurants and **129,656** total dishes / **126,643** main dishes)
- **Vector Embeddings (126,643 main dishes, Cohere Multilingual v3 `int8`):** **`~$0.40`**
- **All-in Santa Clara County LLM + Embedding Spend:** **`~$51.70`** (`~$0.0226` per indexed restaurant)

### Verification Status
- **`indexer/` unit & integration tests:** **27/27 passing** (filters, Vietnamese `Đ`→`D` FTS5 folding, CJK bigrams, `chain_clone`, `combined_hash` reuse, `--maps-first` closed/non-food skip logic, `--verified-only` ROI ordering, `text_hash` idempotency, `Int8Array` cosine math, RRF ordering).
- **`server/` unit & integration tests:** **18/18 passing** (offline mock-forced live pipeline, Tier 0 local hybrid search, RRF sort preservation, dynamic coverage bounds, Places hydrator reconciliation + unmatched miss caching, SSE streaming, 15-mile auto-widening).
- **`client/` production build:** Clean TypeScript check and Vite bundle (`tsc -b && vite build`).

### Next: Generic Expansion Across the 9-County Bay Area & California
Because county health-permit APIs vary widely (or do not exist), expansion beyond Santa Clara County standardizes on **Overture Maps Places** (`seed --source overture --bbox`) as the universal Stage 1 seed (`operating_status = 'open'`, `confidence >= 0.75`), paired with:
1. **Regional read-only SQLite shards** (`bay_area.db`, `la_oc.db`, `san_diego.db`) routed by `(lat, lng)` on a single `t4g.medium` before ever needing Postgres + `pgvector`.
2. **AWS Bedrock Batch Inference** for 50% token savings and zero RPM throttling at 500k–1.5M+ dish scale.
3. **Demand-driven auto-growth flywheel:** Logging live-fallback discoveries from user searches into an incremental crawl/embed queue, with `combined_hash` and `text_hash` skipping unchanged menus at `$0`.

---

## 7. Engineering Difficulties & Lessons Learned

### 7.1 Tier 0 Precision Gap & Retrieve → Rerank Resolution (Phase 1)
- **Symptom (`q = "súp cua"`, San Jose 5 mi):** Strict FTS5 `AND` missed spelling variants (`"Soup Măng Cua"`), while `OR` relaxation + bi-encoder RRF returned 18 `"confirmed_menu"` spots including wrong dishes (`Bún Riêu Cua` `0.580`, `Bún Bò Huế` `0.571`, phở `0.568`, plus `"cua"*` → `Cuatro Quesos` and `Sopes`).
- **Root Causes:** Bi-encoders capture topical neighborhood (all Vietnamese soups clustered at `0.56–0.59`), not dish equivalence; rank-only RRF has no relevance floor; dish-specific regexes (`NOODLE_CONFLICT_REGEX`) do not generalize across cuisines; and `ResultList`/`App` hid `similar_dish` whenever `verified.length >= 3`.
- **Resolution & Verified Results:** Replaced regex/cosine heuristics with a fail-closed **Stage B listwise classifier** (`server/src/services/bedrock.ts` + `localMenuIndex.ts`: Claude Haiku 4.5 → Nova 2 Lite fallback, signature-hash deduped, 7-day LRU + SQLite `stage_b_verdicts` cache) across all Tier 0 dish and vibe queries, stripping modifiers before FTS5 and bypassing Tier 0 for broad cuisines. Updated auto-widening + Keep-and-Backfill to count only `confirmed_menu` (deduping live backfill by Google Place ID), built C3 chips from `confirmed_menu` first, updated `shared/sortRestaurants.ts` to rank `confirmed_menu` ahead of `similar_dish` while preserving RRF order, and always surfaced `similar_dish` cards & map pins. Verified with **33/33** `server/` tests and `npm run eval:tier0 -- --fixture --strict` (**18/18** South Bay cases: **0%** confirmed FP traps `0/38`, **100%** expected-signal recall, **100%** warm Stage B cache hit rate across 208 verdicts, cold `8.56 ms` → warm `4.27 ms`).

### 7.2 Index Sparsity, Duplicate Dishes & Wrong-City Crawls (Phase 2)
- **Symptom (`scc-menus-compact.db`, `126,643` main dishes):** **50%** (`62,951`) lacked descriptions, **59%** (`74,251`) lacked `flavor_tags`, `0` had `vibe_cues`, `2,340` duplicate `(restaurant, raw_name)` rows polluted cards (e.g., duplicate `Bún Riêu Cua Đồng`), `Bánh Canh` mistranslated to `"Snail Claypot"`, and San Jose `Pho Tay Do`/`Pho Pasteur` resolved to Boston's `phopasteurboston.net`.
- **Root Causes:** `dedupeDishesAcrossSnapshots` keyed only on `canonical_name` (missing `raw_name` dupes); `buildDishEmbeddingText` appended `@ restaurantName` (leaking business names into dish vectors); `urlResolver.ts` accepted live out-of-state domains without checking URL/HTML geo signals; and raw extraction lacked an offline semantic normalization pass.
- **Resolution & Verified Results:** Added `raw_name` + `canonical_name` transitive dedupe (`indexer dedupe`), non-destructive 6→9-column `dishes_fts` migration (`canonical_concept`, `aliases_json`, `dish_format`, `vibe_cues`) with dynamic `PRAGMA table_info(dishes_fts)` weight detection in `localMenuIndex.ts`, two-tier `indexer enrich` (parallel Nova 2 Lite + Haiku 4.5 worker pools with opaque short batch IDs to prevent CJK key-echo drift and 22-value `DISH_FORMATS` enum validation), removed `@ restaurantName` from embeddings, added `indexer compact` stripping `menu_snapshots` before `VACUUM`, and integrated URL + HTML/JSON-LD/ZIP/area-code geo-validation (`geoValidator.ts`, `urlResolver.ts`, `indexer audit-geo --quarantine`, filtering SaaS platform HQ footers like Popmenu `GA 30339` and Menufy `913`). Verified with **45/45** `indexer/` tests (`31` `indexer.test.ts` + `14` `geoAudit.test.ts`) and clean `server/`, `client/`, and `indexer/` builds.
- **Production SCC Rollout (`scc-menus-compact.db` v2):** Quarantined `141` wrong-city spots (`2,820` corrupt dishes incl. `phopasteurboston.net`, `labodegakc.com`, `hongkongharvard.com`), removed `2,443` duplicate rows, enriched & re-embedded `121,493 / 121,493` main dishes (`99.99%` `vibe_cues`, `Bánh Canh` `"Snail Claypot"` repaired) for `~$30.96`, and compacted `323.2 MB → 251.6 MB` (-22.2%). Live 18-query Tier 0 eval achieved **0%** confirmed FP traps (`0/178`, vs `0/170` pre-Phase-2), higher recall (`tacos al pastor` `9→17`, `xiao long bao` `11→14`, `pho` `14→18`), `987.9 ms` warm avg latency, and **100%** warm Stage B cache hits.

### 7.3 Online Tier 0 RAG Pipeline Audit Fixes (FTS5, HyDE Cache, Stage B, Keep-and-Backfill)
- **Symptoms:** Punctuated queries (`"general tso's chicken"`, `"tom-yum"`, `"banh-mi"`, `"xi'an"`, `"crab&asparagus"`) missed FTS5 Pass 1A with `0` strict-AND hits; dense vs. sparse searches for the same dish (`"khao soi"` in San Jose vs. Morgan Hill) collided in `hyde_cache` for 7 days and lost `canonicalTitle` after process restart; partial Stage B JSON responses silently dropped omitted strict-AND matches; and Keep-and-Backfill after Tier 0 widening (`5 → 15 mi`) restarted live discovery at `5 mi` while reporting `effectiveRadiusMiles: 15`.
- **Root Causes:** `parseLatinTerms` stripped punctuation (`''`) instead of splitting on separators like SQLite `unicode61` (merging `"tso's"` → `"tsos"`, `"tom-yum"` → `"tomyum"`); `hyde_cache` keys omitted `needsHyde` (`hyde` vs. `raw`) and lacked a `canonical_title` column; Stage B's strict-AND rescue only triggered on total failure (`stageBFailed`) rather than per unjudged candidate; and `runDishSearchStream` initialized live `radiusSteps` from `requestedRadius` instead of `keptTier0Radius` (desyncing `status`, `done`, and client `loadMore` pools).
- **Lesson & Resolution:** Always mirror index-time tokenization at query time (`NFC` + possessive stripping + punctuation splitting in `localMenuIndex.ts`), include every branch-determining mode (`hyde` vs. `raw`, using alphanumeric discriminators that survive `normalizeText`) and persisted UI metadata (`canonical_title` via idempotent `ALTER TABLE`) in cache keys/schemas, apply fail-closed rescue per unjudged candidate with omission warnings, and anchor live backfill at `Math.max(requestedRadius, keptTier0Radius)`. Verified with **37/37** `server/` tests (including 4 new P1–P4 regression tests) and clean `server/` + `client/` builds.

### 7.4 Continuous Evaluation Rollout, GitHub OIDC Immutable Subjects & Production Index Activation
- **Symptoms:** End-to-end activation of the 3-workflow continuous evaluation system (PR #3 + PR #5 `ce85026`) surfaced three real production issues on first run: (1) `Weekly Live LLM & Real-DB Eval` (`live-eval.yml`, run `52899402489`) failed AWS OIDC role assumption with `Not authorized to perform sts:AssumeRoleWithWebIdentity`; (2) `6-Hourly Live Canary` (`canary.yml`, run `52899308940`) passed all 3 SSE probes via `live_pipeline` (`10–14 s`) but failed `/api/health` (`0 restaurants, 0 dishes`) and auto-opened outage Issue #6; and (3) `indexer publish --dry-run` (`3B` release gate) blocked `scc-menus-compact.db` on `1` unquarantined out-of-bounds restaurant while local Homebrew Node `v23.1.0` failed with `no such module: fts5`.
- **Root Causes:** GitHub enabled **immutable OIDC subject claims** (`use_immutable_subject: true`) on `tuenghile/restaurant_picker`, emitting `repo:tuenghile@115675350/restaurant_picker@1514488501:ref:refs/heads/main` rather than `repo:tuenghile/restaurant_picker:ref:refs/heads/main`; production EC2 `i-097c6f8a89623e58b` had not yet configured `LOCAL_MENU_DB_S3_URI` in `/opt/dishmap/.env` (`"localIndex":{"enabled":false}`, `"localIndexSync":{"status":"disabled"}`) and had no IAM Instance Profile (`IamInstanceProfile: null`, SSM offline); and Homebrew Node `v23.1.0` lacked FTS5 support unlike Node 22 LTS (`v22.16.0` locally / `v22.24.0` on EC2 & CI).
- **Resolution & Verified Results:**
  - **Zero-Static-Key AWS OIDC & Weekly Live Eval (`live-eval.yml`):** Updated `DishMapGitHubEvalRole` in AWS account `236553837104` and synced `deploy/iam/github-actions-eval-oidc-trust.json` (**PR #9**, `CI & Offline Eval Gate` green in `27 s`, squash-merged) to trust both immutable and standard `refs/heads/main` subjects, set `AWS_EVAL_ROLE_ARN`, and enabled `can_approve_pull_request_reviews: true`. Re-run **52899635818** completed end-to-end for **`$0.1215`** total Bedrock spend: **Stage B 30-pair Drift PASS** (`90%` agreement, `0` reject→exact flips, `$0.0090`), **Layer 1 Expander PASS** (`100%` valid JSON/query-type/hint-hit/modifier accuracy, `0` prompt leaks, judge avg `4.5/5`, `$0.0270`), **Tier 0 Real-DB + Pooled `qrels`** across 23 cases (`MRR@5 0.93`, `NDCG@5 0.84`, `qrels P@5 0.857`, `NDCG@10 0.785`, `0` Stage B omissions, `170` pairs judged / `146` new, `$0.0855`), uploaded `eval-history.jsonl` + `dashboard.html` to `s3://dishmap-menu-index-236553837104/eval/`, auto-opened & merged **PR #7** (146 cached `deepseek.v3.2` `qrels` grades), and auto-opened **Issue #8** for two real Tier 0 quality findings (`5` FP traps on `sup cua with quail egg`; `72.7% < 100%` warm Stage B cache hit rate).
  - **EC2 Production Activation, SSM & Canary Auto-Recovery:** Attached least-privilege `DishMapEc2InstanceProfile` (`AmazonSSMManagedInstanceCore`, `DishMapEc2TelemetryPutS3`, `DishMapEc2IndexAndBedrock`) to `i-097c6f8a89623e58b`, added `LOCAL_MENU_DB_S3_URI=s3://dishmap-menu-index-236553837104/scc-menus-compact.db` + `USE_AWS_IAM_ROLE=true` to `/opt/dishmap/.env`, ran `deploy/ec2-redeploy.sh`, and brought SSM `Online` (`v3.3.4793.0`). Production `/api/health` now responds in `255 ms` with the S3-synced SQLite index (`2,266` restaurants, `122,158` embedded main dishes; `3.27 s` cold download, `81 ms` ETag-verified restart). Re-running `6-Hourly Live Canary` (**run `52902657037`**) **PASSED** in `41 s` with all 3 probes served via `local_index` (`súp cua` 3 confirmed / 9 similar; `xiao long bao` 14 confirmed in `3.9 s`; `warm rainy day comforting broth` 18 confirmed in `4.8 s`), automatically closing **Issue #6**, while verifying synthetic canary probes honor `skipTelemetry` and do not pollute `search_telemetry` / `s3://dishmap-menu-index-236553837104/telemetry/`.
  - **Index Artifact Release Gate (`3B`) & Failure Miner (`4C`):** Verified `npm run eval:mine -- --s3-bucket dishmap-menu-index-236553837104 --days 7` cleanly against S3 (`0` telemetry rows so far) and ran `indexer publish --max-budget-usd 0.50 --dry-run` on Node `v22.16.0` (`$0.0624`): live counterfactual retrieval passed (`0` FP traps, `91.3%` recall, `MRR@5 0.89`, `NDCG@5 0.81`) and structural invariants caught the `1` out-of-bounds restaurant (`100%` embeddings, `99.99%` `vibe_cues`, `0.18%` dupes, `16/18` golden), properly blocking S3 promotion (`[publish] BLOCKED`).

### 7.5 First-Party SQLite Telemetry, Retention Rollups & S3 Snapshot Hardening (PR #4)
- **Symptoms:** Designing a zero-third-party telemetry stack (`data/telemetry.db`, `/api/admin/telemetry/ui`, and daily S3 `.db.gz` backups) on `t4g.small` (`2 GB` RAM) surfaced five subtle edge cases during code review: (1) re-running `pruneAndRollup()` after `client_events` aged past 30d overwrote `daily_rollups.outbound_clicks` to `0`, while naive rollup joins leaked out-of-window boundary days into `24h` views and collapsed 31–90d CTR/MRR by dividing 30d clicks by 90d searches; (2) main-thread `VACUUM INTO` and buffered S3 uploads risked blocking SSE streams and inflating RSS, while `CopyObject` for `telemetry-latest.db.gz` failed under write-only `s3:PutObject` IAM policies (`403 AccessDenied`); and (3) simultaneous `/api/search` requests sharing a client `searchId` could race past `hasSearchRun` before `recordSearchRun` fired.
- **Root Causes:** Unaligned `now - N days` cutoffs sliced UTC days mid-day across 30d event and 90d search retention tiers; `getOverview()` lacked a retention-aligned denominator for click-rank rates and mixed `c.created_at` vs. `s.day_utc` attribution; S3 backup assumed `s3:GetObject` for `CopyObject`; and collision checks inspected only persisted/buffered runs rather than active SSE streams.
- **Lesson & Resolution:** Partition analytics into 3 mutually exclusive UTC-midnight-aligned windows (`0–30d` live runs + live clicks, `31–90d` live runs + rollup click backfill with a `clickEligibleSearches` denominator for CTR/Click@1/3/MRR, `>90d` full `daily_rollups`), joining clicks to `search_runs` on `s.day_utc` with `mock_mode = 0` so cross-midnight clicks attribute accurately and mock clicks stay out of rollups. Offload `VACUUM INTO` to a `worker_threads` worker (`PRAGMA busy_timeout = 5000`, `AbortSignal`-cancellable) with streamed gzip `PutObject` and automatic `PutObject` fallback on `CopyObject` `AccessDenied`; guard active streams with `inFlightSearchIds` (released in `finally` after `recordSearchRun` + `INSERT OR IGNORE`); and honor `x-dishmap-canary` / `telemetry=0` alongside PR #3's continuous eval pipeline. Verified with **71/71** `server/` tests (`16` in `telemetry.test.ts`), clean `server/` + `client/` builds, and merged **PR #4** (CI `Tests, Build & Tier 0 Offline Ratchet ($0)` green).

### 7.6 Multi-Shard Menu Index Routing, Hot-Reload Hardening & Multi-Region Geocoding (PR #2)
- **Symptoms:** Scaling Tier 0 from single-county `scc-menus-compact.db` (`2,292` spots) to independent regional SQLite shards (Bay Area, OC, LA, NYC) exposed eight production risks across design and PR #2 review: (1) integer `restaurants.id` keys collided across shards in `restaurant_place_links`, and from-scratch rebuilds silently remapped stale Google Place links; (2) a single union bounding box caused Central CA false positives (`isWithinLocalIndexBounds`) and border queries inflated lone weak-shard FTS hits to RRF rank `#1` (`1/61`) while overlap-coefficient dedupe collapsed distinct strip-mall neighbors (`"Sushi Bar"` vs. `"Kura Revolving Sushi Bar"`); (3) counting `confirmed_menu` *before* hydration prevented Keep-and-Backfill when `CLOSED_PERMANENTLY` dropped surviving hits below `minMatches` (`3 → 1`); (4) atomic `rename()` of WAL-mode shards risked pairing stale `${targetPath}-wal`/`-shm` sidecars with a new inode, while failed `reloadShard()` calls were skipped on subsequent `'up_to_date'` ETag cycles and partial S3 sync failures were masked as `'up_to_date'` on `/api/health`; and (5) `geocodeLocation()` appended `, California` and a Bay-Area-only `viewbox` to Nominatim queries, breaking LA/OC/NYC lookups.
- **Root Causes:** Single-DB assumptions permeated cache keying (`INTEGER` PK), SQLite page-cache floors (`8192 KB`/shard exceeding `totalCacheMb`), pre-hydration gating in `searchEngine.ts`, independent per-shard FTS RRF loops, overlap-coefficient similarity (`inter / min`), WAL-mode S3 downloads, and Bay-Area-hardcoded Nominatim params.
- **Lesson & Resolution:** Keep regional SQLite shards read-only and horizontally isolated (`LOCAL_MENU_SHARDS`) while executing Bedrock HyDE, Cohere embedding, and Stage B listwise classification **once** across all intersecting shards. Transactionally migrate `restaurant_place_links` to `<shard>:<id>` keys (`BEGIN IMMEDIATE`), detect rebuild ID-generation drift via 50 `(id → external_id)` anchors in `reloadShard()` to invalidate only rebuilt shards via `deletePlaceLinksForShard()`, enforce `PRAGMA journal_mode = DELETE` + sidecar cleanup during `validateSqliteMenuDbSchema()`, surface `'partial_failure'` on `/api/health`, retry failed/disabled shard reloads on `'up_to_date'` cycles, merge cross-shard FTS by exact-tier + BM25 *before* RRF, switch border dedupe to Jaccard with a `min <= 2 → 0.75` guard, hydrate before `minMatches` gating (merging up to 3 same-tier `matchedDishes` on duplicate `placeId`), honor `LOCAL_MENU_DB_PATH=none` / `LOCAL_MENU_SHARDS=none`, and replace California-only geocoding with `MULTI_REGION_LOOKUP_PRESETS` + active-shard-aware Nominatim ranking. Verified with **99/99** `server/` tests (`multiShard.test.ts` + `localMenuDbSync.test.ts`), clean builds, and **PR #2** (`5009842`) passing `CI & Offline Eval Gate` in `43 s` (`MRR@5 1.0`, `NDCG@5 1.0`, `0` FP traps).

### 7.7 EC2 `cloud-init` Stale Bootstrap Script (`part-001`) Wiping `.env` on Rollout
- **Symptom (`i-097c6f8a89623e58b`, rollout to `089a61f`):** Despite a non-destructive `redeploy.sh` that never modified `/opt/dishmap/.env`, the first stop/start reboot silently wiped `TELEMETRY_ADMIN_TOKEN`, `TELEMETRY_S3_BACKUP_URI`, `LOCAL_MENU_DB_S3_URI`, `USE_AWS_IAM_ROLE`, and `data/scc-menus-compact.db` (`254 MB`), dropping `/api/health` to `localIndex.enabled: false`, `telemetry.adminUiEnabled: false`, and `telemetry.s3BackupEnabled: false`.
- **Root Cause:** When `ec2:ModifyInstanceAttribute` updates EC2 `userData` with `cloud_final_modules: [[scripts-user, always]]`, `cloud-init` writes the new script (`redeploy.sh`) into `/var/lib/cloud/instances/<id>/scripts/` **without deleting previously extracted scripts**. The original Dec 28 launch script (`part-001`, `[dishmap-init]`, `2,123` bytes) sorted alphabetically ahead of `redeploy.sh`, executing `rm -rf /opt/dishmap`, re-cloning the repo, and overwriting `/opt/dishmap/.env` on every reboot.
- **Lesson & Resolution:** Never enable `scripts-user: always` alongside an unremoved destructive bootstrap script, and never leave secrets in EC2 `userData` metadata. Permanently removed `part-001` via a YAML-validated `cloud-init` `bootcmd` (which runs during `init` before `modules:final`), restored `TELEMETRY_ADMIN_TOKEN` (`chmod 600` in `/opt/dishmap/.env`) and Tier 0 / S3 telemetry env vars, scrubbed `/var/lib/cloud/instances/*/scripts/*` and `user-data*`, and replaced EC2 `userData` with a `110`-byte secret-free `#cloud-config`. Verified persistence across a clean reboot: `/api/health` returned `localIndex.enabled: true` (`up_to_date` in `112 ms`, `2,266` restaurants / `122,158` dishes), `telemetry.adminUiEnabled: true`, `telemetry.s3BackupEnabled: true`, `401` unauthenticated, and `200` authenticated on `/api/admin/telemetry/overview`.

### 7.8 Universal Overture Seed, Multi-Worker Throttling & Append-Preserving Bay Area Merge (Phase 2a — San Francisco)
- **Overture `2026-12-16.0` Schema & `operating_status IS NULL` Ghost Cliff:**
  - The 2026 release replaced legacy `categories.primary` with `basic_category` + `taxonomy.{primary, hierarchy}` under root `'food_and_drink'` (not `'eat_and_drink'`).
  - Across SF's ~13k raw `food_and_drink` POIs, `operating_status = 'open'` (`confidence >= 0.75`) yields ~7.4k high-confidence spots (avg confidence `0.955`, **81%+** usable official/ordering websites), whereas `operating_status IS NULL` (4,150 rows, avg confidence `0.788`, mostly `0.77` single-source imports) is heavily polluted with closed/stale pins (`Pancho Villa Taqueria - Pier 1`, missing addresses). Strict `operating_status = 'open'` eliminates ghost POIs before spending a single Bedrock token.
- **Hidden SCC Assumptions & Overture Legal-Entity Duplicates:**
  - Two SCC DEH hygiene regexes (`/\bmarina\b/i` and global `/^st[\s-]/i` for Stanford dorms) falsely dropped SF landmarks (`Marina Submarine`, `St Francis Fountain`); scoping `^st[\s-]` to `STANFORD` and narrowing `marina` to harbor/yacht facilities fixed both.
  - Overture also surfaces corporate LLC/Inc filings alongside DBA storefronts (`Sierrec Llc` vs. `Monte Sacro` at the same address/URL) plus legacy directory links (`menupages.com`, `citysearch.com`, `placestars.com`, `local.yahoo.com`, `opentable.com`). Adding those hosts to `REJECTED_JUNK_DOMAINS`, sorting DBA names ahead of LLC/Inc suffixes, and collapsing same-official-URL duplicates within 75 m cleaned both classes before crawling.
- **Multi-Worker Bedrock Throttling, Append-Preserving Merge (`merge-db`), & Regional Release Gate (`gate --region`):**
  - Running 4+ regional EC2 crawlers concurrently (`sf`, `la-county`, `orange-county`, `nyc`) against shared `us-west-2` Bedrock `nova-2-lite` Flex quotas drove SF extraction throttle rates up to ~40% at `--extract-concurrency 4`; lowering to `--extract-concurrency 1` plus targeted throttle-only retry recovery cut errors to ~2%.
  - To merge v2-enriched SF onto v2 `scc-menus-compact.db` (`bay-area-menus-compact.db`) without triggering `LocalMenuIndex`'s 50-anchor `(id → external_id)` cache invalidation, added `indexer merge-db` (`indexer/src/db/merge.ts`), which preserves every base `restaurants.id`/`dishes.id`/`dish_embeddings.dish_id` verbatim, appends SF at strictly higher IDs (deduplicating border overlaps by `external_id`/`overture_id`), rebuilds both 9-column `dishes_fts` and `dishes_fts_cjk`, enforces `PRAGMA journal_mode = DELETE`, and verifies `quick_check`, `foreign_key_check`, and all 50 base anchors.
  - Widened `indexer gate` (`indexGate.ts`) from hardcoded `SCC_BOUNDS` (`36.85..37.55`) to region presets (`--region scc | sf | bay_area`) with matching regional golden benchmark sets so SF and merged Bay Area artifacts pass structural + counterfactual release gating cleanly.
- **Wine-List `"France, NV"` False Positive, `tmux` Daemon `argv` Trap, & Verified Production Rollout:**
  - Running a read-only `audit-geo` dry-run preview on SF before `--quarantine` caught Michelin-starred `San Ho Won` (`sanhowon.com`) being falsely rejected on `city_state_out_of_state:france,NV` — its wine list abbreviated Non-Vintage Champagne as `"Champagne, France, NV"`. Adding `'NV'` to `noisyState` in `geoValidator.ts` eliminated wine-list false positives while preserving genuine `Las Vegas, NV` / `702` / `NV 89xxx` rejections (`136` true out-of-state SF rows quarantined, `3,957` corrupt dishes purged).
  - Unattended EC2 handoff scripts waiting for a `tmux` session must check `tmux has-session -t <name>` alone and avoid `pgrep -f "<script>"`: the `tmux` server daemon retains its first session's launch command in `argv` even after that session exits, causing `pgrep -f` to match forever.
  - **Final Verified Results (`$66.25` total SF Bedrock spend):** Standalone `sf-menus-compact.db` (`214.8 MiB`, `2,207` extracted / `102,711` embedded main dishes, `99.44%` `vibe_cues`, `0.01%` dupes, `0` wrong-city/OOB, `12/18` golden, `gate --region sf`: PASS) and append-merged `bay-area-menus-compact.db` (`467.6 MiB`, `4,471` active restaurants / `224,869` embedded main dishes, `50/50` SCC anchors preserved, `Delta vs SCC: newTraps=0, recall=0%, MRR@5=0`). Deployed to prod `i-097c6f8a89623e58b` (`t4g.small`, `LOCAL_MENU_SHARDS` with `?optional` OC/LA/NYC 15-min hot-reload): warm SF Tier 0 served `15` confirmed matches in `1.73 s` (`$0` Bedrock/Places), `3/3` SCC canaries passed (`1.04–1.72 s`), `San Mateo` (`5 mi`) fell back cleanly to `live_pipeline`, and `1.2 GiB` RAM remained available.

### 7.9 Tier 0 Latency (#33 Phase 1 + L4) & Google Places Cost Reduction (#32) — PR #62
- **Symptoms:** Cold Tier 0 searches hydrated all `18` spots upfront via Enterprise `places:searchText` (`$0.035`/call = `$0.63`/cold search), re-scanned inner rings on `5 → 10 → 15 mi` widening, ran HyDE + Cohere embeddings even when `>= 12` exact FTS restaurants matched, blocked SSE until all 18 Places calls settled, and re-verified already-indexed restaurants during live fallback.
- **Root Causes:** `reconcileRestaurantToPlace` fetched full Enterprise fields during text search instead of using `$0` `places.id` + `$0.020` Place Details; `circleToBoundingBox` clamped radii to `>= 0.5 mi`; `LocalMenuIndex` carried no cross-ring scan state (`needsHyde` could even flip mid-widening and mix incompatible cosine spaces); and `searchEngine.ts` hydrated all 18 rows synchronously while pre-adding all 18 live candidates to `liveSeenPlaceIds` before verification.
- **Lesson & Resolution:** Shipped unified Issues `#33` + `#32` in **PR #62** (`1c8b73f`; see `docs/TIER0_LATENCY_AND_PLACES_COST.md`): C1 two-step lookup (`$0` `places.id` within `0.35 mi` + `$0.020` Details with `nationalPhoneNumber` & `transientError` distinction) + `WeakMap` per-`DishCacheStore` coalescing, Two-Pass Top-K (`K = 6`, `"open late"` bypass, Pass 1 `$0` SQLite + expired `ChIJ` linking), L5 rank-ordered warm-first streaming, `POST /api/places/hydrate` (session allowlist, cumulative cap, cache-only fallback on unknown `searchId`), C3 scroll-armed/click/chip/filter lazy hydration, L1 FTS short-circuit (`>= 12`, vector fallback on Stage B under-fill), L4 vector-locked annulus widening, L7a pre-slice radius bucketing, L7b collapsed `[15]` live wave, L7c reverse-link + geo-Jaccard skip, and L7d `batch=3`/`concurrency=4`/`earlyStop=3`. Verified with **144/144** unit tests, **96/96** isolated 4-tier E2E tests, clean builds, and `eval:tier0:ci` (**100%** recall, **MRR@5 = 1**, **0%** FP traps).

### 7.10 PR #62 Code Review Hardening: Express 4 Rejections, React 19 Sync, L7d Pagination & Telemetry Races
- **Symptoms:** Independent pre-merge review of PR #62 uncovered four production-grade concurrency/boundary bugs: (1) crafted `POST /api/places/hydrate` keys (`"-a:1"`, `>32`-char shard prefix) passed route validation (`HYDRATE_KEY_REGEX`), bypassed `try/catch` in the `!session` branch, threw inside `formatPlaceLinkKey()`, and crashed Express 4 via unhandled rejection; (2) React 19 async `setState` batching left closure-captured `placeIdRemap`/`removedPlaceIds` empty, breaking `selectedPlaceId` and Leaflet popup sync after lazy hydration; (3) L7d `earlyStop` could drop slow candidate `0` (`nextOffset = 0`) or loop Load More on cached hits; and (4) fast `POST /api/places/hydrate` deltas could flush before `search_runs` inserted (0-row `UPDATE`), while aborting a coalesced leader dropped its detached `$0.020` Place Details telemetry.
- **Root Causes:** Regex divergence between route validation and `SHARD_KEY_PREFIX_REGEX` (`cache.ts`); relying on synchronous execution of functional `setState` updaters under React 19; clearing `pendingItems` unconditionally on `earlyStop` while running `earlyStop` on `offset > 0`; and flushing async deltas/detached fetches without cross-batch retention or isolated telemetry contexts.
- **Lesson & Resolution:** Enforce identical canonical key regexes at both HTTP and index layers and wrap the entire Express 4 async route in `try/catch`; drive React 19 side-effects purely from state (`lastHydrationSync`) + `useEffect`; guarantee candidate `0` completes under `earlyStop` and disable `earlyStop` + L7c skips on Load More (`offset > 0`); retain 0-row `search_run_hydrate_delta` updates in a bounded TTL `pendingHydrateDeltas` map inside `SqliteTelemetrySink`; run coalesced leading fetches in a child telemetry context that flushes directly on leader abort; and run Pass 1 SQLite cache checks across all requested keys before enforcing `maxNetworkCalls`. Locked in with 6 regression tests (`T2-REV-01`..`T2-REV-06`) in `e2e/tier2.e2e.test.ts`.

### 7.11 On-device voice search: language codes, model pinning, and one loaded pack
- **Symptom:** tinyasr pack filenames do not match the language codes required by `tinyasr_session_new` / `tinyasr_file_new`. Chinese is `zh-Hans` (not `zh`), Spanish is `es` even though the pack file is `en-es-it-pt.tzf`, and Thai is `th` from `th-lo.tzf`. Fetching models from Hugging Face `resolve/main` can also drift past the vendored wasm (`tinyasr_version()` 10).
- **Root Cause:** `models.json` maps each `.tzf` pack to one or more ASR codes, and each loaded pack uses about 120 MiB in the wasm heap. Keeping several packs resident, or letting `main` move under a committed wasm binary, is enough to break recognition or crash a mobile tab.
- **Lesson & Resolution:** Pin model URLs to Hugging Face revision `688bb321efd4609a4ff1378647faba0a6ce4e48e`, version the Cache API as `dishmap-tinyasr-v2`, pass the exact ASR code, and call `tinyasr_free()` so only one pack stays loaded in the worker. Keep downloaded packs in Cache API storage so a later language switch reloads from cache instead of the network.

### 7.12 Voice search post-stop latency from replay plus a second file pass
- **Symptom:** On a 2.92 s English clip, time from stop to search was **2394 ms** with relaxed SIMD and **3145 ms** with baseline wasm, even though the live session already held the final transcript.
- **Root Cause:** Stop replayed every recorded chunk through a new session, then ran a second `tinyasr_file_*` pass. The live session had already decoded that audio while the user was speaking.
- **Lesson & Resolution:** Finish the live session and submit its transcript directly. Keep one file pass only when that transcript is empty, or when Auto switches language packs after recording. Measured stop latency fell to **570 ms** and **798 ms**, and the clip transcript stayed `She had Jaduxu and Greasy washwater all year`. A 700 ms silence debounce was rejected: an 800 ms mid-sentence pause produced end-of-turn `p=0.602`, and speech resumed about 800 ms later.

### 7.13 Implausible dish prices and `$` tiers that contradict shown menu prices (#67)
- **Symptom (live `bun rieu` / `sup cua`, San Jose, Jan 2027):** House of Pho listed `Bun Rieu Soup` at **$2** beside `Bún Riêu Noodle Soup` at **$19.99**; the published menu item is H3 at **$19.99**. Cha Ca Long Phung showed crab soup at **Small $50 / Medium $60 / Large $70** while the card tier stayed **$**.
- **Root Cause:** Request-time `formatDishPrice` accepted any USD amount in `$0–$500`, so an indexed `$2` add-on/parse leaked onto a soup card. Restaurant `$` tiers preferred cached Google Places `priceLevel` (`hydrated?.priceLevel ?? infer…` and client `patch.priceLevel ?? existing.priceLevel`), which can be `$` for a cheap-per-piece shop even when the dishes on the card are party-tray prices. Indexer `parsePriceCentsList` also took `min()` across `+$` modifier amounts.
- **Lesson & Resolution:** Sanitize at request time in `shared/cardFormat.ts` (production SQLite already stores the bad `$2`), drop main-dish prices below **$6** while keeping genuine `$1.60` egg rolls and `$50–$70` party soups, ignore `+$` deltas at extract time, and raise — never lower — the displayed tier to match the prices actually shown on the card.

### 7.14 Search submit ignored while loading, heading followed the draft query (#66)
- **Symptom:** On a slow uncached search for `súp cua`, typing `khao soi` and pressing Enter during `Understanding "súp cua"…` left the URL and in-flight request on `súp cua`, while the hero heading and mobile pill switched to `khao soi near San Jose`. Local repro with `/api/expand` delayed 2500 ms: heading after typing was `khao soi near San Jose`, Enter started no second `/api/search`, and the finished cards were still súp cua.
- **Root Cause:** `SearchBar.handleFormSubmit` returned early when `loading` was true, and the submit button was `disabled={loading || geocoding}`. The heading used the live draft `query` whenever `expansion` was still null (`hasSearched` is false during expand; `startStream` also clears `expansion`). SSE/`/api/expand` handlers also lacked a generation token, so a superseded response could still write state.
- **Lesson & Resolution:** A new submit now supersedes the in-flight expand/SSE search. Heading, subtitle, and mobile summary read the committed `activeQuery` until the next submit. Each search bumps `searchGenerationRef`; expand, EventSource message/error, and `setState` updaters ignore stale generations. Shareable URL updates still happen only in `executeSearch`.

### 7.15 Query modifiers dropped after expansion, and vegetarian tofu delis ranked as meat matches
- **Symptom:** Live `"súp cua with quail egg"` extracted modifier `quail egg` but the heading collapsed to `Súp Cua`, `modifierMatch` stayed false, and top hits were ordinary crab-asparagus soups. `"bún bò huế"` ranked unlabeled `Dong Phuong Tofu` / `Beef Noodle Soup Hue Style` first.
- **Root Cause:** Heading used `canonicalName` after `extractModifiersFromQuery` stripped trailing `with …`. Ranking sorted by dietary alignment then RRF, ignoring content modifiers. `Dong Phuong Tofu` was excluded from restaurant-level vegetarian detection, so a translated “Beef” title looked like a meat match.
- **Lesson & Resolution:** Keep modifiers in the heading, boost multilingual modifier hits (`quail egg` ↔ `trứng cút`) after dietary alignment, and treat Vietnamese tofu delis as vegetarian while excluding Korean `Tofu House` / soondubu names. Builds on PR #65 rather than replacing it.

### 7.15 Place-name geocoding collapsed to US businesses, and closed cards repeated hours
- **Symptom:** Live `/api/geocode?q=Hanoi` returned `Hanoi House, 119, Saint Marks Place` in New York. `"New York"` returned live results with no out-of-area notice. Vietspot showed `Closed today · Closed`.
- **Root Cause:** Nominatim was US-only and preferred hits inside active shard bounds, so a restaurant beat the Vietnamese city. Coverage notices were mock-mode only. `resolveRestaurantOpenState` already maps `"Closed"` to `Closed today` with `hoursText: null`, but the card fell back to `restaurant.todayHours`.
- **Lesson & Resolution:** Prefer Nominatim `place`/`boundary` matches, refuse bare place queries that only hit POIs, search worldwide, version the geocode cache, show a live out-of-area notice, and render only the resolved hours text.
