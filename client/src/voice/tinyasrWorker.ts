import {
  cleanTranscript,
  joinWords,
  parseEvents,
  parseWordsJson,
  pickFinalTranscript,
  type TinyasrWord,
  type WorkerInbound,
  type WorkerOutbound,
} from './types';

interface TinyasrExports {
  memory: WebAssembly.Memory;
  tinyasr_alloc: (n: number) => number;
  tinyasr_dealloc: (p: number, n: number) => void;
  tinyasr_load: (
    asr: number,
    asrLen: number,
    vad: number,
    vadLen: number,
    err: number,
    errLen: number,
  ) => number;
  tinyasr_free: (m: number) => void;
  tinyasr_clock: () => number;
  tinyasr_version: () => number;
  tinyasr_session_new: (
    m: number,
    lang: number,
    clock: number,
    beam: number,
    lowCpu: number,
    err: number,
    errLen: number,
  ) => number;
  tinyasr_session_push: (s: number, pcm: number, n: number) => number;
  tinyasr_session_finish: (s: number) => number;
  tinyasr_session_free: (s: number) => void;
  tinyasr_session_set_context: (
    s: number,
    title: number,
    description: number,
    caption: number,
    score: number,
  ) => void;
  tinyasr_file_new: (
    m: number,
    lang: number,
    beam: number,
    err: number,
    errLen: number,
  ) => number;
  tinyasr_file_set_context: (
    f: number,
    title: number,
    description: number,
    caption: number,
    score: number,
  ) => void;
  tinyasr_file_push: (f: number, pcm: number, n: number) => void;
  tinyasr_file_finish: (f: number) => void;
  tinyasr_file_next: (f: number) => number;
  tinyasr_file_free: (f: number) => void;
  tinylid_alloc: (n: number) => number;
  tinylid_dealloc: (p: number, n: number) => void;
  tinylid_load: (p: number, n: number) => number;
  tinylid_free: (m: number) => void;
  tinylid_set_vad: (m: number, vad: number, len: number) => number;
  tinylid_detect: (
    m: number,
    audio: number,
    n: number,
    candidates: number,
    langOut: number,
    langLen: number,
    pOut: number,
  ) => number;
}

const BEAM = 1;
const ERR_LEN = 512;

let api: TinyasrExports | null = null;
let vadBytes: Uint8Array | null = null;
let lidPtr = 0;
const models = new Map<string, number>();
let session = 0;
let currentLang = '';
let currentFile = '';
let currentContext = '';
let committed: TinyasrWord[] = [];
let openWords: TinyasrWord[] = [];
let tailWords: TinyasrWord[] = [];
const recorded: Float32Array[] = [];

function post(message: WorkerOutbound): void {
  self.postMessage(message);
}

function memory(): WebAssembly.Memory {
  if (!api) throw new Error('tinyasr is not initialized');
  return api.memory;
}

function heap(): Uint8Array {
  return new Uint8Array(memory().buffer);
}

function readCString(ptr: number): string | null {
  if (!ptr) return null;
  const bytes = heap();
  let end = ptr;
  while (end < bytes.length && bytes[end] !== 0) end += 1;
  return new TextDecoder().decode(bytes.subarray(ptr, end));
}

function allocBytes(bytes: Uint8Array): [number, number] {
  if (!api) throw new Error('tinyasr is not initialized');
  const ptr = api.tinyasr_alloc(bytes.byteLength);
  heap().set(bytes, ptr);
  return [ptr, bytes.byteLength];
}

function allocCString(text: string): [number, number] {
  return allocBytes(new TextEncoder().encode(`${text}\0`));
}

function freeAlloc(ptr: number, len: number): void {
  api?.tinyasr_dealloc(ptr, len);
}

function withPcm(pcm: Float32Array, fn: (ptr: number) => number | void): number | void {
  if (!api) throw new Error('tinyasr is not initialized');
  const ptr = api.tinyasr_alloc(pcm.length * 4);
  new Float32Array(memory().buffer, ptr, pcm.length).set(pcm);
  try {
    return fn(ptr);
  } finally {
    api.tinyasr_dealloc(ptr, pcm.length * 4);
  }
}

function liveText(): string {
  return cleanTranscript(joinWords([...committed, ...openWords, ...tailWords]));
}

function applyEvents(rawJson: string | null, emitPartial: boolean): void {
  if (!rawJson) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson) as unknown;
  } catch {
    return;
  }
  for (const event of parseEvents(parsed)) {
    if (event.type === 'commit') {
      committed.push(...event.words);
      openWords = [];
      tailWords = [];
    } else if (event.type === 'replace') {
      committed = [...event.words];
      openWords = [];
      tailWords = [];
    } else if (event.type === 'partial') {
      openWords = event.open;
      tailWords = event.tail;
    } else if (event.type === 'eou') {
      post({ type: 'eou', p: event.p });
    }
  }
  if (emitPartial) post({ type: 'partial', text: liveText() });
}

