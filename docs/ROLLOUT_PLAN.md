# DishMap Production Rollout Plan (Approved — Final)

## Goal Description

Fix two minor client UI quirks directly on `main`, then deploy `main` (`95d7ea0` + UI polish commit) to the live EC2 instance (`https://dishmap-50-112-93-136.sslip.io/`) and activate the **Tier 0 Santa Clara County Local Menu Index** backed by `s3://dishmap-menu-index-236553837104/scc-menus-compact.db` (`323.2 MB`, ETag `442e93e6159ffef601c63f6c5dbcd2ea`).

### Finalized Decisions (Aligned via `/grill-me`)
| Decision | Final Choice |
| :--- | :--- |
| **Deploy Mechanism** | In-place `cloud-init` stop/start on `i-097c6f8a89623e58b` (~2–3 min downtime; preserves `.env`, `cache.db`, Caddy TLS certs) |
| **Release Scope** | Fix two client UI quirks first (vibe-picker radius slider sync + filter chip hover/active styling), then deploy |
| **Git Workflow** | Commit and push directly to `main` (no PR) |
| **Backup & Rollback** | Lightweight in-place rollback (`.env` + `cache.db` backup on disk; auto-rollback in-place to previous commit on build/startup failure; if S3 sync degrades to live mode, leave stamp unwritten and report) |
| **SQLite `cache.db`** | Keep existing `/opt/dishmap/data/cache.db` intact (`hyde_cache` and `restaurant_place_links` are additive) |
| **Host Hardening** | Standard rollout + light runtime safeguards (`NODE_OPTIONS="--max-old-space-size=1024"`, disk check, RSS/memory verification after S3 load; no extra infra) |
| **Rollout Timing** | Execute immediately upon approval |

---

## Proposed Changes

### 1. Client UI Quirk Fixes (Direct Commit to `main`)

#### [MODIFY] [useDishSearch.ts](../client/src/hooks/useDishSearch.ts)
- Allow `confirmVibeSelection(radiusOverride?)`, `searchVibeAsLiteral(radiusOverride?)`, and `refreshVibeIdeas(radiusOverride?)` to accept the current slider radius (`radiusMiles`) so adjustments made while the **"Pick 1–3 dishes"** vibe picker is open take effect immediately on submit instead of using the stale `pendingParams.radiusMiles`.

#### [MODIFY] [App.tsx](../client/src/App.tsx)
- Update `effectiveRadius` to `state.hasSearched && !state.vibePicker ? state.effectiveRadiusMiles : radiusMiles` so dragging the radius slider while on the vibe-picker screen updates the map circle and mobile tab readout live.
- Pass `radiusMiles` through `onConfirmVibeSelection`, `onSearchVibeAsLiteral`, and `onRefreshVibeIdeas`.

#### [MODIFY] [index.css](../client/src/index.css)
- Keep `.zine-chip.yellow.active` cab-yellow (`var(--cab)`) with bold text and a crisp `2px 2px 0 var(--ink)` shadow.
- Change inactive `.zine-chip.yellow:hover:not(.active)` to a subtle warm neutral (`#f2efe8`) so toggling a filter chip (`On menu only`, `Open now`, `$`, `$$`, `$$$`) off immediately looks inactive even while hovered/focused.

---

### 2. Local Pre-Flight Verification & Push to `main`

1. Run `npm ci`, `npm run test` (`25/25` server tests), and `npm run build` (`server/` + `client/`).
2. Commit the client UI fixes cleanly and push directly to `origin/main`. Record the exact target short SHA (`$TARGET_SHA`) for the `cloud-init` stamp.

---

### 3. In-Place EC2 Rollout (`i-097c6f8a89623e58b`, `us-west-2`)

1. **Stop** `i-097c6f8a89623e58b` (`ec2:StopInstances`) and wait until `stopped`.
2. **Set `userData`** (`ec2:ModifyInstanceAttribute`) with multipart `cloud-init` (`scripts-user: always`) executing:
   - Pre-flight disk & memory printout (`df -h /`, `free -m`).
   - Record current commit (`PREV_SHA`) and back up `/opt/dishmap/.env` and `/opt/dishmap/data/cache.db`.
   - `git remote set-url origin https://github.com/tuenghile/restaurant_picker.git`, `git fetch --depth 1 origin main`, `git reset --hard origin/main`.
   - `NODE_OPTIONS="--max-old-space-size=1024" npm ci && npm run build`.
   - Idempotently set `LOCAL_MENU_DB_S3_URI=s3://dishmap-menu-index-236553837104/scc-menus-compact.db` in `/opt/dishmap/.env` (and clear any `LOCAL_MENU_DB_PATH=none|false`).
   - `systemctl restart dishmap` and poll `http://127.0.0.1:3001/api/health` for up to 120 s (to cover intra-region 323.2 MB S3 download).
   - **Auto-rollback trap on build or startup failure:** If `npm ci`, `npm run build`, or `/api/health` fails, automatically restore `.env.bak`, `git fetch --depth 1 origin "$PREV_SHA" && git reset --hard "$PREV_SHA"`, rebuild, and restart `dishmap` so production never stays broken.
   - **S3 degradation guard:** Verify `localIndex.enabled === true` in `/api/health`. If `ok: true` but `localIndex.enabled !== true`, keep the server running in graceful live-fallback mode, leave `$STAMP` unwritten, and log `journalctl -u dishmap` so we can diagnose and fix.
   - Print post-rollout `df -h /`, `free -m`, `ps` RSS of `dishmap`, and `ls -lh /opt/dishmap/data/`, then write `$STAMP`.
3. **Start** `i-097c6f8a89623e58b` (`ec2:StartInstances`) and wait for boot + rollout completion via `ec2:GetConsoleOutput`.

---

## Verification Plan

### Automated Tests (Local Pre-Flight)
```bash
npm ci
npm run test
npm run build
```

### Live Production Verification (Post-Rollout)
1. **`/api/health` (`https://dishmap-50-112-93-136.sslip.io/api/health`):**
   - `ok: true`, `mockMode: false`, `providers.googlePlaces: true`, `providers.awsBedrock: true`.
   - `localIndex.enabled: true` (`restaurantCount: 2288`, `dishCount: 126643`, `embeddedDishCount: 126643`, Santa Clara County `bounds`).
   - `localIndexSync.status: "downloaded"` (or `"up_to_date"`), `etag: "442e93e6159ffef601c63f6c5dbcd2ea"`.
2. **Live Browser E2E:**
   - **San Jose exact dish (`súp cua`, 5 mi):** Mode Tag = **`South Bay Menu Index`**, instant local results, grounded dish filter chips, hydrated ratings/hours.
   - **San Jose descriptive vibe (`something noodle soup and spicy`, 5 mi):** Choice C3 instant results (no 2-step vibe picker pause) + clickable grounded dish filter chips (`All (N)` + dish chips).
   - **San Francisco out-of-coverage fallback (`something noodle soup and spicy`, SF):** Opens 2-step **"Pick 1–3 dishes"** vibe picker + runs `Live menu check`.
   - **UI Fix 1 verification:** On the SF vibe-picker screen, change radius slider (e.g. `5 mi` → `8 mi`), confirm map circle updates live and submitting searches `8 mi`.
   - **UI Fix 2 verification:** Toggle `Open now` / `On menu only` on then off and verify the inactive chip no longer looks cab-yellow while hovered/focused.
3. **EC2 Console Logs (`ec2:GetConsoleOutput`):**
   - Verify clean rollout completion, remaining disk space on `/`, and healthy Node RSS on `t4g.small`.
