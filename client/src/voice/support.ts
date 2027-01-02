export function voiceSupportIssue(): string | null {
  if (typeof window === 'undefined') {
    return 'Voice search is not supported in this browser.';
  }
  if (!window.isSecureContext) {
    return 'Voice search needs HTTPS or localhost.';
  }
  if (typeof WebAssembly === 'undefined') {
    return 'Voice search needs WebAssembly, which this browser does not support.';
  }
  if (!WebAssembly.validate(simdProbeModule())) {
    return 'Voice search needs WebAssembly SIMD, which this browser does not support.';
  }
  if (typeof Worker === 'undefined') {
    return 'Voice search needs Web Workers, which this browser does not support.';
  }
  if (typeof AudioWorkletNode === 'undefined' || typeof AudioContext === 'undefined') {
    return 'Voice search needs AudioWorklet, which this browser does not support.';
  }
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    return 'Voice search needs microphone access, which this browser does not support.';
  }
  if (typeof DecompressionStream === 'undefined') {
    return 'Voice search needs gzip decompression, which this browser does not support.';
  }
  return null;
}

/** Minimal wasm module that uses a SIMD opcode; validate() is false without SIMD. */
function simdProbeModule(): Uint8Array<ArrayBuffer> {
  return Uint8Array.of(
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x05, 0x01, 0x60,
    0x00, 0x01, 0x7b, 0x03, 0x02, 0x01, 0x00, 0x0a, 0x0a, 0x01, 0x08, 0x00,
    0x41, 0x00, 0xfd, 0x0f, 0xfd, 0x62, 0x0b,
  );
}
