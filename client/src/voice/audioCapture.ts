export interface MicSession {
  stream: MediaStream;
  ctx: AudioContext;
  node: AudioWorkletNode;
}

export async function openMicrophone(
  onChunk: (pcm: Float32Array) => void,
  raw: boolean,
): Promise<MicSession> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: raw
      ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
      : true,
  });
  const ctx = new AudioContext();
  await ctx.audioWorklet.addModule('/voice/pcm-capture.worklet.js');
  const source = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, 'pcm-capture');
  node.port.onmessage = (event: MessageEvent<Float32Array>) => {
    onChunk(event.data);
  };
  source.connect(node);
  if (ctx.state === 'suspended') await ctx.resume();
  return { stream, ctx, node };
}

export function closeMicrophone(session: MicSession | null): void {
  if (!session) return;
  session.node.port.onmessage = null;
  session.node.disconnect();
  session.stream.getTracks().forEach((track) => track.stop());
  void session.ctx.close();
}

export function microphoneErrorMessage(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const name = 'name' in err && typeof err.name === 'string' ? err.name : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Microphone permission was denied. You can still type the dish name.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No microphone was found. You can still type the dish name.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'The microphone is unavailable. You can still type the dish name.';
  }
  return null;
}

export function concatChunks(chunks: Float32Array[]): Float32Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
