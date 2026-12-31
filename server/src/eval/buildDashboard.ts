import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { loadHistoryJsonl, type EvalRunRecord } from './types.js';

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

interface SparklineSpec {
  title: string;
  metricKey: string;
  unit: string;
  color: string;
  minY?: number;
  maxY?: number;
}

function renderSvgChart(
  records: EvalRunRecord[],
  spec: SparklineSpec,
): string {
  const points = records
    .map((r, idx) => ({
      idx,
      ts: r.timestamp.slice(0, 10),
      sha: r.gitSha,
      val: r.metrics[spec.metricKey],
    }))
    .filter((p) => typeof p.val === 'number' && !Number.isNaN(p.val));

  if (points.length === 0) {
    return `<div class="chart-card"><h3>${escapeHtml(spec.title)}</h3><p class="muted">No data points yet.</p></div>`;
  }

  const width = 420;
  const height = 140;
  const padL = 44;
  const padR = 14;
  const padT = 16;
  const padB = 26;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const vals = points.map((p) => p.val);
  const rawMin = spec.minY !== undefined ? spec.minY : Math.min(...vals);
  const rawMax = spec.maxY !== undefined ? spec.maxY : Math.max(...vals);
  const span = rawMax - rawMin || 1;
  const minY = rawMin;
  const maxY = rawMax === rawMin ? rawMin + 1 : rawMax;

  const coords = points.map((p, i) => {
    const x =
      points.length === 1
        ? padL + plotW / 2
        : padL + (i / (points.length - 1)) * plotW;
    const y = padT + plotH - ((p.val - minY) / (maxY - minY || span)) * plotH;
    return { ...p, x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
  });

  const polyline = coords.map((c) => `${c.x},${c.y}`).join(' ');
  const latest = coords[coords.length - 1];
  const circles = coords
    .map(
      (c) =>
        `<circle cx="${c.x}" cy="${c.y}" r="3.2" fill="${spec.color}"><title>${escapeHtml(
          `${c.ts} (${c.sha}): ${c.val}${spec.unit}`,
        )}</title></circle>`,
    )
    .join('');

  return `
  <div class="chart-card">
    <div class="chart-head">
      <h3>${escapeHtml(spec.title)}</h3>
      <span class="latest-val" style="color:${spec.color}">${latest.val}${escapeHtml(spec.unit)}</span>
    </div>
    <svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="${escapeHtml(spec.title)} trend">
      <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#334155" stroke-width="1"/>
      <line x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" stroke="#334155" stroke-width="1"/>
      <text x="${padL - 6}" y="${padT + 4}" text-anchor="end" fill="#94a3b8" font-size="10">${Math.round(maxY * 100) / 100}</text>
      <text x="${padL - 6}" y="${padT + plotH + 3}" text-anchor="end" fill="#94a3b8" font-size="10">${Math.round(minY * 100) / 100}</text>
      <text x="${padL}" y="${height - 6}" fill="#94a3b8" font-size="10">${escapeHtml(coords[0].ts)}</text>
      <text x="${padL + plotW}" y="${height - 6}" text-anchor="end" fill="#94a3b8" font-size="10">${escapeHtml(latest.ts)}</text>
      <polyline fill="none" stroke="${spec.color}" stroke-width="2.2" points="${polyline}"/>
      ${circles}
    </svg>
  </div>`;
}

function renderCaseHeatmap(records: EvalRunRecord[]): string {
  const recent = records.filter((r) => r.cases.length > 0).slice(-12);
  if (recent.length === 0) {
    return '<p class="muted">No per-case results recorded yet.</p>';
  }

  const caseIds = Array.from(
    new Set(recent.flatMap((r) => r.cases.map((c) => c.id))),
  ).sort();

  const headerCells = recent
    .map(
      (r) =>
        `<th title="${escapeHtml(`${r.timestamp} (${r.suite} @ ${r.gitSha})`)}">${escapeHtml(
          r.timestamp.slice(5, 10),
        )}<br><span class="sha">${escapeHtml(r.gitSha.slice(0, 7))}</span></th>`,
    )
    .join('');

  const rows = caseIds
    .map((id) => {
      const cells = recent
        .map((r) => {
          const c = r.cases.find((x) => x.id === id);
          if (!c) return '<td class="cell-na">—</td>';
          const cls = c.passed ? 'cell-pass' : 'cell-fail';
          const tip = c.passed
            ? `${c.query}: PASS`
            : `${c.query}: FAIL (${(c.failures ?? []).join('; ')})`;
          return `<td class="${cls}" title="${escapeHtml(tip)}">${c.passed ? '✓' : '✕'}</td>`;
        })
        .join('');
      return `<tr><td class="case-id">${escapeHtml(id)}</td>${cells}</tr>`;
    })
    .join('');

  return `
  <div class="table-wrap">
    <table class="heatmap">
      <thead><tr><th>Case ID</th>${headerCells}</tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`;
}

export function generateDashboardHtml(
  records: EvalRunRecord[],
  title = 'DishMap Continuous Evaluation Dashboard',
): string {
  const sorted = [...records].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const latestBySuite = new Map<string, EvalRunRecord>();
  for (const r of sorted) {
    latestBySuite.set(r.suite, r);
  }

  const tier0Records = sorted.filter(
    (r) => r.suite === 'tier0-real-db' || r.suite === 'tier0-fixture',
  );
  const preferredTier0 =
    sorted.filter((r) => r.suite === 'tier0-real-db').length > 0
      ? sorted.filter((r) => r.suite === 'tier0-real-db')
      : tier0Records;

  const suiteCards = Array.from(latestBySuite.values())
    .map((r) => {
      const badgeCls = r.passed ? 'badge-pass' : 'badge-fail';
      const topMetrics = Object.entries(r.metrics)
        .slice(0, 6)
        .map(
          ([k, v]) =>
            `<div class="kv"><span>${escapeHtml(k)}</span><strong>${v}</strong></div>`,
        )
        .join('');
      return `
      <div class="suite-card">
        <div class="suite-head">
          <div>
            <h3>${escapeHtml(r.suite)}</h3>
            <div class="muted">${escapeHtml(r.timestamp.slice(0, 19).replace('T', ' '))} UTC · <code>${escapeHtml(r.gitSha)}</code></div>
          </div>
          <span class="badge ${badgeCls}">${r.passed ? 'PASS' : 'FAIL'}</span>
        </div>
        <div class="kv-grid">${topMetrics}</div>
        <div class="suite-foot">Cost: <code>$${r.estimatedCostUsd.toFixed(4)}</code> · Failures: ${r.failures.length} · Warnings: ${r.warnings.length}</div>
      </div>`;
    })
    .join('');

  const chartsHtml = [
    renderSvgChart(preferredTier0, {
      title: 'Confirmed FP Trap Rate (%)',
      metricKey: 'confirmedFalsePositiveRatePct',
      unit: '%',
      color: '#f43f5e',
      minY: 0,
    }),
    renderSvgChart(preferredTier0, {
      title: 'Expected-Signal Recall (%)',
      metricKey: 'expectedSignalRecallPct',
      unit: '%',
      color: '#10b981',
      minY: 0,
      maxY: 100,
    }),
    renderSvgChart(preferredTier0, {
      title: 'Tier 0 MRR@5',
      metricKey: 'mrrAt5',
      unit: '',
      color: '#38bdf8',
      minY: 0,
      maxY: 1,
    }),
    renderSvgChart(preferredTier0, {
      title: 'Tier 0 NDCG@5',
      metricKey: 'ndcgAt5',
      unit: '',
      color: '#a78bfa',
      minY: 0,
      maxY: 1,
    }),
    renderSvgChart(preferredTier0, {
      title: 'Warm p95 Latency (ms)',
      metricKey: 'warmLatencyP95Ms',
      unit: 'ms',
      color: '#f59e0b',
      minY: 0,
    }),
    renderSvgChart(
      sorted.map((r) => ({
        ...r,
        metrics: { ...r.metrics, estimatedCostUsd: r.estimatedCostUsd },
      })),
      {
        title: 'Run Bedrock Cost (USD)',
        metricKey: 'estimatedCostUsd',
        unit: '',
        color: '#22d3ee',
        minY: 0,
      },
    ),
  ].join('');

  const totalCost = sorted.reduce((s, r) => s + (r.estimatedCostUsd || 0), 0);
  const passCount = sorted.filter((r) => r.passed).length;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root { --bg: #0f172a; --card: #1e293b; --border: #334155; --text: #f8fafc; --muted: #94a3b8; --pass: #10b981; --fail: #f43f5e; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); padding: 24px; line-height: 1.45; }
    .container { max-width: 1280px; margin: 0 auto; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 12px; border-bottom: 1px solid var(--border); padding-bottom: 16px; margin-bottom: 24px; }
    h1 { margin: 0; font-size: 1.5rem; }
    h2 { margin: 28px 0 12px; font-size: 1.1rem; color: #e2e8f0; }
    h3 { margin: 0; font-size: 0.95rem; }
    .muted { color: var(--muted); font-size: 0.82rem; }
    .summary-strip { display: flex; gap: 16px; flex-wrap: wrap; font-size: 0.9rem; color: #cbd5e1; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 16px; }
    .suite-card, .chart-card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
    .suite-head, .chart-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 10px; }
    .badge { padding: 2px 9px; border-radius: 999px; font-size: 0.75rem; font-weight: 700; }
    .badge-pass { background: rgba(16,185,129,0.18); color: #34d399; border: 1px solid rgba(16,185,129,0.4); }
    .badge-fail { background: rgba(244,63,94,0.18); color: #fb7185; border: 1px solid rgba(244,63,94,0.4); }
    .kv-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 12px; font-size: 0.82rem; margin: 8px 0; }
    .kv { display: flex; justify-content: space-between; border-bottom: 1px dashed rgba(148,163,184,0.2); padding-bottom: 3px; }
    .kv span { color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-right: 6px; }
    .suite-foot { margin-top: 8px; font-size: 0.8rem; color: var(--muted); }
    .latest-val { font-weight: 700; font-size: 1rem; }
    .table-wrap { overflow-x: auto; background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 12px; }
    table.heatmap { width: 100%; border-collapse: collapse; font-size: 0.8rem; }
    .heatmap th, .heatmap td { padding: 5px 8px; border-bottom: 1px solid rgba(51,65,85,0.6); text-align: center; }
    .heatmap th:first-child, .heatmap td.case-id { text-align: left; font-family: ui-monospace, monospace; white-space: nowrap; }
    .sha { color: var(--muted); font-weight: 400; font-size: 0.7rem; }
    .cell-pass { background: rgba(16,185,129,0.18); color: #34d399; font-weight: 700; }
    .cell-fail { background: rgba(244,63,94,0.24); color: #fb7185; font-weight: 700; }
    .cell-na { color: #475569; }
    code { font-family: ui-monospace, monospace; }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <h1>${escapeHtml(title)}</h1>
        <div class="muted">Generated ${escapeHtml(new Date().toISOString().slice(0, 19).replace('T', ' '))} UTC</div>
      </div>
      <div class="summary-strip">
        <span>Total Runs: <strong>${sorted.length}</strong></span>
        <span>Passing Runs: <strong>${passCount}/${sorted.length}</strong></span>
        <span>Cumulative Est. Bedrock Spend: <strong>$${totalCost.toFixed(4)}</strong></span>
      </div>
    </header>

    <h2>Latest Run per Suite</h2>
    <div class="grid">${suiteCards || '<p class="muted">No eval runs recorded in history yet.</p>'}</div>

    <h2>Longitudinal Trends</h2>
    <div class="grid">${chartsHtml}</div>

    <h2>Per-Case Stability Heatmap (Last 12 Runs)</h2>
    ${renderCaseHeatmap(preferredTier0.length > 0 ? preferredTier0 : sorted)}
  </div>
</body>
</html>`;
}

function parseArgs(argv: string[]) {
  let historyPath = path.join(config.repoRoot, 'eval-results', 'eval-history.jsonl');
  let outPath = path.join(config.repoRoot, 'eval-results', 'dashboard.html');
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--history' && argv[i + 1]) historyPath = argv[++i];
    else if (argv[i].startsWith('--history=')) historyPath = argv[i].slice('--history='.length);
    else if (argv[i] === '--out' && argv[i + 1]) outPath = argv[++i];
    else if (argv[i].startsWith('--out=')) outPath = argv[i].slice('--out='.length);
  }
  return { historyPath, outPath };
}

function main() {
  const { historyPath, outPath } = parseArgs(process.argv.slice(2));
  const records = loadHistoryJsonl(historyPath);
  const html = generateDashboardHtml(records);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, html, 'utf8');
  console.log(
    `[eval:dashboard] Wrote ${outPath} (${records.length} run record(s) from ${historyPath})`,
  );
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  main();
}
