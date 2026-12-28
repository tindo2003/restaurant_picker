# DishMap Bay Area — Implementation Plan & Current State

> **Last updated:** 2026-12-27  
> **Status:** MVP shipped, tested (9/9 passing), redesigned (Prototype 3), and live over HTTPS on AWS EC2.

---

## 1. Product Specification

- **Core Problem:** Find Bay Area restaurants serving a **specific dish** (e.g., *súp cua*, *bún bò huế*, *xiao long bao*, *khao soi*), a **broad cuisine**, or a **descriptive dish vibe** (e.g., *"something noodle soup and spicy"*) within a **straight-line radius ($N$ miles)**, backed by real menu or diner-review evidence.
- **Geography:** SF Bay Area quick-pick chips (San Jose, Santa Clara, Milpitas, Sunnyvale, Mountain View, Palo Alto, San Mateo, San Francisco, Oakland), browser GPS ("Use my location" — enabled via HTTPS), and free OSM Nominatim geocoding.
- **UI Scope & Aesthetic (Prototype 3 — Chinatown Awning & Food Zine):**
  - Pure stateless search tool (no accounts, history, bookmarks, or Google Places photo calls).
  - Palette: `#FFFFFF` chalk, `#000000` 2px ink borders, `#FF4D1C` awning red-orange (CTA + map radius ring), `#FFD23F` cab yellow (dish highlight band above restaurant name + active filters), `#197249` jade (confirmed menu stamp).
  - Reversed split layout: Leaflet + OpenStreetMap map on the left, 2-column dish-first clippings on the right.
  - Design restraint: zero drop-shadow SaaS cards, zero ALL-CAPS eyebrows, zero middle-dot metadata strings, zero monospace micro-labels, zero `→` link suffixes.
- **Caching:** Silent Node 22 built-in SQLite cache (`data/cache.db`, 7-day TTL) behind an async `DishCacheStore` interface + discreet **Check again live** cache-bypass control.

---

## 2. Production Architecture & Hosting (AWS EC2)

