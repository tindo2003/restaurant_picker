# DishMap Telemetry — Admin User Guide

> **Who is this guide for?** Anyone who needs to check how DishMap is doing—no coding or engineering background needed.

DishMap has a built-in, private **Telemetry Dashboard**. It automatically tracks:
- **What people search for** and whether they find good restaurants
- **How fast** searches load
- **How much** external AI and Google Maps calls cost
- **Whether the server and backups are healthy**

It runs inside DishMap itself (no third-party analytics accounts) and never breaks the app for users.

---

## 1. Open the Dashboard (30-Second Quick Start)

1. Open your browser and go to:
   - **Production:** `https://dishmap-50-112-93-136.sslip.io/api/admin/telemetry/ui`
   - **Local testing:** `http://localhost:3001/api/admin/telemetry/ui`
2. Paste your **Admin Token** (`TELEMETRY_ADMIN_TOKEN`) into the password box and click **Unlock**.
3. Pick a time range from the dropdown at the top right (for example, **Last 7d**).

> **Tip:** Your token is only kept in the current browser tab. Closing the tab—or clicking the red **Lock** button—signs you out immediately.

---

## 2. Top Bar Controls

| Control | What it does |
| :--- | :--- |
| **Include mock** (checkbox) | Leave **unchecked** to see real user traffic only. Check it only if you want to see automated test/demo searches. |
| **Last 24h / 7d / 14d / 30d / 90d / 365d** | Changes the time window for every card, chart, and table on the page. |
| **Refresh** | Reloads the latest numbers right away. |
| **Export Eval JSON** | Downloads a JSON file of recent problem searches (zero-result searches, errors, etc.) that engineers can use to improve search quality. |
| **Lock** | Signs you out and hides the dashboard. |

---

## 3. Reading the 8 Summary Cards (At-a-Glance Health Check)

At the top of the dashboard, 8 cards summarize how DishMap is performing:

| Card | Plain-English Meaning | What "Good" Looks Like |
| :--- | :--- | :--- |
| **Searches** | Total searches in the selected window, split by where results came from: **Local** (fast built-in South Bay menu index), **Live** (real-time web/Google search), or **Backfill** (Local + Live combined). | Steady or growing traffic; mostly **Local** for South Bay searches. |
| **Zero-Result Rate** | Percentage of searches that returned **0 restaurants**, plus how often users clicked *"Check again live"*. | **Low** (ideally under 10%). Spikes mean users are searching dishes or areas DishMap couldn't match. |
| **Outbound CTR** | **Click-Through Rate**—how often a search leads a user to click a restaurant's Google Maps or Menu link. Also shows **Click@1 / Click@3** (clicks on the #1 or top-3 results) and **MRR** (0 to 1 score: higher means users clicked results near the top). | **Higher is better** (shows people liked the results they saw). |
| **Latency (p50 / p95)** | How long searches take. **p50** = typical search speed. **p95** = slowest 5% of searches. **TTFR** = *Time To First Result* (how fast the very first restaurant appears on screen). | Fast **TTFR** (users see results quickly even while more load). |
| **Est. Spend** | Estimated USD spent on Google Places and AI models (AWS Bedrock / Gemini), plus average cost per search. | Predictable and low per search (a few cents or less). |
| **Cache Hit Rate** | How often DishMap reused a previously saved answer instead of paying for a brand-new API call. | **Higher is better**—saves money and speeds up searches. |
| **Stage B Health** | Health of the AI menu checker. **Fail-closed** means the AI timed out or errored and safely refused to guess. **Widened** means DishMap expanded the search radius (e.g., 5 mi → 10 mi) to find more spots. | **0 fail-closed** (or very close to 0). |
| **Reliability** | **Abort** = user closed the page or started a new search mid-way. **Errors** = actual server/search failures. | **0% errors** (occasional aborts are normal—users change their mind while typing). |

