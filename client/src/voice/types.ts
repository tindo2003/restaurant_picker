export interface TinyasrWord {
  text: string;
  start: number;
  end: number;
  join?: boolean;
}

export type TinyasrEvent =
  | { type: 'commit'; words: TinyasrWord[] }
  | { type: 'replace'; words: TinyasrWord[] }
  | { type: 'partial'; open: TinyasrWord[]; tail: TinyasrWord[] }
  | { type: 'eou'; at: number; p: number };

export type VoiceErrorCode =
  | 'unsupported'
  | 'permission'
  | 'no-speech'
  | 'download'
  | 'engine';

export interface VoiceDownloadProgress {
  loaded: number;
  total: number;
  label: string;
}

export type WorkerInbound =
  | { type: 'init'; wasm: ArrayBuffer; vad: ArrayBuffer; lid: ArrayBuffer | null }
  | { type: 'model'; file: string; buf: ArrayBuffer }
  | { type: 'start'; file: string; lang: string; context: string }
  | { type: 'audio'; pcm: Float32Array }
  | {
      type: 'replay';
      file: string;
      lang: string;
      chunks: Float32Array[];
      finish: boolean;
      context: string;
    }
  | { type: 'stop'; file?: string; lang?: string; context?: string }
  | { type: 'detect'; pcm: Float32Array; candidates: string };

export type WorkerOutbound =
  | { type: 'ready'; version: number }
  | { type: 'loaded'; file: string }
  | { type: 'partial'; text: string }
  | { type: 'eou'; p: number }
  | { type: 'final'; text: string }
  | { type: 'detect'; lang: string; p: number; ok: boolean }
  | { type: 'error'; message: string };

export function joinWords(words: TinyasrWord[]): string {
  let out = '';
  for (const word of words) {
    if (word.text === '\n' || word.text === '\n\n') continue;
    if (out && !word.join) out += ' ';
    out += word.text;
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function cleanTranscript(text: string): string {
  return text.replace(/[.…]+$/u, '').replace(/[。．.!?？！]+$/u, '').trim();
}

/** Prefer the live session transcript; use a fallback only when it is empty. */
export function pickFinalTranscript(liveText: string, fallbackText = ''): string {
  const live = cleanTranscript(liveText);
  if (live) return live;
  return cleanTranscript(fallbackText);
}

/** tinyasr already waits for end-of-turn; this extra wait is cancelled if speech resumes. */
export const EOU_STOP = 0.5;
export const EOU_DEBOUNCE_MS = 1000;
/** Closing commit/partial arrives ~240 ms after EOU; later updates mean the speaker continued. */
export const EOU_RESUME_GRACE_MS = 400;

export function shouldCancelEouStop(eouAtMs: number, updateAtMs: number): boolean {
  return updateAtMs - eouAtMs >= EOU_RESUME_GRACE_MS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseWord(value: unknown): TinyasrWord | null {
  if (!isRecord(value) || typeof value.text !== 'string') return null;
  return {
    text: value.text,
    start: typeof value.start === 'number' ? value.start : 0,
    end: typeof value.end === 'number' ? value.end : 0,
    join: value.join === true,
  };
}

function parseWords(value: unknown): TinyasrWord[] {
  if (!Array.isArray(value)) return [];
  const words: TinyasrWord[] = [];
  for (const item of value) {
    const word = parseWord(item);
    if (word) words.push(word);
  }
  return words;
}

export function parseEvents(raw: unknown): TinyasrEvent[] {
  if (!Array.isArray(raw)) return [];
  const events: TinyasrEvent[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.type !== 'string') continue;
    if (item.type === 'commit' || item.type === 'replace') {
      events.push({ type: item.type, words: parseWords(item.words) });
    } else if (item.type === 'partial') {
      events.push({
        type: 'partial',
        open: parseWords(item.open),
        tail: parseWords(item.tail),
      });
    } else if (item.type === 'eou' && typeof item.p === 'number') {
      events.push({
        type: 'eou',
        at: typeof item.at === 'number' ? item.at : 0,
        p: item.p,
      });
    }
  }
  return events;
}

export function parseWordsJson(raw: unknown): TinyasrWord[] {
  return parseWords(raw);
}
