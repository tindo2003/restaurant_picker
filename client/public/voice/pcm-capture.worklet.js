/* Capture mic audio at the device rate, resample to 16 kHz mono, emit ~40 ms frames. */
class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.t = 0;
    this.prev = 0;
    this.prevFiltered = 0;
    this.out = [];
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    const ratio = this.ratio;
    const n = channel.length;
    const filtered = new Float32Array(n);
    for (let j = 0; j < n; j++) {
      const a = j > 0 ? channel[j - 1] : this.prev;
      const b = channel[j];
      const d = j + 1 < n ? channel[j + 1] : channel[j];
      filtered[j] = ratio >= 2 ? (a + b + d) / 3 : b;
    }
    let t = this.t;
    while (t < n - 1) {
      const k = Math.floor(t);
      const f = t - k;
      const a = k < 0 ? this.prevFiltered : filtered[k];
      this.out.push(a + (filtered[k + 1] - a) * f);
      t += ratio;
    }
    this.t = t - n;
    this.prev = channel[n - 1];
    this.prevFiltered = filtered[n - 1];
    if (this.out.length >= 640) {
      const frame = Float32Array.from(this.out);
      this.out = [];
      this.port.postMessage(frame, [frame.buffer]);
    }
    return true;
  }
}

registerProcessor('pcm-capture', PcmCaptureProcessor);
