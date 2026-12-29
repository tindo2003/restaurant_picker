# Santa Clara County Menu Indexer & Grounded Hybrid Search — Implementation Plan

> **Branch:** `feat/standalone-menu-indexer`  
> **Scope:** Keep all crawling/extraction/embedding work decoupled inside `indexer/` until Track 3 merges into `main`'s `server/` and `client/`.  
> **Status:** Wave 0 canary, Tier 4A/4B SerpApi validation, EC2 `t3.large` dry run, Vector + `vibe_cues` A/B benchmark, and **Tracks 2 & 3 (`a68191c`)** are **complete**. **Track 1 (Waves 1–2)** is running unattended in `tmux` on EC2 (`i-0670455883736a011`, 5,738 SCC restaurants seeded, ~98k+ dishes indexed so far). Ready for **Section 5 (Launch, S3 Delivery, & Generic Overture Expansion across Bay Area / California)**.

---

## 1. Verified Baselines & Current State

### Codebase (`indexer/`)
- **Full county seed (`seed --all`):** 5,725 clean independent & regional Santa Clara County restaurants (9,730 raw SCC DEH rows → 3,710 non-restaurants & top-25 national chains stripped, 300 multi-permit dupes merged in ~5 s).
- **Wave 0 Cross-County Canary (`indexer/data/wave0-canary.db`, gitignored):**
  - 499 restaurants (481 proportional across 16 SCC cities + 18 golden spots) processed end-to-end in **58.5 min** for **$3.53** Bedrock spend ($0.0175/indexed restaurant).
  - **202/499 (40.5%)** extracted in Tiers 1–3 → **10,935 dishes** (10,711 main dishes), 0 leftover media binaries.
  - **Tier 4A + 4B SerpApi golden test** (14 calls, $0.0179 OCR): recovered **5/6 (83.3%)** missed golden spots (including *Bun Bo Hue An Nam* → 29 dishes and *Back A Yard Caribbean Grill* → 82 dishes via Google Maps Menu Photos OCR); golden yield reached **16/18 (88.9%)**.
- **Vietnamese FTS5 `Đ`/`đ` Folding Fix (`src/utils/text.ts`, `src/db/store.ts`):**
  - SQLite's `unicode61 remove_diacritics 2` strips combining accents (`Ú`→`U`, `Ậ`→`A`) but does **not** fold `Đ`/`đ` (`U+0110`/`U+0111`) to `D`/`d`.
  - Fixed with `foldVietnameseD()` on both FTS5 write/delete and `searchDishes()` queries so unaccented searches (`"bun dau mam tom"`, `"pho dac biet"`, `"ca phe sua da"`) match deterministically.

### Temporary EC2 Worker (Currently **RUNNING** Waves 1–2)
- **Instance:** `i-0670455883736a011` (`t3.large`, 2 vCPU, 7.6 GiB RAM + 4 GiB swap, 30 GB gp3, Ubuntu 24.04 x86_64, `us-west-2`, tag `Name=dishmap-scc-indexer-worker`).
- **Security Group:** `sg-085512878e3a1b6e5` (`dishmap-scc-indexer-sg`, SSH TCP 22 restricted; production `t4g.small` `i-097c6f8a89623e58b` and `dishmap-sg` are completely untouched).
- **Key Pair:** `antigravity-ec2-indexer` (temporary key; private key is **not** committed to git and lives only on the conversation VM that launched Track 1).
- **Verified EC2 Dry Run:** 5 golden spots (`ec2-dry-run.db`) passed **5/5 (100%)** in 2m31s ($0.1890, 545 dishes incl. 7-page PDF OCR, 118,615 Overture places cached on EBS under `/home/ubuntu/menu-indexer/indexer/data/cache/`, 7.0 GiB free RAM).
- **Current State:** `running` detached `tmux` session `scc-indexer` executing Waves 1–2 (`5,738` restaurants seeded into `/home/ubuntu/menu-indexer/indexer/data/scc-menus.db`, logging to `data/scc-run.log`, `$150` hard Bedrock cap). Remember to **terminate** `i-0670455883736a011` + delete `sg-085512878e3a1b6e5` once Section 5 Step 1 completes.

---

## 2. Empirical Vector + `vibe_cues` Benchmark Findings (Wave 0 DB)

