# DishMap Bay Area — Dish-First Restaurant Finder

A single-page web app for finding Bay Area restaurants that actually serve a **specific dish** (like *súp cua*, *bún bò huế*, *khao soi*, or *xiao long bao*), a **broad cuisine**, or a **descriptive dish vibe** (like *"something noodle soup and spicy"*) within a straight-line radius ($N$ miles).

- **Live HTTPS App (AWS EC2):** https://dishmap-50-112-93-136.sslip.io
- **Architecture & Roadmap:** See [docs/IMPLEMENTATION_PLAN.md](./docs/IMPLEMENTATION_PLAN.md)

## Why This Exists

Google Maps searches restaurants by category and business name rather than structured menu items—leaving you to dig through menu photos across dozens of Vietnamese restaurants just to see who serves *súp cua* (often listed locally as *Soup Măng Cua* or *Crab & Asparagus Soup*). DishMap expands multilingual/diacritic dish names and vibes, enforces your straight-line radius, verifies restaurant websites, PDFs, scanned menu images, and live web mentions, and streams back verified matches with evidence snippets and direct source links.

## Features

- **Exact dish, cuisine, or descriptive vibe queries:** Handles Vietnamese/Unicode diacritics (`súp cua` ↔ `sup cua` ↔ `súp măng cua` ↔ `Crab & Asparagus Soup`), natural modifiers (`with quail egg`, `spicy`, `open late`), and descriptive cravings (`something noodle soup and spicy`).
- **Two-tier verified evidence:** Surfaces **Confirmed on menu** and **Mentioned in reviews / posts** with clickable source links; close culinary cousins appear in a separate **Similar dishes nearby** section when exact matches are scarce (`< 3`), and unverified nearby spots stay collapsed.
- **Straight-line radius + 15-mile auto-widening:** Enforces Haversine straight-line distance visualized on an interactive Leaflet + OpenStreetMap map; automatically widens along `[5, 10, 15]` mi if fewer than 3 verified matches are found inside a tighter radius.
- **Prototype 3 UI (Chinatown Awning & Food Zine):** High-contrast chalk/ink/awning-orange/cab-yellow/jade design with a reversed split view (interactive map on the left, 2-column dish-first clippings on the right).
- **Minimal-cost AWS-first architecture:**
  - **Maps & Geocoding:** Leaflet + OpenStreetMap (`tile.openstreetmap.org`) + Browser Geolocation + OSM Nominatim (**\$0, no API key**).
  - **Restaurant Discovery:** Google Places API (New) `Text Search` with strict photo-free FieldMask (zero Places Photo charges).
  - **Fast Dish/Vibe Expansion & Snippet Parsing:** **AWS Bedrock (`us.amazon.nova-micro-v1:0`)** (~480 ms, covered by AWS credits, falls back to Nova 2 Lite).
  - **Scanned Menu OCR & Live Web Grounding:** **AWS Bedrock (`us.amazon.nova-2-lite-v1:0`)** with magic-byte image sniffing (`WebP`/`PNG`/`JPEG`/PDF) and batched `nova_grounding` web search (3 restaurants per batch, deterministic anti-hallucination variant filter + strict `citationsContent`-only URL validation).
  - **Optional Fallback:** Gemini API (`GEMINI_API_KEY`) is optional and not required when Bedrock `nova_grounding` is configured.
  - **Built-in SQLite Cache (`data/cache.db`):** Node 22 native `node:sqlite` (`DatabaseSync`), 7-day TTL + discreet **Check again live** cache-bypass control.

## Quick Start (Local Development)

Requires **Node.js 22+** (for built-in `node:sqlite`).

```bash
npm install
cp .env.example .env
npm run dev
```

Open `http://127.0.0.1:5173`. By default `USE_MOCK_DATA=true`, so you can immediately explore Bay Area searches (e.g. `súp cua` or `something noodle soup and spicy`) with zero API spend.

## Switching to Live Bay Area Verification

Edit `.env` (gitignored) and set `USE_MOCK_DATA=false` alongside your credentials:

1. **Google Places API (New):** Enable Places API (New) in Google Cloud Console and set `GOOGLE_PLACES_API_KEY`.
2. **AWS Bedrock (`us-west-2`):** Ensure IAM permissions for `bedrock:InvokeModel` on `us.amazon.nova-micro-v1:0` and `us.amazon.nova-2-lite-v1:0` plus `bedrock:InvokeTool` on `amazon.nova_grounding`. Configure either `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`, `AWS_PROFILE`, or `USE_AWS_IAM_ROLE=true` on EC2 with an IAM Instance Profile.
3. **Gemini API (Optional):** Only needed if you want Google Search Grounding fallback without Bedrock `nova_grounding`.

## AWS EC2 Production Deployment

The live app runs on a single Ubuntu 24.04 ARM64 EC2 instance in `us-west-2` with zero external database cost:

- **Instance:** `i-097c6f8a89623e58b` (`t4g.small`, 16 GB `gp3`, IMDSv2 required)
- **Elastic IP:** `50.112.93.136` (`eipalloc-05e9d24c8769d6bd0`)
- **Security Group:** `sg-0823f929130159865` (`dishmap-sg`, TCP `80` & `443` open, SSH `22` closed)
- **Reverse Proxy & TLS:** Caddy ([deploy/Caddyfile](./deploy/Caddyfile)) with automatic Let's Encrypt HTTPS (`https://dishmap-50-112-93-136.sslip.io`) and `flush_interval -1` for unbuffered SSE streaming.
- **Process Manager:** `systemd` ([deploy/dishmap.service](./deploy/dishmap.service)) serving the built SPA and API on `127.0.0.1:3001`, backed by SQLite at `/opt/dishmap/data/cache.db`.
- **Redeploy Helper:** [deploy/ec2-redeploy.sh](./deploy/ec2-redeploy.sh) (also includes [deploy/nginx-dishmap.conf](./deploy/nginx-dishmap.conf) if you ever prefer Nginx).

## Scripts

- `npm run dev` — Starts both Express API (`127.0.0.1:3001`) and Vite SPA (`127.0.0.1:5173`).
- `npm run test` — Runs unit tests (`server/src/core.test.ts`, offline mock-forced).
- `npm run build` — Type-checks and builds both `server` and `client`.
- `npm start` — Runs the compiled production server (serves `client/dist` + `/api/*`).