### The Daily Chart
Right below the cards is a bar chart showing each day's activity:
- **Blue bar** = Total searches
- **Red bar** = Searches with zero results
- **Green bar** = Restaurant clicks (Maps or Menu)

Hover your mouse over any blue bar to see that day's exact search count and estimated spend.

---

## 4. The 5 Dashboard Tabs

### Tab 1: Search Explorer (Default Tab)
Shows a table of individual searches so you can see exactly what users typed and what happened.
- **Filter by problem** using the dropdown:
  - *All Searches*, *Zero Results*, *Keep & Backfill*, *Stage B Omitted / Fail-Closed*, *User Clicked Check Again Live*, *Zero Outbound Clicks*, *SSE Aborted*, or *Errors*.
- **Filter by keyword** by typing a dish (e.g., `pho` or `súp cua`) and pressing **Enter** or clicking **Filter**.
- **Columns explained:**
  - **Results (C/M/S):** `Confirmed on menu` / `Mentioned in reviews` / `Similar dish`.
  - **TTFR / Total:** Time until the first restaurant appeared / total search time.
  - **Clicks / Refresh:** How many restaurants the user clicked / whether they clicked *"Check again live"*.
- **Click any row** to open the **Trace Detail** drawer underneath. It shows every step that ran, every paid API call it triggered, and every button the user clicked afterward.

### Tab 2: Costs & Caches
- **Left table (API Spend):** Breaks down your estimated USD spend by provider and AI model/Google Places tier, with call counts and average speed.
  - **Two-step Places & Lazy Hydration:** Tier 0 reconciliation logs `$0` `places_search_ids_only` lookups alongside `$0.020` Place Details calls (`places_details_enterprise`). When users scroll, click, or filter deferred Tier 0 cards, on-demand `POST /api/places/hydrate` calls are attributed back to the parent `searchId` in both `api_usage_events` and `search_runs` (including cross-batch buffering if hydration finishes before the search row flushes, and leader-abort preservation) while respecting `x-dishmap-canary: 1` / `telemetry=0`.
- **Right panel (Cache Hit Rates):** Green progress bars showing how well each internal cache table is saving repeat API calls.

### Tab 3: Pipeline Latency
Shows the speed (**p50**, **p95**, and **Max** in milliseconds) of each internal step of a search, plus how many times each step succeeded (`ok`), hit cache (`cache`), errored (`err`), or timed out (`to`). Use this to spot which step is causing slowness.

### Tab 4: UX Funnel
Shows how users interact with the website:
- **Outbound Target:** Did users click **Google Maps** or the restaurant's **Menu/Website**?
- **Outbound Click Rank:** Are users clicking the **#1** result, **#2–3**, or scrolling further down?
- **Mobile View Split:** On phones, how often do users switch between **List** and **Map**?
- **Vibe Picker & Filter Usage:** How people respond to the *"Pick 1–3 dishes"* helper and which filters (*Open now*, *On menu only*, price chips) they actually use.

### Tab 5: System & S3 Backup
Shows server health and database backups:
- **Storage:** How much disk space telemetry is using out of its `256 MB` safety cap.
- **Buffered / Dropped:** Events waiting to save vs. events dropped if the server was ever overloaded (`Dropped: 0` is normal).
- **S3 Backup Status:** Shows whether daily backups to Amazon S3 are enabled and when the last backup succeeded.
- **Recent System Snapshots (15m):** A history taken every 15 minutes showing server memory (`RSS MB` / `Heap MB`), database sizes, and active searches (`SSE`).
- **Action buttons:**
  - **Run S3 Backup Now:** Immediately saves a compressed backup copy of the telemetry database to Amazon S3 (safe to click anytime, e.g., before a server upgrade).
  - **Prune & Rollup:** Manually runs the cleanup job that normally runs automatically every 6 hours to summarize daily totals and delete expired old rows.

---

## 5. Common Everyday Admin Tasks

