/**
 * Pure-Node quantized Int8 vector math primitives shared by `db/` (cosine scan)
 * and `embed/` (Cohere Multilingual v3 int8 storage).
 */

export function quantizeToInt8(values: ArrayLike<number>): Int8Array {
  const out = new Int8Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const v = Math.round(Number(values[i]) || 0);
    out[i] = v < -128 ? -128 : v > 127 ? 127 : v;
  }
  return out;
}

export function int8ToBlob(vec: Int8Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

export function blobToInt8Array(blob: Uint8Array): Int8Array {
  return new Int8Array(blob.buffer, blob.byteOffset, blob.byteLength);
}

export function computeL2NormInt8(vec: Int8Array): number {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i];
    sumSq += v * v;
  }
  return Math.sqrt(sumSq);
}

export function cosineSimilarityInt8(
  queryVec: Int8Array,
  queryNorm: number,
  docVec: Int8Array,
  docNorm: number,
): number {
  if (
    queryNorm <= 0 ||
    docNorm <= 0 ||
    queryVec.length === 0 ||
    queryVec.length !== docVec.length
  ) {
    return 0;
  }
  let dot = 0;
  for (let i = 0; i < queryVec.length; i++) {
    dot += queryVec[i] * docVec[i];
  }
  return dot / (queryNorm * docNorm);
}