| Capability | Provider / Implementation | Cost & Notes |
| :--- | :--- | :--- |
| **Hosting & TLS** | **AWS EC2** (`t4g.small`, Ubuntu 24.04 ARM64, `us-west-2`) + **Caddy** + **Elastic IP** | Live at `https://dishmap-50-112-93-136.sslip.io` (auto-renewed Let's Encrypt TLS, HTTP `308` → HTTPS, unbuffered SSE via `flush_interval -1`). Instance `i-097c6f8a89623e58b`, EIP `50.112.93.136` (`eipalloc-05e9d24c8769d6bd0`), SG `sg-0823f929130159865` (ports `80`/`443` open, `22` closed, IMDSv2 required). |
| **Cache Storage** | **Node 22 Built-in SQLite** (`node:sqlite` `DatabaseSync` at `/opt/dishmap/data/cache.db`) | **\$0 extra/mo.** Zero native C++ build dependencies. Abstracted behind `DishCacheStore` so Amazon RDS PostgreSQL can be dropped in later if multi-instance scaling or user state is ever added. |
| **Interactive Map & Geocoding** | **Leaflet + OpenStreetMap** (`tile.openstreetmap.org`) + **Browser GPS** + **OSM Nominatim** | **\$0 / no API key.** |
| **Restaurant Discovery** | **Google Places API (New)** `Text Search` | Strict photo-free FieldMask (`id`, `displayName`, `formattedAddress`, `location`, `rating`, `userRatingCount`, `priceLevel`, `websiteUri`, `googleMapsUri`, `regularOpeningHours`, `currentOpeningHours`, `reviews`). |
| **Fast Dish/Vibe Expansion & Snippet Parsing** | **AWS Bedrock `us.amazon.nova-micro-v1:0`** (fallback: Nova 2 Lite) | ~480 ms latency; covered by AWS credits. Handles multilingual/Vietnamese diacritics (`súp cua` ↔ `sup cua` ↔ `súp măng cua` ↔ `soup mang cua`), modifiers, and vibe cravings. |
| **Multimodal Menu OCR & Live Web Grounding** | **AWS Bedrock `us.amazon.nova-2-lite-v1:0`** | Multimodal PDF/JPEG/PNG/WebP OCR (with magic-byte sniffing `detectImageKindFromBytes`) + live web search via `nova_grounding` systemTool (batches of 3, concurrency 4, deterministic `findVariantInText` filter, strict `citationsContent`-only URL validation). Requires IAM `bedrock:InvokeTool` on `amazon.nova_grounding`. |
| **Optional Grounding Fallback** | **Gemini API** (`gemini-2.5-flash`) | Optional fallback only when Bedrock credentials are not set. |
| **Offline Demo & Test Mode** | Built-in Bay Area Mock Provider (`USE_MOCK_DATA=true` / `forceMock: true`) | **\$0.** Unit tests always run offline with `forceMock: true`. |

*(Note: Earlier Google Cloud Starter Tier / Cloud Run / Firestore setup in `cogent-algebra-14flp` was fully torn down, billing unlinked, and deleted; all GCP/Firebase deployment config files and `firebase-admin` were removed from the repo.)*

---

## 3. Search, Verification & Auto-Widen Pipeline

```mermaid
flowchart TD
    Req["GET /api/search (SSE): q, lat, lng, radius, refresh, offset"]
    Exp["1. Dish/Vibe Expander (Bedrock Nova Micro + SQLite Cache)"]
    Places["2. Google Places Text Search + Haversine Radius Filter"]
    Order["3. Rank Candidates: Direct Dish Hits -> Distance+Rating Blend (Wave of 18)"]
    T1["4A. Free Checks: SQLite Cache -> Places Reviews -> Direct HTML/Text-PDF"]
    T2["4B. Scanned PDF/Image Menu OCR: AWS Bedrock Nova 2 Lite"]
    T3["4C. Live Web Grounding: AWS Bedrock Nova 2 Lite nova_grounding (Batches of 3)"]
    Widen{"Verified < 3 AND radius < 15 mi?"}
    Emit["Stream Results & Similar Dishes via SSE"]

    Req --> Exp --> Places --> Order --> T1
    T1 -->|"Found"| Emit
    T1 -->|"Scanned PDF/Img"| T2 --> Emit
    T1 -->|"Not found"| T3 --> Emit
    Emit --> Widen
    Widen -->|"Yes (5 -> 10 -> 15 mi cap)"| Places
```

### Key Guardrails
- **Anti-hallucination filter:** Batched `nova_grounding` responses are accepted only when `findVariantInText` matches the returned `matchedItemName` or snippet, and `sourceUrl` is accepted only if present in Bedrock's `citationsContent` array.
- **Auto-widening ladder:** Widens strictly along `[5, 10, 15]` miles when `< 3` verified matches (`confirmed_menu` or `mentioned`) exist, capped at **15 miles**.
- **Incremental loading:** First wave checks up to **18** ranked candidates; remaining candidates load via **Check more nearby spots**.

---

## 4. Repository Layout

```text
restaurant_picker/
├── package.json                  # npm workspaces + root dev/build/test/start scripts
├── .env.example                  # Local & EC2 env config (HOST, PORT, Places, Bedrock, USE_AWS_IAM_ROLE)
├── README.md                     # Quickstart, live EC2 info, scripts
├── docs/
│   └── IMPLEMENTATION_PLAN.md    # This document (architecture, live infra, roadmap)
├── deploy/
│   ├── Caddyfile                 # Automatic Let's Encrypt HTTPS + unbuffered SSE proxy
│   ├── dishmap.service           # systemd unit for Node 22 server on EC2
│   ├── nginx-dishmap.conf        # Alternative Nginx SSE-friendly reverse proxy config
│   └── ec2-redeploy.sh           # Git pull + build + systemd restart script
├── shared/
│   └── types.ts                  # Shared search, dish expansion, evidence & SSE types
├── server/
│   └── src/
│       ├── index.ts              # Express API + static client/dist SPA hosting
│       ├── config.ts             # Env config, HOST/PORT, Bedrock/Places, USE_AWS_IAM_ROLE
│       ├── core.test.ts          # 9 offline Vitest unit tests (forceMock: true)
│       ├── db/cache.ts           # Node 22 built-in SQLite DishCacheStore
│       ├── utils/{text,geo}.ts   # Diacritic normalization, Haversine, Bay Area presets
│       ├── services/
│       │   ├── bedrock.ts        # Nova Micro JSON, Nova 2 Lite OCR & nova_grounding
│       │   ├── gemini.ts         # Optional Gemini fallback
│       │   ├── dishExpander.ts   # Exact dish, cuisine & vibe craving expander
│       │   ├── places.ts         # Google Places API (New) Text Search
│       │   ├── menuFetcher.ts    # Direct HTML/PDF fetcher + WebP/PNG/JPEG magic-byte sniffing
│       │   ├── verifier.ts       # Multi-tier verification orchestrator
│       │   ├── searchEngine.ts   # Ranking, SSE streaming & 15-mi auto-widen
│       │   ├── geocode.ts        # Presets + OSM Nominatim
│       │   └── mockData.ts       # Offline Bay Area fixture dataset
│       └── routes/{search,geocode}.ts
└── client/
    └── src/
        ├── App.tsx               # Prototype 3 reversed split view (Map left, 2-col clippings right)
        ├── index.css             # Chinatown Awning & Food Zine design tokens
        ├── hooks/useDishSearch.ts
        └── components/{SearchBar,FilterBar,ProgressBanner,ResultList,RestaurantCard,MapView}.tsx
```

---

## 5. Completed Milestones & Next Steps (Post-MVP Roadmap)

### Completed
- [x] Core Bay Area dish/cuisine/vibe search backend with SSE streaming, 15-mi auto-widen, and 7-day SQLite cache
- [x] AWS Bedrock integration (`us.amazon.nova-micro-v1:0` fast expansion + `us.amazon.nova-2-lite-v1:0` multimodal OCR + `nova_grounding` with anti-hallucination guardrails)
- [x] Prototype 3 UI redesign (Chinatown Awning & Food Zine)
- [x] Offline test suite (`npm test`: 9/9 passing) & production build (`npm run build`)
- [x] Full teardown of temporary Google Cloud project (`cogent-algebra-14flp`)
- [x] Live HTTPS deployment on AWS EC2 (`https://dishmap-50-112-93-136.sslip.io`) with permanent Elastic IP & Caddy Let's Encrypt TLS

### Planned / Optional Next Steps (For Future Sessions)
1. **Model & Prompt Evaluation Framework (User-Requested Post-MVP):**
   - Build an offline/online eval harness comparing `us.amazon.nova-micro-v1:0`, `us.amazon.nova-2-lite-v1:0`, Claude/other Bedrock models, and Gemini across a curated Bay Area benchmark (exact dishes like *súp cua*, *bún bò huế*, *khao soi*, *xiao long bao*, diacritic typos, and descriptive vibes like *"something noodle soup and spicy"*), measuring latency, precision/recall, citation validity, hallucination rate, and cost per query.
2. **EC2 Hardening & Continuous Updates:**
   - Detach `AmazonEC2FullAccess` from IAM user `restaurant-picker` in AWS IAM once no longer launching instances.
   - Optionally migrate EC2 Bedrock auth from `/opt/dishmap/.env` static keys to an EC2 IAM Instance Profile (`USE_AWS_IAM_ROLE=true`) and attach SSM Session Manager for zero-SSH remote redeploys (`deploy/ec2-redeploy.sh`).
3. **Optional Future Upgrades (Only When Needed):**
   - Point a personal domain to Elastic IP `50.112.93.136` and swap the hostname in Caddyfile.
   - Swap `DishCacheStore` to Amazon RDS PostgreSQL if multi-instance scaling or user accounts/saved lists are added later.
