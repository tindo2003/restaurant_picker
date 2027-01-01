/**
 * Zero-dependency, self-contained HTML/CSS/SVG/JS Admin Telemetry Dashboard.
 * Contains ZERO telemetry data in the initial HTML shell: requires the operator's
 * `TELEMETRY_ADMIN_TOKEN` (stored only in browser `sessionStorage`) to fetch live
 * data from `/api/admin/telemetry/*` via `Authorization: Bearer`.
 */
export function renderTelemetryAdminHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>DishMap Telemetry</title>
<style>
  :root {
    --bg: #0f1117;
    --panel: #171b24;
    --panel-alt: #1e2430;
    --border: #2a3242;
    --text: #e6ebf5;
    --muted: #93a0b8;
    --accent: #f59e0b;
    --green: #10b981;
    --red: #ef4444;
    --blue: #3b82f6;
    --purple: #a855f7;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: var(--sans);
    font-size: 14px;
    line-height: 1.45;
  }
  header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 14px 20px;
    background: var(--panel);
    border-bottom: 1px solid var(--border);
    position: sticky;
    top: 0;
    z-index: 20;
  }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 16px; }
  .brand .pill { background: rgba(245,158,11,0.16); color: var(--accent); padding: 2px 8px; border-radius: 999px; font-size: 11px; font-family: var(--mono); }
  .controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  select, input, button {
    background: var(--panel-alt);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 6px 10px;
    font-size: 13px;
    font-family: inherit;
  }
  button { cursor: pointer; font-weight: 600; }
  button:hover { border-color: var(--accent); }
  button.primary { background: var(--accent); color: #111; border-color: var(--accent); }
  button.primary:hover { filter: brightness(1.06); }
  button.danger { border-color: rgba(239,68,68,0.5); color: #fca5a5; }
  main { max-width: 1440px; margin: 0 auto; padding: 18px 20px 48px; }
  .auth-box {
    max-width: 440px;
    margin: 72px auto;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 24px;
  }
  .auth-box h2 { margin: 0 0 8px; font-size: 18px; }
  .auth-box p { margin: 0 0 16px; color: var(--muted); font-size: 13px; }
  .auth-row { display: flex; gap: 8px; }
  .auth-row input { flex: 1; }
  .err { color: #fca5a5; font-size: 12px; margin-top: 8px; }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
    gap: 12px;
    margin-bottom: 18px;
  }
  .card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 14px;
  }
  .kpi-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
  .kpi-val { font-size: 24px; font-weight: 700; margin: 4px 0 2px; font-family: var(--mono); }
  .kpi-sub { font-size: 12px; color: var(--muted); }
  .tabs { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 16px; border-bottom: 1px solid var(--border); padding-bottom: 10px; }
  .tab { background: transparent; border: 1px solid transparent; color: var(--muted); padding: 6px 12px; border-radius: 6px; }
  .tab.active { background: var(--panel-alt); color: var(--text); border-color: var(--border); }
  .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(420px, 1fr)); gap: 14px; margin-bottom: 16px; }
  .section-title { font-size: 14px; font-weight: 700; margin: 0 0 10px; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { color: var(--muted); font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; }
  tr.clickable:hover { background: rgba(255,255,255,0.03); cursor: pointer; }
  .mono { font-family: var(--mono); }
  .badge { display: inline-block; padding: 2px 6px; border-radius: 4px; font-size: 11px; font-family: var(--mono); font-weight: 600; }
  .b-ok { background: rgba(16,185,129,0.16); color: #6ee7b7; }
  .b-warn { background: rgba(245,158,11,0.16); color: #fcd34d; }
  .b-err { background: rgba(239,68,68,0.16); color: #fca5a5; }
  .b-info { background: rgba(59,130,246,0.16); color: #93c5fd; }
  .bar-track { width: 100%; height: 8px; background: var(--panel-alt); border-radius: 4px; overflow: hidden; }
  .bar-fill { height: 100%; background: var(--accent); border-radius: 4px; }
  .bar-fill.green { background: var(--green); }
  .bar-fill.blue { background: var(--blue); }
  .toolbar { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; align-items: center; }
  .drawer {
    margin-top: 14px;
    background: var(--panel-alt);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 16px;
  }
  .hidden { display: none !important; }
  .muted { color: var(--muted); }
  .svg-wrap { width: 100%; overflow-x: auto; }
  pre { background: #0b0e14; padding: 10px; border-radius: 6px; overflow-x: auto; font-family: var(--mono); font-size: 11.5px; margin: 6px 0 0; }
</style>
</head>
<body>
<header>
  <div class="brand">
    <span>DishMap Telemetry</span>
    <span class="pill">1st-Party SQLite + S3</span>
  </div>
  <div id="top-controls" class="controls hidden">
    <label style="display:flex;align-items:center;gap:4px;font-size:12px;color:var(--muted)">
      <input id="include-mock" type="checkbox" /> Include mock
    </label>
    <select id="days-select" aria-label="Time window">
      <option value="1">Last 24h</option>
      <option value="7" selected>Last 7d</option>
      <option value="14">Last 14d</option>
      <option value="30">Last 30d</option>
      <option value="90">Last 90d</option>
      <option value="365">Last 365d</option>
    </select>
    <button id="btn-refresh" type="button">Refresh</button>
    <button id="btn-export-eval" type="button" class="primary">Export Eval JSON</button>
    <button id="btn-logout" type="button" class="danger">Lock</button>
  </div>
</header>

<main>
  <div id="action-banner" class="card hidden" style="margin-bottom:12px;border-color:rgba(239,68,68,0.5);color:#fca5a5"></div>
  <section id="auth-view" class="auth-box">
    <h2>Admin Telemetry Access</h2>
    <p>Enter your <code>TELEMETRY_ADMIN_TOKEN</code> bearer secret. Stored only in browser <code>sessionStorage</code>.</p>
    <form id="auth-form" class="auth-row">
      <input id="token-input" type="password" placeholder="Bearer token..." autocomplete="off" required />
      <button type="submit" class="primary">Unlock</button>
    </form>
    <div id="auth-error" class="err"></div>
  </section>

  <section id="dash-view" class="hidden">
    <div id="kpi-grid" class="kpi-grid"></div>

    <div class="card" style="margin-bottom:16px">
      <div class="section-title">
        <span>Daily Searches, Zero-Results &amp; Outbound Clicks</span>
        <span id="daily-legend" class="muted mono" style="font-size:11px"></span>
      </div>
      <div id="daily-chart" class="svg-wrap"></div>
    </div>

    <div class="tabs" role="tablist">
      <button class="tab active" data-tab="searches" type="button">Search Explorer</button>
      <button class="tab" data-tab="costs" type="button">Costs &amp; Caches</button>
      <button class="tab" data-tab="latency" type="button">Pipeline Latency</button>
      <button class="tab" data-tab="funnel" type="button">UX Funnel</button>
      <button class="tab" data-tab="health" type="button">System &amp; S3 Backup</button>
    </div>

    <div id="tab-searches" class="tab-panel">
      <div class="card">
        <div class="toolbar">
          <select id="problem-filter">
            <option value="all">All Searches</option>
            <option value="zero_results">Zero Results</option>
            <option value="backfill">Keep &amp; Backfill</option>
            <option value="stage_b_issue">Stage B Omitted / Fail-Closed</option>
            <option value="refresh_live">User Clicked Check Again Live</option>
            <option value="no_click">Zero Outbound Clicks</option>
            <option value="aborted">SSE Aborted</option>
            <option value="error">Errors</option>
          </select>
          <input id="query-filter" type="search" placeholder="Filter query text..." />
          <button id="btn-apply-filter" type="button">Filter</button>
          <span id="search-count" class="muted mono" style="margin-left:auto"></span>
        </div>
        <div style="overflow-x:auto">
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>Query</th>
                <th>Source</th>
                <th>Results (C/M/S)</th>
                <th>Stage B</th>
                <th>TTFR / Total</th>
                <th>Est. Cost</th>
                <th>Clicks / Refresh</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody id="searches-tbody"></tbody>
          </table>
        </div>
        <div id="search-detail" class="drawer hidden"></div>
      </div>
    </div>

    <div id="tab-costs" class="tab-panel hidden">
      <div class="grid-2">
        <div class="card">
          <div class="section-title"><span>API Spend by Provider &amp; Model / SKU</span></div>
          <div style="overflow-x:auto">
            <table>
              <thead><tr><th>Provider / Op</th><th>Model / SKU</th><th>Calls</th><th>Tokens (In/Out)</th><th>USD</th><th>Avg ms</th></tr></thead>
              <tbody id="costs-tbody"></tbody>
            </table>
          </div>
        </div>
        <div class="card">
          <div class="section-title"><span>Cache Hit Rates (cache.db Tables)</span></div>
          <div id="cache-bars"></div>
        </div>
      </div>
    </div>

    <div id="tab-latency" class="tab-panel hidden">
      <div class="card">
        <div class="section-title"><span>Stage Latency Percentiles (ms)</span></div>
        <div style="overflow-x:auto">
          <table>
            <thead><tr><th>Stage</th><th>Count</th><th>p50 ms</th><th>p95 ms</th><th>Max ms</th><th>Statuses</th></tr></thead>
            <tbody id="latency-tbody"></tbody>
          </table>
        </div>
      </div>
    </div>

    <div id="tab-funnel" class="tab-panel hidden">
      <div class="grid-2">
        <div class="card">
          <div class="section-title"><span>Outbound Clicks &amp; Rank Distribution</span></div>
          <div id="funnel-outbound"></div>
        </div>
        <div class="card">
          <div class="section-title"><span>Vibe Picker, Filters &amp; Client Events</span></div>
          <div id="funnel-events"></div>
        </div>
      </div>
    </div>

    <div id="tab-health" class="tab-panel hidden">
      <div class="grid-2">
        <div class="card">
          <div class="section-title">
            <span>EC2 Runtime &amp; Storage</span>
            <div style="display:flex;gap:6px">
              <button id="btn-backup-now" type="button" class="primary">Run S3 Backup Now</button>
              <button id="btn-prune-now" type="button">Prune &amp; Rollup</button>
            </div>
          </div>
          <div id="health-summary"></div>
          <div id="backup-status" style="margin-top:12px"></div>
        </div>
        <div class="card">
          <div class="section-title"><span>Recent System Snapshots (15m)</span></div>
          <div style="overflow-x:auto">
            <table>
              <thead><tr><th>Time</th><th>RSS MB</th><th>Heap MB</th><th>cache / menu / tel MB</th><th>SSE</th><th>Dropped</th></tr></thead>
              <tbody id="snapshots-tbody"></tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  </section>
</main>

<script>
(function() {
  const TOKEN_KEY = 'dishmap_telemetry_admin_token';
  const $ = (id) => document.getElementById(id);

  function getToken() { return sessionStorage.getItem(TOKEN_KEY) || ''; }
  function setToken(t) { sessionStorage.setItem(TOKEN_KEY, t); }
  function clearToken() { sessionStorage.removeItem(TOKEN_KEY); }

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }
  function pct(n) { return (Number(n || 0) * 100).toFixed(1) + '%'; }
  function usd(n) { return '$' + Number(n || 0).toFixed(4); }
  function ms(n) { return n === null || n === undefined ? '-' : Math.round(Number(n)) + ' ms'; }
  function fmtTime(ts) { return new Date(ts).toLocaleString([], { month:'short', day:'numeric', hour:'2-digit', minute:'2-digit', second:'2-digit' }); }

  function showError(msg) {
    const b = $('action-banner');
    if (!msg) { b.classList.add('hidden'); b.textContent = ''; return; }
    b.textContent = msg;
    b.classList.remove('hidden');
  }

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      ...opts,
      headers: {
        'Authorization': 'Bearer ' + getToken(),
        ...(opts.headers || {}),
      },
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) {
      clearToken();
      throw new Error(body.error || 'Auth error (401)');
    }
    if (res.status === 503) {
      throw new Error(body.error || 'Auth error (503)');
    }
    if (!res.ok) {
      throw new Error(body.error || ('HTTP ' + res.status));
    }
    return body;
  }

  function renderDailyChart(series) {
    const el = $('daily-chart');
    if (!series || series.length === 0) {
      el.innerHTML = '<div class="muted">No searches recorded in this window yet.</div>';
      return;
    }
    const W = Math.max(640, series.length * 46);
    const H = 170;
    const padL = 36, padB = 26, padT = 14, padR = 14;
    const maxV = Math.max(1, ...series.map((d) => d.searches));
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const step = plotW / series.length;
    const barW = Math.max(8, Math.min(24, step * 0.48));

    let bars = '';
    series.forEach((d, i) => {
      const x = padL + i * step + (step - barW) / 2;
      const hTotal = (d.searches / maxV) * plotH;
      const hZero = (d.zeroResults / maxV) * plotH;
      const hClick = (Math.min(d.outboundClicks, maxV) / maxV) * plotH;
      bars += '<rect x="' + x.toFixed(1) + '" y="' + (padT + plotH - hTotal).toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + hTotal.toFixed(1) + '" fill="#3b82f6" rx="2"><title>' + esc(d.day) + ': ' + d.searches + ' searches, $' + Number(d.costUsd).toFixed(4) + '</title></rect>';
      if (hZero > 0) {
        bars += '<rect x="' + x.toFixed(1) + '" y="' + (padT + plotH - hZero).toFixed(1) + '" width="' + (barW * 0.45).toFixed(1) + '" height="' + hZero.toFixed(1) + '" fill="#ef4444" rx="1"></rect>';
      }
      if (hClick > 0) {
        bars += '<rect x="' + (x + barW * 0.55).toFixed(1) + '" y="' + (padT + plotH - hClick).toFixed(1) + '" width="' + (barW * 0.45).toFixed(1) + '" height="' + hClick.toFixed(1) + '" fill="#10b981" rx="1"></rect>';
      }
      bars += '<text x="' + (x + barW / 2).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" fill="#93a0b8" font-size="10" font-family="monospace">' + esc(d.day.slice(5)) + '</text>';
    });
    $('daily-legend').textContent = 'Blue=Searches  Red=Zero-Res  Green=Clicks (max ' + maxV + ')';
    el.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="' + H + '">' +
      '<line x1="' + padL + '" y1="' + (padT + plotH) + '" x2="' + (W - padR) + '" y2="' + (padT + plotH) + '" stroke="#2a3242" />' +
      '<text x="' + (padL - 6) + '" y="' + (padT + 8) + '" text-anchor="end" fill="#93a0b8" font-size="10" font-family="monospace">' + maxV + '</text>' +
      bars + '</svg>';
  }

  function renderOverview(ov) {
    const q = ov.quality, l = ov.latency, c = ov.cost;
    const mockNote = ov.mockSearchesExcluded > 0 ? ' (' + ov.mockSearchesExcluded + ' mock hidden)' : '';
    const cards = [
      ['Searches', ov.totalSearches, 'Local ' + ov.sourceBreakdown.local_index + ' · Live ' + ov.sourceBreakdown.live_pipeline + ' · Backfill ' + ov.sourceBreakdown.hybrid_backfill + mockNote],
      ['Zero-Result Rate', pct(q.zeroResultRate), q.zeroResultCount + ' zero-hit · ' + pct(q.refreshLiveRate) + ' live-refresh'],
      ['Outbound CTR', pct(q.outboundCtr), 'Click@1 ' + pct(q.clickAt1Rate) + ' · Click@3 ' + pct(q.clickAt3Rate) + ' · MRR ' + Number(q.mrr).toFixed(2)],
      ['Latency (p50 / p95)', ms(l.totalP50Ms) + ' / ' + ms(l.totalP95Ms), 'TTFR p50 ' + ms(l.ttfrP50Ms) + ' · p95 ' + ms(l.ttfrP95Ms)],
      ['Est. Spend', usd(c.totalCostUsd), usd(c.avgCostPerSearchUsd) + ' / search'],
      ['Cache Hit Rate', pct(c.cacheHitRate), c.cacheHits + ' hits / ' + c.cacheMisses + ' misses'],
      ['Stage B Health', q.stageBFailClosedCount + ' fail-closed', q.stageBOmittedRuns + ' runs w/ omissions · ' + pct(q.widenedRate) + ' widened'],
      ['Reliability', pct(l.abortRate) + ' abort', l.errorCount + ' stream (' + pct(l.errorRate) + ') · ' + (l.stageErrorCount || 0) + ' stage · ' + (l.apiErrorCount || 0) + ' API err'],
    ];
    $('kpi-grid').innerHTML = cards.map(([label, val, sub]) =>
      '<div class="card"><div class="kpi-label">' + esc(label) + '</div><div class="kpi-val">' + esc(val) + '</div><div class="kpi-sub">' + esc(sub) + '</div></div>'
    ).join('');
    renderDailyChart(ov.dailySeries);

    const cacheEntries = Object.entries(c.cacheByTable || {});
    $('cache-bars').innerHTML = cacheEntries.length === 0
      ? '<div class="muted">No cache lookups yet.</div>'
      : cacheEntries.map(([tbl, st]) => {
          const total = (st.hits || 0) + (st.misses || 0);
          const rate = total > 0 ? (st.hits / total) * 100 : 0;
          return '<div style="margin-bottom:10px"><div style="display:flex;justify-content:space-between;font-size:12px"><span class="mono">' + esc(tbl) + '</span><span class="mono muted">' + rate.toFixed(1) + '% (' + st.hits + '/' + total + ')</span></div><div class="bar-track"><div class="bar-fill green" style="width:' + rate.toFixed(1) + '%"></div></div></div>';
        }).join('');
  }

  async function loadSearches() {
    try {
      const days = $('days-select').value;
      const includeMock = $('include-mock').checked ? 'true' : 'false';
      const problem = $('problem-filter').value;
      const q = $('query-filter').value.trim();
      const data = await api('/api/admin/telemetry/searches?days=' + days + '&includeMock=' + includeMock + '&problem=' + encodeURIComponent(problem) + '&q=' + encodeURIComponent(q) + '&limit=50');
      $('search-count').textContent = data.items.length + ' of ' + data.total + ' searches';
      $('searches-tbody').innerHTML = data.items.length === 0
        ? '<tr><td colspan="9" class="muted">No matching searches.</td></tr>'
        : data.items.map((r) => {
            const status = r.error_code ? '<span class="badge b-err">' + esc(r.error_code) + '</span>'
              : r.aborted ? '<span class="badge b-warn">aborted</span>'
              : '<span class="badge b-ok">ok</span>';
            const sb = r.stage_b_failed_closed ? '<span class="badge b-err">fail-closed</span>'
              : r.stage_b_omitted > 0 ? '<span class="badge b-warn">omit:' + r.stage_b_omitted + '</span>'
              : r.stage_b_candidates > 0 ? '<span class="mono">' + r.stage_b_candidates + '</span>' : '-';
            return '<tr class="clickable" data-sid="' + esc(r.search_id) + '">' +
              '<td class="mono">' + esc(fmtTime(r.created_at)) + '</td>' +
              '<td><strong>' + esc(r.query_raw) + '</strong><div class="muted mono" style="font-size:11px">' + esc(r.preset_id || ((r.lat_round ?? '') + ',' + (r.lng_round ?? ''))) + ' · ' + r.requested_radius_mi + '→' + r.effective_radius_mi + 'mi</div></td>' +
              '<td><span class="badge b-info">' + esc(r.search_source) + '</span></td>' +
              '<td class="mono">' + r.confirmed_count + ' / ' + r.mentioned_count + ' / ' + r.similar_count + '</td>' +
              '<td>' + sb + '</td>' +
              '<td class="mono">' + ms(r.ttfr_ms) + ' / ' + ms(r.total_ms) + '</td>' +
              '<td class="mono">' + usd(r.est_cost_usd) + '</td>' +
              '<td class="mono">' + (r.outbound_clicks || 0) + ' / ' + (r.refresh_clicks || 0) + '</td>' +
              '<td>' + status + '</td>' +
            '</tr>';
          }).join('');
    } catch (err) {
      showError('Failed to load searches: ' + (err.message || err));
    }
  }

  async function inspectSearch(searchId) {
    try {
      const d = await api('/api/admin/telemetry/searches/' + encodeURIComponent(searchId));
      const el = $('search-detail');
      el.classList.remove('hidden');
      const spansHtml = (d.spans || []).map((s) =>
        '<tr><td class="mono">' + esc(s.stage) + '</td><td class="mono">' + ms(s.duration_ms) + '</td><td><span class="badge ' + (s.status === 'ok' || s.status === 'cache_hit' ? 'b-ok' : 'b-err') + '">' + esc(s.status) + '</span></td><td class="mono muted">' + esc(s.meta_json || '') + '</td></tr>'
      ).join('') || '<tr><td colspan="4" class="muted">No spans recorded.</td></tr>';
      const apiHtml = (d.apiUsage || []).map((a) =>
        '<tr><td class="mono">' + esc(a.provider + '.' + a.operation) + '</td><td class="mono">' + esc(a.model_or_sku) + '</td><td class="mono">' + a.input_tokens + '/' + a.output_tokens + '</td><td class="mono">' + usd(a.est_cost_usd) + '</td><td class="mono">' + ms(a.latency_ms) + '</td><td>' + esc(a.status) + '</td></tr>'
      ).join('') || '<tr><td colspan="6" class="muted">No external API calls.</td></tr>';
      const cliHtml = (d.clientEvents || []).map((c) =>
        '<tr><td class="mono">' + esc(fmtTime(c.created_at)) + '</td><td class="mono">' + esc(c.event_type) + '</td><td class="mono muted">' + esc(c.payload_json) + '</td></tr>'
      ).join('') || '<tr><td colspan="3" class="muted">No correlated client events yet.</td></tr>';

      el.innerHTML =
        '<div class="section-title"><span>Trace Detail: <span class="mono">' + esc(searchId) + '</span> — "' + esc(d.run.query_raw) + '"</span><button type="button" id="close-detail">Close</button></div>' +
        '<div class="grid-2"><div><h4>Pipeline Spans</h4><table><thead><tr><th>Stage</th><th>Duration</th><th>Status</th><th>Meta</th></tr></thead><tbody>' + spansHtml + '</tbody></table></div>' +
        '<div><h4>External API Calls</h4><table><thead><tr><th>Op</th><th>Model/SKU</th><th>Tokens</th><th>USD</th><th>ms</th><th>Status</th></tr></thead><tbody>' + apiHtml + '</tbody></table></div></div>' +
        '<h4>Correlated Client Events</h4><table><thead><tr><th>Time</th><th>Event</th><th>Payload</th></tr></thead><tbody>' + cliHtml + '</tbody></table>';
      $('close-detail').onclick = () => el.classList.add('hidden');
    } catch (err) {
      showError('Failed to inspect trace: ' + (err.message || err));
    }
  }

  function renderCosts(c) {
    $('costs-tbody').innerHTML = (c.byModel || []).length === 0
      ? '<tr><td colspan="6" class="muted">No API usage events yet.</td></tr>'
      : c.byModel.map((m) =>
          '<tr><td class="mono">' + esc(m.provider + '.' + m.operation) + '</td><td class="mono">' + esc(m.model_or_sku) + '</td><td class="mono">' + m.call_count + '</td><td class="mono">' + m.total_input_tokens + ' / ' + m.total_output_tokens + '</td><td class="mono">' + usd(m.total_cost_usd) + '</td><td class="mono">' + ms(m.avg_latency_ms) + '</td></tr>'
        ).join('');
  }

  function renderLatency(lat) {
    $('latency-tbody').innerHTML = (lat.stages || []).length === 0
      ? '<tr><td colspan="6" class="muted">No pipeline spans yet.</td></tr>'
      : lat.stages.map((s) =>
          '<tr><td class="mono">' + esc(s.stage) + '</td><td class="mono">' + s.count + '</td><td class="mono">' + ms(s.p50Ms) + '</td><td class="mono"><strong>' + ms(s.p95Ms) + '</strong></td><td class="mono">' + ms(s.maxMs) + '</td><td class="mono muted">ok:' + s.statuses.ok + ' cache:' + s.statuses.cache_hit + ' err:' + s.statuses.error + ' to:' + s.statuses.timeout + '</td></tr>'
        ).join('');
  }

  function renderFunnel(f) {
    const kvList = (obj) => Object.entries(obj || {}).map(([k, v]) =>
      '<div style="display:flex;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--border)"><span class="mono">' + esc(k) + '</span><span class="mono"><strong>' + esc(v) + '</strong></span></div>'
    ).join('') || '<div class="muted">No events yet.</div>';

    $('funnel-outbound').innerHTML =
      '<h4>Outbound Target</h4>' + kvList(f.outboundByTarget) +
      '<h4 style="margin-top:14px">Outbound Click Rank</h4>' + kvList(f.outboundByRank) +
      '<h4 style="margin-top:14px">Mobile View Split</h4>' + kvList(f.mobileTabs);
    $('funnel-events').innerHTML =
      '<h4>Vibe Picker (Shown: ' + (f.vibePicker?.shown || 0) + ')</h4>' + kvList(f.vibePicker?.actions) +
      '<h4 style="margin-top:14px">Filter Usage</h4>' + kvList(f.filterUsage) +
      '<h4 style="margin-top:14px">All Client Event Types</h4>' + kvList(f.countsByType);
  }

  function renderHealth(h) {
    const tc = h.tableCounts || {};
    $('health-summary').innerHTML =
      '<div class="mono" style="font-size:12px">DB: ' + esc(h.dbPath) + '<br/>Storage: <strong>' + h.storageMb + ' MB</strong> (active ' + (h.activeDbMb ?? h.storageMb) + ' MB) / ' + h.maxDbMb + ' MB cap<br/>Buffered: ' + h.bufferedEvents + ' · Dropped: ' + h.droppedEventsTotal + '<br/>Rows: runs=' + tc.search_runs + ' spans=' + tc.pipeline_spans + ' api=' + tc.api_usage_events + ' client=' + tc.client_events + ' rollups=' + tc.daily_rollups + '</div>';
    const b = h.backup;
    const persistedTs = h.lastBackupAt ? ' (last persisted upload: ' + esc(fmtTime(h.lastBackupAt)) + ')' : '';
    $('backup-status').innerHTML = b
      ? '<div class="mono" style="font-size:12px">S3 Target: ' + esc(h.s3BackupUri || 'disabled') + '<br/>Last Backup: <span class="badge ' + (b.status === 'uploaded' ? 'b-ok' : b.status === 'disabled' ? 'b-warn' : 'b-err') + '">' + esc(b.status) + '</span> ' + (b.key ? esc(b.key) + ' (' + (b.bytesUploaded / 1024).toFixed(1) + ' KB)' : esc(b.error || '')) + persistedTs + '</div>'
      : '<div class="mono muted" style="font-size:12px">S3 Target: ' + esc(h.s3BackupUri || 'disabled (set TELEMETRY_S3_BACKUP_URI)') + persistedTs + '</div>';
    $('snapshots-tbody').innerHTML = (h.snapshots || []).slice(0, 20).map((s) =>
      '<tr><td class="mono">' + esc(fmtTime(s.created_at)) + '</td><td class="mono">' + s.rss_mb + '</td><td class="mono">' + s.heap_used_mb + '</td><td class="mono">' + s.cache_db_mb + ' / ' + s.menu_db_mb + ' / ' + s.telemetry_storage_mb + '</td><td class="mono">' + s.active_sse_streams + '</td><td class="mono">' + s.dropped_events_total + '</td></tr>'
    ).join('') || '<tr><td colspan="6" class="muted">No snapshots yet.</td></tr>';
  }

  async function refreshAll(opts = {}) {
    if (!opts.preserveBanner) showError('');
    const days = $('days-select').value;
    const includeMock = $('include-mock').checked ? 'true' : 'false';
    const [ov, costs, lat, funnel, health] = await Promise.all([
      api('/api/admin/telemetry/overview?days=' + days + '&includeMock=' + includeMock),
      api('/api/admin/telemetry/costs?days=' + days),
      api('/api/admin/telemetry/latency?days=' + days),
      api('/api/admin/telemetry/funnel?days=' + days),
      api('/api/admin/telemetry/health?hours=48'),
    ]);
    renderOverview(ov);
    renderCosts(costs);
    renderLatency(lat);
    renderFunnel(funnel);
    renderHealth(health);
    await loadSearches();
  }

  async function unlockAndLoad() {
    try {
      await refreshAll();
      $('auth-view').classList.add('hidden');
      $('dash-view').classList.remove('hidden');
      $('top-controls').classList.remove('hidden');
      $('auth-error').textContent = '';
    } catch (err) {
      $('auth-error').textContent = err.message || 'Authentication failed';
      $('auth-view').classList.remove('hidden');
      $('dash-view').classList.add('hidden');
      $('top-controls').classList.add('hidden');
    }
  }

  $('auth-form').addEventListener('submit', (e) => {
    e.preventDefault();
    setToken($('token-input').value.trim());
    unlockAndLoad();
  });
  $('btn-logout').addEventListener('click', () => {
    clearToken();
    $('token-input').value = '';
    showError('');
    $('auth-view').classList.remove('hidden');
    $('dash-view').classList.add('hidden');
    $('top-controls').classList.add('hidden');
  });
  $('btn-refresh').addEventListener('click', async () => {
    try { await refreshAll(); } catch (err) { showError('Refresh failed: ' + (err.message || err)); }
  });
  $('days-select').addEventListener('change', async () => {
    try { await refreshAll(); } catch (err) { showError('Refresh failed: ' + (err.message || err)); }
  });
  $('include-mock').addEventListener('change', async () => {
    try { await refreshAll(); } catch (err) { showError('Refresh failed: ' + (err.message || err)); }
  });
  $('btn-apply-filter').addEventListener('click', () => { void loadSearches(); });
  $('problem-filter').addEventListener('change', () => { void loadSearches(); });
  $('query-filter').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); void loadSearches(); }
  });
  $('searches-tbody').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-sid]');
    if (tr) void inspectSearch(tr.getAttribute('data-sid'));
  });
  $('btn-export-eval').addEventListener('click', async () => {
    try {
      showError('');
      const days = $('days-select').value;
      const data = await api('/api/admin/telemetry/export/evals?days=' + days + '&limit=100');
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'dishmap-eval-candidates.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      showError('Export failed: ' + (err.message || err));
    }
  });
  $('btn-backup-now').addEventListener('click', async () => {
    const btn = $('btn-backup-now');
    btn.disabled = true;
    btn.textContent = 'Backing up...';
    showError('');
    let backupErr = '';
    try {
      const res = await fetch('/api/admin/telemetry/backup', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + getToken() },
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.status === 'failed') {
        backupErr = 'S3 backup failed: ' + (body.error || ('HTTP ' + res.status));
      }
      await refreshAll({ preserveBanner: Boolean(backupErr) });
      if (backupErr) showError(backupErr);
    } catch (err) {
      showError(backupErr || ('S3 backup failed: ' + (err.message || err)));
    } finally {
      btn.disabled = false;
      btn.textContent = 'Run S3 Backup Now';
    }
  });
  $('btn-prune-now').addEventListener('click', async () => {
    try {
      showError('');
      await api('/api/admin/telemetry/prune', { method: 'POST' });
      await refreshAll();
    } catch (err) {
      showError('Prune failed: ' + (err.message || err));
    }
  });

  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
      btn.classList.add('active');
      $('tab-' + btn.getAttribute('data-tab')).classList.remove('hidden');
    });
  });

  if (getToken()) {
    unlockAndLoad();
  }
})();
</script>
</body>
</html>`;
}
