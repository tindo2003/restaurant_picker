# DishMap Bay Area — Dish-First Restaurant Finder

A single-page web app for finding Bay Area restaurants that actually serve a **specific dish** (like *súp cua*, *bún bò huế*, *khao soi*, or *xiao long bao*), a **broad cuisine**, or a **descriptive dish vibe** (like *"something noodle soup and spicy"*) within a straight-line radius ($N$ miles).

- **Live HTTPS App (AWS EC2):** https://dishmap-50-112-93-136.sslip.io
- **Engineering Case Study & Benchmarks:** See [docs/ENGINEERING_CASE_STUDY.md](./docs/ENGINEERING_CASE_STUDY.md)
- **Architecture & Roadmap:** See [docs/IMPLEMENTATION_PLAN.md](./docs/IMPLEMENTATION_PLAN.md) & [indexer/IMPLEMENTATION_PLAN.md](./indexer/IMPLEMENTATION_PLAN.md)

## Why This Exists

Google Maps searches restaurants by category and business name rather than structured menu items—leaving you to dig through menu photos across dozens of Vietnamese restaurants just to see who serves *súp cua* (often listed locally as *Soup Măng Cua* or *Crab & Asparagus Soup*). DishMap pairs an **offline county-scale menu index** (dual FTS5 + quantized `int8` multilingual embeddings in read-only SQLite) with a **4-stage live verification fallback**, delivering sub-second grounded dish matches inside indexed regions and live website/PDF/OCR/web verification everywhere else in the Bay Area.

## Santa Clara County Production Results

Measured production metrics from the standalone menu indexer (`indexer/`) across Santa Clara County:

- **Seed pool:** **5,738** Santa Clara County DEH restaurants (`vuw7-jmjk`, cleaned from ~9,730 raw permit rows)
- **Waves 1–2 (Tiers 1–3 only, 0 SerpApi):** **2,208** restaurants extracted (**38.5%** of raw DEH / **~49%** of real open spots), **123,806** dishes in **15.2 hrs** for **$48.96** (**$0.0222/indexed spot**)
- **Wave 3 (`--maps-first --verified-only`, ~200 free SerpApi calls):** **+71/74** extracted (**95.9%** extract rate, **~73%** Maps photo hit rate, 1-call skip on closed/grocery stores), lifting open golden coverage to **16/17 (94.1%)**
- **Final SCC Totals:** **2,292** restaurants · **129,656** total dishes (**126,643** main) · **$51.30** Bedrock + **~$0.40** Cohere Multilingual v3 `int8` embeddings
- **Tests & Build:** **27/27** `indexer/` tests + **18/18** `server/` tests + clean `client/` production build

See [docs/ENGINEERING_CASE_STUDY.md](./docs/ENGINEERING_CASE_STUDY.md) for the full architecture breakdown, sparse-menu vector benchmark, and unit economics.

## Features

- **Exact dish, cuisine, or descriptive vibe queries:** Handles Vietnamese/Unicode diacritics (including `Đ`/`đ` → `D`/`d` folding: `bún đậu mắm tôm` ↔ `bun dau mam tom`, `súp cua` ↔ `sup cua` ↔ `Crab & Asparagus Soup`), CJK bigrams (`臭豆腐`), natural modifiers (`with quail egg`, `spicy`, `open late`), and descriptive cravings (`something noodle soup and spicy`).
- **Option 4 Grounded Hybrid Search (`Tier 0` Multi-Shard + Live Fallback):**
  - Inside indexed coverage (Bay Area, plus optional regional shards such as Orange County, LA County, and NYC via `LOCAL_MENU_SHARDS`), routes queries by `(lat, lng)` to intersecting read-only SQLite menu shards via geo-filtered **FTS5** (with L1 exact-match short-circuit when `>= 12` distinct restaurants match) + **Cohere Multilingual v3 `int8` pure-Node cosine RRF** (with L4 annulus widening, single-pass HyDE & Stage B, and L7a pre-slice radius bucketing), streaming warm SQLite hits immediately (L5) and hydrating live Google Places metadata via two-step `$0` `places.id` + `$0.020` Place Details for top-`K` (`6`) winners upfront with on-demand lazy hydration (`POST /api/places/hydrate`) for below-the-fold/clicked/filtered cards.
  - Outside indexed coverage or when post-hydration `confirmed_menu` matches `< 3`, falls back seamlessly to Keep & Backfill or the 4-stage live pipeline (L7b collapsed `[15]` wave + L7c skip-indexed filtering + SQLite cache / HTML / PDF → Bedrock Vision OCR → L7d streaming `nova_grounding` with `batch=3`, `concurrency=4`, and `earlyStop=3`).