function resetLive(): void {
  committed = [];
  openWords = [];
  tailWords = [];
}

function closeSession(): void {
  if (!api || !session) return;
  api.tinyasr_session_free(session);
  session = 0;
}

function applyContext(
  setContext: (
    handle: number,
    title: number,
    description: number,
    caption: number,
    score: number,
  ) => void,
  handle: number,
): void {
  if (!api || !currentContext) return;
  const title = allocCString(currentContext);
  setContext(handle, title[0], 0, 0, 0);
  freeAlloc(title[0], title[1]);
}

function startSession(file: string, lang: string): void {
  if (!api) throw new Error('tinyasr is not initialized');
  const model = models.get(file);
  if (!model) throw new Error(`Language pack ${file} is not loaded`);
  closeSession();
  resetLive();
  currentFile = file;
  currentLang = lang;
  const langBuf = allocCString(lang);
  const errPtr = api.tinyasr_alloc(ERR_LEN);
  heap()[errPtr] = 0;
  const ptr = api.tinyasr_session_new(
    model,
    langBuf[0],
    api.tinyasr_clock(),
    BEAM,
    0,
    errPtr,
    ERR_LEN,
  );
  const err = readCString(errPtr);
  freeAlloc(langBuf[0], langBuf[1]);
  api.tinyasr_dealloc(errPtr, ERR_LEN);
  if (!ptr) throw new Error(err || 'Could not start recognition');
  session = ptr;
  applyContext(api.tinyasr_session_set_context, session);
}

function pushAudio(pcm: Float32Array): void {
  if (!api || !session) return;
  recorded.push(pcm.slice());
  const jsonPtr = withPcm(pcm, (ptr) => api!.tinyasr_session_push(session, ptr, pcm.length));
  applyEvents(readCString(typeof jsonPtr === 'number' ? jsonPtr : 0), true);
}

function finishSession(): void {
  if (!api || !session) return;
  applyEvents(readCString(api.tinyasr_session_finish(session)), true);
  closeSession();
}

function finalizeLiveOrFile(file: string, lang: string): string {
  finishSession();
  const live = liveText();
  if (live || recorded.length === 0) return live;
  return pickFinalTranscript(live, transcribeFile(file, lang, concatRecorded()));
}

function concatRecorded(): Float32Array {
  const total = recorded.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of recorded) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function transcribeFile(file: string, lang: string, pcm: Float32Array): string {
  if (!api) throw new Error('tinyasr is not initialized');
  const model = models.get(file);
  if (!model) throw new Error(`Language pack ${file} is not loaded`);
  const langBuf = allocCString(lang);
  const errPtr = api.tinyasr_alloc(ERR_LEN);
  heap()[errPtr] = 0;
  const handle = api.tinyasr_file_new(model, langBuf[0], BEAM, errPtr, ERR_LEN);
  const err = readCString(errPtr);
  freeAlloc(langBuf[0], langBuf[1]);
  api.tinyasr_dealloc(errPtr, ERR_LEN);
  if (!handle) throw new Error(err || 'Could not start file transcription');
  applyContext(api.tinyasr_file_set_context, handle);

  const words: TinyasrWord[] = [];
  const drain = () => {
    for (;;) {
      const ptr = api!.tinyasr_file_next(handle);
      if (!ptr) break;
      const json = readCString(ptr);
      if (!json) break;
      try {
        words.push(...parseWordsJson(JSON.parse(json) as unknown));
      } catch {
        // skip malformed piece
      }
    }
  };

  for (let offset = 0; offset < pcm.length; offset += 16000) {
    const chunk = pcm.subarray(offset, Math.min(offset + 16000, pcm.length));
    withPcm(chunk, (ptr) => {
      api!.tinyasr_file_push(handle, ptr, chunk.length);
    });
    drain();
  }
  api.tinyasr_file_finish(handle);
  drain();
  api.tinyasr_file_free(handle);
  return cleanTranscript(joinWords(words));
}

function unloadOtherModels(keep: string): void {
  if (!api) return;
  for (const [loadedFile, ptr] of [...models.entries()]) {
    if (loadedFile === keep) continue;
    api.tinyasr_free(ptr);
    models.delete(loadedFile);
  }
}

function loadModel(file: string, buf: ArrayBuffer): void {
  if (!api || !vadBytes) throw new Error('tinyasr is not initialized');
  if (models.has(file)) {
    unloadOtherModels(file);
    post({ type: 'loaded', file });
    return;
  }
  unloadOtherModels(file);
  const asr = allocBytes(new Uint8Array(buf));
  const vad = allocBytes(vadBytes);
  const errPtr = api.tinyasr_alloc(ERR_LEN);
  heap()[errPtr] = 0;
  const model = api.tinyasr_load(asr[0], asr[1], vad[0], vad[1], errPtr, ERR_LEN);
  const err = readCString(errPtr);
  freeAlloc(asr[0], asr[1]);
  freeAlloc(vad[0], vad[1]);
  api.tinyasr_dealloc(errPtr, ERR_LEN);
  if (!model) throw new Error(err || `Could not load ${file}`);
  models.set(file, model);
  post({ type: 'loaded', file });
}

