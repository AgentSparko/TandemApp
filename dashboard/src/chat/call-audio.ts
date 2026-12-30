// WebAudio microphone capture (16 kHz mono PCM16 via AudioWorklet with ScriptProcessor fallback)
// and 24 kHz gapless WebAudio TTS playback queue with instant (< 10 ms) barge-in flush.

import { MIC_SAMPLE_RATE, TTS_SAMPLE_RATE } from './call-wire';
import { computeMeterBars, computeRms } from './call-vad';

const MIC_FRAME_SAMPLES = Math.round(MIC_SAMPLE_RATE * 0.1); // 100 ms = 1600 samples = 3200 bytes

// Inline AudioWorklet processor loaded via a short-lived Blob URL (revoked right after addModule)
const WORKLET_NAME = 'tandem-call-mic-processor';
const WORKLET_SOURCE = `
class TandemMicProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch && ch.length) {
      const copy = new Float32Array(ch.length);
      copy.set(ch);
      this.port.postMessage(copy, [copy.buffer]);
    }
    return true;
  }
}
registerProcessor('${WORKLET_NAME}', TandemMicProcessor);
`;

/** Convert little-endian signed 16-bit PCM bytes into normalized Float32 samples [-1, 1]. */
export function pcm16BytesToFloat32(pcm: Uint8Array): Float32Array {
  const count = pcm.byteLength >> 1;
  const out = new Float32Array(count);
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  for (let i = 0; i < count; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

/** Downsample mono Float32 audio from native hardware rate (e.g. 48/44.1 kHz) to 16 kHz PCM16. */
export function downsampleTo16kPcm16(input: Float32Array, inputSampleRate: number, targetRate = MIC_SAMPLE_RATE): Int16Array {
  if (!input.length) return new Int16Array(0);
  if (inputSampleRate <= 0 || inputSampleRate === targetRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) out[i] = floatToInt16(input[i]);
    return out;
  }
  const ratio = inputSampleRate / targetRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLen);
  if (ratio > 1) {
    // Box-filter averaging over each decimation window prevents high-frequency aliasing
    for (let i = 0; i < outLen; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let acc = 0;
      for (let j = start; j < end; j++) acc += input[j];
      out[i] = floatToInt16(acc / (end - start));
    }
  } else {
    // Upsample with linear interpolation
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = input[Math.min(idx, input.length - 1)];
      const b = input[Math.min(idx + 1, input.length - 1)];
      out[i] = floatToInt16(a + (b - a) * frac);
    }
  }
  return out;
}

export class StreamingDownsampler {
  private carry: Float32Array = new Float32Array(0);
  private fracPos = 0;

  constructor(private readonly targetRate = MIC_SAMPLE_RATE) {}

  reset(): void {
    this.carry = new Float32Array(0);
    this.fracPos = 0;
  }

  /** Feed an arbitrary-sized chunk (such as 128-sample AudioWorklet quanta) with zero sample drift. */
  push(input: Float32Array, inputSampleRate: number): Int16Array {
    if (!input.length) return new Int16Array(0);
    if (inputSampleRate <= 0 || inputSampleRate === this.targetRate) {
      return downsampleTo16kPcm16(input, this.targetRate, this.targetRate);
    }
    const ratio = inputSampleRate / this.targetRate;
    const buf = this.carry.length ? concatFloat32(this.carry, input) : input;
    const avail = buf.length - this.fracPos;
    if (avail < ratio) {
      this.carry = buf.slice();
      return new Int16Array(0);
    }
    const outLen = Math.floor(avail / ratio);
    const out = new Int16Array(outLen);
    let pos = this.fracPos;
    if (ratio > 1) {
      for (let i = 0; i < outLen; i++) {
        const start = Math.floor(pos);
        const nextPos = pos + ratio;
        const end = Math.min(buf.length, Math.max(start + 1, Math.floor(nextPos)));
        let acc = 0;
        for (let j = start; j < end; j++) acc += buf[j];
        out[i] = floatToInt16(acc / (end - start));
        pos = nextPos;
      }
    } else {
      for (let i = 0; i < outLen; i++) {
        const idx = Math.floor(pos);
        const frac = pos - idx;
        const a = buf[Math.min(idx, buf.length - 1)];
        const b = buf[Math.min(idx + 1, buf.length - 1)];
        out[i] = floatToInt16(a + (b - a) * frac);
        pos += ratio;
      }
    }
    const consumed = Math.floor(pos);
    this.fracPos = pos - consumed;
    this.carry = consumed < buf.length ? buf.slice(consumed) : new Float32Array(0);
    return out;
  }
}

