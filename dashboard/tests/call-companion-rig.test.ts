import { describe, expect, it } from 'vitest';
import { CompanionRig } from '../src/chat/call-companion-rig';
import {
  BONE_INDEX as B, MORPH_INDEX as M, COMPANION_SPECIES, createEmptyVisemeFrame,
  type RigInput, type RigPose,
} from '../src/chat/companion-types';

function input(patch: Partial<RigInput> = {}): RigInput {
  return {
    phase: 'listening', micSpeaking: false, micMuted: false, pttActive: false,
    vadFinishing: false, micRms: 0, outputBusy: false, toolRunning: false, recentError: false,
    interruptSerial: 0, assistantText: '', docked: false, reducedMotion: false,
    viseme: createEmptyVisemeFrame(), inhaling: false, inhaleProgress: 0, ...patch,
  };
}

function talking() {
  return { ...createEmptyVisemeFrame(), speaking: true, aa: 0.9, energy: 0.7, jawOpen: 0.78, tongue: 0.5 };
}

function advance(rig: CompanionRig, state: RigInput, seconds: number): RigPose {
  const frames = Math.round(seconds * 120);
  let pose: RigPose;
  for (let i = 0; i < frames; i++) pose = rig.step(state, 1 / 120);
  return pose!;
}

describe('Companion mood and expression layers', () => {
  it('resolves simultaneous triggers in priority order, including audible speech over tools', () => {
    const rig = new CompanionRig('shiba');
    const state = input();
    expect(rig.step(state, 0).mood).toBe('idle');
    expect(advance(rig, state, 30.1).mood).toBe('sleepy');
    state.recentError = true;
    expect(advance(rig, state, 0.1).mood).toBe('empathetic');
    rig.pet();
    expect(advance(rig, state, 0.1).mood).toBe('happy');
    state.recentError = false;
    state.phase = 'thinking';
    expect(advance(rig, state, 0.1).mood).toBe('thinking');
    state.phase = 'listening';
    expect(advance(rig, state, 0.1).mood).toBe('aha');
    state.phase = 'thinking';
    state.toolRunning = true;
    expect(advance(rig, state, 0.1).mood).toBe('tool');
    state.viseme = talking();
    expect(advance(rig, state, 0.1).mood).toBe('speaking');
    state.micSpeaking = true;
    const listen = advance(rig, state, 0.1);
    expect(listen.mood).toBe('listening');
    expect(listen.bones[B.Jaw].rx).toBeGreaterThan(0);
    state.vadFinishing = true;
    expect(advance(rig, state, 0.1).mood).toBe('finishing');
    state.interruptSerial++;
    expect(advance(rig, state, 0.05).mood).toBe('interrupted');
  });

  it('uses the audible viseme and live mic or PTT, independent of phase and cooldown', () => {
    const rig = new CompanionRig('shiba');
    const state = input({ phase: 'speaking', outputBusy: true, micSpeaking: true, micMuted: true });
    expect(rig.step(state, 0.01).mood).toBe('idle');
    state.pttActive = true;
    const listening = advance(rig, state, 0.4);
    expect(listening.mood).toBe('listening');
    expect(listening.bones[B.Head].tz).toBeGreaterThan(0);
    expect(listening.bones[B.Pupil_L].sx).toBeGreaterThan(1);
    expect(Math.abs(listening.bones[B.Eye_L].ry)).toBeLessThan(0.02);
  });

  it('snaps ears and shuts the jaw within 100 ms, with a distinct second blink 110–160 ms later', () => {
    const rig = new CompanionRig('fox', 53);
    const state = input({ viseme: talking(), interruptSerial: 9 });
    const pose = advance(rig, state, 0.5);
    expect(pose.mood).toBe('speaking');
    expect(pose.bones[B.Jaw].rx).toBeGreaterThan(0.2);
    state.interruptSerial++;
    let previous = 0, ear = 0;
    const blinks: number[] = [];
    for (let i = 1; i <= 350; i++) {
      rig.step(state, 0.001);
      expect(pose.bones[B.Jaw].rx).toBe(0);
      expect(pose.morphs[M.jawOpen]).toBe(0);
      expect(pose.morphs[M.mouthClose]).toBe(1);
      const lids = pose.morphs[M.eyeBlinkUpper_L];
      expect(pose.morphs[M.eyeBlinkLower_R]).toBeCloseTo(lids, 5);
      if (previous === 0 && lids > 0) blinks.push(i);
      if (i < 100) ear = Math.max(ear, Math.abs(pose.bones[B.Ear_L].rz));
      previous = lids;
    }
    expect(ear).toBeGreaterThan(0.3);
    expect(blinks).toHaveLength(2);
    expect(blinks[1] - blinks[0]).toBeGreaterThanOrEqual(110);
    expect(blinks[1] - blinks[0]).toBeLessThanOrEqual(160);
    expect(advance(rig, state, 0.05).mood).toBe('speaking');
  });

  it('tilts 12 degrees with one cocked ear and a sniff while VAD is finishing', () => {
    const rig = new CompanionRig('shiba');
    const state = input({ micSpeaking: true, vadFinishing: true });
    let sniff = 0;
    for (let i = 0; i < 120; i++) {
      sniff = Math.max(sniff, rig.step(state, 1 / 120).morphs[M.noseFlare_L]);
    }
    const pose = rig.step(state, 0);
    expect(pose.bones[B.Head].rz * 180 / Math.PI).toBeCloseTo(12, 2);
    expect(Math.abs(pose.bones[B.Ear_L].rz)).toBeGreaterThan(Math.abs(pose.bones[B.Ear_R].rz) + 0.15);
    expect(sniff).toBeGreaterThan(0.5);
  });

  it.each(['thinking', 'tool_running'])('pops brows, lifts the head and smiles for 250 ms on successful %s exit', phase => {
    const rig = new CompanionRig('shiba');
    const state = input({ phase });
    advance(rig, state, 0.6);
    state.phase = 'listening';
    const pose = advance(rig, state, 0.08);
    expect(pose.mood).toBe('aha');
    expect(pose.morphs[M.browOuterUp_L]).toBeGreaterThan(0.75);
    expect(pose.morphs[M.mouthSmile_R]).toBeGreaterThan(0.3);
    expect(pose.bones[B.Head].rx).toBeLessThan(-0.06);
    expect(advance(rig, state, 0.16).mood).toBe('aha');
    expect(advance(rig, state, 0.03).mood).toBe('idle');
  });

  it('pinches brows and looks up-left in thought, then shows sympathy on failure or apology', () => {
    const rig = new CompanionRig('kitten');
    const state = input({ phase: 'thinking' });
    const pose = advance(rig, state, 0.3);
    expect(pose.morphs[M.browDown_R]).toBeGreaterThan(0);
    expect(pose.bones[B.Head].ry).toBeLessThan(0);
    expect(pose.bones[B.Eye_L].rx).toBeLessThan(0);
    expect(pose.bones[B.Pupil_R].sx).toBeLessThan(0.54);
    state.phase = 'tool_running';
    state.recentError = true;
    advance(rig, state, 0.3);
    state.phase = 'listening';
    expect(advance(rig, state, 0.05).mood).toBe('empathetic');
    state.recentError = false;
    state.assistantText = 'Sorry, that did not work!';
    expect(advance(rig, state, 0.1).mood).toBe('empathetic');
    expect(pose.morphs[M.browInnerUp_L]).toBeGreaterThan(0.6);
    expect(pose.bones[B.Ear_L].rz).toBeLessThan(0);
    state.assistantText = 'Great!';
    expect(advance(rig, state, 0.1).mood).toBe('happy');
  });

  it('glances at the tool card during speech and returns gaze without stopping speech', () => {
    const rig = new CompanionRig('fox');
    const state = input({ toolRunning: true, toolCardTarget: { x: 1, y: -0.5 }, viseme: talking() });
    const pose = advance(rig, state, 0.3);
    expect(pose.mood).toBe('speaking');
    expect(pose.bones[B.Eye_L].ry).toBeGreaterThan(0.15);
    expect(pose.bones[B.Eye_L].rx).toBeGreaterThan(0.03);
    advance(rig, state, 1);
    expect(Math.abs(pose.bones[B.Eye_L].ry)).toBeLessThan(0.06);
    expect(pose.voiceGlow).toBe(0.7);
    expect(pose.bones[B.Tongue].tz).toBeGreaterThan(0);
  });

  it('keeps warmth through a long reply and lets a lingering caption settle back to idle', () => {
    const rig = new CompanionRig('shiba');
    const state = input({ assistantText: 'Glad to help!', viseme: talking() });
    expect(advance(rig, state, 3).mood).toBe('speaking');
    state.viseme = createEmptyVisemeFrame();
    expect(advance(rig, state, 0.1).mood).toBe('happy');
    expect(advance(rig, state, 2).mood).toBe('idle');
    state.assistantText = 'My mistake.';
    expect(advance(rig, state, 0.1).mood).toBe('empathetic');
    expect(advance(rig, state, 2).mood).toBe('idle');
  });

  it('layers a 120 ms inhale, stress nod and question lift over breathing', () => {
    const rig = new CompanionRig('shiba');
    const state = input({ inhaling: true });
    const pose = rig.step(state, 0);
    const start = pose.bones[B.Chest].ty;
    for (let i = 1; i <= 12; i++) {
      state.inhaleProgress = i / 12;
      rig.step(state, 0.01);
    }
    expect(pose.morphs[M.noseFlare_R]).toBeGreaterThan(0.7);
    expect(pose.bones[B.Chest].ty).toBeGreaterThan(start + 0.002);
    expect(pose.bones[B.Head].ty).toBeGreaterThan(0.004);
    expect(pose.bones[B.Ear_L].rz).toBeGreaterThan(0.08);
    state.inhaling = false;
    state.viseme = talking();
    advance(rig, state, 0.6);
    const neutral = pose.bones[B.Head].rx;
    state.viseme.stressPulse = 1;
    expect(advance(rig, state, 0.1).bones[B.Head].rx).toBeGreaterThan(neutral + 0.02);
    state.viseme.stressPulse = 0;
    state.assistantText = 'Ready?';
    expect(advance(rig, state, 0.3).bones[B.Head].rx).toBeLessThan(neutral - 0.03);
  });

  it('pets for 1.8 seconds with crescent lower lids, cheeks, smile, bouncing ears and wagging tail', () => {
    const rig = new CompanionRig('shiba');
    const state = input();
    rig.pet();
    const pose = advance(rig, state, 0.12);
    expect(pose.petting).toBe(true);
    expect(pose.mood).toBe('happy');
    for (const index of [M.eyeSquint_L, M.eyeSquint_R, M.cheekSquint_L, M.cheekSquint_R, M.mouthSmile_L, M.mouthSmile_R]) {
      expect(pose.morphs[index]).toBeGreaterThan(0.65);
    }
    expect(pose.morphs[M.eyeBlinkLower_R]).toBeGreaterThan(0.15);
    let min = 1, max = -1, maxEar = 0;
    for (let i = 0; i < 165; i++) {
      rig.step(state, 0.01);
      const tail = pose.bones[B.Tail01].ry;
      min = Math.min(min, tail);
      max = Math.max(max, tail);
      maxEar = Math.max(maxEar, pose.bones[B.Ear_L].rz);
    }
    expect(min).toBeLessThan(-0.25);
    expect(max).toBeGreaterThan(0.25);
    expect(maxEar).toBeGreaterThan(0.2);
    expect(pose.petting).toBe(true);
    expect(advance(rig, state, 0.06).petting).toBe(false);
  });

  it.each(['pet', 'mic', 'speech'])('gets sleepy after 30 s, yawns, then wakes immediately on %s', wake => {
    const state = input();
    const rig = new CompanionRig('kitten');
    expect(advance(rig, state, 29.99).mood).toBe('idle');
    const sleepy = advance(rig, state, 1);
    expect(sleepy.mood).toBe('sleepy');
    expect(sleepy.morphs[M.eyeBlinkUpper_L]).toBeGreaterThan(0.4);
    expect(sleepy.bones[B.Head].rx).toBeGreaterThan(0.1);
    for (let i = 0; i < 1000 && sleepy.morphs[M.jawOpen] < 0.75; i++) rig.step(state, 0.01);
    expect(sleepy.morphs[M.eyeSquint_L]).toBeGreaterThan(0.85);
    expect(sleepy.bones[B.Jaw].rx).toBeGreaterThan(0.23);
    if (wake === 'pet') rig.pet();
    else if (wake === 'mic') state.micSpeaking = true;
    else state.viseme = talking();
    const pose = rig.step(state, 0.01);
    expect(pose.mood).toBe(wake === 'pet' ? 'happy' : wake === 'mic' ? 'listening' : 'speaking');
    expect(pose.morphs[M.jawOpen]).toBeCloseTo(state.viseme.aa);
  });
});

