import { useCallback, useEffect, useRef, useState } from 'react';
import {
  closeMicrophone,
  concatChunks,
  microphoneErrorMessage,
  openMicrophone,
  type MicSession,
} from './audioCapture';
import {
  LID_AT,
  LID_CANDIDATES,
  LID_GZIP_URL,
  LID_MOVE,
  LID_APPROX_BYTES,
  VAD_APPROX_BYTES,
  VAD_GZIP_URL,
  packById,
  packByLidLang,
  readFallbackLanguage,
  readStoredPicker,
  writeFallbackLanguage,
  writeStoredPicker,
  type VoiceLanguageId,
  type VoicePickerValue,
} from './languagePacks';
import { fetchCached, gunzipIfNeeded, pickWasmBytes } from './modelCache';
import { voiceSupportIssue } from './support';
import {
  EOU_DEBOUNCE_MS,
  EOU_STOP,
  shouldCancelEouStop,
  type VoiceDownloadProgress,
  type WorkerInbound,
  type WorkerOutbound,
} from './types';

export type VoiceStatus = 'idle' | 'loading' | 'listening' | 'finishing';

interface UseVoiceSearchOptions {
  query: string;
  onQueryChange: (value: string) => void;
  onFinal: (text: string) => void;
  context?: string;
}

interface LidWaiter {
  resolve: (value: { lang: string; p: number; ok: boolean }) => void;
}

const MAX_RECORD_SAMPLES = 20 * 16000;