function concatFloat32(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function floatToInt16(sample: number): number {
  const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
  return clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
}

export interface CallAudioCallbacks {
  onMicChunk?: (pcm16: Int16Array) => void;
  onOutputLevel?: (rms: number, bars: number[]) => void;
  onPlaybackChange?: (playing: boolean) => void;
}

export interface CallAudioController {
  unlockPlayback?(): void;
  startMic(deviceId?: string): Promise<void>;
  stopMic(): void;
  setMicMuted(muted: boolean): void;
  enqueuePcm(pcm: Uint8Array, sampleRate?: number): void;
  flush(): void;
  setSpeakerMuted(muted: boolean): void;
  setVolume(volume: number): void;
  isPlaying(): boolean;
  dispose(): void;
}

function createAudioContext(sampleRate?: number): AudioContext {
  const Ctor = (typeof window !== 'undefined' ? window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext : undefined);
  if (!Ctor) throw new Error('WebAudio API is not available in this browser');
  try {
    return sampleRate ? new Ctor({ sampleRate }) : new Ctor();
  } catch {
    return new Ctor();
  }
}

export class CallAudioEngine implements CallAudioController {
  private callbacks: CallAudioCallbacks;

  // Mic capture resources
  private acquisitionGen = 0;
  private disposed = false;
  private micStream: MediaStream | null = null;
  private micCtx: AudioContext | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micWorklet: AudioWorkletNode | null = null;
  private micScript: ScriptProcessorNode | null = null;
  private micSilentGain: GainNode | null = null;
  private micMuted = false;
  private micResampler = new StreamingDownsampler(MIC_SAMPLE_RATE);
  private micAccum: Int16Array = new Int16Array(MIC_FRAME_SAMPLES);
  private micAccumPos = 0;

  // TTS playback resources
  private playCtx: AudioContext | null = null;
  private playGain: GainNode | null = null;
  private activeNodes = new Set<AudioBufferSourceNode>();
  private nextStartTime = 0;
  private speakerMuted = false;
  private volume = 1;
  private playing = false;
  private outRms = 0;
  private outBars = new Array<number>(12).fill(0);
  private outDecayTimer: ReturnType<typeof setInterval> | null = null;

  constructor(callbacks: CallAudioCallbacks = {}) {
    this.callbacks = callbacks;
  }

  async startMic(deviceId?: string): Promise<void> {
    this.stopMic();
    this.disposed = false;
    const gen = ++this.acquisitionGen;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone access requires a browser with mediaDevices support');
    }
    const audioConstraint: MediaTrackConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    };
    const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraint, video: false });
    if (gen !== this.acquisitionGen || this.disposed) {
      for (const t of stream.getTracks()) t.stop();
      return;
    }

    // Store stream immediately before AudioContext creation/resume so stopMic()/dispose()
    // can stop tracks synchronously even if ctx.resume() stays pending.
    this.micStream = stream;
    for (const t of stream.getAudioTracks()) t.enabled = !this.micMuted;

    let ctx: AudioContext;
    try {
      ctx = createAudioContext();
    } catch (err) {
      for (const t of stream.getTracks()) t.stop();
      if (this.micStream === stream) this.micStream = null;
      throw err;
    }
    // Store ctx immediately before awaiting ctx.resume() so stopMic()/dispose() closes it synchronously.
    this.micCtx = ctx;

    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => undefined);
    }
    if (gen !== this.acquisitionGen || this.disposed || this.micStream !== stream || this.micCtx !== ctx) {
      for (const t of stream.getTracks()) t.stop();
      void ctx.close().catch(() => undefined);
      if (this.micStream === stream) this.micStream = null;
      if (this.micCtx === ctx) this.micCtx = null;
      return;
    }

    let source: MediaStreamAudioSourceNode;
    let silent: GainNode;
    try {
      source = ctx.createMediaStreamSource(stream);
      this.micSource = source;

      // Silent sink prevents feedback while keeping ScriptProcessorNode active
      silent = ctx.createGain();
      silent.gain.value = 0;
      silent.connect(ctx.destination);
      this.micSilentGain = silent;
    } catch (err) {
      this.stopMic();
      throw err;
    }

    const onRaw = (samples: Float32Array) => this.handleMicFloat(samples, ctx.sampleRate);

    const installedWorklet = await this.tryInstallWorklet(ctx, source, silent, onRaw, gen, stream);
    if (gen !== this.acquisitionGen || this.disposed || this.micStream !== stream || this.micCtx !== ctx) {
      for (const t of stream.getTracks()) t.stop();
      void ctx.close().catch(() => undefined);
      if (this.micStream === stream) this.micStream = null;
      if (this.micCtx === ctx) this.micCtx = null;
      return;
    }
    if (!installedWorklet) {
      this.installScriptProcessor(ctx, source, silent, onRaw);
    }
  }

  private async tryInstallWorklet(
    ctx: AudioContext,
    source: MediaStreamAudioSourceNode,
    sink: GainNode,
    onRaw: (samples: Float32Array) => void,
    gen: number,
    stream: MediaStream,
  ): Promise<boolean> {
    if (!ctx.audioWorklet || typeof AudioWorkletNode === 'undefined' || typeof URL === 'undefined' || typeof Blob === 'undefined') {
      return false;
    }
    let blobUrl: string | null = null;
    try {
      blobUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }));
      await ctx.audioWorklet.addModule(blobUrl);
      // Capture may have been stopped or disposed while addModule awaited
      if (gen !== this.acquisitionGen || this.disposed || this.micCtx !== ctx) {
        for (const t of stream.getTracks()) t.stop();
        void ctx.close().catch(() => undefined);
        return true;
      }
      const node = new AudioWorkletNode(ctx, WORKLET_NAME, { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
      node.port.onmessage = (ev: MessageEvent<Float32Array>) => {
        if (ev.data instanceof Float32Array) onRaw(ev.data);
      };
      source.connect(node);
      node.connect(sink);
      this.micWorklet = node;
      return true;
    } catch {
      return false;
    } finally {
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    }
  }

  private installScriptProcessor(
    ctx: AudioContext,
    source: MediaStreamAudioSourceNode,
    sink: GainNode,
    onRaw: (samples: Float32Array) => void,
  ): void {
    const proc = ctx.createScriptProcessor(2048, 1, 1);
    proc.onaudioprocess = (ev: AudioProcessingEvent) => {
      const ch = ev.inputBuffer.getChannelData(0);
      if (ch.length) onRaw(ch);
    };
    source.connect(proc);
    proc.connect(sink);
    this.micScript = proc;
  }

  private handleMicFloat(samples: Float32Array, sampleRate: number): void {
    if (this.micMuted) return;
    const pcm16 = this.micResampler.push(samples, sampleRate);
    let off = 0;
    while (off < pcm16.length) {
      const take = Math.min(pcm16.length - off, MIC_FRAME_SAMPLES - this.micAccumPos);
      this.micAccum.set(pcm16.subarray(off, off + take), this.micAccumPos);
      this.micAccumPos += take;
      off += take;
      if (this.micAccumPos >= MIC_FRAME_SAMPLES) {
        const frame = this.micAccum.slice();
        this.micAccumPos = 0;
        this.callbacks.onMicChunk?.(frame);
      }
    }
  }

  stopMic(): void {
    this.acquisitionGen += 1;
    if (this.micWorklet) {
      this.micWorklet.port.onmessage = null;
      try {
        this.micWorklet.disconnect();
      } catch {
        /* ignore */
      }
      this.micWorklet = null;
    }
    if (this.micScript) {
      this.micScript.onaudioprocess = null;
      try {
        this.micScript.disconnect();
      } catch {
        /* ignore */
      }
      this.micScript = null;
    }
    if (this.micSource) {
      try {
        this.micSource.disconnect();
      } catch {
        /* ignore */
      }
      this.micSource = null;
    }
    if (this.micSilentGain) {
      try {
        this.micSilentGain.disconnect();
      } catch {
        /* ignore */
      }
      this.micSilentGain = null;
    }
    if (this.micStream) {
      for (const track of this.micStream.getTracks()) track.stop();
      this.micStream = null;
    }
    if (this.micCtx) {
      const ctx = this.micCtx;
      this.micCtx = null;
      void ctx.close().catch(() => undefined);
    }
    this.micAccumPos = 0;
    this.micResampler.reset();
  }

  setMicMuted(muted: boolean): void {
    this.micMuted = muted;
    this.micAccumPos = 0;
    this.micResampler.reset();
    if (this.micStream) {
      for (const t of this.micStream.getAudioTracks()) t.enabled = !muted;
    }
  }

  // ---- 24 kHz Gapless TTS Playback ------------------------------------------------------------

  /** Synchronously create and unlock the playback AudioContext inside a user gesture (critical for iOS Safari). */
  unlockPlayback(): void {
    const ctx = this.ensurePlaybackContext();
    if (!ctx) return;
    try {
      // Prime iOS Safari WebKit audio output synchronously within the user tap
      const silent = ctx.createBuffer(1, 1, ctx.sampleRate || TTS_SAMPLE_RATE);
      const src = ctx.createBufferSource();
      src.buffer = silent;
      src.connect(this.playGain ?? ctx.destination);
      src.start(0);
    } catch {
      /* ignore */
    }
  }

  private ensurePlaybackContext(): AudioContext | null {
    if (this.playCtx) {
      if (this.playCtx.state !== 'running') void this.playCtx.resume().catch(() => undefined);
      return this.playCtx;
    }
    try {
      // Use the device's native hardware sample rate (e.g. 48 kHz on iOS) instead of forcing 24 kHz
      // so playback does not conflict with the 48 kHz microphone AudioSession on iOS Safari.
      const ctx = createAudioContext();
      const gain = ctx.createGain();
      gain.gain.value = this.speakerMuted ? 0 : this.volume;
      gain.connect(ctx.destination);
      ctx.onstatechange = () => {
        if (this.playCtx === ctx && this.playing && ctx.state !== 'running') {
          void ctx.resume().catch(() => undefined);
        }
      };
      this.playCtx = ctx;
      this.playGain = gain;
      if (ctx.state !== 'running') void ctx.resume().catch(() => undefined);
      return ctx;
    } catch {
      return null;
    }
  }

  enqueuePcm(pcm: Uint8Array, sampleRate = TTS_SAMPLE_RATE): void {
    if (!pcm.byteLength) return;
    const ctx = this.ensurePlaybackContext();
    if (!ctx || !this.playGain) return;
    const sr = Math.max(8000, Math.round(sampleRate || TTS_SAMPLE_RATE));
    const floats = pcm16BytesToFloat32(pcm);
    if (!floats.length) return;

    const buffer = ctx.createBuffer(1, floats.length, sr);
    buffer.getChannelData(0).set(floats);

    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(this.playGain);

    const now = ctx.currentTime;
    // 45 ms cushion on the first chunk of a burst prevents iOS Safari underruns, then exact gapless scheduling
    const startAt = this.nextStartTime > now + 0.005 ? this.nextStartTime : now + 0.045;
    this.nextStartTime = startAt + buffer.duration;

    this.activeNodes.add(node);
    if (!this.playing) {
      this.playing = true;
      this.callbacks.onPlaybackChange?.(true);
    }

    // Update real-time speaking meter from incoming PCM energy
    const rms = computeRms(floats);
    const bars = computeMeterBars(floats, sr, 12);
    this.outRms = rms;
    for (let i = 0; i < 12; i++) {
      this.outBars[i] = this.outBars[i] * 0.35 + bars[i] * 0.65;
    }
    this.callbacks.onOutputLevel?.(this.outRms, this.outBars.slice());
    this.ensureDecayTimer();

    node.onended = () => {
      this.activeNodes.delete(node);
      try {
        node.disconnect();
      } catch {
        /* ignore */
      }
      if (this.activeNodes.size === 0) {
        this.playing = false;
        this.nextStartTime = 0;
        this.outRms = 0;
        this.outBars.fill(0);
        this.callbacks.onOutputLevel?.(0, this.outBars.slice());
        this.callbacks.onPlaybackChange?.(false);
        this.stopDecayTimer();
      }
    };

    try {
      node.start(startAt);
    } catch {
      this.activeNodes.delete(node);
    }
  }

  /** Instant (< 10 ms) barge-in flush: stops all active and queued TTS nodes synchronously. */
  flush(): void {
    const nodes = Array.from(this.activeNodes);
    this.activeNodes.clear();
    for (const node of nodes) {
      node.onended = null;
      try {
        node.stop(0);
      } catch {
        /* already ended */
      }
      try {
        node.disconnect();
      } catch {
        /* ignore */
      }
    }
    this.nextStartTime = 0;
    this.outRms = 0;
    this.outBars.fill(0);
    this.stopDecayTimer();
    this.callbacks.onOutputLevel?.(0, this.outBars.slice());
    if (this.playing) {
      this.playing = false;
      this.callbacks.onPlaybackChange?.(false);
    }
  }

  setSpeakerMuted(muted: boolean): void {
    this.speakerMuted = muted;
    if (this.playGain) {
      this.playGain.gain.value = muted ? 0 : this.volume;
    }
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(1, volume));
    if (this.playGain && !this.speakerMuted) {
      this.playGain.gain.value = this.volume;
    }
  }

  isPlaying(): boolean {
    return this.playing;
  }

  private ensureDecayTimer(): void {
    if (this.outDecayTimer) return;
    this.outDecayTimer = setInterval(() => {
      if (!this.playing) {
        this.stopDecayTimer();
        return;
      }
      this.outRms *= 0.78;
      for (let i = 0; i < 12; i++) {
        this.outBars[i] *= 0.8;
        if (this.outBars[i] < 0.01) this.outBars[i] = 0;
      }
      this.callbacks.onOutputLevel?.(this.outRms, this.outBars.slice());
    }, 90);
  }

  private stopDecayTimer(): void {
    if (this.outDecayTimer) {
      clearInterval(this.outDecayTimer);
      this.outDecayTimer = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.acquisitionGen += 1;
    this.stopMic();
    this.flush();
    if (this.playGain) {
      try {
        this.playGain.disconnect();
      } catch {
        /* ignore */
      }
      this.playGain = null;
    }
    if (this.playCtx) {
      const ctx = this.playCtx;
      this.playCtx = null;
      void ctx.close().catch(() => undefined);
    }
  }
}
