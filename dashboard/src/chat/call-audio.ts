// WebAudio microphone capture (16 kHz mono PCM16 via AudioWorklet with ScriptProcessor fallback)
// and 24 kHz gapless WebAudio TTS playback queue with instant (< 10 ms) barge-in flush.

import { CallEchoCanceller } from './call-aec';
import { CallAudioRuntime, type CallAudioState } from './call-audio-runtime';
import { acquireMedia } from './call-media';
import { MIC_SAMPLE_RATE, TTS_SAMPLE_RATE } from './call-wire';
import { computeMeterBars, computeRms } from './call-vad';
import type { PlaybackProbe } from './companion-types';

const MIC_FRAME_SAMPLES = Math.round(MIC_SAMPLE_RATE * 0.1); // 100 ms = 1600 samples = 3200 bytes
const INHALE_LEAD = 0.120;
const FFT_SIZE = 1024;
const HISTORY_FRAMES = 16;

// A bounded history for output devices that lag the Web Audio render clock.
// Create the views once on attachment, keeping the public probe buffers stable.
function makeProbeHistory() {
  const stride = FFT_SIZE + FFT_SIZE / 2;
  const storage = new Float32Array(HISTORY_FRAMES * stride);
  return Array.from({ length: HISTORY_FRAMES }, (_, i) => ({
    time: 0,
    waveform: storage.subarray(i * stride, i * stride + FFT_SIZE),
    spectrum: storage.subarray(i * stride + FFT_SIZE, (i + 1) * stride),
  }));
}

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

export type MicState = 'ready' | 'muted' | 'ended';

export interface CallAudioCallbacks {
  onAudioState?: (state: CallAudioState) => void;
  onMicChange?: (state: MicState) => void;
  onMicChunk?: (pcm16: Int16Array) => void;
  onOutputLevel?: (rms: number, bars: number[]) => void;
  onPlaybackChange?: (playing: boolean) => void;
  onBurstScheduled?: (missedEnd: boolean) => void;
  onPlaybackStart?: (elapsedMs: number) => void;
  onPlaybackDrain?: (elapsedMs: number) => void;
}

export interface CallAudioController {
  readonly aec?: CallEchoCanceller;
  readonly audioState?: CallAudioState;
  readonly contextRunning?: boolean;
  unlockPlayback?(): void;
  setOutput?(deviceId: string): void;
  startMic(deviceId?: string): Promise<void>;
  stopMic(): void;
  setMicMuted(muted: boolean): void;
  enqueuePcm(pcm: Uint8Array, sampleRate?: number, continuation?: boolean): void;
  readPlaybackProbe?(): PlaybackProbe | null;
  setCompanionActive?(active: boolean): void;
  flush(): void;
  setSpeakerMuted(muted: boolean): void;
  setVolume(volume: number): void;
  isPlaying(): boolean;
  dispose(): void;
}

export class CallAudioEngine implements CallAudioController {
  readonly aec = new CallEchoCanceller();
  // Mic capture resources
  private acquisitionGen = 0;
  private disposed = false;
  private micStream: MediaStream | null = null;
  private workletModule?: Promise<void>;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micWorklet: AudioWorkletNode | null = null;
  private micScript: ScriptProcessorNode | null = null;
  private micSilentGain: GainNode | null = null;
  private micMuted = false;
  private micResampler = new StreamingDownsampler(MIC_SAMPLE_RATE);
  private micAccum: Int16Array = new Int16Array(MIC_FRAME_SAMPLES);
  private micAccumPos = 0;

  // TTS playback resources
  private pending: { pcm: Uint8Array; sampleRate: number; continuation: boolean }[] = [];
  private playGain: GainNode | null = null;
  private activeNodes = new Set<AudioBufferSourceNode>();
  private nextStartTime = 0;
  private burstStart = 0;
  private speakerMuted = false;
  private volume = 1;
  private playing = false;
  private outRms = 0;
  private outBars = new Array<number>(12).fill(0);
  private outDecayTimer: ReturnType<typeof setInterval> | null = null;

  private companionActive = false;
  private analyser: AnalyserNode | null = null;
  private inhaleAt = -1;
  private readonly waveform = new Float32Array(FFT_SIZE);
  private readonly spectrum = new Float32Array(FFT_SIZE / 2);
  private probeHistory?: ReturnType<typeof makeProbeHistory>;
  private probeWrites = 0;
  // The probe owns its scheduling bounds independently of the one-shot telemetry clock.
  private readonly probe: PlaybackProbe = {
    generation: 0, now: 0, startAt: 0, endAt: 0, sampleRate: 0,
    audible: false, inhaling: false, inhaleProgress: 0,
    waveform: this.waveform, spectrum: this.spectrum,
  };

