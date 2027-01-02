import type { VoiceDownloadProgress } from './types';

const CACHE_NAME = 'dishmap-tinyasr-v2';

export async function gunzipIfNeeded(buf: ArrayBuffer): Promise<ArrayBuffer> {
  const bytes = new Uint8Array(buf);
  if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    return buf;
  }
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

async function openCache(): Promise<Cache | null> {
  if (typeof caches === 'undefined') return null;
  try {
    return await caches.open(CACHE_NAME);
  } catch {
    return null;
  }
}

export async function fetchCached(
  url: string,
  approxBytes: number,
  onProgress?: (loaded: number, total: number) => void,
): Promise<ArrayBuffer> {
  const cache = await openCache();
  if (cache) {
    const hit = await cache.match(url);
    if (hit) {
      const buf = await hit.arrayBuffer();
      onProgress?.(buf.byteLength, buf.byteLength);
      return buf;
    }
  }

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Download failed (${response.status})`);
  }

  const total = Number(response.headers.get('content-length')) || approxBytes;
  if (!response.body) {
    const buf = await response.arrayBuffer();
    onProgress?.(buf.byteLength, buf.byteLength || total);
    if (cache) {
      try {
        await cache.put(url, new Response(buf.slice(0)));
      } catch {
        // Quota or private mode: keep going without cache.
      }
    }
    return buf;
  }

  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let loaded = 0;
  onProgress?.(0, total);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      parts.push(value);
      loaded += value.byteLength;
      onProgress?.(loaded, total);
    }
  }
  const buf = concatBytes(parts, loaded);
  if (cache) {
    try {
      await cache.put(
        url,
        new Response(buf.slice(0), {
          headers: { 'Content-Type': 'application/octet-stream' },
        }),
      );
    } catch {
      // ignore cache write failures
    }
  }
  return buf;
}

function concatBytes(parts: Uint8Array[], total: number): ArrayBuffer {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out.buffer;
}

export async function pickWasmBytes(
  onProgress?: (loaded: number, total: number) => void,
): Promise<ArrayBuffer> {
  const relaxedUrl = '/tinyasr/tinyasr-relaxed.wasm';
  try {
    const relaxed = await fetchCached(relaxedUrl, 881_201, onProgress);
    if (WebAssembly.validate(relaxed)) return relaxed;
  } catch {
    // Fall through to the baseline SIMD build.
  }
  return fetchCached('/tinyasr/tinyasr.wasm', 885_977, onProgress);
}

export function formatProgress(progress: VoiceDownloadProgress): string {
  if (progress.total <= 1) return progress.label;
  const loadedMb = (progress.loaded / 1e6).toFixed(1);
  const totalMb = (Math.max(progress.total, progress.loaded) / 1e6).toFixed(1);
  return `${progress.label} ${loadedMb} / ${totalMb} MB`;
}
