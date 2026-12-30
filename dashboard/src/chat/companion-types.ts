// Frozen shared contract for TandemApp's 3D live-call companions.
// Imported by animation logic, WebGL renderer, settings UI, and tests; zero Three.js imports.

export type CompanionSpecies = 'shiba' | 'fox' | 'kitten' | 'owl';
export type CompanionId = CompanionSpecies | 'off';

export const COMPANION_SPECIES: readonly CompanionSpecies[] = ['shiba', 'fox', 'kitten', 'owl'] as const;

export const COMPANION_OPTIONS: ReadonlyArray<{ id: CompanionId; label: string }> = [
  { id: 'shiba', label: 'Shiba puppy' },
  { id: 'fox', label: 'Red fox cub' },
  { id: 'kitten', label: 'Tabby kitten' },
  { id: 'owl', label: 'Snowy owl' },
  { id: 'off', label: 'Off (waveform)' },
] as const;

export function isCompanionId(value: unknown): value is CompanionId {
  return value === 'shiba' || value === 'fox' || value === 'kitten' || value === 'owl' || value === 'off';
}

export function normalizeCompanionId(value: unknown, fallback: CompanionId = 'shiba'): CompanionId {
  return isCompanionId(value) ? value : fallback;
}

export const RIG_VERSION = 1;

export const COMPANION_BONES = [
  'Root',
  'Pelvis',
  'Spine',
  'Chest',
  'Shoulder_L',
  'Shoulder_R',
  'Neck',
  'Head',
  'Jaw',
  'Tongue',
  'Eye_L',
  'Pupil_L',
  'Eye_R',
  'Pupil_R',
  'Ear_L',
  'EarTip_L',
  'Ear_R',
  'EarTip_R',
  'Cheek_L',
  'Whisker_L',
  'Cheek_R',
  'Whisker_R',
  'Tail01',
  'Tail02',
  'Tail03',
] as const;

export type CompanionBoneName = (typeof COMPANION_BONES)[number];

export const COMPANION_MORPHS = [
  'mouthClose',
  'jawOpen',
  'mouthFunnel',
  'mouthPucker',
  'mouthStretch',
  'mouthLowerBite',
  'mouthSibilant',
  'mouthShush',
  'eyeBlinkUpper_L',
  'eyeBlinkUpper_R',
  'eyeBlinkLower_L',
  'eyeBlinkLower_R',
  'eyeSquint_L',
  'eyeSquint_R',
  'eyeWide_L',
  'eyeWide_R',
  'browInnerUp_L',
  'browInnerUp_R',
  'browOuterUp_L',
  'browOuterUp_R',
  'browDown_L',
  'browDown_R',
  'cheekSquint_L',
  'cheekSquint_R',
  'noseFlare_L',
  'noseFlare_R',
  'mouthSmile_L',
  'mouthSmile_R',
] as const;

export type CompanionMorphName = (typeof COMPANION_MORPHS)[number];

export const COMPANION_MESHES = [
  'Body',
  'Face',
  'Eyes',
  'Iris',
  'Pupil',
  'Cornea',
  'MouthInterior',
  'Groom',
] as const;

export type CompanionMeshName = (typeof COMPANION_MESHES)[number];

export const MORPH_INDEX: Record<CompanionMorphName, number> = Object.fromEntries(
  COMPANION_MORPHS.map((name, i) => [name, i]),
) as Record<CompanionMorphName, number>;

export const BONE_INDEX: Record<CompanionBoneName, number> = Object.fromEntries(
  COMPANION_BONES.map((name, i) => [name, i]),
) as Record<CompanionBoneName, number>;

/** Playback-clock WebAudio probe sampled once per animation frame (zero per-frame allocations). */
export interface PlaybackProbe {
  generation: number;
  now: number;
  startAt: number;
  endAt: number;
  sampleRate: number;
  audible: boolean;
  /** True during the ~120 ms pre-speech onset lead window before first audible sample leaves the speaker. */
  inhaling: boolean;
  /** Progress [0, 1] across the pre-speech inhale lead window. */
  inhaleProgress: number;
  waveform: Float32Array;
  spectrum: Float32Array;
}