  constructor(
    private readonly callbacks: CallAudioCallbacks = {},
    private readonly runtime = new CallAudioRuntime(),
  ) {
    runtime.onChange = (state) => {
      if (!this.contextRunning) this.resetMicSamples();
      if (state !== 'running' && this.playing) this.flush();
      else if (state === 'blocked' || state === 'interrupted') this.resetProbe();
      if (state !== 'activating' && state !== 'running') this.pending = [];
      callbacks.onAudioState?.(state);
      if (state === 'running') {
        const queued = this.pending;
        this.pending = [];
        for (const chunk of queued) this.enqueuePcm(chunk.pcm, chunk.sampleRate, chunk.continuation);
      }
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibility);
  }

  get contextRunning(): boolean {
    return this.runtime.context?.state === 'running';
  }

  get audioState(): CallAudioState {
    return this.runtime.state;
  }

  private onVisibility = (): void => {
    if (!document.hidden && !this.disposed) this.runtime.activate(true);
  };

  setOutput(deviceId: string): void {
    const ctx = this.runtime.context as (AudioContext & { setSinkId?(id: string): Promise<void> }) | null;
    void ctx?.setSinkId?.(deviceId).catch(() => ctx.setSinkId?.('').catch(() => {}));
  }

  async startMic(deviceId?: string): Promise<void> {
    if (this.disposed) return;
    this.stopMic();
    const gen = this.acquisitionGen;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone access requires a browser with mediaDevices support');
    }
    const processing: MediaTrackConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: { ideal: 1 },
    };
    const preferences = [processing, { echoCancellation: true }];
    if (deviceId) preferences.unshift(
      { ...processing, deviceId: { exact: deviceId } },
      { ...processing, deviceId: { ideal: deviceId } },
    );
    const current = () => gen === this.acquisitionGen && !this.disposed;
    let stream: MediaStream;
    try {
      stream = await acquireMedia('audio', preferences, current, 250);
    } catch (err) {
      if (!current()) return;
      throw err;
    }
    if (!current()) {
      for (const t of stream.getTracks()) t.stop();
      return;
    }

    this.micStream = stream;
    const track = stream.getAudioTracks()[0];
    try {
      if (!track || track.readyState === 'ended') throw new Error('Microphone disconnected');
      track.enabled = !this.micMuted;
      track.onended = () => {
        if (this.micStream !== stream) return;
        this.stopMic();
        this.callbacks.onMicChange?.('ended');
      };
      // Build the graph even during a pending resume. The runtime bounds activation
      // independently, so a blocked context can start capturing on the next tap.
      if (!this.contextRunning) this.runtime.activate();
      const ctx = this.runtime.context;
      if (!ctx) throw new Error('Web Audio unavailable');
      const source = this.micSource = ctx.createMediaStreamSource(stream);
      const silent = this.micSilentGain = ctx.createGain();
      silent.gain.value = 0;
      silent.connect(ctx.destination);
      const onRaw = (samples: Float32Array) => {
        if (this.micStream === stream && !track.muted && ctx.state === 'running') this.handleMicFloat(samples, ctx.sampleRate);
      };
      const installed = await this.tryInstallWorklet(ctx, source, silent, onRaw, gen);
      if (gen !== this.acquisitionGen) return;
      if (!installed) this.installScriptProcessor(ctx, source, silent, onRaw);
      track.onmute = () => {
        if (this.micStream !== stream) return;
        this.resetMicSamples();
        this.callbacks.onMicChange?.('muted');
      };
      track.onunmute = () => {
        if (this.micStream !== stream) return;
        if (!this.contextRunning) this.runtime.activate();
        this.callbacks.onMicChange?.('ready');
      };
      this.callbacks.onMicChange?.(track.muted ? 'muted' : 'ready');
    } catch (err) {
      if (gen !== this.acquisitionGen) return;
      this.stopMic();
      throw err;
    }
  }

  private async tryInstallWorklet(
    ctx: AudioContext,
    source: MediaStreamAudioSourceNode,
    sink: GainNode,
    onRaw: (samples: Float32Array) => void,
    gen: number,
  ): Promise<boolean> {
    if (!ctx.audioWorklet || typeof AudioWorkletNode === 'undefined' || typeof URL === 'undefined' || typeof Blob === 'undefined') {
      return false;
    }
    let blobUrl: string | null = null;
    try {
      // A processor name can only be registered once per context, including mic switches.
      if (!this.workletModule) {
        blobUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }));
        this.workletModule = ctx.audioWorklet.addModule(blobUrl);
      }
      await this.workletModule;
      if (gen !== this.acquisitionGen) return false;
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
        this.callbacks.onMicChunk?.(this.aec.processMic(frame, this.runtime.context?.currentTime));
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
      for (const track of this.micStream.getTracks()) {
        track.onended = track.onmute = track.onunmute = null;
        track.stop();
      }
      this.micStream = null;
    }
    this.resetMicSamples();
  }

  private resetMicSamples(): void {
    this.micAccumPos = 0;
    this.micResampler.reset();
  }

  setMicMuted(muted: boolean): void {
    this.micMuted = muted;
    this.resetMicSamples();
    if (this.micStream) {
      for (const t of this.micStream.getAudioTracks()) t.enabled = !muted;
    }
  }

  // ---- 24 kHz Gapless TTS Playback ------------------------------------------------------------

  unlockPlayback(): void {
    if (!this.disposed) this.runtime.activateFromGesture();
  }

  setCompanionActive(active: boolean): void {
    if (this.disposed || this.companionActive === active) return;
    this.companionActive = active;
    if (active) this.attachAnalyser();
    else this.detachAnalyser();
  }

  private attachAnalyser(): void {
    const ctx = this.runtime.context;
    if (!this.companionActive || !this.playGain || !ctx?.createAnalyser || this.analyser) return;
    try {
      const analyser = ctx.createAnalyser();
      analyser.fftSize = this.probe.waveform.length;
      analyser.smoothingTimeConstant = 0.15;
      analyser.minDecibels = -90;
      analyser.maxDecibels = -15;
      if (typeof ctx.getOutputTimestamp === 'function') this.probeHistory ??= makeProbeHistory();
      this.playGain.connect(analyser);
      this.analyser = analyser;
    } catch { /* Optional tap. Keep the speaker path live if analysis is unavailable. */ }
  }

  private detachAnalyser(): void {
    if (!this.analyser) return;
    try { this.playGain?.disconnect(this.analyser); } catch { /* already disconnected */ }
    try { this.analyser.disconnect(); } catch { /* context closed */ }
    this.analyser = null;
    this.probeWrites = 0;
    this.probe.audible = this.probe.inhaling = false;
    this.probe.inhaleProgress = 0;
  }

  private resetProbe(): void {
    const p = this.probe;
    p.generation++;
    p.startAt = p.endAt = p.inhaleProgress = 0;
    p.audible = p.inhaling = false;
    this.inhaleAt = -1;
    this.probeWrites = 0;
  }

  private alignProbe(renderTime: number): void {
    // The analyser window trails the render clock. Use its midpoint as the
    // sample time, and select the window closest to the sound at the speaker.
    const time = renderTime - FFT_SIZE / (2 * this.probe.sampleRate);
    if (!this.probeHistory || time <= this.probe.now) {
      this.probeWrites = 0;
      return;
    }
    const current = this.probeHistory[this.probeWrites++ % HISTORY_FRAMES];
    current.time = time;
    current.waveform.set(this.waveform);
    current.spectrum.set(this.spectrum);
    if (!this.probe.audible) return;
    let best = current;
    for (let i = 0; i < Math.min(this.probeWrites, HISTORY_FRAMES); i++) {
      const frame = this.probeHistory[i];
      if (Math.abs(frame.time - this.probe.now) < Math.abs(best.time - this.probe.now)) best = frame;
    }
    if (best !== current) {
      this.waveform.set(best.waveform);
      this.spectrum.set(best.spectrum);
    }
  }

  readPlaybackProbe(): PlaybackProbe | null {
    const ctx = this.runtime.context;
    if (!ctx || !this.analyser || this.disposed) return null;
    const p = this.probe;
    const renderTime = ctx.currentTime;
    let now = renderTime;
    try {
      const output = ctx.getOutputTimestamp?.();
      // Some devices report an all-zero timestamp until the first render quantum.
      const time = output?.contextTime;
      if (time != null && Number.isFinite(time) && (time > 0 || (time === 0 && output.performanceTime))) {
        now = time;
      }
    } catch { /* Fall back to the render clock. */ }
    p.now = now;
    p.sampleRate = ctx.sampleRate;
    const live = this.playing && ctx.state === 'running' && !this.speakerMuted && this.volume > 0;
    p.inhaling = live && this.inhaleAt >= 0 && now >= this.inhaleAt && now < p.startAt;
    p.inhaleProgress = p.inhaling ? Math.min(1, (now - this.inhaleAt) / INHALE_LEAD) : 0;
    p.audible = live && now >= p.startAt && now < p.endAt;
    if (live && renderTime >= p.startAt && now < p.endAt) {
      this.analyser.getFloatTimeDomainData(this.waveform);
      this.analyser.getFloatFrequencyData(this.spectrum);
      this.alignProbe(renderTime);
    } else {
      this.probeWrites = 0;
    }
    return p;
  }

  enqueuePcm(pcm: Uint8Array, sampleRate = TTS_SAMPLE_RATE, continuation = false): void {
    if (pcm.byteLength < 2 || this.disposed || this.audioState === 'failed') return;
    if (this.runtime.context?.state !== 'running' || this.audioState !== 'running') {
      this.runtime.activate();
    }
    const ctx = this.runtime.context;
    if (!ctx || ctx.state !== 'running' || this.audioState !== 'running') {
      // Only retain this burst during the bounded resume attempt. A failed
      // activation, epoch change or interrupt discards it without claiming VAD.
      if (this.audioState === 'activating') this.pending.push({ pcm, sampleRate, continuation });
      return;
    }
    const sr = Math.max(8000, Math.round(sampleRate || TTS_SAMPLE_RATE));
    const floats = pcm16BytesToFloat32(pcm);
    try {
      if (!this.playGain) {
        const gain = ctx.createGain();
        gain.gain.value = this.speakerMuted ? 0 : this.volume;
        gain.connect(ctx.destination);
        this.playGain = gain;
        this.attachAnalyser();
      }
      const buffer = ctx.createBuffer(1, floats.length, sr);
      buffer.getChannelData(0).set(floats);
      const node = ctx.createBufferSource();
      this.activeNodes.add(node);
      node.buffer = buffer;
      node.connect(this.playGain);
      node.onended = () => {
        if (!this.activeNodes.delete(node)) return;
        try { node.disconnect(); } catch { /* already disconnected */ }
        if (!this.activeNodes.size) {
          this.observeStart();
          this.callbacks.onPlaybackDrain?.(Math.max(0, ctx.currentTime - this.nextStartTime) * 1000);
          this.flush(true);
        }
      };
      const now = ctx.currentTime;
      const inhale = this.companionActive && !this.playing && !continuation;
      const lead = inhale ? INHALE_LEAD : 0.045;
      const startAt = this.nextStartTime > now ? this.nextStartTime : now + lead;
      node.start(startAt);
      if (!this.speakerMuted && this.volume) this.aec.feedPlayback(floats, sr, startAt);
      if (!this.contextRunning || this.audioState !== 'running') {
        this.flush();
        this.runtime.activate();
        return;
      }
      if (this.nextStartTime <= now) {
        this.observeStart();
        this.burstStart = startAt;
        this.probe.startAt = startAt;
        this.probeWrites = 0;
        this.inhaleAt = inhale ? now : -1;
        this.callbacks.onBurstScheduled?.(this.nextStartTime > 0);
      }
      this.nextStartTime = startAt + buffer.duration;
      this.probe.endAt = this.nextStartTime;
    } catch {
      const wasPlaying = this.playing;
      this.flush();
      if (!wasPlaying) this.callbacks.onPlaybackChange?.(false);
      this.runtime.fail();
      return;
    }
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
  }

  // Sample the running audio clock on existing ticks and node endings. Backdate
  // to the render boundary so neither the scheduling cushion nor callback lag is lost.
  private observeStart(): void {
    const ctx = this.runtime.context;
    if (this.burstStart && ctx?.state === 'running' && ctx.currentTime >= this.burstStart) {
      if (!this.speakerMuted && this.volume > 0) {
        this.callbacks.onPlaybackStart?.((ctx.currentTime - this.burstStart) * 1000);
      }
      this.burstStart = 0;
    }
  }

  /** Instant (< 10 ms) barge-in flush: stops all active and queued TTS nodes synchronously. */
  flush(drained = false): void {
    this.resetProbe();
    // At a natural drain the last samples can still be in the acoustic path.
    if (!drained) this.aec.reset();
    this.observeStart();
    this.burstStart = 0;
    this.pending = [];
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
    if (this.playing) {
      this.playing = false;
      this.callbacks.onPlaybackChange?.(false);
    }
    this.callbacks.onOutputLevel?.(0, this.outBars.slice());
  }

  setSpeakerMuted(muted: boolean): void {
    this.speakerMuted = muted;
    if (muted) this.aec.reset();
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
      this.observeStart();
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
    if (this.disposed) return;
    this.disposed = true;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibility);
    this.stopMic();
    this.flush();
    this.detachAnalyser();
    this.probeHistory = undefined;
    if (this.playGain) {
      try {
        this.playGain.disconnect();
      } catch {
        /* ignore */
      }
      this.playGain = null;
    }
    this.runtime.dispose();
  }
}