- **Choice C3 UX + Two-tier verified evidence:** Surfaces instant dish-first matches with real extracted prices and **grounded dish filter chips** (`All` · `Bún Bò Huế` · `Phở Gà` · …) inside indexed regions, plus **Confirmed on menu**, **Mentioned in reviews / posts**, and **Similar dishes nearby** with clickable source links.
- **Straight-line radius + 15-mile auto-widening:** Enforces Haversine straight-line distance visualized on an interactive Leaflet + OpenStreetMap map; automatically widens along `[5, 10, 15]` mi if fewer than 3 verified matches are found inside a tighter radius.
- **Prototype 3 UI (Chinatown Awning & Food Zine):** High-contrast chalk/ink/awning-orange/cab-yellow/jade design with a reversed split view (interactive map on the left, 2-column dish-first clippings on the right).
- **On-device voice search:** Speak a dish name into the query field. Transcription runs entirely in the browser with tinyasr (WebAssembly); audio never leaves the device.
- **Minimal-cost AWS-first architecture:**
  - **Maps & Geocoding:** Leaflet + OpenStreetMap (`tile.openstreetmap.org`) + Browser Geolocation + multi-region presets (Bay Area / LA / OC / NYC) & shard-aware OSM Nominatim (**\$0, no API key**).
  - **Restaurant Discovery & Live Hydration:** Google Places API (New) with strict photo-free FieldMasks (zero Places Photo charges), two-step `$0` `places.id` + `$0.020` Place Details reconciliation with in-flight per-`linkKey` coalescing, configurable Top-K (`6`) + on-demand lazy hydration (`POST /api/places/hydrate`), and shard-safe persistent `restaurant_place_links` (`<shard>:<id>`) caching (`6h` Places TTL).
  - **Dish/Vibe Expansion, OCR & Grounding:** **AWS Bedrock** (`us.anthropic.claude-haiku-4-5-20251001-v1:0` primary dish/vibe expander, `us.amazon.nova-2-lite-v1:0` multimodal PDF/image OCR, HyDE & batched `nova_grounding` with deterministic anti-hallucination filtering and strict `citationsContent`-only URL validation).
  - **Multilingual Embeddings:** **AWS Bedrock Cohere Multilingual v3** (`cohere.embed-multilingual-v3`, `int8` 1024-D, 96 texts/batch) scored in pure Node (`Int8Array`) with zero native `sqlite-vec` dependencies.
  - **Optional Fallback:** Gemini API (`GEMINI_API_KEY`) is optional and not required when Bedrock `nova_grounding` is configured.
  - **Built-in SQLite Storage (`data/cache.db` + read-only menu shards):** Node 22 native `node:sqlite` (`DatabaseSync`), 7-day TTL cache + discreet **Check again live** cache-bypass control, and atomic `DELETE`-mode S3 hot-reload.

## Quick Start (Local Development)

Requires **Node.js 22+** (for built-in `node:sqlite`).

```bash
npm install
cp .env.example .env
npm run dev
```

Open `http://127.0.0.1:5173`. By default `USE_MOCK_DATA=true`, so you can immediately explore Bay Area searches (e.g. `súp cua` or `something noodle soup and spicy`) with zero API spend.

## Voice search

