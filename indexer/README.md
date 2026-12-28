# Bay Area Menu Indexer

Standalone, decoupled restaurant menu discovery, tiered crawling, Vision OCR, and structured dish indexing CLI backed by Node 22's built-in `node:sqlite` (WAL mode + dual FTS5).

## Pipeline Stages

1. **`seed`** — Fetches Santa Clara County DEH Business Registry (`vuw7-jmjk`), strips non-restaurants, deduplicates multi-permit addresses within 75 m, samples 150 stratified San Jose restaurants across ZIPs `95122`, `95112`/`95113`, `95128`, `95129`, and adds 18 golden edge-case restaurants.
2. **`resolve`** — Resolves website/menu URLs with zero Google Maps caching conflict:
   - Open-data first: **Overture Maps Places** (San Jose bbox pruned via DuckDB S3, cached locally under `data/cache/`).
   - Web-search fallback: **AWS Bedrock `nova_grounding`** (`us.amazon.nova-2-lite-v1:0`).
   - Host priority: `official_site` → `first_party_ordering` (Toast, Square, Menufy, Clover, ChowNow, BentoBox, Slice, Popmenu) → `third_party_marketplace` (polite best-effort).
3. **`crawl`** — Escalating 3-tier waterfall (up to 10 menu pages/PDFs and 25 OCR pages/images per restaurant):
   - **Tier 1 (Static):** `fetch` + `cheerio` (including Schema.org JSON-LD) + `pdf-parse` with SSRF guard, `robots.txt`, and per-domain rate limits.
   - **Tier 2 (Browser):** Headless Chromium via `playwright-core` + XHR/JSON menu payload interception + menu tab clicking.
   - **Tier 3 (Vision OCR):** `pdftoppm` PDF page splitter + Bedrock Nova 2 Lite transcription with disk transcript caching.
4. **`extract`** — Hash-gated structured dish extraction via Bedrock Nova 2 Lite (`raw_name`, `canonical_name`, `native_name`, `category`, `description`, `price_raw`, `price_min_cents`, `price_max_cents`, `variants`, `is_addon`, `flavor_tags`, `dietary_tags`) + cross-page deduplication + atomic dual FTS5 sync (`unicode61 remove_diacritics 2` + CJK bigram FTS5).
5. **`query` / `report` / `export`** — Sub-50 ms multilingual CLI search, `reports/pilot-report.md`, `reports/review-sheet.csv`, and portable `exports/restaurants.jsonl` + `exports/dishes.jsonl`.

## Quick Start

```bash
npm install
npm run build
npm test

# Stage-by-stage
node dist/cli.js seed
node dist/cli.js resolve --golden-only --limit 6
node dist/cli.js crawl --golden-only --limit 6
node dist/cli.js extract --golden-only --limit 6
node dist/cli.js report
node dist/cli.js export

# Search indexed dishes (English, Vietnamese diacritics, or CJK)
node dist/cli.js query "sup cua" --zip 95122
node dist/cli.js query "豆腐"

# Full end-to-end pilot (default $100 hard Bedrock cap)
node dist/cli.js run-pilot --max-budget 100
```