### Task A: 1-Minute Daily Health Check
1. Unlock the dashboard and set the window to **Last 24h**.
2. Glance at the 8 top cards:
   - Check **Reliability** → errors should be `0`.
   - Check **Stage B Health** → fail-closed should be `0`.
   - Check **Est. Spend** → confirm no unexpected spike.
3. Open **System & S3 Backup** → confirm **Last Backup** has a green `uploaded` badge and **Storage** is well below `256 MB`.

### Task B: Investigate Why a Dish Returned No Results
1. Go to **Search Explorer**.
2. Change the filter dropdown to **Zero Results** (or type the dish name in the search box).
3. Click a row to open **Trace Detail**:
   - Check **Pipeline Spans** to see whether the radius auto-widened or if a stage timed out.
   - Check **External API Calls** to see if an AI or Places call failed.

### Task C: Check Why API Spend Went Up
1. Go to **Costs & Caches** and look at the **USD** column to see which provider/model grew.
2. Check **Cache Hit Rates** on the right—a sudden drop in cache hits means more live calls are running.
3. Check **Searches** on the top card—if traffic shifted from **Local** to **Live**, more searches were outside the South Bay local menu index.

### Task D: Share Problem Searches With Engineers
1. Pick the time window (e.g., **Last 7d**).
2. Click **Export Eval JSON** in the top bar.
3. Send the downloaded `dishmap-eval-candidates.json` file to the engineering team.

---

## 6. Privacy & Automatic Cleanup (Good to Know)

- **No personal data is stored:** No user names, emails, cookies, IP addresses, or exact GPS locations are saved. Coordinates are automatically rounded to ~0.7 miles (`0.01°`).
- **Automatic cleanup:** Every 6 hours, DishMap automatically keeps the database small:
  - Detailed click/UI events are kept for **30 days**
  - Individual search records are kept for **90 days**
  - Daily summary totals are kept for **365 days**
  - Total database size is automatically capped at **256 MB**
- **Automatic backups:** If S3 backup is configured, DishMap automatically uploads a compressed backup snapshot once every **24 hours** (`telemetry-YYYY-MM-DD.db.gz` and `telemetry-latest.db.gz`).

---

## 7. Server Setup & Troubleshooting (For Whoever Deploys DishMap)

### Minimal `.env` Setup on the Server
Add these two lines to `.env` on the EC2 server and restart DishMap:

```bash
# Required: long random secret used to unlock the Admin Dashboard
TELEMETRY_ADMIN_TOKEN=replace-with-a-long-random-secret

# Optional: enables automatic daily gzipped backups to S3
TELEMETRY_S3_BACKUP_URI=s3://your-bucket/telemetry/backups
```

Generate a strong token on Linux/macOS with:
```bash
openssl rand -hex 32
```

> **AWS IAM note:** The EC2 server's IAM role only needs `s3:PutObject` on the backup prefix (for example, `telemetry/*`). Adding `s3:GetObject` is optional and speeds up updating `telemetry-latest.db.gz`.

### Quick Troubleshooting

| What You See | Why It Happened | How to Fix |
| :--- | :--- | :--- |
| **`Auth error (503)`** or *"disabled"* | `TELEMETRY_ADMIN_TOKEN` is blank on the server (the dashboard stays locked by default for safety). | Set `TELEMETRY_ADMIN_TOKEN` in `.env` and restart the server. |
| **`Auth error (401)`** | The token you pasted doesn't match `TELEMETRY_ADMIN_TOKEN` on the server (or has extra spaces). | Re-copy the exact token from `.env` and click **Unlock** again. |
| **Dashboard shows 0 searches** | Either no real searches happened yet in that time window, or the server is running in demo/mock mode. | Try expanding the time window (e.g., **Last 30d**) or check **Include mock** if testing locally. |
| **`S3 backup failed` red banner** | Either `TELEMETRY_S3_BACKUP_URI` is missing/wrong, or the server's AWS role lacks `s3:PutObject` permission on that S3 path. | Verify `TELEMETRY_S3_BACKUP_URI` and AWS IAM permissions, then click **Run S3 Backup Now** to retest. |
