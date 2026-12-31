import { config } from '../config.js';

/**
 * Structured single-line JSONL emitter to stdout (captured by systemd journalctl).
 * Always fail-open so logging errors never interrupt searches.
 */
export function emitStructuredLog(
  kind: string,
  payload: Record<string, unknown>,
): void {
  if (!config.telemetryStdoutJsonl) return;
  try {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      service: 'dishmap-server',
      kind,
      ...payload,
    });
    process.stdout.write(`${line}\n`);
  } catch {
    // Fail-open
  }
}
