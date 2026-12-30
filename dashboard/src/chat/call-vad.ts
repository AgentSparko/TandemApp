// Lightweight client-side RMS energy + hang-time VAD and barge-in detector, plus a 12-bar
// normalized voice-band meter (0..1) shared by mic input and TTS playback output.

export interface VadOptions {
  /** RMS threshold (0..1) to enter speech in listening state. Default 0.022. */
  speechThreshold?: number;
  /** Sustained speech duration (ms) before firing onSpeechStart. Default 160 ms. */
  speechMinMs?: number;
  /** Sustained silence duration (ms) after speech before firing onSpeechEnd. Default 1250 ms. */
  silenceEndMs?: number;
  /** Shorter utterances are cleared instead of committed by the session. Default 320 ms. */
  minUtteranceMs?: number;
  /** Higher RMS threshold (0..1) required to trigger barge-in while assistant speaks. Default 0.085. */
  bargeInThreshold?: number;
  /** Sustained speech duration (ms) above bargeInThreshold to fire onBargeIn. Default 320 ms. */
  bargeInMinMs?: number;
  /** Number of normalized meter bars (0..1). Default 12. */
  bars?: number;
  onSpeechStart?: () => void;
  onSpeechEnd?: (speechDurationMs: number) => void;
  onBargeIn?: () => void;
  onLevel?: (rms: number, bars: number[]) => void;
}

export interface VadProcessOptions {
  /** True while the assistant is speaking or actively generating a turn. */
  assistantSpeaking?: boolean;
  /** When false, levels are still computed but speech start/end callbacks do not fire. */
  enabled?: boolean;
  /** Whether automatic voice barge-in may fire while assistantSpeaking is true. Default true when omitted. */
  allowBargeIn?: boolean;
  /** Current assistant TTS playback RMS (0..1) for relative echo-rejection during voice barge-in. */
  outputRms?: number;
}

export interface VadFrameResult {
  rms: number;
  bars: number[];
  speaking: boolean;
  finishing: boolean;
  speechStarted: boolean;
  speechEnded: boolean;
  bargedIn: boolean;
}

// 12 log-spaced voice-band probe frequencies (Hz), spanning fundamental pitch to sibilants
const VOICE_BANDS_HZ = [130, 185, 260, 360, 500, 700, 960, 1300, 1750, 2300, 3000, 3800];

/** Compute RMS amplitude (0..1) of a PCM16 or normalized Float32 frame. */
export function computeRms(pcm: Int16Array | Float32Array): number {
  const n = pcm.length;
  if (!n) return 0;
  let sumSq = 0;
  if (pcm instanceof Int16Array) {
    for (let i = 0; i < n; i++) {
      const s = pcm[i] / 32768;
      sumSq += s * s;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const s = pcm[i];
      sumSq += s * s;
    }
  }
  return Math.sqrt(sumSq / n);
}

/** Lightweight 12-band normalized energy meter (0..1) via Goertzel resonators over up to 256 samples. */
export function computeMeterBars(pcm: Int16Array | Float32Array, sampleRate = 16000, count = 12): number[] {
  const bars = new Array<number>(count).fill(0);
  const len = pcm.length;
  if (!len || sampleRate <= 0) return bars;
  const win = Math.min(len, 256);
  // Keep the original sample rate. Striding across a long frame shifts the probe frequencies.
  const offset = Math.floor((len - win) / 2);
  const inv = pcm instanceof Int16Array ? 1 / 32768 : 1;
  // Quick energy gate so pure silence stays exact 0
  let peak = 0;
  for (let i = offset; i < offset + win; i++) {
    const a = Math.abs(pcm[i] * inv);
    if (a > peak) peak = a;
  }
  if (peak < 1e-4) return bars;

  const nyquist = sampleRate * 0.48;
  for (let b = 0; b < count; b++) {
    const freq = Math.min(VOICE_BANDS_HZ[b % VOICE_BANDS_HZ.length], nyquist);
    const omega = (2 * Math.PI * freq) / sampleRate;
    const coeff = 2 * Math.cos(omega);
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < win; i++) {
      // Hann taper reduces spectral leakage across adjacent bars
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / Math.max(1, win - 1));
      const x = pcm[offset + i] * inv * w;
      const s0 = x + coeff * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    const power = Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2);
    const mag = Math.sqrt(power) / Math.max(1, win * 0.5);
    // Log-compressed perceptual scaling onto [0, 1]
    const norm = Math.log1p(mag * 38) / Math.log1p(12);
    bars[b] = Math.max(0, Math.min(1, norm));
  }
  return bars;
}

export class VoiceActivityDetector {
  private readonly speechThreshold: number;
  private readonly speechMinMs: number;
  private silenceEndMs: number;
  readonly minUtteranceMs: number;
  private noiseFloor = 0.008;
  private readonly bargeInThreshold: number;
  private readonly bargeInMinMs: number;
  private readonly barCount: number;
  private readonly opts: VadOptions;

  private inSpeech = false;
  private speechAccumMs = 0;
  private silenceAccumMs = 0;
  private utteranceMs = 0;
  private bargeInAccumMs = 0;
  private bargeInFired = false;
  private lastRms = 0;
  private smoothedBars: number[];

  constructor(opts: VadOptions = {}) {
    this.opts = opts;
    this.speechThreshold = opts.speechThreshold ?? 0.022;
    this.speechMinMs = opts.speechMinMs ?? 160;
    this.silenceEndMs = opts.silenceEndMs ?? 1250;
    this.minUtteranceMs = opts.minUtteranceMs ?? 320;
    this.bargeInThreshold = opts.bargeInThreshold ?? 0.085;
    this.bargeInMinMs = opts.bargeInMinMs ?? 320;
    this.barCount = opts.bars ?? 12;
    this.smoothedBars = new Array<number>(this.barCount).fill(0);
  }

