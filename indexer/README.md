# Bay Area Menu Indexer

Standalone, decoupled restaurant menu discovery, tiered crawling, Vision OCR, opt-in SerpApi Tier 4 backfill, and structured dish indexing CLI backed by Node 22's built-in `node:sqlite` (WAL mode + dual FTS5).

## Pipeline Stages

1. **`seed`** — Fetches Santa Clara County DEH Business Registry (`vuw7-jmjk`), strips non-restaurants (retail, gyms, Stanford dorms/frats, stadium suites, tech campuses, schools, hospitals, out-of-county ZIPs) and by default excludes the top ~25 national fast-food/coffee chains (keeping California/Bay Area/Asian chains; override with `--include-national-chains`), deduplicates multi-permit addresses within 75 m in `O(N)` ZIP buckets, and upserts transactionally.
   - Default: 150 stratified San Jose pilot restaurants across ZIPs `95122`, `95112`/`95113`, `95128`, `95129`.
   - Canary: `seed --canary 500` samples 500 restaurants proportionally across all SCC cities + 18 golden spots.
   - County-wide: `seed --all` (or `--city <CITY>` / `--zip <ZIP>`) loads all eligible independent & regional Santa Clara County restaurants (~5,500–5,700 spots).
2. **`resolve`** — Resolves website/menu URLs (`RESOLVE_CONCURRENCY=6`, Bedrock grounding semaphore `3`) with zero Google Maps caching conflict:
   - Open-data first: **Overture Maps Places** (full Santa Clara County bbox pruned via DuckDB S3, cached locally under `data/cache/`, preloaded once across `run-all` batches into a `0.01°` spatial grid + phone map for `O(1)` matching).
   - Web-search fallback: **AWS Bedrock `nova_grounding`** (`us.amazon.nova-2-lite-v1:0`, dynamic city prompts, explicit URLs prioritized over raw citations).
   - Host priority: `official_site` → `first_party_ordering` (Toast, Square, Menufy, Clover, ChowNow, BentoBox, Slice, Popmenu) → `link_hub` → `third_party_marketplace` (passive metadata only).
3. **`crawl`** — Escalating 3-tier waterfall (`CRAWL_CONCURRENCY=8`, 90 s per-restaurant deadline, up to 10 menu pages/PDFs and 25 OCR pages/images per restaurant) + **`$0` regional sibling cloning**:
   - **Regional chain reuse (`chain_clone`):** Sibling locations sharing a canonical brand + official registrable domain reuse already-crawled snapshots or already-extracted dishes at `$0` (distinct first-party ordering store slugs like Toast/Square are still crawled individually).
   - **Tier 1 (Static):** `fetch` + `cheerio` (including Schema.org JSON-LD) + `pdf-parse` with SSRF guard, `robots.txt`, and per-domain rate limits.
   - **Tier 2 (Browser):** Headless Chromium via `playwright-core` guarded by an async semaphore (`PLAYWRIGHT_CONCURRENCY=3`) with periodic browser recycling (`PLAYWRIGHT_RECYCLE_EVERY=100`), XHR/JSON interception, and menu tab clicking.
   - **Tier 3 (Vision OCR):** `pdftoppm` PDF page splitter + Bedrock Nova 2 Lite transcription with disk transcript caching and automatic cleanup of rendered JPEGs/raw media (pass `--keep-media` to retain binaries).
4. **`backfill-serpapi` (Opt-in Tier 4A + 4B)** — Quota-capped (`--max-serpapi-calls N`) SerpApi fallback prioritizing golden spots first, then `no_website` / `blocked_waf` / `blocked_robots` / `empty_menu` spots:
   - **Tier 4A:** Google Search (`place_menu_token`) → Google Place Menu structured markdown (`serpapi_google`) or attached `menu.images` OCR.
   - **Tier 4B:** When Tier 4A is empty/missing, falls back to Google Maps (`data_id`) → Google Maps Menu Photos (`category_id=CgIYIQ`) → Bedrock Vision OCR (`vision_ocr`, up to 4 menu photos).
5. **`extract`** — `$0` pre-extraction menu-likeness gate (skips nav/cookie stubs) + `$0` brand-safe cross-restaurant `combined_hash` & sibling dish reuse + concurrent (`EXTRACT_CONCURRENCY=4`) hash-gated structured dish extraction via Bedrock Nova 2 Lite + cross-page deduplication + atomic dual FTS5 sync (`unicode61 remove_diacritics 2` with Vietnamese `Đ`/`đ` → `D`/`d` folding + CJK bigram FTS5). Zero-dish extractions are marked `failed (empty_menu)` rather than `extracted`.
6. **`query` / `report` / `export`** — Sub-50 ms multilingual CLI search (English, unaccented Vietnamese incl. `Đ`/`đ`, and CJK), `reports/pilot-report.md`, `reports/review-sheet.csv`, and portable `exports/restaurants.jsonl` + `exports/dishes.jsonl`.