Click the mic in the dish field to dictate a query. Recognition uses [tinyasr](https://github.com/dkaraush/tinyasr) (Apache 2.0) in the browser: the wasm engine, Silero VAD, and one language pack download on first use and are cached locally. Each pack is about **30–38 MB**. Audio stays on the device; nothing is sent to DishMap or a speech API.

Supported browsers need a secure context (HTTPS or localhost), WebAssembly SIMD, AudioWorklet, and microphone access (current Chrome, Edge, Firefox, and Safari). Pick English, Vietnamese, Chinese, Thai, Spanish, Japanese, Korean, or Auto. tinyasr recognizes **one language per recording**. The Vietnamese, Chinese, Japanese, Korean, Thai, and Spanish packs are trained with English code-switching, so a mixed query such as “súp cua with quail egg” usually works better with Vietnamese selected than with English.

To run or test the standalone county menu indexer separately, see [indexer/README.md](./indexer/README.md):

```bash
cd indexer && npm install && npm test
```

## Switching to Live Verification & Multi-Region Shards

Edit `.env` (gitignored) and set `USE_MOCK_DATA=false` alongside your credentials:

1. **Google Places API (New):** Enable Places API (New) in Google Cloud Console and set `GOOGLE_PLACES_API_KEY`.
2. **AWS Bedrock (`us-west-2`):** Ensure IAM permissions for `bedrock:InvokeModel` on `us.anthropic.claude-haiku-4-5-20251001-v1:0`, `us.amazon.nova-2-lite-v1:0`, and `cohere.embed-multilingual-v3` plus `bedrock:InvokeTool` on `amazon.nova_grounding`. Configure either `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`, `AWS_PROFILE`, or `USE_AWS_IAM_ROLE=true` on EC2 with an IAM Instance Profile.
3. **Local Menu Index (Optional Tier 0 — Single-DB or Multi-Shard):** Point `LOCAL_MENU_DB_PATH` / `LOCAL_MENU_DB_S3_URI` to a compacted `indexer/` SQLite artifact (e.g. `scc-menus-compact.db`), or configure `LOCAL_MENU_SHARDS` to serve multiple regional shards with atomic S3 hot-reload. See [docs/MULTI_SHARD_OPERATIONS.md](./docs/MULTI_SHARD_OPERATIONS.md) for architecture, config syntax, and EC2 cutover steps.
4. **Gemini API (Optional):** Only needed if you want Google Search Grounding fallback without Bedrock `nova_grounding`.

## AWS EC2 Production Deployment

The live app runs on a single Ubuntu 24.04 ARM64 EC2 instance in `us-west-2` with zero external database cost:

- **Instance:** `i-097c6f8a89623e58b` (`t4g.small`, 16 GB `gp3`, IMDSv2 required)
- **Elastic IP:** `50.112.93.136` (`eipalloc-05e9d24c8769d6bd0`)
- **Security Group:** `sg-0823f929130159865` (`dishmap-sg`, TCP `80` & `443` open, SSH `22` closed)
- **Reverse Proxy & TLS:** Caddy ([deploy/Caddyfile](./deploy/Caddyfile)) with automatic Let's Encrypt HTTPS (`https://dishmap-50-112-93-136.sslip.io`) and `flush_interval -1` for unbuffered SSE streaming.
- **Process Manager:** `systemd` ([deploy/dishmap.service](./deploy/dishmap.service)) serving the built SPA and API on `127.0.0.1:3001`, backed by SQLite at `/opt/dishmap/data/cache.db`.
- **Redeploy Helper:** [deploy/ec2-redeploy.sh](./deploy/ec2-redeploy.sh) (also includes [deploy/nginx-dishmap.conf](./deploy/nginx-dishmap.conf) if you ever prefer Nginx).
- **Operations & Runbooks:** [docs/TIER0_LATENCY_AND_PLACES_COST.md](./docs/TIER0_LATENCY_AND_PLACES_COST.md) · [docs/MULTI_SHARD_OPERATIONS.md](./docs/MULTI_SHARD_OPERATIONS.md) · [docs/TELEMETRY_ADMIN_GUIDE.md](./docs/TELEMETRY_ADMIN_GUIDE.md) · [docs/EVAL_FAILURE_RUNBOOK.md](./docs/EVAL_FAILURE_RUNBOOK.md) · [docs/ENGINEERING_CASE_STUDY.md](./docs/ENGINEERING_CASE_STUDY.md).

## Scripts

- `npm run dev` — Starts both Express API (`127.0.0.1:3001`) and Vite SPA (`127.0.0.1:5173`).
- `npm run test` — Runs `server/` Vitest suite (**144/144** passing across 9 test files, offline mock-forced).
- `npx --workspace=server vitest run --config ../e2e/vitest.config.ts` — Runs isolated 4-tier E2E suite (**96/96** passing across 4 files, `$0` offline).
- `npm run eval:tier0:ci` — Runs the Tier 0 offline evaluation ratchet (23 fixture queries, `$0`).
- `npm run build` — Type-checks and builds both `server` and `client`.
- `npm start` — Runs the compiled production server (serves `client/dist` + `/api/*`).
- `cd indexer && npm test` — Compiles and runs `indexer/` test suite.
