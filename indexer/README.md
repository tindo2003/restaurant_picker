# Bay Area Menu Indexer

Standalone, decoupled restaurant menu discovery, tiered crawling, Vision OCR, opt-in SerpApi Tier 4 backfill, and structured dish indexing CLI backed by Node 22's built-in `node:sqlite` (WAL mode + dual FTS5).

## Pipeline Stages

1. **`seed`** — Fetches Santa Clara County DEH Business Registry (`vuw7-jmjk`), strips non-restaurants (including county-wide tech campuses, schools, clubs, and corporate foodservice), deduplicates multi-permit addresses within 75 m in `O(N)` ZIP buckets, and merges 18 golden edge-case restaurants.
   - Default: 150 stratified San Jose pilot restaurants across ZIPs `95122`, `95112`/`95113`, `95128`, `95129`.
   - County-wide: `seed --all` (or `--city <CITY>` / `--zip <ZIP>`) loads all eligible Santa Clara County restaurants (~5,000+ spots).
2. **`resolve`** — Resolves website/menu URLs with zero Google Maps caching conflict:
   - Open-data first: **Overture Maps Places** (full Santa Clara County bbox pruned via DuckDB S3, cached locally under `data/cache/`, indexed into a `0.01°` spatial grid + phone map for `O(1)` matching).
   - Web-search fallback: **AWS Bedrock `nova_grounding`** (`us.amazon.nova-2-lite-v1:0`, dynamic city prompts).
   - Host priority: `official_site` → `first_party_ordering` (Toast, Square, Menufy, Clover, ChowNow, BentoBox, Slice, Popmenu) → `link_hub` → `third_party_marketplace` (passive metadata only).
3. **`crawl`** — Escalating 3-tier waterfall (up to 10 menu pages/PDFs and 25 OCR pages/images per restaurant):
   - **Tier 1 (Static):** `fetch` + `cheerio` (including Schema.org JSON-LD) + `pdf-parse` with SSRF guard, `robots.txt`, and per-domain rate limits.
   - **Tier 2 (Browser):** Headless Chromium via `playwright-core` guarded by an async semaphore (`PLAYWRIGHT_CONCURRENCY=2`) with periodic browser recycling (`PLAYWRIGHT_RECYCLE_EVERY=100`), XHR/JSON interception, and menu tab clicking.
   - **Tier 3 (Vision OCR):** `pdftoppm` PDF page splitter + Bedrock Nova 2 Lite transcription with disk transcript caching and automatic cleanup of rendered JPEGs/raw media (pass `--keep-media` to retain binaries).
4. **`backfill-serpapi` (Opt-in Tier 4)** — Quota-capped (`--max-serpapi-calls N`) SerpApi Google Place Menu fallback prioritizing golden spots first, then `no_website` / `marketplace_only` / `blocked_waf` / `blocked_robots` / `empty_menu` spots. Captures structured Google menu items (`serpapi_google`) or OCRs Google menu photos (`vision_ocr`) and queues them for standard `extract`.
5. **`extract`** — `$0` pre-extraction menu-likeness gate (skips nav/cookie stubs) + concurrent (`EXTRACT_CONCURRENCY=3`) hash-gated structured dish extraction via Bedrock Nova 2 Lite + cross-page deduplication + atomic dual FTS5 sync (`unicode61 remove_diacritics 2` + CJK bigram FTS5). Zero-dish extractions are marked `failed (empty_menu)` rather than `extracted`.
6. **`query` / `report` / `export`** — Sub-50 ms multilingual CLI search, `reports/pilot-report.md`, `reports/review-sheet.csv`, and portable `exports/restaurants.jsonl` + `exports/dishes.jsonl`.

## Durability & Resumability

- **Stuck-job recovery:** Automatically resets interrupted `running` jobs back to `pending` on startup.
- **Checkpointed spend:** Always flushes `run_metrics` in `finally` (even on `BudgetCapError` or `SIGINT`/`SIGTERM`).
- **Chunked full-county execution:** `run-all --batch-size 500` processes Santa Clara County in resumable batches with graceful `Ctrl+C` checkpointing.

## Quick Start

```bash
npm install
npm run build
npm test

# Pilot mode (150 SJ + 18 golden)
node dist/cli.js seed
node dist/cli.js run-pilot --golden-only

# Full Santa Clara County resumable batch run (default $100 hard Bedrock cap)
node dist/cli.js seed --all
node dist/cli.js run-all --batch-size 500 --max-budget 100 --extract-concurrency 3

# Opt-in quota-capped Tier 4 SerpApi backfill for missed/blocked/golden spots
node dist/cli.js backfill-serpapi --golden-only --max-serpapi-calls 10
node dist/cli.js extract --golden-only

# Search indexed dishes (English, Vietnamese diacritics, or CJK)
node dist/cli.js query "sup cua" --zip 95122
node dist/cli.js query "豆腐"
```