## Durability & Resumability

- **Stuck-job recovery:** Automatically resets interrupted `running` jobs back to `pending` on startup.
- **Checkpointed spend:** Always flushes `run_metrics` in `finally` (even on `BudgetCapError` or `SIGINT`/`SIGTERM`).
- **Chunked full-county execution:** `run-all --batch-size 500` processes Santa Clara County in resumable batches with graceful `Ctrl+C` checkpointing, batch yield/cost heartbeats, and rotating WAL-safe SQLite backups (`VACUUM INTO data/backups/scc-batch-*.db`, keeping last 3).

## Verified Benchmarks & Implementation Roadmap

Full architecture decisions, EC2 worker details, and phased implementation steps for continuing in a new session are documented in **[`IMPLEMENTATION_PLAN.md`](./IMPLEMENTATION_PLAN.md)**:

- **Wave 0 Cross-County Canary (499 SCC spots):** 202/499 (40.5%) extracted in Tiers 1–3 → 10,935 dishes in 58.5 min ($3.53 Bedrock spend, $0.0175/indexed spot). Tier 4A+4B golden backfill recovered 5/6 missed golden spots (16/18 = 88.9% yield) via 14 SerpApi calls + $0.0179 OCR.
- **EC2 `t3.large` Dry Run:** 5/5 golden spots (545 dishes incl. 7-page PDF OCR) passed in 2m31s ($0.1890, 7.0 GiB free RAM, 0 leftover media binaries).
- **Vector + `vibe_cues` A/B Prototype (1,086 dishes, 69.4% sparse):**
  - Keep `extract` strictly factual (Nova 2 Lite hallucinated ingredients on sparse Vietnamese dish names when generating `vibe_cues`).
  - **Cohere Multilingual v3 (`int8` 1024-D, 96/batch) + Query-Time HyDE + FTS5 RRF** rescued 8/10 abstract/sparse queries with zero re-extraction, `0` Bedrock throttles (vs. Titan V2 throttling at ~76 RPM on single-item calls), 38–150 ms pure-Node `Int8Array` scan on 10k–35k nearby dishes, and ~265 MB / ~$1.38 for 250k Santa Clara County dishes.
  - Planned integration: **Option 4 (Grounded Hybrid)** in `server/` + **Choice C3** instant results with grounded dish filter chips in `client/`.

## Quick Start & EC2 Full-County Runbook

```bash
npm install
npm run build
npm test

# Wave 0: 500-restaurant cross-county stratified canary + 15-call Tier 4A/4B golden test
node dist/cli.js --db data/wave0-canary.db run-all --canary 482 --batch-size 500 --max-budget 20
node dist/cli.js --db data/wave0-canary.db backfill-serpapi --golden-only --max-serpapi-calls 15 --max-budget 25
node dist/cli.js --db data/wave0-canary.db extract --golden-only --max-budget 25

# Waves 1–2 (Unattended on EC2 inside tmux): full Santa Clara County Tiers 1–3 ($150 Bedrock cap)
tmux new -s scc-indexer
node dist/cli.js --db data/scc-menus.db run-all --batch-size 500 --max-budget 150 | tee scc-run.log

# Wave 3 (On EC2): transient retry + paid Tier 4A/4B SerpApi backfill for 80%+ county coverage
node dist/cli.js --db data/scc-menus.db crawl --only-failed --concurrency 6 --max-budget 150
node dist/cli.js --db data/scc-menus.db extract --concurrency 4 --max-budget 150
node dist/cli.js --db data/scc-menus.db backfill-serpapi --max-serpapi-calls 4500 --max-budget 150
node dist/cli.js --db data/scc-menus.db extract --concurrency 4 --max-budget 150
node dist/cli.js --db data/scc-menus.db report
node dist/cli.js --db data/scc-menus.db export

# Search indexed dishes (English, unaccented Vietnamese incl. Đ/đ, or CJK)
node dist/cli.js --db data/scc-menus.db query "bun dau mam tom" --zip 95122
node dist/cli.js --db data/scc-menus.db query "sup cua" --zip 95122
node dist/cli.js --db data/scc-menus.db query "豆腐"
```