Before launching the 10–12 hr EC2 run, we measured the sparse-menu gap and ran an A/B search-quality benchmark on **1,086 main dishes** across 10 diverse golden restaurants (69.4% sparse menus; overall Wave 0 DB is **51.2%** sparse, and **65.9%** sparse among native-script ethnic dishes):

### Key Findings
1. **Do NOT add Nova 2 Lite `vibe_cues` into `dishExtractor.ts`:**
   - Nova 2 Lite hallucinated ingredients on unaccented/sparse Vietnamese names (`Hot Vit Lon` balut egg → *"steamed chicken"*; `Bap Xao Tep Kho` stir-fried corn → *"fried rice with eggs"*; 3 Vietnamese drinks ranked #1–#3 for *"crispy savory Vietnamese drinking snacks"*).
   - Keeping `extract` purely factual avoids ~$14/county of wasted tokens and keeps the extracted DB clean. If `vibe_cues` is ever added later, run it as a **decoupled post-extraction backfill** using a stronger multilingual model (e.g., Claude Haiku 4.5) *only* on sparse rows (`description IS NULL OR LENGTH(description) < 15`).
2. **Cohere Multilingual v3 Raw + Query-Time HyDE (Choice A2) won cleanly without re-extraction:**
   - Rescued **8/10** abstract/sparse vibe queries (*"comforting rainy day broth"* → #1 Pho Ga, #2 Aromatic Chicken Broth; *"funky pungent fermented seafood"* → #2 Bún Mắm Nêm; *"crispy savory Vietnamese drinking snacks"* → #1 Banh Cong; *"soft steamed rice rolls for breakfast"* → #2–#3 Banh Cuon; *"cold sweet chewy Taiwanese dessert"* → #2 Meet Fresh Black Sugar Boba Shaved Ice).
   - Combined with the FTS5 `Đ`→`D` fix via Reciprocal Rank Fusion (RRF), both abstract vibes and exact unaccented ethnic dish searches (`"bun dau mam tom"`) work reliably.
3. **AWS Bedrock Embedding Quotas (`us-west-2`):**
   - **Cohere Multilingual v3 (`cohere.embed-multilingual-v3`, `embedding_types: ["int8"]`, 1024-D):** supports **96 texts/request**. With 3 s pacing between batches, 24 calls (2,172 dishes) completed in **91 s with 0 throttles** (~1,400 dishes/min → **~3 hrs** & **~$1.38** for 250k SCC dishes).
   - **Amazon Titan Text V2 (`amazon.titan-embed-text-v2:0`, 512-D):** **1 text/request only**; throttled at **~76 RPM** on the current account (~41 hrs online for 250k dishes without a quota increase or Bedrock Batch Inference).
   - **Decision:** Default to **Cohere Multilingual v3 (`int8`, 1024-D)** for online batch indexing (and optionally re-evaluate Titan V2 via Bedrock Batch Inference if scaling to 1.5M+ full Bay Area dishes).
4. **Pure-Node `Int8Array` Scanning on `t4g.small` (2 GB RAM) — No Native `sqlite-vec` Needed:**
   - **10,000 dishes:** `21.6 ms` (512-D) / `38.2 ms` (1024-D).
   - **35,000 dishes (dense 5-mile San Jose radius):** `87.5 ms` (512-D) / `149.6 ms` (1024-D).
   - **Single query embed API call:** ~209 ms (Cohere) / ~230 ms (Titan).
   - **Query-time HyDE (Nova 2 Lite):** ~1,010 ms (cacheable by normalized query string → 0 ms on repeat vibes).
   - **SQLite BLOB size (250k SCC dishes):** ~265 MB (Cohere 1024-D `int8`) / ~135 MB (Titan 512-D `int8`).

---

## 3. Target Architecture (Selected Combination)

- **Overall Architecture — Option 4 (Grounded Hybrid):** Local SQLite geo-filtered **Vector + FTS5** index as **Tier 0** for indexed counties (~250–350 ms cached / ~1.3 s cold HyDE), hydrating live hours/ratings from Google Places *only* for winning restaurants, and falling back to `main`'s 4-stage live pipeline outside indexed counties or when local matches `< 3`.
- **Semantic Gap — Choice A2 first (Query-time HyDE + Raw Embeddings including `canonical_name`), optional A3 later (decoupled Haiku 4.5 sparse-only `vibe_cues` backfill).**
- **Vector Storage — Choice B1:** Quantized `int8` BLOBs + precomputed L2 norms inside `scc-menus.db` scored in pure Node (`Int8Array` dot product) after a SQLite lat/lng bounding-box pre-filter. Zero extra services, $0/mo extra infra, single-file `VACUUM INTO` backups, zero ARM64 native-module headaches on `t4g.small`.
- **UX — Choice C3:** Instant vibe results + top-bar grounded dish filter chips (e.g., `All (18)` · `Bún Bò Huế (5)` · `Phở Gà (4)` · `Laksa (3)`) so every chip is guaranteed to have local matches with zero extra click before seeing results.

---

## 4. Phased Implementation Plan

### Track 1: Full Santa Clara County Data Collection (on EC2 `t3.large`)
*Goal: Index all ~5,725 Santa Clara County independent & regional restaurants to 80%+ coverage (~200k–260k dishes).*

1. **Start EC2 worker & update code:**
   - Call `aws ec2 start-instances --instance-ids i-0670455883736a011 --region us-west-2` and fetch the new public IP via `describe-instances`.
   - Ensure SSH ingress on `sg-085512878e3a1b6e5` allows the current host IP if needed.
   - SSH to `ubuntu@<NEW_IP>`, pull latest `feat/standalone-menu-indexer` (includes the FTS5 `Đ`→`D` fix), rebuild (`npm run build && npm test`).
2. **Launch Waves 1–2 unattended in detached `tmux` (~10–12 hrs, ~$45–$65 Bedrock):**
   ```bash
   tmux new-session -d -s scc-indexer 'cd /home/ubuntu/menu-indexer/indexer && \
     node dist/cli.js --db data/scc-menus.db run-all --batch-size 500 --max-budget 150 2>&1 | tee -a data/scc-run.log'
   ```
   - `run-all --batch-size 500` runs `seed --all` → `resolve` → `crawl` → `extract` in 500-restaurant resumable batches with rotating WAL-safe backups (`data/backups/scc-batch-*.db`, last 3 kept) and automatic media cleanup.
3. **Run Wave 3 (Transient Retry + Paid Tier 4A/4B SerpApi Backfill → 80%+ coverage):**
   ```bash
   node dist/cli.js --db data/scc-menus.db crawl --only-failed --concurrency 6 --max-budget 150
   node dist/cli.js --db data/scc-menus.db extract --concurrency 4 --max-budget 150
   # Check remaining unresolved/empty count first, then run capped Tier 4A+4B backfill:
   node dist/cli.js --db data/scc-menus.db backfill-serpapi --max-serpapi-calls 4500 --max-budget 150
   node dist/cli.js --db data/scc-menus.db extract --concurrency 4 --max-budget 150
   ```
4. **Compact, export, pull artifact, and tear down temporary EC2:**
   ```bash
   node dist/cli.js --db data/scc-menus.db report
   node dist/cli.js --db data/scc-menus.db export
   sqlite3 data/scc-menus.db "VACUUM INTO 'data/scc-menus-compact.db';"
   ```
   - Download `scc-menus-compact.db` (+ `reports/` and `exports/`) off EC2 (or upload to S3 / transfer to production `t4g.small`).
   - **Terminate** `i-0670455883736a011` and **delete** `sg-085512878e3a1b6e5` + temporary key pair `antigravity-ec2-indexer` once the DB is safely backed up.

---

### Track 2: Decoupled Embedding Stage (`indexer/`)
*Goal: Add a resumable `embed` stage to `indexer/` that populates `int8` dish vectors in SQLite without touching `extract`.*

1. **Schema addition (`indexer/src/db/schema.ts`):**
   ```sql
   CREATE TABLE IF NOT EXISTS dish_embeddings (
     dish_id INTEGER PRIMARY KEY REFERENCES dishes(id) ON DELETE CASCADE,
     model_id TEXT NOT NULL,
     dims INTEGER NOT NULL,
     text_hash TEXT NOT NULL,
     vector_i8 BLOB NOT NULL,
     l2_norm REAL NOT NULL,
     vibe_cues TEXT,
     embedded_at TEXT NOT NULL DEFAULT (datetime('now'))
   );
   CREATE INDEX IF NOT EXISTS idx_dish_embeddings_model ON dish_embeddings(model_id);
   ```
   *(Add a composite geo index `CREATE INDEX IF NOT EXISTS idx_restaurants_lat_lng ON restaurants(lat, lng)` for fast bounding-box pre-filtering.)*
2. **Embedding text builder (`indexer/src/embed/dishEmbedder.ts`):**
   - Build deterministic text per main dish (`is_addon = 0`):
     `raw_name` + `canonical_name` (if distinct — crucial! includes extracted English dish names) + `native_name` + `[category]` + `description` + `flavor_tags` + `dietary_tags` + `@ restaurant_name` (+ optional `vibe_cues` if populated later).
   - Hash with SHA-256 (`text_hash`) so re-runs skip unchanged dishes incrementally.
   - Call Bedrock `cohere.embed-multilingual-v3` (`input_type: "search_document"`, `embedding_types: ["int8"]`, `truncate: "END"`) in batches of **96** with **3 s inter-batch pacing** + exponential backoff on HTTP 429 + budget tracking (`$0.10 / 1M tokens`).
3. **CLI & Search helper (`indexer/src/cli.ts`, `indexer/src/db/store.ts`):**
   - `node dist/cli.js --db data/scc-menus.db embed [--limit N] [--max-budget 5]`
   - `searchDishesHybrid(query, { lat, lng, radiusMiles, maxPriceCents, hydeText, limit })`:
     - SQLite bounding-box + Haversine filter on `restaurants` → loads only nearby `dish_embeddings` rows (`vector_i8`, `l2_norm`).
     - Pure-Node `Int8Array` cosine similarity top-50 + FTS5 top-50 (using `OR` relaxed fallback when strict `AND` returns `< 5` hits) → Reciprocal Rank Fusion (`k = 60`).
4. **Optional Sparse-Only `vibe_cues` Backfill (Only if needed after testing Track 2):**
   - Separate CLI command (`enrich-vibes --model claude-haiku --sparse-only`) targeting only rows where `description IS NULL OR LENGTH(description) < 15`, validating output quality on 50 Vietnamese/CJK/Caribbean dishes before running county-wide.
5. **Unit tests (`indexer/src/indexer.test.ts`):**
   - Mock Bedrock embedder tests: `text_hash` skip idempotency, `Int8Array` cosine math, geo bounding-box + Haversine filtering, and RRF fusion ordering.

---

### Track 3: Option 4 Grounded Hybrid Integration (`server/` + `client/`)
*Goal: Deliver sub-second, grounded South Bay vibe & dish discovery on `t4g.small` with zero regression outside Santa Clara County.*

1. **Server Tier 0 Local Index Service (`server/src/services/localMenuIndex.ts`):**
   - Opens `scc-menus-compact.db` in **read-only** mode (`node:sqlite` `DatabaseSync` with `readOnly: true`, zero write locks, ~50–100 MB page cache).
   - Exposes `isInIndexedCoverage(lat, lng)` (Santa Clara County bounding polygon/box + minimum nearby indexed restaurant count).
   - **Query flow inside indexed coverage:**
     1. Run **FTS5** immediately (~10 ms) + check normalized-query **HyDE cache** (in-memory LRU + SQLite/JSON TTL cache, 7-day TTL).
     2. For vibe queries not in cache, expand with Haiku 4.5 / Nova 2 Lite (35–50 words sensory cues + concrete Bay Area dish names), embed via Cohere `search_query` (~210 ms), and run geo-filtered `Int8Array` cosine scan (~40–150 ms) + FTS5 RRF.
     3. Group top-60 matching dishes by restaurant (deduping variants, preserving top 1–3 matching dishes + exact prices + `source_url` per restaurant) and build **grounded dish cluster chips** (`label`, `restaurantCount`, `dishIds`).
     4. If matched restaurants `< 3` (or query explicitly targets a brand-new/unindexed spot), fall through seamlessly to `main`'s existing 4-stage live pipeline.
2. **Lightweight Live Hydration (`server/src/services/placesHydrator.ts`):**
   - Maintain a persistent `restaurant_place_links (indexer_restaurant_id PRIMARY KEY, google_place_id, matched_at)` cache table so each indexed restaurant is reconciled to Google Places **once** (by name + lat/lng/phone).
   - For the top 15–20 winning restaurants, fetch/cache lightweight live Places fields (`rating`, `userRatingCount`, `currentOpeningHours` / `openNow`, `priceLevel`, `photos[0]`) — honoring `"open now"` / `"open late"` filters without running Places Text Search or `nova_grounding`.
3. **Client UX — Choice C3 (`client/src/hooks/useDishSearch.ts`, `client/src/components/SearchBar.tsx`, `FilterBar.tsx`):**
   - Render top matching restaurants **immediately** on vibe submit (no mandatory intermediate dish-picker click), showing each restaurant's top 1–3 matched menu items with real extracted prices.
   - Render a horizontal bar of **grounded dish filter chips** above the results (`All (18)` · `Phở Gà (5)` · `Bún Bò Huế (4)` · `Laksa (3)`) so users can narrow in 1 tap — every chip guaranteed to have local matches.
   - Keep the existing two-step picker as fallback when searching outside indexed counties (SF, Oakland, etc.).

---

## 5. Post-Tracks 1–3 Plan: Launch, Verification & Rollout

Once **Track 1** (EC2 crawl) and **Tracks 2 & 3** (embeddings CLI + Option 4 Grounded Hybrid app integration) are both complete, follow this 5-step launch sequence:

### Step 1 — Finalize the DB Artifact on EC2 & Tear Down Temp Infra *(~4–5 hrs, ~$1.50 extra Bedrock)*
1. **Run Wave 3 on EC2** *(from the original chat holding the EC2 SSH key)*:
   - Retry transient failures (`crawl --only-failed`) + run capped **Tier 4A+4B SerpApi backfill** + `extract` to reach **80%+** Santa Clara County coverage (~200k–260k dishes).
2. **Pull Track 2 onto EC2 & run `embed` there:**
   - Pull the Track 2 `embed` CLI from `feat/standalone-menu-indexer` onto `i-0670455883736a011` and embed all ~250k main dishes with **Cohere Multilingual v3 (`int8` 1024-D, 96/batch)** (~3 hrs, **~$1.38**), keeping heavy indexing off the production `t4g.small`.
3. **Compact & publish immutable DB artifact:**
   - Run `sqlite3 data/scc-menus.db "VACUUM INTO 'data/scc-menus-compact.db';"` (~350–400 MB total incl. dual FTS5 + `int8` vectors).
   - Upload `scc-menus-compact.db` (plus `reports/` and `exports/`) to a private **S3 bucket** (and/or pull locally as backup).
4. **Tear down temporary AWS resources:**
   - **Terminate** `i-0670455883736a011` and **delete** `sg-085512878e3a1b6e5` + temporary key pair `antigravity-ec2-indexer` so extra compute cost drops back to **$0/mo**.

### Step 2 — End-to-End Verification Against the Real 250k-Dish DB
Before merging into `main`, validate Tracks 2 + 3 against the real `scc-menus-compact.db`:
- **Search quality & latency:** Verify 20+ real South Bay queries (abstract vibes, unaccented Vietnamese `"bun dau mam tom"`, CJK `"臭豆腐"`, price filters, `"open now"` hydration) complete in **~0.3 s cached / ~1.3 s cold HyDE** (down from 10–25 s).
- **Zero-regression fallback:** Confirm coordinates outside Santa Clara County (SF, Oakland) and `< 3` local-hit queries cleanly fall back to `main`'s 4-stage live pipeline.
- **`t4g.small` RAM & latency guard:** Verify read-only SQLite + geo bounding-box `Int8Array` scan stays under **~150 ms** and server RSS stays comfortably within **2 GB RAM** (~150–350 MB).

### Step 3 — Production Deployment (`t4g.small`, `50.112.93.136`)
- **Merge PR** (`feat/standalone-menu-indexer` → `main`), keeping all `.db` artifacts out of git.
- **Zero-SSH DB delivery via S3:** Because production `i-097c6f8a89623e58b` has no SSH key pair attached, configure the server (or deploy workflow) to pull `scc-menus-compact.db` from S3 on startup/refresh using existing AWS credentials and swap atomically in read-only SQLite mode.
- **Live smoke test:** Verify instant grounded dish filter chips (**Choice C3**) on production and confirm Google Places / `nova_grounding` spend drops in Santa Clara County.

### Step 4 — Post-Launch Quality Tuning (Optional, Data-Driven)
- Observe real user vibe queries, chip clicks, and fallback rates for 1–2 weeks.
- **Only if** sparse ethnic dishes still miss real cravings, run a decoupled **Claude Haiku 4.5 sparse-only `vibe_cues` backfill** on `description IS NULL OR LENGTH(description) < 15` rows — spot-checked on 50 Vietnamese/CJK/Caribbean dishes first to guarantee zero hallucinations — then re-run `embed` only on updated rows (`text_hash` skips unchanged dishes).

### Step 5 — Incremental Refresh & Generic Statewide Expansion (Option 1: Universal Overture Seed)
Instead of writing custom per-county health-permit parsers (many counties like San Mateo/Contra Costa lack active APIs, and cities like Berkeley run separate health departments), standardize all expansion beyond Santa Clara County on **Overture Maps Places** as the universal Stage 1 seed:

1. **Universal Stage 1 Seed (`seed --source overture --bbox <minLng,minLat,maxLng,maxLat>` / `--region <preset>`):**
   - Reuse the existing DuckDB S3 Overture loader (`indexer/src/discover/overture.ts`) directly in Stage 1:
     - Filter `categories.primary` to food/dining categories (`restaurant`, `cafe`, `bakery`, `dessert`, `bar`, `food_truck`, etc.).
     - Filter `operating_status = 'open'` AND `confidence >= 0.75` to eliminate stale/ghost POIs.
     - Apply existing universal `filters.ts` (top-25 national fast-food chain exclusion, non-food hygiene, 75 m dedupe).
   - Keep Santa Clara's `vuw7-jmjk` seed untouched; use `overture` for every new metro/county/state.
   - Bonus: ~50–65% of Overture rows already ship with `websites[]`, cutting Stage 2 `nova_grounding` spend roughly in half.
   - Freshness guard: dead/parked domains drop out at `$0` during `crawl`, and `placesHydrator.ts` hides any spot Google Places reports as `CLOSED_PERMANENTLY`.
2. **Demand-Driven Auto-Growth Flywheel:**
   - Whenever Option 4 falls back to the live Google Places pipeline (for newly opened spots or unindexed areas), log discovered `(name, lat, lng, websiteUri)` entries into a lightweight queue and crawl/embed them incrementally so the index stays fresh around real user searches.
3. **Scaling Storage & Crawl Throughput (Measured Unit Economics: `~$0.023/indexed spot`, ~56 dishes/spot, ~38% Tiers 1–3 yield):**
   - **Serving:** Route by `(lat, lng)` across **regional read-only SQLite shards** (`bay_area.db`, `la_oc.db`, `san_diego.db`, `sacramento.db`, `rest_of_ca.db`) on a single `t4g.medium` (4 GB RAM, ~$24/mo) before ever needing Postgres + `pgvector`.
   - **Crawling & Extraction at CA scale:** Shard bbox across 5–10× spot `t3.large` workers (~$10–$15 total compute for all of CA in ~24–30 hrs) and move `extract` + `embed` to **AWS Bedrock Batch Inference** (50% token discount, zero RPM throttling).
4. **Phased Geographic Rollout:**
   - **Phase 1 (Now):** Ship **Santa Clara County** (~5,738 spots → ~125k–250k dishes, ~350 MB SQLite on `t4g.small`).
   - **Phase 2 (~$180 Bedrock):** **Full 9-County SF Bay Area** — Core 5 first (**SF, Alameda incl. Berkeley, San Mateo, Contra Costa** + Santa Clara = ~85–90% of Bay Area dining), then Marin, Sonoma, Solano, Napa (~20k spots → ~450k–1M dishes).
   - **Phase 3 (~$600 Bedrock):** **LA + Orange County + San Diego** (combined with Bay Area covers ~80% of California's dining population).
   - **Phase 4:** Rest of California + quarterly hash-gated incremental refreshes (`combined_hash` + `text_hash` skip unchanged menus/dishes at `$0`).

---

## 6. Next-Chat Handoff Checklist

- **To finish Santa Clara County & ship to production (return to the chat that launched EC2 `i-0670455883736a011`):**  
  *"Check Track 1 completion on EC2 `i-0670455883736a011`, run Wave 3 (optional SerpApi backfill) + Track 2 `embed`, compact `scc-menus-compact.db`, upload to S3, and terminate the temporary EC2 worker."*
- **To start Phase 2 (Generic Overture Seed for 9-County Bay Area / California) in a new chat:**  
  *"Checkout `feat/standalone-menu-indexer`, read `indexer/IMPLEMENTATION_PLAN.md` Section 5 Step 5, and implement `seed --source overture --bbox / --region` (plus `CLOSED_PERMANENTLY` filtering in `placesHydrator.ts` and multi-shard SQLite routing) with unit tests."*