  get speaking(): boolean {
    return this.inSpeech;
  }

  get finishing(): boolean {
    return this.inSpeech && this.silenceAccumMs >= 250;
  }

  setSilenceEndMs(ms: number): void {
    this.silenceEndMs = ms;
  }

  get rms(): number {
    return this.lastRms;
  }

  get bars(): number[] {
    return this.smoothedBars.slice();
  }

  reset(): void {
    this.noiseFloor = 0.008;
    this.inSpeech = false;
    this.speechAccumMs = 0;
    this.silenceAccumMs = 0;
    this.utteranceMs = 0;
    this.bargeInAccumMs = 0;
    this.bargeInFired = false;
    this.lastRms = 0;
    this.smoothedBars.fill(0);
  }

  /** Smoothly decay meter bars toward zero when muted or idle. */
  decay(): number[] {
    this.lastRms *= 0.6;
    if (this.lastRms < 1e-4) this.lastRms = 0;
    for (let i = 0; i < this.barCount; i++) {
      this.smoothedBars[i] *= 0.65;
      if (this.smoothedBars[i] < 0.01) this.smoothedBars[i] = 0;
    }
    return this.bars;
  }

  process(pcm: Int16Array | Float32Array, sampleRate = 16000, proc: VadProcessOptions = {}): VadFrameResult {
    const rms = computeRms(pcm);
    const frameMs = sampleRate > 0 ? (pcm.length / sampleRate) * 1000 : 0;
    const rawBars = computeMeterBars(pcm, sampleRate, Math.max(12, this.barCount));
    for (let i = 0; i < this.barCount; i++) {
      const target = rawBars[i];
      // Fast attack, smooth release
      const alpha = target >= this.smoothedBars[i] ? 0.65 : 0.32;
      this.smoothedBars[i] = this.smoothedBars[i] * (1 - alpha) + target * alpha;
      if (this.smoothedBars[i] < 0.005) this.smoothedBars[i] = 0;
    }
    this.lastRms = rms;
    const barsOut = this.bars;
    let speechStarted = false;
    let speechEnded = false;
    let bargedIn = false;
    const result = () => {
      this.opts.onLevel?.(rms, barsOut);
      return { rms, bars: barsOut, speaking: this.inSpeech, finishing: this.finishing, speechStarted, speechEnded, bargedIn };
    };

    const assistantSpeaking = Boolean(proc.assistantSpeaking);
    const enabled = proc.enabled !== false;

    if (assistantSpeaking) {
      // While assistant is busy/speaking, never run normal speech start/end detection.
      this.speechAccumMs = 0;
      this.silenceAccumMs = 0;
      if (proc.allowBargeIn === false) {
        this.bargeInAccumMs = 0;
        this.bargeInFired = false;
        this.inSpeech = false;
        this.utteranceMs = 0;
        return result();
      }
      // Voice barge-in mode (e.g. headphones): require sustained energy well above both the
      // absolute barge-in threshold and the assistant's current playback output RMS.
      const effectiveThreshold = Math.max(this.bargeInThreshold, (proc.outputRms ?? 0) * 1.4);
      if (rms >= effectiveThreshold) {
        this.bargeInAccumMs += frameMs;
        if (!this.bargeInFired && this.bargeInAccumMs >= this.bargeInMinMs) {
          this.bargeInFired = true;
          this.inSpeech = true;
          this.utteranceMs = this.bargeInAccumMs;
          this.silenceAccumMs = 0;
          bargedIn = true;
          this.opts.onBargeIn?.();
        }
      } else if (rms < effectiveThreshold * 0.7) {
        this.bargeInAccumMs = Math.max(0, this.bargeInAccumMs - frameMs);
        if (this.bargeInAccumMs === 0) this.bargeInFired = false;
      }
      return result();
    }

    // Not in assistant-speaking state: clear barge-in latch
    this.bargeInAccumMs = 0;
    this.bargeInFired = false;

    if (!enabled) return result();

    const effectiveStart = Math.max(this.speechThreshold, this.noiseFloor * 2.8);
    // Use this frame's raw bands, so meter decay cannot prolong a speech segment.
    const voice = Math.max(...rawBars.slice(1, 10)) >= 0.14;

    if (!this.inSpeech) {
      if (rms < effectiveStart) {
        this.noiseFloor = Math.min(0.035, Math.max(0.002, this.noiseFloor + 0.06 * (rms - this.noiseFloor)));
      }
      if (rms >= effectiveStart && voice) {
        this.speechAccumMs += frameMs;
        if (this.speechAccumMs >= this.speechMinMs) {
          this.inSpeech = true;
          this.utteranceMs = this.speechAccumMs;
          this.speechAccumMs = 0;
          this.silenceAccumMs = 0;
          speechStarted = true;
          this.opts.onSpeechStart?.();
        }
      } else {
        this.speechAccumMs = 0;
      }
    } else {
      this.utteranceMs += frameMs;
      if (rms >= effectiveStart * 0.72 && voice) {
        this.silenceAccumMs = 0;
      } else {
        this.silenceAccumMs += frameMs;
        if (this.silenceAccumMs >= this.silenceEndMs) {
          const duration = Math.max(0, this.utteranceMs - this.silenceAccumMs);
          this.inSpeech = false;
          this.speechAccumMs = 0;
          this.silenceAccumMs = 0;
          this.utteranceMs = 0;
          speechEnded = true;
          this.opts.onSpeechEnd?.(duration);
        }
      }
    }

    return result();
  }
}
