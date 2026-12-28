# DishMap Bay Area — Dish-First Restaurant Finder

A lightweight local single-page web app for finding Bay Area restaurants that actually serve a **specific dish** (like *súp cua*, *bún bò huế*, *khao soi*, or *xiao long bao*), a **broad cuisine**, or a **descriptive dish vibe** (like *"something noodle soup and spicy"*) within a straight-line radius ($N$ miles).

## Why This Exists

Google Maps searches restaurants by category and business name rather than structured menu items—leaving you to dig through menu photos across dozens of Vietnamese restaurants just to see who serves *súp cua* (or lists it as *Crab & Asparagus Soup*). DishMap expands multilingual/diacritic dish names and vibes, enforces your straight-line radius, checks restaurant websites/PDFs/scanned menus and web mentions, and streams back verified matches with evidence snippets and direct source links.

## Features

- **Exact dish, cuisine, or descriptive vibe queries:** Handles Vietnamese/Unicode diacritics (`súp cua` ↔ `sup cua` ↔ `Crab & Asparagus Soup`), natural modifiers (`with quail egg`, `spicy`, `open late`), and descriptive cravings (`something noodle soup and spicy`).
- **Two-tier verified evidence:** Surfaces both **Confirmed on Menu** (green) and **Mentioned in Reviews / Posts** (amber) with clickable source links; close culinary cousins appear in a separate **Similar dishes** section when exact matches are scarce, and unverified nearby spots stay collapsed.
- **Straight-line radius + 15-mile auto-widening:** Enforces Haversine straight-line distance visualized on an interactive Leaflet map; automatically widens step-by-step up to a **15-mile cap** if fewer than 3 verified matches are found inside a tight radius.
- **Minimal-cost local architecture:**
  - **Maps & Geocoding:** Leaflet + OpenStreetMap / CARTO + Nominatim (**\$0, no API key**).
  - **Restaurant Discovery:** Google Places API (New) `Text Search` with strict photo-free FieldMask (~500 free searches/month inside GCP's 1,000 free Enterprise+Atmosphere monthly quota).
  - **Dish Expansion, Menu Text Extraction & Scanned PDF/Image OCR:** **AWS Bedrock (`Amazon Nova 2 Lite`)** (covered by AWS credits; falls back to Gemini if AWS credentials aren't configured).
  - **Web / Yelp / Delivery / Reddit Fallback:** **Gemini API** with Google Search Grounding (batched 5 restaurants per call).
  - **Silent SQLite Cache (`data/cache.db`):** 7-day TTL behind the scenes + a discreet **Refresh live** button to bypass cache on demand.

## Quick Start (Zero-Quota Demo Mode)

```bash
npm install
cp .env.example .env
npm run dev
```

Open `http://localhost:5173`. By default `USE_MOCK_DATA=true`, so you can immediately explore Bay Area searches (e.g. `súp cua` or `something noodle soup and spicy` around San Jose, Milpitas, SF, Oakland) with zero API spend.

## Switching to Live Bay Area Verification

Edit `.env` (gitignored) and set `USE_MOCK_DATA=false` alongside your local credentials:

1. **Google Places API (New):** Enable Places API (New) in Google Cloud Console (set a low monthly budget alert, e.g., \$5), and paste `GOOGLE_PLACES_API_KEY`.
2. **AWS Bedrock (`Amazon Nova 2 Lite`):** Ensure Bedrock access to `us.amazon.nova-2-lite-v1:0` in `us-west-2` (or your preferred region) and either set `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` in `.env` or use your local `aws configure` profile (`AWS_PROFILE`).
3. **Gemini API:** Create a key in Google AI Studio and paste `GEMINI_API_KEY` for batched Google Search Grounding fallback (checks Yelp, DoorDash/UberEats/Fantuan menus, and Bay Area Reddit threads).

## Scripts

- `npm run dev` — Starts both Express API (`localhost:3001`) and Vite SPA (`localhost:5173`).
- `npm run test` — Runs unit tests (diacritic normalization, Haversine distance, 15-mile auto-widen steps, candidate ranking, vibe expansion, and SQLite cache TTL).
- `npm run build` — Type-checks and builds both `server` and `client`.
