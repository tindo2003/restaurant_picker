import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export type EvalSuiteName =
  | 'tier0-fixture'
  | 'tier0-real-db'
  | 'search-engine-replay'
  | 'layer1-expander'
  | 'layer2-live'
  | 'stage-b-drift'
  | 'index-gate'
  | 'online-judge'
  | 'canary';

export interface EvalCaseRecord {
  id: string;
  query: string;
  category: string;
  passed: boolean;
  metrics: Record<string, number>;
  failures?: string[];
  warnings?: string[];
  details?: Record<string, unknown>;
}

export interface EvalRunRecord {
  schemaVersion: 1;
  suite: EvalSuiteName;
  label: string;
  timestamp: string;
  gitSha: string;
  gitBranch?: string;
  dbFingerprint?: string;
  mode?: 'fixture' | 'db' | 'offline' | 'live';
  metrics: Record<string, number>;
  estimatedCostUsd: number;
  passed: boolean;
  failures: string[];
  warnings: string[];
  cases: EvalCaseRecord[];
  metadata?: Record<string, unknown>;
}

export function resolveGitInfo(cwd?: string): { gitSha: string; gitBranch?: string } {
  const envSha = process.env.GITHUB_SHA?.trim();
  const envBranch =
    process.env.GITHUB_HEAD_REF?.trim() ||
    process.env.GITHUB_REF_NAME?.trim() ||
    undefined;
  if (envSha) {
    return { gitSha: envSha.slice(0, 12), gitBranch: envBranch };
  }
  try {
    const sha = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return { gitSha: sha || 'unknown', gitBranch: branch || undefined };
  } catch {
    return { gitSha: 'unknown' };
  }
}

/**
 * Computes a fast, deterministic fingerprint for a SQLite DB file.
 * Uses file size + SHA-256 of the first 64 KB and last 64 KB (plus optional .etag sidecar)
 * so fingerprinting a 250 MB SQLite artifact takes < 5ms instead of hashing the entire file.
 */
export function computeFileFingerprint(filePath: string | null | undefined): string | undefined {
  if (!filePath || filePath === '(fixture)' || !fs.existsSync(filePath)) {
    return undefined;
  }
  try {
    const etagPath = `${filePath}.etag`;
    if (fs.existsSync(etagPath)) {
      const etag = fs.readFileSync(etagPath, 'utf8').trim().replace(/^"+|"+$/g, '');
      if (etag) return `etag:${etag.slice(0, 24)}`;
    }
    const stat = fs.statSync(filePath);
    const fd = fs.openSync(filePath, 'r');
    try {
      const chunkSize = Math.min(65536, stat.size);
      const head = Buffer.alloc(chunkSize);
      fs.readSync(fd, head, 0, chunkSize, 0);
      const hash = crypto.createHash('sha256');
      hash.update(String(stat.size));
      hash.update(head);
      if (stat.size > chunkSize) {
        const tail = Buffer.alloc(chunkSize);
        fs.readSync(fd, tail, 0, chunkSize, Math.max(0, stat.size - chunkSize));
        hash.update(tail);
      }
      return `sha256:${hash.digest('hex').slice(0, 16)}:${stat.size}`;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export function appendHistoryJsonl(filePath: string, record: EvalRunRecord): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const compact: EvalRunRecord = {
    ...record,
    cases: record.cases.map((c) => ({
      id: c.id,
      query: c.query,
      category: c.category,
      passed: c.passed,
      metrics: c.metrics,
      ...(c.failures && c.failures.length > 0 ? { failures: c.failures } : {}),
    })),
  };
  fs.appendFileSync(filePath, JSON.stringify(compact) + '\n', 'utf8');
}

export function loadHistoryJsonl(filePath: string): EvalRunRecord[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  const out: EvalRunRecord[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as EvalRunRecord;
      if (
        parsed &&
        parsed.schemaVersion === 1 &&
        typeof parsed.suite === 'string' &&
        typeof parsed.timestamp === 'string' &&
        parsed.timestamp.length > 0 &&
        parsed.metrics &&
        typeof parsed.metrics === 'object' &&
        Array.isArray(parsed.cases)
      ) {
        out.push(parsed);
      }
    } catch {
      // skip malformed line
    }
  }
  return out;
}

export function appendGithubStepSummary(markdown: string): boolean {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY?.trim();
  if (!summaryPath) return false;
  fs.appendFileSync(summaryPath, markdown.trimEnd() + '\n\n', 'utf8');
  return true;
}