describe('Deterministic rig buffers, species and motion', () => {
  it('replays the same seeded sequence after reset without replacing any buffers', () => {
    const rig = new CompanionRig('fox', 431);
    const state = input();
    const pose = rig.step(state, 0);
    const { morphs, bones } = pose;
    const ear = bones[B.EarTip_R];
    const replay = () => {
      advance(rig, state, 4);
      rig.pet();
      return advance(rig, state, 0.63);
    };
    const first = structuredClone(replay());
    rig.reset();
    expect(replay()).toEqual(first);
    expect(pose.morphs).toBe(morphs);
    expect(pose.bones).toBe(bones);
    expect(pose.bones[B.EarTip_R]).toBe(ear);
    expect(rig.step(state, 0.01)).toBe(pose);
    expect(pose.bones).toHaveLength(25);
    expect(pose.morphs).toHaveLength(28);
  });

  it('breathes at 0.25 Hz with small expansion and synchronized shoulders, spine and head', () => {
    const rig = new CompanionRig('shiba');
    const state = input();
    const peak = structuredClone(advance(rig, state, 1));
    const trough = advance(rig, state, 2);
    expect(peak.bones[B.Chest].sx).toBeCloseTo(1.012);
    expect(trough.bones[B.Chest].sz).toBeCloseTo(1);
    for (const index of [B.Chest, B.Shoulder_L, B.Shoulder_R, B.Head, B.Spine]) {
      expect(peak.bones[index].ty).toBeGreaterThan(trough.bones[index].ty);
    }
    expect(advance(rig, state, 2).bones[B.Chest].sx).toBeCloseTo(peak.bones[B.Chest].sx, 6);
  });

  it('blinks both lids for 60/35/105 ms at natural intervals', () => {
    const rig = new CompanionRig('owl', 199);
    const state = input();
    const starts: number[] = [];
    let prior = 0, closed = 0, full = 0;
    for (let ms = 1; ms < 11500 && starts.length < 2; ms++) {
      const pose = rig.step(state, 0.001);
      const lids = pose.morphs[M.eyeBlinkUpper_L];
      if (lids > 0 && !prior) starts.push(ms);
      if (lids && starts.length === 1) {
        expect(pose.morphs[M.eyeBlinkLower_R]).toBeGreaterThanOrEqual(lids);
        closed++;
        if (lids === 1) full++;
        if (closed === 30) expect(lids).toBeCloseTo(0.5);
        if (closed === 147) expect(lids).toBeCloseTo(0.5, 1);
      }
      prior = lids;
    }
    expect(starts).toHaveLength(2);
    for (const interval of [starts[0], starts[1] - starts[0]]) {
      expect(interval).toBeGreaterThanOrEqual(2500);
      expect(interval).toBeLessThanOrEqual(5502);
    }
    expect(Math.abs(closed - 200)).toBeLessThanOrEqual(1);
    expect(Math.abs(full - 35)).toBeLessThanOrEqual(1);
  });

  it('narrows kitten pupils only on X and gives the owl head-led gaze and a rigid hinge', () => {
    const rig = new CompanionRig('kitten');
    const state = input();
    const base = rig.step(state, 0).bones[B.Pupil_L].sx;
    state.micSpeaking = true;
    const pupil = rig.step(state, 0.1).bones[B.Pupil_L];
    expect(pupil.sx).toBeGreaterThan(base);
    expect(pupil.sx).toBeLessThan(pupil.sy);
    expect(pupil.sy).toBe(1);
    rig.setSpecies('shiba');
    rig.step(state, 0.1);
    expect(pupil.sx).toBe(pupil.sy);
    expect(pupil.sy).toBeGreaterThan(1);
    const speaking = input({ phase: 'thinking', viseme: talking() });
    const shiba = structuredClone(advance(rig, speaking, 0.3));
    rig.setSpecies('owl');
    const owl = advance(rig, speaking, 0.3);
    expect(Math.abs(owl.bones[B.Head].ry)).toBeGreaterThan(Math.abs(shiba.bones[B.Head].ry));
    expect(Math.abs(owl.bones[B.Eye_L].ry)).toBeLessThan(Math.abs(shiba.bones[B.Eye_L].ry));
    expect(owl.morphs[M.jawOpen]).toBeLessThan(shiba.morphs[M.jawOpen]);
    expect(owl.bones[B.Jaw].rx).toBeGreaterThan(shiba.bones[B.Jaw].rx);
  });

  it('preserves the eight speech slots in frozen morph order', () => {
    const state = input({ viseme: {
      ...talking(), mbp: 0.01, aa: 0.02, oh: 0.03, oo: 0.04, ee: 0.05, fv: 0.06, s: 0.07, sh: 0.08,
    } });
    const pose = new CompanionRig('fox').step(state, 0.016);
    for (let i = 0; i < 8; i++) expect(pose.morphs[i]).toBeCloseTo((i + 1) / 100);
  });

  it.each(COMPANION_SPECIES)('settles %s springs after a long frame gap and resets velocities', species => {
    const rig = new CompanionRig(species);
    const state = input({ vadFinishing: true });
    rig.pet();
    advance(rig, state, 0.45);
    state.vadFinishing = false;
    state.reducedMotion = true;
    const pose = rig.step(state, 100000);
    expect(pose.petting).toBe(true);
    for (const bone of pose.bones) {
      for (const value of Object.values(bone)) expect(Math.abs(value)).toBeLessThan(2);
    }
    advance(rig, state, 4);
    for (const i of [B.Ear_L, B.Ear_R, B.EarTip_L, B.EarTip_R]) expect(pose.bones[i].rz).toBeCloseTo(0, 3);
    for (const i of [B.Tail01, B.Tail02, B.Tail03]) expect(pose.bones[i].ry).toBeCloseTo(0, 4);
    rig.reset();
    expect(rig.step(state, 0.01)).toEqual(new CompanionRig(species).step(state, 0.01));
  });

  it('suppresses drift and saccades while retaining reduced head tilt and readable speech', () => {
    const rig = new CompanionRig('shiba');
    const state = input({ reducedMotion: true });
    for (let i = 0; i < 200; i++) {
      const eye = rig.step(state, 0.025).bones[B.Eye_R];
      expect(Math.abs(eye.rx) + Math.abs(eye.ry)).toBe(0);
    }
    state.vadFinishing = true;
    state.viseme = talking();
    const pose = advance(rig, state, 0.8);
    expect(pose.bones[B.Head].rz).toBeGreaterThan(0.02);
    expect(pose.bones[B.Head].rz).toBeLessThan(0.08);
    expect(pose.morphs[M.jawOpen]).toBeCloseTo(0.9);
    expect(pose.morphs[M.noseFlare_L]).toBe(0);
  });
});
