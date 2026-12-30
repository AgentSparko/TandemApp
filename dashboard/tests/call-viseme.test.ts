import { describe, expect, it } from 'vitest';
import { VisemeAnalyzer } from '../src/chat/call-viseme';
import type { PlaybackProbe, VisemeFrame } from '../src/chat/companion-types';

const shapes = ['aa', 'oh', 'oo', 'ee', 'mbp', 'fv', 's', 'sh'] as const;
type Shape = typeof shapes[number];

function probe(rate = 48000): PlaybackProbe {
  return {
    generation: 1, now: 1, startAt: 1, endAt: 2, sampleRate: rate,
    audible: true, inhaling: false, inhaleProgress: 0,
    waveform: new Float32Array(1024), spectrum: new Float32Array(512).fill(-Infinity),
  };
}

// A voiced source with a fundamental and resonances in both waveform and dB spectrum.
function voiced(rate: number, f1: number, f2: number): PlaybackProbe {
  const p = probe(rate);
  for (const [frequency, amplitude] of [[150, 0.075], [f1, 0.17], [f2, 0.13], [3150, 0.035]]) {
    for (let i = 0; i < p.waveform.length; i++) {
      p.waveform[i] += amplitude * Math.sin(2 * Math.PI * frequency * i / rate);
    }
    const center = frequency * p.waveform.length / rate;
    for (let i = 0; i < p.spectrum.length; i++) {
      const db = 20 * Math.log10(amplitude) - 7 * (i - center) ** 2;
      p.spectrum[i] = Math.max(db, p.spectrum[i]);
    }
  }
  return p;
}

function friction(rate: number, from: number, to: number) {
  const p = probe(rate);
  for (let i = 1; i < p.spectrum.length; i++) {
    const frequency = i * rate / p.waveform.length;
    if (frequency < from || frequency > to) continue;
    p.spectrum[i] = -38;
    for (let j = 0; j < p.waveform.length; j++) {
      p.waveform[j] += 0.012 * Math.sin(2 * Math.PI * i * j / p.waveform.length + i * i);
    }
  }
  return p;
}

function settle(analyzer: VisemeAnalyzer, p: PlaybackProbe, frames = 16): VisemeFrame {
  let out: VisemeFrame;
  for (let i = 0; i < frames; i++) {
    out = analyzer.sample(p, 0.01);
    p.now += 0.01;
  }
  return out!;
}

function expectShape(out: VisemeFrame, target: Shape) {
  expect(out.speaking).toBe(true);
  expect(out[target]).toBeGreaterThan(0.55);
  for (const shape of shapes) if (shape !== target) expect(out[shape]).toBeLessThan(out[target]);
  for (const value of Object.values(out)) {
    if (typeof value !== 'number') continue;
    expect(value).toBeGreaterThanOrEqual(0);
    expect(value).toBeLessThanOrEqual(1);
  }
}

describe.each([16000, 24000, 44100, 48000])('VisemeAnalyzer at %i Hz', (rate) => {
  it.each([
    ['aa', 780, 1240], ['oh', 510, 990], ['oo', 310, 820], ['ee', 315, 2320], ['ee', 285, 2650],
  ] as const)('recognizes %s from formants at %i and %i Hz', (shape, f1, f2) => {
    const out = settle(new VisemeAnalyzer(), voiced(rate, f1, f2));
    expectShape(out, shape);
    if (shape === 'aa') expect(out.jawOpen).toBeGreaterThan(0.75);
    if (shape === 'ee') expect(out.tongue).toBeGreaterThan(out.jawOpen);
    if (shape === 'oo') expect(out.muzzleTension).toBeGreaterThan(out.jawOpen);
  });

  it.each([
    ['fv', 750, 8100], ['s', 5200, 9000], ['sh', 2550, 4800],
  ] as const)('distinguishes %s in unvoiced noise', (shape, low, high) => {
    const out = settle(new VisemeAnalyzer(), friction(rate, low, high));
    expectShape(out, shape);
    expect(out.jawOpen).toBeLessThan(0.3);
    expect(out.stressPulse).toBe(0);
  });
});

