// Both capture and scheduled sources use the same AudioContext clock. Keep queued
// audio separate from the history so a long TTS burst can't evict audible samples.
export type AecMode = 'auto' | 'on' | 'off';
export interface AecMetrics { active: boolean; erleDb: number; delayMs: number; doubleTalk: boolean }
const RATE = 16000, MASK = 8191, TAPS = 160, MAX_DELAY = 4800;
type Source = { start: number; end: number; step: number; samples: Float32Array };

export class CallEchoCanceller {
  private ring = new Float32Array(MASK + 1);
  private weights = new Float32Array(TAPS);
  private queue: Source[] = [];
  private cursor = 0;
  private end = 0;
  private delay = -1;
  private nextScan = 0;
  private enabled = true;
  private stats: AecMetrics = { active: false, delayMs: 0, erleDb: 0, doubleTalk: false };

  constructor(mode: AecMode = 'auto', speakerSafeOrDuplex = true) {
    this.configure(mode, speakerSafeOrDuplex);
  }

  configure(mode: AecMode, speakerSafeOrDuplex: boolean): void {
    this.enabled = mode === 'on' || (mode === 'auto' && speakerSafeOrDuplex);
    if (!this.enabled) this.reset();
  }

  get metrics(): AecMetrics { return this.stats; }

  reset(): void {
    this.queue = [];
    this.ring.fill(0);
    this.weights.fill(0);
    this.cursor = this.end = this.nextScan = 0;
    this.delay = -1;
    this.stats = { active: false, delayMs: 0, erleDb: 0, doubleTalk: false };
  }

  feedPlayback(samples: Float32Array | Int16Array, sampleRate: number, startSeconds?: number): void {
    if (!this.enabled || !samples.length || !(sampleRate > 0)) return;
    const start = startSeconds == null ? Math.max(this.cursor, this.end) : Math.round(startSeconds * RATE);
    const step = sampleRate / RATE;
    // Bound look-ahead independently of the 512 ms acoustic history.
    if (this.queue.length && start - this.queue[0].start > 30 * RATE) return;
    this.end = start + Math.round(samples.length / step);
    this.queue.push({ start, end: this.end, step,
      samples: samples instanceof Int16Array ? Float32Array.from(samples, x => x / 32768) : samples });
  }

  private render(start: number, end: number): void {
    for (let t = start; t < end; t++) {
      while (this.queue.length && this.queue[0].end <= t) this.queue.shift();
      const src = this.queue[0];
      let value = 0;
      if (src && t >= src.start) {
        const pos = (t - src.start) * src.step;
        // Widen the triangular interpolation kernel for decimation. Its first
        // zero tracks the output rate, attenuating out-of-band playback.
        const width = Math.max(1, src.step);
        let norm = 0;
        for (let j = Math.max(0, Math.ceil(pos - width)); j < pos + width && j < src.samples.length; j++) {
          const weight = width - Math.abs(pos - j);
          value += weight * src.samples[j];
          norm += weight;
        }
        value /= norm || 1;
      }
      this.ring[t & MASK] = value;
    }
  }

  // Subsample the products, not the lag grid. Even a one-sample error matters
  // for broadband audio. Reject weak matches and retain a stable peak.
  private correlate(mic: Int16Array, start: number): void {
    const stride = Math.max(1, Math.floor(mic.length / 192));
    let power = 0;
    for (let i = 0; i < mic.length; i += stride) power += (mic[i] / 32768) ** 2;
    if (power < 1e-5) return;
    let farPower = 0;
    for (let i = -MAX_DELAY; i < mic.length; i += 4) farPower += this.ring[(start + i) & MASK] ** 2;
    if (farPower < 1e-5) return;
    let best = 0.22, peak = -1;
    for (let lag = 0; lag <= MAX_DELAY; lag++) {
      let dot = 0, energy = 0;
      for (let i = 0; i < mic.length; i += stride) {
        const x = this.ring[(start + i - lag) & MASK];
        dot += x * (mic[i] / 32768);
        energy += x * x;
      }
      const score = dot * dot / (energy * power + 1e-9);
      if (score > best && energy > power * 0.85) {
        best = score;
        peak = lag;
      }
    }
    if (peak < 0 || (this.delay >= 0 && Math.abs(peak - this.delay) <= 8)) return;
    this.delay = peak;
    this.weights.fill(0);
  }

  processMic(pcm: Int16Array, endSeconds?: number): Int16Array {
    if (!this.enabled || !pcm.length) return pcm;
    const clock = endSeconds == null ? this.cursor : Math.round(endSeconds * RATE) - pcm.length;
    // Worklet delivery jitter must not move the echo path every frame.
    if (Math.abs(clock - this.cursor) > 800) {
      this.cursor = clock;
      this.ring.fill(0);
      this.nextScan = clock;
    }
    if (!this.end || this.cursor >= this.end + MAX_DELAY + TAPS) {
      this.cursor += pcm.length;
      if (this.end) {
        this.end = 0;
        this.queue = [];
        this.ring.fill(0);
        this.stats = { ...this.stats, active: false, doubleTalk: false };
      }
      return pcm;
    }
    const out = pcm.slice();
    for (let i = 0; i < out.length; i += 1600) {
      const frame = out.subarray(i, i + 1600);
      this.render(this.cursor, this.cursor + frame.length);
      this.filter(frame, this.cursor);
      this.cursor += frame.length;
    }
    return out;
  }

  private filter(frame: Int16Array, start: number): void {
    const x = this.ring, w = this.weights;
    if (start >= this.nextScan && !this.stats.doubleTalk) {
      this.correlate(frame, start);
      this.nextScan = start + (this.delay < 0 ? 1600 : 4800);
    }
    if (this.delay < 0) return;
    const base = start - Math.max(0, this.delay - 12);
    let far = 0, mic = 0, farPeak = 0, micPeak = 0, residual = 0;
    // Test the whole frame with the previous coefficients before learning any
    // of it. Near speech freezes adaptation and disables residual suppression.
    for (let i = 0; i < frame.length; i++) {
      const ref = x[(start + i - this.delay) & MASK], y = frame[i] / 32768;
      far += ref * ref;
      mic += y * y;
      farPeak = Math.max(farPeak, Math.abs(ref));
      micPeak = Math.max(micPeak, Math.abs(y));
      let error = y;
      for (let k = 0; k < TAPS; k++) error -= w[k] * x[(base + i - k) & MASK];
      residual += error * error;
    }
    const active = far > frame.length * 1e-6;
    const doubleTalk = active && (micPeak > farPeak * 0.85 || mic > far * 0.65 ||
      (this.stats.erleDb > 10 && residual > 0.15 * mic && residual > frame.length * 1e-5));
    let output = 0;
    for (let i = 0; i < frame.length; i++) {
      let error = frame[i] / 32768, norm = 0.001;
      for (let k = 0; k < TAPS; k++) {
        const sample = x[(base + i - k) & MASK];
        error -= w[k] * sample;
        norm += sample * sample;
      }
      if (active && !doubleTalk) {
        const gain = 0.45 * error / norm;
        for (let k = 0; k < TAPS; k++) w[k] += gain * x[(base + i - k) & MASK];
        error *= 0.85;
      }
      output += error * error;
      frame[i] = Math.max(-32768, Math.min(32767, Math.round(error * 32768)));
    }
    this.stats = { active, doubleTalk, delayMs: this.delay / 16,
      erleDb: doubleTalk || !active ? this.stats.erleDb : 10 * Math.log10((mic + 1e-9) / (output + 1e-9)) };
  }
}