export interface VisemeFrame {
  /** Overall audible voice energy [0, 1]. */
  energy: number;
  /** Continuous formant/consonant viseme weights [0, 1]. */
  mbp: number;
  aa: number;
  oh: number;
  oo: number;
  ee: number;
  fv: number;
  s: number;
  sh: number;
  /** Anatomical jaw drop [0, 1]. */
  jawOpen: number;
  /** Subtle tongue lift/forward visibility [0, 1]. */
  tongue: number;
  /** Muzzle tension / cheek stretch [0, 1]. */
  muzzleTension: number;
  /** Stress peak pulse [0, 1] for subtle prosody head nods. */
  stressPulse: number;
  /** True when vocal output is actively articulating speech. */
  speaking: boolean;
}

export type CompanionMood =
  | 'idle'
  | 'listening'
  | 'finishing'
  | 'thinking'
  | 'tool'
  | 'aha'
  | 'speaking'
  | 'happy'
  | 'empathetic'
  | 'interrupted'
  | 'sleepy';

export interface RigInput {
  /** High-level call phase from CallSnapshot. */
  phase: string;
  micSpeaking: boolean;
  micMuted: boolean;
  pttActive: boolean;
  vadFinishing: boolean;
  micRms: number;
  /** True when the live assistant output is speaking or draining playback. */
  outputBusy: boolean;
  /** Active tool cards running right now. */
  toolRunning: boolean;
  /** True if a recent tool call failed or call recovered from an error. */
  recentError: boolean;
  /** Monotonic serial incremented ONLY on actual barge-in / interrupt. */
  interruptSerial: number;
  /** Latest assistant text (for lightweight ?, !, warm/apologetic prosody cues). */
  assistantText: string;
  /** True when camera or screen video is shown (docked corner vs centered hero). */
  docked: boolean;
  /** Normalized screen-space direction toward visible tool card/status badge (x in [-1,1], y in [-1,1]). */
  toolCardTarget?: { x: number; y: number } | null;
  /** Reduced-motion accessibility preference. */
  reducedMotion: boolean;
  /** Current playback-clock viseme analysis frame. */
  viseme: VisemeFrame;
  /** True during pre-speech inhale lead window. */
  inhaling: boolean;
  inhaleProgress: number;
}

/** Reusable bone delta (radians for rotation XYZ, meters for local position offset, uniform/XY scale). */
export interface BonePoseDelta {
  rx: number;
  ry: number;
  rz: number;
  tx: number;
  ty: number;
  tz: number;
  sx: number;
  sy: number;
  sz: number;
}

/** Reusable per-frame pose buffer written by CompanionRig.step() with zero per-frame allocations. */
export interface RigPose {
  mood: CompanionMood;
  /** 28 morph weights ordered strictly by COMPANION_MORPHS. */
  morphs: Float32Array;
  /** 25 bone delta slots ordered strictly by COMPANION_BONES. */
  bones: BonePoseDelta[];
  /** Screen-lit rim/aura intensity [0, 1] for subtle ambient glow matching voice energy. */
  voiceGlow: number;
  /** True while tap-to-pet delight animation is active. */
  petting: boolean;
}

export function createEmptyVisemeFrame(): VisemeFrame {
  return {
    energy: 0,
    mbp: 0,
    aa: 0,
    oh: 0,
    oo: 0,
    ee: 0,
    fv: 0,
    s: 0,
    sh: 0,
    jawOpen: 0,
    tongue: 0,
    muzzleTension: 0,
    stressPulse: 0,
    speaking: false,
  };
}

export function createEmptyRigPose(): RigPose {
  const bones: BonePoseDelta[] = [];
  for (let i = 0; i < COMPANION_BONES.length; i++) {
    bones.push({ rx: 0, ry: 0, rz: 0, tx: 0, ty: 0, tz: 0, sx: 1, sy: 1, sz: 1 });
  }
  return {
    mood: 'idle',
    morphs: new Float32Array(COMPANION_MORPHS.length),
    bones,
    voiceGlow: 0,
    petting: false,
  };
}