describe('Playback-clock articulation', () => {
  it('keeps silence at rest, closes during a syllable gap, then relaxes', () => {
    const analyzer = new VisemeAnalyzer();
    const quiet = probe();
    expect(settle(analyzer, quiet)).toMatchObject({ energy: 0, speaking: false, jawOpen: 0, mbp: 0 });
    const speech = voiced(48000, 800, 1200);
    settle(analyzer, speech);
    expect(settle(analyzer, quiet, 2).speaking).toBe(true);
    const closed = settle(analyzer, quiet, 7);
    expect(closed.mbp).toBeGreaterThan(0.8);
    expect(closed.speaking).toBe(false);
    expect(closed.jawOpen).toBeLessThan(0.1);
    expect(closed.aa).toBeLessThan(0.1);
    expect(settle(analyzer, quiet, 30).mbp).toBeLessThan(0.02);
  });

  it('suppresses opposing shapes during nasal closure', () => {
    const analyzer = new VisemeAnalyzer();
    settle(analyzer, voiced(24000, 750, 1200));
    const nasal = voiced(24000, 180, 190);
    const out = settle(analyzer, nasal);
    expectShape(out, 'mbp');
    expect(out.jawOpen).toBeLessThan(0.05);
    expect(out.aa).toBeLessThan(0.05);
  });

  it('keeps rapid changes normalized even as the previous vowel releases', () => {
    const a = new VisemeAnalyzer();
    settle(a, voiced(48000, 800, 1200));
    const p = voiced(48000, 315, 2300);
    for (let i = 0; i < 10; i++) {
      const out = a.sample(p, 0.01);
      expect(shapes.reduce((sum, shape) => sum + out[shape], 0)).toBeLessThanOrEqual(1 + 1e-8);
    }
  });

  it('attacks faster than it releases, with a single nod on each accent', () => {
    const a = new VisemeAnalyzer();
    const p = voiced(24000, 800, 1250);
    const onset = a.sample(p, 0.025);
    expect(onset.energy).toBeCloseTo(0.632, 2);
    expect(onset.stressPulse).toBeGreaterThan(0.7);
    expect(settle(a, p, 40).stressPulse).toBeLessThan(0.02);
    expect(a.sample(probe(24000), 0.025).energy).toBeCloseTo(0.635, 2);
    expect(a.sample(p, 0.01).stressPulse).toBeGreaterThan(0.7);
  });

  it('follows rendered samples independently of future burst arrival and enqueue times', () => {
    const a = new VisemeAnalyzer(), b = new VisemeAnalyzer();
    const p = voiced(48000, 510, 980);
    for (let i = 0; i < 60; i++) {
      p.now = 1 + i / 60;
      p.endAt = 3;
      const expected = a.sample(p, 1 / 60);
      p.endAt = 1 + (1 + Math.floor(i / 12)) * 0.2;
      expect(b.sample(p, 1 / 60)).toEqual(expected);
    }
  });

  it('reuses one frame, invalidates history on generation change, mute, null and reset', () => {
    const a = new VisemeAnalyzer();
    const p = voiced(16000, 800, 1200);
    const out = settle(a, p);
    const quiet = probe(16000);
    quiet.generation++;
    expect(a.sample(quiet, 0.01)).toBe(out);
    expect(out).toMatchObject({ speaking: false, jawOpen: 0, energy: 0, mbp: 0, stressPulse: 0 });
    for (let i = 0; i < 200; i++) expect(a.sample(p, 1 / 60)).toBe(out);
    p.audible = false;
    expect(a.sample(p, 0.01).jawOpen).toBe(0);
    p.audible = true;
    settle(a, p);
    expect(a.sample(null, 0.01)).toBe(out);
    expect(out.energy).toBe(0);
    settle(a, p);
    a.reset();
    expect(out.jawOpen).toBe(0);
  });
});