export function useVoiceSearch({
  query,
  onQueryChange,
  onFinal,
  context = '',
}: UseVoiceSearchOptions) {
  const [picker, setPickerState] = useState<VoicePickerValue>(() =>
    typeof window === 'undefined' ? 'en' : readStoredPicker(),
  );
  const [status, setStatus] = useState<VoiceStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<VoiceDownloadProgress | null>(null);

  const workerRef = useRef<Worker | null>(null);
  const micRef = useRef<MicSession | null>(null);
  const chunksRef = useRef<Float32Array[]>([]);
  const samplesRef = useRef(0);
  const queryBeforeRef = useRef(query);
  const pickerRef = useRef(picker);
  const statusRef = useRef(status);
  const loadedPacksRef = useRef(new Set<string>());
  const engineReadyRef = useRef(false);
  const lidReadyRef = useRef(false);
  const activePackRef = useRef(packById(readFallbackLanguage()));
  const lidStepRef = useRef(0);
  const lidBusyRef = useRef(false);
  const stoppingRef = useRef(false);
  const rawMicRef = useRef(true);
  const peakRef = useRef(0);
  const heardRef = useRef(0);
  const lidWaiters = useRef<LidWaiter[]>([]);
  const eouTimerRef = useRef<number | null>(null);
  const eouAtRef = useRef<number | null>(null);
  const ignoreFinalRef = useRef(false);
  const startGenRef = useRef(0);
  const onQueryChangeRef = useRef(onQueryChange);
  const onFinalRef = useRef(onFinal);
  const contextRef = useRef(context);

  pickerRef.current = picker;
  statusRef.current = status;
  onQueryChangeRef.current = onQueryChange;
  onFinalRef.current = onFinal;
  contextRef.current = context;

  const setPicker = useCallback((value: VoicePickerValue) => {
    setPickerState(value);
    writeStoredPicker(value);
    if (value !== 'auto') writeFallbackLanguage(value);
  }, []);

  const post = useCallback((message: WorkerInbound, transfer?: Transferable[]) => {
    workerRef.current?.postMessage(message, transfer ?? []);
  }, []);

  const stopMic = useCallback(() => {
    closeMicrophone(micRef.current);
    micRef.current = null;
  }, []);

  const clearEouTimer = useCallback(() => {
    if (eouTimerRef.current !== null) {
      window.clearTimeout(eouTimerRef.current);
      eouTimerRef.current = null;
    }
    eouAtRef.current = null;
  }, []);

  const fail = useCallback(
    (message: string, restoreQuery: boolean) => {
      stopMic();
      clearEouTimer();
      stoppingRef.current = false;
      ignoreFinalRef.current = true;
      setStatus('idle');
      setProgress(null);
      setError(message);
      if (restoreQuery) onQueryChangeRef.current(queryBeforeRef.current);
    },
    [clearEouTimer, stopMic],
  );

  const ensureWorker = useCallback(async () => {
    if (workerRef.current && engineReadyRef.current) return;
    if (!workerRef.current) {
      const worker = new Worker(new URL('./tinyasrWorker.ts', import.meta.url), {
        type: 'module',
      });
      workerRef.current = worker;
      worker.onmessage = (event: MessageEvent<WorkerOutbound>) => {
        const message = event.data;
        if (message.type === 'ready') {
          engineReadyRef.current = true;
          return;
        }
        if (message.type === 'loaded') {
          loadedPacksRef.current = new Set([message.file]);
          return;
        }
        if (message.type === 'partial') {
          if (statusRef.current === 'listening' || statusRef.current === 'finishing') {
            onQueryChangeRef.current(message.text);
          }
          if (
            statusRef.current === 'listening' &&
            eouAtRef.current !== null &&
            shouldCancelEouStop(eouAtRef.current, performance.now())
          ) {
            clearEouTimer();
          }
          return;
        }
        if (message.type === 'eou') {
          if (statusRef.current !== 'listening') return;
          if (message.p > EOU_STOP) {
            if (eouTimerRef.current === null) {
              eouAtRef.current = performance.now();
              eouTimerRef.current = window.setTimeout(() => {
                eouTimerRef.current = null;
                eouAtRef.current = null;
                stopListeningRef.current();
              }, EOU_DEBOUNCE_MS);
            }
          } else {
            clearEouTimer();
          }
          return;
        }
        if (message.type === 'detect') {
          const waiter = lidWaiters.current.shift();
          waiter?.resolve({ lang: message.lang, p: message.p, ok: message.ok });
          return;
        }
        if (message.type === 'final') {
          if (ignoreFinalRef.current) return;
          const text = message.text.trim();
          setStatus('idle');
          setProgress(null);
          stoppingRef.current = false;
          if (!text) {
            setError('No speech detected. Try again or type the dish name.');
            onQueryChangeRef.current(queryBeforeRef.current);
            return;
          }
          setError(null);
          onQueryChangeRef.current(text);
          onFinalRef.current(text);
          return;
        }
        if (message.type === 'error') {
          fail('Voice search failed. You can still type the dish name.', true);
        }
      };
      worker.onerror = () => {
        fail('Voice search failed. You can still type the dish name.', true);
      };
    }

    setProgress({ loaded: 0, total: 1, label: 'Downloading voice engine…' });
    const wasm = await pickWasmBytes((loaded, total) => {
      setProgress({ loaded, total, label: 'Downloading voice engine…' });
    });
    const vadGz = await fetchCached(VAD_GZIP_URL, VAD_APPROX_BYTES, (loaded, total) => {
      setProgress({ loaded, total, label: 'Downloading speech detector…' });
    });
    const vad = await gunzipIfNeeded(vadGz);

    const lidGz = await fetchCached(LID_GZIP_URL, LID_APPROX_BYTES, (loaded, total) => {
      setProgress({ loaded, total, label: 'Downloading language detector…' });
    });
    const lid = await gunzipIfNeeded(lidGz);
    lidReadyRef.current = true;

    await new Promise<void>((resolve, reject) => {
      const worker = workerRef.current;
      if (!worker) {
        reject(new Error('Worker failed to start'));
        return;
      }
      const onReady = (event: MessageEvent<WorkerOutbound>) => {
        if (event.data.type === 'ready') {
          worker.removeEventListener('message', onReady);
          resolve();
        } else if (event.data.type === 'error') {
          worker.removeEventListener('message', onReady);
          reject(new Error(event.data.message));
        }
      };
      worker.addEventListener('message', onReady);
      worker.postMessage({ type: 'init', wasm, vad, lid } satisfies WorkerInbound, [
        wasm,
        vad,
        lid,
      ]);
    });
  }, [fail]);

  const ensurePack = useCallback(async (language: VoiceLanguageId) => {
    const pack = packById(language);
    if (loadedPacksRef.current.has(pack.packFile)) return pack;
    const gz = await fetchCached(pack.gzipUrl, pack.approxMb * 1e6, (loaded, total) => {
      if (statusRef.current !== 'loading') return;
      setProgress({
        loaded,
        total,
        label: `Downloading ${pack.label} voice model…`,
      });
    });
    if (statusRef.current === 'loading') {
      setProgress({
        loaded: 1,
        total: 1,
        label: `Loading ${pack.label} voice model…`,
      });
    }
    const buf = await gunzipIfNeeded(gz);
    await new Promise<void>((resolve, reject) => {
      const worker = workerRef.current;
      if (!worker) {
        reject(new Error('Worker failed to start'));
        return;
      }
      const onLoaded = (event: MessageEvent<WorkerOutbound>) => {
        if (event.data.type === 'loaded' && event.data.file === pack.packFile) {
          worker.removeEventListener('message', onLoaded);
          resolve();
        } else if (event.data.type === 'error') {
          worker.removeEventListener('message', onLoaded);
          reject(new Error(event.data.message));
        }
      };
      worker.addEventListener('message', onLoaded);
      worker.postMessage(
        { type: 'model', file: pack.packFile, buf } satisfies WorkerInbound,
        [buf],
      );
    });
    return pack;
  }, []);

  const detect = useCallback((pcm: Float32Array) => {
    return new Promise<{ lang: string; p: number; ok: boolean }>((resolve) => {
      lidWaiters.current.push({ resolve });
      const copy = pcm.slice();
      post({ type: 'detect', pcm: copy, candidates: LID_CANDIDATES }, [copy.buffer]);
    });
  }, [post]);

  const maybeLid = useCallback(async () => {
    if (pickerRef.current !== 'auto' || !lidReadyRef.current) return;
    if (lidBusyRef.current || lidStepRef.current >= LID_AT.length) return;
    const [seconds, minP] = LID_AT[lidStepRef.current];
    if (samplesRef.current < seconds * 16000) return;
    lidBusyRef.current = true;
    try {
      const pcm = concatChunks(chunksRef.current);
      const result = await detect(pcm);
      lidStepRef.current += 1;
      if (!result.ok || result.p < minP) return;
      const pack = packByLidLang(result.lang);
      if (!pack || pack.id === activePackRef.current.id) {
        if (pack) writeFallbackLanguage(pack.id);
        return;
      }
      const loaded = await ensurePack(pack.id);
      if (statusRef.current !== 'listening') return;
      activePackRef.current = loaded;
      writeFallbackLanguage(loaded.id);
      post({
        type: 'replay',
        file: loaded.packFile,
        lang: loaded.asrLang,
        chunks: chunksRef.current.map((chunk) => chunk.slice()),
        finish: false,
        context: contextRef.current,
      });
    } catch {
      // Keep the fallback language if detection fails.
    } finally {
      lidBusyRef.current = false;
    }
  }, [detect, ensurePack, post]);

  const finishWithLid = useCallback(async () => {
    let pack = activePackRef.current;
    if (pickerRef.current === 'auto' && lidReadyRef.current && chunksRef.current.length > 0) {
      try {
        const pcm = concatChunks(chunksRef.current);
        const result = await detect(pcm);
        const detected = result.ok ? packByLidLang(result.lang) : null;
        if (detected && result.p >= LID_MOVE && detected.id !== pack.id) {
          pack = await ensurePack(detected.id);
          activePackRef.current = pack;
        }
        if (detected && result.p >= 0.6) writeFallbackLanguage(detected.id);
      } catch {
        // Fall back to the language already in use.
      }
    }
    post({
      type: 'stop',
      file: pack.packFile,
      lang: pack.asrLang,
      context: contextRef.current,
    });
  }, [detect, ensurePack, post]);

  const stopListening = useCallback(() => {
    if (stoppingRef.current) return;
    if (statusRef.current !== 'listening') return;
    stoppingRef.current = true;
    clearEouTimer();
    setStatus('finishing');
    stopMic();
    void finishWithLid();
  }, [clearEouTimer, finishWithLid, stopMic]);

  const stopListeningRef = useRef(stopListening);
  stopListeningRef.current = stopListening;

  const startListening = useCallback(async () => {
    const unsupported = voiceSupportIssue();
    if (unsupported) {
      setError(unsupported);
      return;
    }
    setError(null);
    queryBeforeRef.current = query;
    setStatus('loading');
    stoppingRef.current = false;
    ignoreFinalRef.current = false;
    const gen = ++startGenRef.current;
    clearEouTimer();
    chunksRef.current = [];
    samplesRef.current = 0;
    lidStepRef.current = 0;
    peakRef.current = 0;
    heardRef.current = 0;
    rawMicRef.current = true;

    try {
      const pending: Float32Array[] = [];
      const onChunk = (pcm: Float32Array) => {
        if (statusRef.current !== 'listening') {
          pending.push(pcm.slice());
          return;
        }
        for (const sample of pcm) {
          peakRef.current = Math.max(peakRef.current, Math.abs(sample));
        }
        heardRef.current += pcm.length;
        chunksRef.current.push(pcm.slice());
        samplesRef.current += pcm.length;
        const copy = pcm.slice();
        post({ type: 'audio', pcm: copy }, [copy.buffer]);
        void maybeLid();
        if (samplesRef.current >= MAX_RECORD_SAMPLES) {
          stopListeningRef.current();
        }
        if (
          heardRef.current >= 2 * 16000 &&
          peakRef.current < 0.001 &&
          rawMicRef.current &&
          micRef.current
        ) {
          rawMicRef.current = false;
          heardRef.current = 0;
          peakRef.current = 0;
          const previous = micRef.current;
          closeMicrophone(previous);
          micRef.current = null;
          void openMicrophone(onChunk, false)
            .then((session) => {
              if (statusRef.current === 'listening') micRef.current = session;
              else closeMicrophone(session);
            })
            .catch(() => {
              fail('No sound from the microphone. You can still type the dish name.', true);
            });
        }
      };

      const mic = await openMicrophone(onChunk, true);
      if (startGenRef.current !== gen) {
        closeMicrophone(mic);
        setProgress(null);
        return;
      }
      micRef.current = mic;

      await ensureWorker();
      if (startGenRef.current !== gen) {
        setProgress(null);
        return;
      }
      const startLang =
        pickerRef.current === 'auto' ? readFallbackLanguage() : pickerRef.current;
      const pack = await ensurePack(startLang);
      if (startGenRef.current !== gen) {
        setProgress(null);
        return;
      }
      activePackRef.current = pack;
      setProgress(null);

      post({
        type: 'start',
        file: pack.packFile,
        lang: pack.asrLang,
        context: contextRef.current,
      });
      setStatus('listening');
      statusRef.current = 'listening';
      for (const chunk of pending) onChunk(chunk);
    } catch (err) {
      if (startGenRef.current !== gen) return;
      stopMic();
      setStatus('idle');
      setProgress(null);
      const micMessage = microphoneErrorMessage(err);
      if (micMessage) {
        setError(micMessage);
        return;
      }
      const message = err instanceof Error ? err.message : '';
      if (/Download failed|Failed to fetch|NetworkError|Could not load/i.test(message)) {
        setError('Could not download the voice model. Check your connection and try again.');
        return;
      }
      setError('Voice search could not start. You can still type the dish name.');
    }
  }, [clearEouTimer, ensurePack, ensureWorker, fail, maybeLid, post, query, stopMic]);

  const cancel = useCallback(
    (restoreQuery: boolean) => {
      if (statusRef.current === 'idle') return;
      startGenRef.current += 1;
      ignoreFinalRef.current = true;
      stoppingRef.current = false;
      clearEouTimer();
      stopMic();
      setStatus('idle');
      setProgress(null);
      setError(null);
      if (restoreQuery) onQueryChangeRef.current(queryBeforeRef.current);
    },
    [clearEouTimer, stopMic],
  );

  const toggle = useCallback(() => {
    if (statusRef.current === 'listening') {
      stopListening();
      return;
    }
    if (statusRef.current === 'loading' || statusRef.current === 'finishing') return;
    void startListening();
  }, [startListening, stopListening]);

  useEffect(() => {
    return () => {
      clearEouTimer();
      stopMic();
      workerRef.current?.terminate();
      workerRef.current = null;
    };
  }, [clearEouTimer, stopMic]);

  return {
    picker,
    setPicker,
    status,
    error,
    progress,
    toggle,
    cancel,
  };
}
