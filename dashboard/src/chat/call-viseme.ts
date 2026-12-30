import { createEmptyVisemeFrame, type PlaybackProbe, type VisemeFrame } from './companion-types';

const SILENT = createEmptyVisemeFrame();
const clamp = (x: number) => Math.max(0, Math.min(1, x));
const ramp = (x: number, lo: number, hi: number) => clamp((x - lo) / (hi - lo));

/** Continuous acoustic blends. All time constants and dt are in seconds. */
export class VisemeAnalyzer {
  private readonly frame = createEmptyVisemeFrame();
  private readonly previous = new Float32Array(512);
  private generation = -1;
  private rate = 0;
  private peak = 0;
  private lastRms = 0;
  private pitch = 0;
  private f1 = 0;
  private f2 = 0;
  private pause = 0;
  private wasVoiced = false;
  private stressCooldown = 0;

  reset(): void {
    Object.assign(this.frame, SILENT);
    this.previous.fill(0);
    this.generation = -1;
    this.rate = this.peak = this.lastRms = this.pitch = this.f1 = this.f2 = 0;
    this.pause = this.stressCooldown = 0;
    this.wasVoiced = false;
  }

  sample(probe: PlaybackProbe | null, dt: number): VisemeFrame {
    const out = this.frame;
    if (!probe?.audible || this.generation !== probe.generation || this.rate !== probe.sampleRate) {
      if (this.generation !== -1) this.reset();
      if (!probe?.audible || probe.sampleRate <= 0) return out;
      this.generation = probe.generation;
      this.rate = probe.sampleRate;
    }
    dt = Math.max(0, Math.min(0.1, dt));
    const wave = probe.waveform;
    let sum = 0, crossings = 0;
    for (let i = 0; i < wave.length; i++) {
      const x = wave[i];
      sum += x * x;
      if (i && (x < 0) !== (wave[i - 1] < 0)) crossings++;
    }
    const rms = Math.sqrt(sum / wave.length);
    const crossingHz = crossings * this.rate / (2 * wave.length);
    this.peak = Math.max(rms, this.peak * Math.exp(-dt / 0.65));
    const floor = Math.max(0.0015, this.peak * 0.045);
    const energy = ramp(rms, floor, Math.max(0.055, this.peak * 0.85));
    this.stressCooldown -= dt;
    out.stressPulse *= Math.exp(-dt / 0.085);

    let mbp = 0, aa = 0, oh = 0, oo = 0, ee = 0, fv = 0, s = 0, sh = 0;
    if (rms > floor) {
      this.pause = 0;
      // Web Audio reports amplitudes in dB. Integrate linear power, using actual
      // bin frequencies so the same bands work up to the device's Nyquist limit.
      const bins = probe.spectrum;
      const hz = this.rate / (2 * bins.length);
      const end = Math.min(bins.length, Math.ceil(9000 / hz));
      let low = 0, first = 0, second = 0, mid = 0, high = 0, moment = 0, flux = 0;
      let firstPeak = 0, secondPeak = 0, f1 = 0, f2 = 0, overlap = 0;
      for (let i = Math.ceil(65 / hz); i < end; i++) {
        const frequency = i * hz;
        const power = bins[i] > -88 ? 10 ** (bins[i] * 0.1) : 0;
        moment += frequency * power;
        flux += Math.max(0, power - this.previous[i]);
        this.previous[i] = power;
        if (frequency < 225) low += power;
        else if (frequency < 900) {
          first += power;
          // Prefer the lower of two comparable peaks when a rounded F2 is below 900 Hz.
          const score = power / frequency;
          if (score > firstPeak) { firstPeak = score; f1 = frequency; }
        } else if (frequency < 2900) {
          if (frequency < 2500) second += power;
          else overlap += power;
          if (power > secondPeak) { secondPeak = power; f2 = frequency; }
        } else if (frequency < 5000) mid += power;
        else high += power;
      }
      // High F2 overlaps the lower edge of SH. A strong low F1 favors a front vowel.
      const total = Math.max(1e-12, low + first + second + overlap + mid + high);
      const frontEvidence = (1 - ramp(f1, 420, 600)) * ramp(first / total, 0.1, 0.3);
      second += overlap * frontEvidence;
      mid += overlap * (1 - frontEvidence);
      const centroid = moment / total;
      const noise = (mid + high) / total;
      const voicing = (low + first + second) / total;
      const pitch = voicing > 0.35 ? this.estimatePitch(wave) : 0;
      const friction = Math.max(ramp(noise, 0.36, 0.78),
        ramp(crossingHz, 1650, 3300) * ramp(centroid, 1700, 3100) * (pitch ? 0.4 : 1));
      const voiced = 1 - friction;
      this.wasVoiced = voiced > 0.5;
      const smooth = 1 - Math.exp(-dt / 0.022);
      if (this.wasVoiced) {
        f1 ||= 350;
        if (second < total * 0.025) f2 = 800;
        this.f1 = this.f1 ? this.f1 + (f1 - this.f1) * smooth : f1;
        this.f2 = this.f2 ? this.f2 + (f2 - this.f2) * smooth : f2;
      }
      const open = ramp(this.f1, 535, 720);
      const front = ramp(this.f2, 1350, 1920);
      const rounded = ramp(this.f1, 345, 515);
      mbp = voiced * ramp(low / total, 0.62, 0.94);
      aa = voiced * open;
      ee = voiced * (1 - open) * front;
      oh = voiced * (1 - open) * (1 - front) * rounded;
      oo = voiced * (1 - open) * (1 - front) * (1 - rounded);
      s = friction * ramp(high / total, 0.45, 0.76);
      sh = friction * ramp(mid / total, 0.43, 0.76);
      fv = Math.max(0, friction - s - sh);

      // Trigger a single nod on a voiced accent, never a stream of nods on a held vowel.
      const rise = (rms - this.lastRms) / Math.max(0.02, this.peak);
      const inflection = pitch && this.pitch ? ramp(pitch / this.pitch, 1.08, 1.45) : 0;
      const accent = energy * voiced * clamp(1.6 * rise + 0.32 * flux / total + 0.35 * inflection);
      if (accent > 0.42 && this.stressCooldown <= 0) {
        out.stressPulse = accent;
        this.stressCooldown = 0.16;
      }
      this.pitch = pitch;
      out.speaking = true;
    } else {
      this.pause += dt;
      // Compress the lips briefly between voiced syllables, then relax at rest.
      if (this.wasVoiced && this.pause <= 0.1) mbp = ramp(this.pause, 0.008, 0.052);
      if (this.pause >= 0.085) {
        out.speaking = false;
        this.f1 = this.f2 = this.pitch = 0;
      }
    }
    this.lastRms = rms;
    const attack = 1 - Math.exp(-dt / 0.025);
    const release = 1 - Math.exp(-dt / 0.055);
    out.energy += (energy - out.energy) * (energy > out.energy ? attack : release);
    out.mbp += (mbp - out.mbp) * (mbp > out.mbp ? attack : release);
    const free = 1 - out.mbp;
    const strength = Math.sqrt(energy) * free;
    out.aa = blend(out.aa, aa * strength, attack, release, free);
    out.oh = blend(out.oh, oh * strength, attack, release, free);
    out.oo = blend(out.oo, oo * strength, attack, release, free);
    out.ee = blend(out.ee, ee * strength, attack, release, free);
    out.fv = blend(out.fv, fv * strength, attack, release, free);
    out.s = blend(out.s, s * strength, attack, release, free);
    out.sh = blend(out.sh, sh * strength, attack, release, free);
    // A faster attack than release can briefly overdrive the mouth on a vowel change.
    const sumWeights = out.aa + out.oh + out.oo + out.ee + out.fv + out.s + out.sh;
    if (sumWeights > free) {
      const scale = free / sumWeights;
      out.aa *= scale;
      out.oh *= scale;
      out.oo *= scale;
      out.ee *= scale;
      out.fv *= scale;
      out.s *= scale;
      out.sh *= scale;
    }
    const jaw = 0.96 * aa + 0.62 * oh + 0.32 * oo + 0.38 * ee + 0.12 * fv + 0.15 * s + 0.22 * sh;
    out.jawOpen = blend(out.jawOpen, jaw * strength, attack, release, free);
    out.tongue = blend(out.tongue, (0.28 * aa + 0.6 * ee + 0.8 * s + 0.55 * sh) * strength, attack, release, free);
    out.muzzleTension = blend(out.muzzleTension, 0.6 * out.mbp + (oo + 0.65 * oh + ee + fv + sh) * strength, attack, release, 1);
    return out;
  }

  // Normalized autocorrelation at ~8 kHz bounds the work even on high-rate devices.
  private estimatePitch(wave: Float32Array): number {
    const stride = Math.max(1, Math.round(this.rate / 8000));
    const rate = this.rate / stride;
    const end = Math.min(Math.floor(rate / 75), Math.floor(wave.length / (2 * stride)));
    let best = 0.55, pitch = 0;
    for (let lag = Math.ceil(rate / 400); lag <= end; lag++) {
      let product = 0, power = 0;
      for (let i = lag * stride; i < wave.length; i += stride) {
        const a = wave[i], b = wave[i - lag * stride];
        product += a * b;
        power += a * a + b * b;
      }
      const correlation = 2 * product / (power + 1e-12);
      if (correlation > best) { best = correlation; pitch = rate / lag; }
    }
    return pitch;
  }
}

function blend(current: number, target: number, attack: number, release: number, limit: number): number {
  return Math.min(limit, current + (target - current) * (target > current ? attack : release));
}