async function instantiate(wasm: ArrayBuffer): Promise<TinyasrExports> {
  const now = () => performance.now() / 1000;
  const { instance } = await WebAssembly.instantiate(wasm, { env: { now } });
  const ex = instance.exports;
  const needed = [
    'memory',
    'tinyasr_alloc',
    'tinyasr_load',
    'tinyasr_free',
    'tinyasr_session_new',
    'tinyasr_session_set_context',
    'tinyasr_file_new',
    'tinyasr_file_set_context',
    'tinylid_detect',
  ];
  for (const name of needed) {
    if (!(name in ex)) throw new Error(`tinyasr wasm is missing ${name}`);
  }
  return ex as unknown as TinyasrExports;
}

function loadLid(lid: ArrayBuffer, vad: Uint8Array): void {
  if (!api) return;
  const bytes = new Uint8Array(lid);
  const ptr = api.tinylid_alloc(bytes.byteLength);
  heap().set(bytes, ptr);
  lidPtr = api.tinylid_load(ptr, bytes.byteLength);
  api.tinylid_dealloc(ptr, bytes.byteLength);
  if (!lidPtr) return;
  const vadPtr = api.tinylid_alloc(vad.byteLength);
  heap().set(vad, vadPtr);
  api.tinylid_set_vad(lidPtr, vadPtr, vad.byteLength);
  api.tinylid_dealloc(vadPtr, vad.byteLength);
}

function detectLanguage(pcm: Float32Array, candidates: string): void {
  if (!api || !lidPtr) {
    post({ type: 'detect', lang: '', p: 0, ok: false });
    return;
  }
  const audioPtr = api.tinylid_alloc(pcm.length * 4);
  new Float32Array(memory().buffer, audioPtr, pcm.length).set(pcm);
  const cand = new TextEncoder().encode(`${candidates}\0`);
  const candPtr = api.tinylid_alloc(cand.byteLength);
  heap().set(cand, candPtr);
  const langOut = api.tinylid_alloc(32);
  const pOut = api.tinylid_alloc(4);
  const rc = api.tinylid_detect(lidPtr, audioPtr, pcm.length, candPtr, langOut, 32, pOut);
  const lang = readCString(langOut) ?? '';
  const p = new Float32Array(memory().buffer, pOut, 1)[0] ?? 0;
  api.tinylid_dealloc(audioPtr, pcm.length * 4);
  api.tinylid_dealloc(candPtr, cand.byteLength);
  api.tinylid_dealloc(langOut, 32);
  api.tinylid_dealloc(pOut, 4);
  post({ type: 'detect', lang, p, ok: rc === 1 });
}

self.onmessage = (event: MessageEvent<WorkerInbound>) => {
  const message = event.data;
  void (async () => {
    try {
      if (message.type === 'init') {
        api = await instantiate(message.wasm);
        vadBytes = new Uint8Array(message.vad);
        if (message.lid) loadLid(message.lid, vadBytes);
        post({ type: 'ready', version: api.tinyasr_version() });
        return;
      }
      if (message.type === 'model') {
        loadModel(message.file, message.buf);
        return;
      }
      if (message.type === 'start') {
        recorded.length = 0;
        currentContext = message.context;
        startSession(message.file, message.lang);
        return;
      }
      if (message.type === 'audio') {
        pushAudio(message.pcm);
        return;
      }
      if (message.type === 'replay') {
        recorded.length = 0;
        currentContext = message.context;
        startSession(message.file, message.lang);
        for (const chunk of message.chunks) pushAudio(chunk);
        if (message.finish) {
          post({ type: 'final', text: finalizeLiveOrFile(message.file, message.lang) });
          recorded.length = 0;
        } else {
          post({ type: 'partial', text: liveText() });
        }
        return;
      }
      if (message.type === 'stop') {
        if (message.context) currentContext = message.context;
        const file = message.file || currentFile;
        const lang = message.lang || currentLang;
        let finalText = '';
        if (file && lang && (file !== currentFile || lang !== currentLang)) {
          // Auto switched packs after the live session; one file pass in the new language.
          closeSession();
          finalText = recorded.length > 0 ? transcribeFile(file, lang, concatRecorded()) : '';
        } else if (file && lang) {
          finalText = finalizeLiveOrFile(file, lang);
        } else {
          finishSession();
          finalText = liveText();
        }
        post({ type: 'final', text: finalText });
        recorded.length = 0;
        return;
      }
      if (message.type === 'detect') {
        detectLanguage(message.pcm, message.candidates);
      }
    } catch (err) {
      const text = err instanceof Error ? err.message : 'Voice recognition failed';
      post({ type: 'error', message: text });
    }
  })();
};
