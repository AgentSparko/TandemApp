import {
  BONE_INDEX as B, MORPH_INDEX as M, COMPANION_BONES, createEmptyRigPose,
  type CompanionMood, type CompanionSpecies, type RigInput, type RigPose,
} from './companion-types';

const TAU = 2 * Math.PI;
const DEG = Math.PI / 180;
const STEP = 1 / 120;
const clamp = (x: number) => Math.max(0, Math.min(1, x));
const signed = (x: number) => Math.max(-1, Math.min(1, x));
const follow = (x: number, target: number, dt: number, tau: number) => x + (target - x) * (1 - Math.exp(-dt / tau));
const REST = { rx: 0, ry: 0, rz: 0, tx: 0, ty: 0, tz: 0, sx: 1, sy: 1, sz: 1 };

const PROFILES = {
  shiba:  { headShare: 0.38, ears: 1,    tips: 0.9,  whiskers: 0.7, tail: 1,    jaw: 24 },
  fox:    { headShare: 0.47, ears: 1.18, tips: 1.24, whiskers: 1,   tail: 0.85, jaw: 22 },
  kitten: { headShare: 0.33, ears: 0.88, tips: 1.06, whiskers: 1.4, tail: 0.65, jaw: 21 },
  owl:    { headShare: 0.89, ears: 0.7,  tips: 1.6,  whiskers: 0.4, tail: 0.18, jaw: 30 },
};
const QUESTION = /\?\s*$/;
const WARM = /!\s*$|\b(thanks?|great|wonderful|glad|excellent|perfect|happy to help)\b/i;
const APOLOGY = /\b(sorry|apologi[sz]e|unfortunately|my mistake|couldn.t|unable to)\b/i;

function blink(age: number, quick = false): number {
  const close = quick ? 0.035 : 0.06;
  const hold = quick ? 0.025 : 0.035;
  const open = quick ? 0.05 : 0.105;
  return clamp(Math.min(age / close, 1 - (age - close - hold) / open));
}

/** Deterministic local-space animation. All clocks (including dt) use seconds. */
export class CompanionRig {
  private readonly pose = createEmptyRigPose();
  private readonly position = new Float64Array(COMPANION_BONES.length);
  private readonly velocity = new Float64Array(COMPANION_BONES.length);
  private remainder = 0;
  private randomState = 1;
  private time = 0;
  private breathPhase = 0;
  private quiet = 0;
  private nextYawn = 0;
  private yawn = 0;
  private petTime = 0;
  private expressionTime = 0;
  private ahaTime = 0;
  private busy = false;
  private failed = false;
  private toolAge = Infinity;
  private serial?: number;
  private interruptAge = Infinity;
  private secondBlink = 0;
  private blinkAge = Infinity;
  private nextBlink = 0;
  private nextGlance = 0;
  private glanceX = 0;
  private glanceY = 0;
  private nextSniff = 0;
  private sniff = 0;
  private text = '';
  private question = false;
  private warm = false;
  private apology = false;
  private listening = false;
  private thinking = false;
  private sympathetic = false;
  private smile = 0;
  private inhale = 0;
  private pop = 0;
  private motion = 1;

  constructor(private id: CompanionSpecies, private readonly seed = 1) {
    this.reset();
  }

  private random(): number {
    let n = this.randomState;
    n ^= n << 13;
    n ^= n >>> 17;
    n ^= n << 5;
    this.randomState = n;
    return (n >>> 0) / 4294967296;
  }

  reset(): void {
    this.randomState = (this.seed | 0) || 1;
    this.position.fill(0);
    this.velocity.fill(0);
    this.remainder = this.time = this.breathPhase = this.quiet = 0;
    this.yawn = this.petTime = this.expressionTime = this.ahaTime = 0;
    this.busy = this.failed = this.listening = this.thinking = this.sympathetic = false;
    this.serial = undefined;
    this.toolAge = this.interruptAge = this.blinkAge = Infinity;
    this.nextBlink = 2.5 + 3 * this.random();
    this.nextGlance = 0.35 + 1.05 * this.random();
    this.nextYawn = 33 + 4 * this.random();
    this.nextSniff = this.sniff = this.glanceX = this.glanceY = 0;
    this.text = '';
    this.question = this.warm = this.apology = false;
    this.smile = this.inhale = this.pop = 0;
    this.pose.mood = 'idle';
    this.pose.voiceGlow = 0;
    this.pose.petting = false;
    this.pose.morphs.fill(0);
    for (const bone of this.pose.bones) Object.assign(bone, REST);
  }

  setSpecies(id: CompanionSpecies): void {
    if (this.id === id) return;
    this.id = id;
    this.reset();
  }

  pet(): void {
    this.petTime = 1.8;
  }

  step(input: RigInput, dt: number): RigPose {
    if (dt > 0.1) {
      this.velocity.fill(0);
      this.remainder = 0;
    }
    dt = Math.max(0, Math.min(0.1, dt));
    this.time += dt;
    this.motion = input.reducedMotion ? 0.28 : 1;
    this.pose.mood = this.updateMood(input, dt);
    this.expression(input, dt);
    this.body(input, dt);
    return this.pose;
  }

  private updateMood(input: RigInput, dt: number): CompanionMood {
    this.interruptAge += dt;
    this.blinkAge += dt;
    this.nextBlink -= dt;
    this.ahaTime = Math.max(0, this.ahaTime - dt);
    this.expressionTime = Math.max(0, this.expressionTime - dt);
    this.pose.petting = this.petTime > 0;
    this.petTime = Math.max(0, this.petTime - dt);
    if (this.serial !== undefined && this.serial !== input.interruptSerial) {
      this.interruptAge = dt;
      this.secondBlink = 0.11 + 0.05 * this.random();
      this.blinkAge = Infinity;
      this.nextBlink = 2.5 + 3 * this.random();
      this.ahaTime = 0;
    }
    this.serial = input.interruptSerial;
    if (this.nextBlink <= 0) {
      this.blinkAge = 0;
      this.nextBlink = 2.5 + 3 * this.random();
    }

    const speaking = input.viseme.speaking;
    const tool = input.toolRunning || input.phase === 'tool_running';
    this.toolAge = tool ? (this.toolAge === Infinity ? 0 : this.toolAge + dt) : Infinity;
    this.thinking = input.phase === 'thinking' && !tool;
    this.listening = (input.micSpeaking && !input.micMuted) || input.pttActive;
    if (this.text !== input.assistantText) {
      this.text = input.assistantText;
      this.question = QUESTION.test(this.text);
      this.apology = APOLOGY.test(this.text);
      this.warm = !this.apology && WARM.test(this.text);
      this.expressionTime = 1.8;
    }
    const interrupted = this.interruptAge < 0.36;
    // Captions can remain visible indefinitely after audio finishes.
    if (speaking) this.expressionTime = 1.8;
    if (interrupted) this.expressionTime = 0;
    this.sympathetic = input.recentError || input.phase === 'error' || (this.apology && this.expressionTime > 0);
    const busy = tool || this.thinking;
    // A tool can give way to further thinking. Celebrate only the end of the sequence.
    if (busy) {
      this.failed = (this.busy && this.failed) || this.sympathetic || interrupted;
      this.ahaTime = 0;
    } else if (this.busy && !this.failed && !this.sympathetic && !interrupted && !this.listening && !input.vadFinishing) {
      this.ahaTime = 0.25 - dt;
    }
    this.busy = busy;
    if (this.sympathetic || this.listening || input.vadFinishing) this.ahaTime = 0;
    this.pop = this.ahaTime > 0 ? Math.sin(Math.PI * Math.sqrt(1 - this.ahaTime / 0.25)) : 0;
    const happy = this.pose.petting || (this.warm && this.expressionTime > 0 && !this.sympathetic);
    const active = interrupted || input.vadFinishing || this.listening || speaking || busy ||
      this.ahaTime > 0 || happy || this.sympathetic || input.outputBusy || input.inhaling;
    if (active) {
      if (this.quiet > 30) this.nextYawn = 33 + 4 * this.random();
      this.quiet = this.yawn = 0;
    } else {
      this.quiet += dt;
      const age = this.quiet - this.nextYawn;
      this.yawn = Math.sin(Math.PI * clamp(age / 2.4)) ** 2 * this.motion;
      if (age >= 2.4) this.nextYawn = this.quiet + 15 + 10 * this.random();
    }

    if (interrupted) return 'interrupted';
    if (input.vadFinishing) return 'finishing';
    if (this.listening) return 'listening';
    if (speaking) return 'speaking';
    if (tool) return 'tool';
    if (this.thinking) return 'thinking';
    if (this.ahaTime > 0) return 'aha';
    if (happy) return 'happy';
    if (this.sympathetic) return 'empathetic';
    return this.quiet > 30 ? 'sleepy' : 'idle';
  }

  private expression(input: RigInput, dt: number): void {
    const { mood, morphs: m, bones, petting } = this.pose;
    const v = input.viseme;
    const startled = mood === 'interrupted';
    const sleepy = mood === 'sleepy';
    const curious = mood === 'finishing';
    const owl = this.id === 'owl';
    const happy = mood === 'happy' || (this.warm && v.speaking && !this.sympathetic);
    const smile = petting ? 1 : happy ? 0.8 : this.ahaTime ? 0.7 : this.listening ? 0.32 : this.sympathetic ? 0.16 : 0.06;
    this.smile = startled ? 0 : follow(this.smile, smile, dt, petting ? 0.035 : 0.09);
    this.inhale = startled ? 0 : input.inhaling ? clamp(input.inhaleProgress) : this.inhale * Math.exp(-dt / 0.075);
    if (!curious || input.reducedMotion) {
      this.nextSniff = this.time + 0.25;
      this.sniff = 0;
    } else {
      const age = this.time - this.nextSniff;
      this.sniff = Math.sin(TAU * clamp(age / 0.24)) ** 2;
      if (age > 0.24) this.nextSniff = this.time + 0.8 + this.random();
    }

    // Only the hinge supplies rigid jaw displacement. The owl uses much softer
    // correctives at the cere and gape corners to keep the lower bill rigid.
    const speech = startled ? 0 : 1;
    const jaw = clamp(v.jawOpen * speech + this.yawn * 0.86);
    const soft = speech * (owl ? 0.46 : 1);
    m[M.mouthClose] = startled ? 1 : clamp(v.mbp);
    m[M.jawOpen] = clamp((v.aa * speech + this.yawn * 0.85) * (owl ? 0.48 : 1));
    m[M.mouthFunnel] = v.oh * soft;
    m[M.mouthPucker] = v.oo * soft;
    m[M.mouthStretch] = v.ee * soft;
    m[M.mouthLowerBite] = v.fv * soft;
    m[M.mouthSibilant] = v.s * soft;
    m[M.mouthShush] = v.sh * soft;
    bones[B.Jaw].rx = DEG * PROFILES[this.id].jaw * jaw;
    bones[B.Tongue].ty = v.tongue * soft * 0.006;
    bones[B.Tongue].tz = v.tongue * soft * 0.009;
    this.pose.voiceGlow = clamp(v.energy * speech);

    const blinkWeight = startled
      ? Math.max(blink(this.interruptAge, true), blink(this.interruptAge - this.secondBlink))
      : blink(this.blinkAge);
    const lids = Math.max(blinkWeight, sleepy ? 0.46 + 0.54 * this.yawn : 0);
    const surprise = startled ? 1 : this.pop;
    m[M.eyeBlinkUpper_L] = m[M.eyeBlinkUpper_R] = lids;
    m[M.eyeBlinkLower_L] = m[M.eyeBlinkLower_R] = Math.max(blinkWeight, this.yawn, this.smile * 0.22);
    m[M.eyeSquint_L] = m[M.eyeSquint_R] = Math.max(this.yawn, this.smile * 0.81);
    m[M.eyeWide_L] = m[M.eyeWide_R] = (1 - lids) * (surprise * 0.65 + (this.listening ? 0.19 : 0));
    m[M.browInnerUp_L] = m[M.browInnerUp_R] = this.sympathetic ? 0.74 : curious ? 0.3 : 0;
    m[M.browOuterUp_L] = clamp(0.85 * surprise + (curious ? 0.58 : 0) + this.inhale * 0.12);
    m[M.browOuterUp_R] = clamp(0.85 * surprise + (curious ? 0.18 : 0) + this.inhale * 0.12);
    m[M.browDown_L] = m[M.browDown_R] = this.thinking && !startled ? 0.34 : 0;
    m[M.cheekSquint_L] = m[M.cheekSquint_R] = this.smile * 0.86;
    m[M.noseFlare_L] = m[M.noseFlare_R] = clamp(0.78 * this.inhale + this.sniff * 0.55);
    m[M.mouthSmile_L] = m[M.mouthSmile_R] = this.smile * (1 - 0.6 * v.mbp);

    const dilation = clamp(surprise + (petting ? 1 : 0) + (this.listening ? 0.75 : 0));
    const size = 1 + 0.2 * dilation - (this.thinking ? 0.09 : 0);
    const feline = this.id === 'kitten';
    bones[B.Pupil_L].sx = bones[B.Pupil_R].sx = feline ? 0.54 + 1.4 * (size - 1) : size;
    bones[B.Pupil_L].sy = bones[B.Pupil_R].sy = feline ? 1 : size;
  }

  private body(input: RigInput, dt: number): void {
    const { mood, bones, petting } = this.pose;
    const profile = PROFILES[this.id];
    const head = bones[B.Head], chest = bones[B.Chest];
    const sleepy = mood === 'sleepy', curious = mood === 'finishing';
    const startled = mood === 'interrupted';
    const calm = sleepy || mood === 'empathetic';
    const attentive = this.listening || curious;
    const excited = attentive || petting || mood === 'happy' || startled;
    const rate = calm ? 0.175 : excited ? 0.31 : 0.25;
    this.breathPhase += TAU * dt * rate;
    const breath = (0.5 + 0.5 * Math.sin(this.breathPhase)) * (calm ? 1.24 : 1);
    const lift = (breath + this.inhale * 0.9) * this.motion;
    chest.sx = chest.sz = 1 + 0.012 * lift;
    chest.ty = 0.003 * lift;
    chest.rx = (attentive ? 2 : 0) * DEG * this.motion;
    bones[B.Spine].ty = 0.002 * lift;
    bones[B.Spine].rx = 0.6 * DEG * lift;
    bones[B.Shoulder_L].ty = bones[B.Shoulder_R].ty = 0.003 * lift;
    const shoulder = this.id === 'owl' ? 1.8 * lift - 1.3 * this.motion : 0.6 * lift;
    bones[B.Shoulder_L].rz = shoulder * DEG;
    bones[B.Shoulder_R].rz = -shoulder * DEG;
    head.ty = 0.0015 * lift + (0.004 * this.inhale + 0.011 * this.pop) * this.motion;
    head.tz = (attentive ? 0.012 : 0) * this.motion;

    // Share gaze between the eyes and head. A running tool gets one brief look,
    // including while speech owns the mouth. The rest of the time favor eye contact.
    this.nextGlance -= dt;
    if (this.nextGlance <= 0) {
      this.nextGlance = 0.35 + 1.05 * this.random();
      const direction = TAU * this.random();
      const radius = 0.5 + this.random();
      this.glanceX = radius * Math.cos(direction);
      this.glanceY = radius * Math.sin(direction);
    }
    const jitter = input.reducedMotion || sleepy || startled ? 0 : attentive ? 0.5 : 1;
    const glimpse = 1 - clamp((this.toolAge - 0.45) / 0.3);
    const gazeX = startled || attentive ? 0 : glimpse
      ? 21 * signed(input.toolCardTarget?.x ?? (input.docked ? -0.8 : 0.65)) * glimpse
      : this.thinking ? -18 : 1.8 * jitter * Math.sin(0.7 * this.time);
    const gazeY = startled || attentive ? 0 : glimpse
      ? 15 * signed(input.toolCardTarget?.y ?? 0.6) * glimpse
      : this.thinking ? 13 : 1.1 * jitter * Math.sin(0.9 * this.time);
    const eyes = 1 - profile.headShare;
    const eye = bones[B.Eye_L];
    eye.ry = follow(eye.ry, DEG * (eyes * gazeX + this.glanceX * jitter) * this.motion, dt, 0.037);
    eye.rx = follow(eye.rx, -DEG * (eyes * gazeY + this.glanceY * jitter) * this.motion, dt, 0.037);
    bones[B.Eye_R].ry = eye.ry;
    bones[B.Eye_R].rx = eye.rx;

    const nod = this.listening ? clamp(input.micRms * 6) * (1.3 + Math.sin(4 * this.time)) : 0;
    const stress = startled ? 0 : 3.2 * input.viseme.stressPulse;
    const question = this.question && (input.viseme.speaking || input.outputBusy) ? 3.5 : 0;
    const pitch = -gazeY * profile.headShare + nod + stress - question - 2.4 * this.inhale -
      7 * this.pop + (sleepy ? 10 - 12 * this.yawn : 0) + (calm ? 1.5 : 0) - 0.6 * breath -
      (startled ? 4 : 0) + this.sniff * 1.4;
    const roll = curious ? 12 : this.sympathetic ? -5 : petting ? 5 : 0;
    const tau = startled || this.ahaTime > 0 ? 0.044 : calm ? 0.24 : 0.095;
    const oldX = head.rx, oldY = head.ry, oldZ = head.rz;
    head.rx = follow(oldX, pitch * DEG * this.motion, dt, tau);
    head.ry = follow(oldY, gazeX * profile.headShare * DEG * this.motion, dt, tau);
    head.rz = follow(oldZ, roll * DEG * this.motion, dt, tau);
    const speed = 1 / Math.max(dt, STEP);
    const pitchSpeed = signed((head.rx - oldX) * speed);
    const turnSpeed = signed((head.ry - oldY + head.rz - oldZ) * speed);
    this.secondary(input, dt, pitchSpeed, turnSpeed);
  }

  private secondary(input: RigInput, dt: number, pitchSpeed: number, turnSpeed: number): void {
    const { mood, bones, petting } = this.pose;
    const profile = PROFILES[this.id];
    this.remainder += dt;
    const steps = Math.floor(this.remainder / STEP);
    this.remainder -= steps * STEP;
    const snap = this.interruptAge < 0.13 ? 1 : 0;
    const cock = mood === 'finishing' ? 1 : 0;
    const bounce = petting && !input.reducedMotion ? Math.sin(TAU * 3.3 * this.petTime) * 9 : 0;
    const perk = snap * 31 + (this.listening ? 11 : 0) + this.inhale * 7 + this.pop * 12 +
      (petting ? 10 : 0) + bounce - (this.sympathetic ? 10 : 0) - (mood === 'sleepy' ? 13 : 0);
    const unit = DEG * this.motion;
    const wag = input.reducedMotion ? 0 : petting ? 43 * Math.sin(TAU * 2.7 * this.petTime)
      : mood === 'happy' ? 23 * Math.sin(TAU * 1.8 * this.time) : 4 * Math.sin(this.breathPhase);
    const tail = profile.tail * (unit * wag - 0.055 * turnSpeed);
    // Advance coupled chains parent-first at every substep, including on slow frames.
    for (let i = 0; i < steps; i++) {
      bones[B.Tail01].ry = this.spring(B.Tail01, tail, 2.2, 0.7);
      bones[B.Tail02].ry = this.spring(B.Tail02, 0.8 * bones[B.Tail01].ry, 2.2, 0.7);
      bones[B.Tail03].ry = this.spring(B.Tail03, 0.8 * bones[B.Tail02].ry, 2.2, 0.7);
    }

    const tension = mood === 'interrupted' ? 0 : input.viseme.muzzleTension;
    for (let side = 1; side >= -1; side -= 2) {
      const ear = side === 1 ? B.Ear_L : B.Ear_R;
      const tip = side === 1 ? B.EarTip_L : B.EarTip_R;
      const cheek = side === 1 ? B.Cheek_L : B.Cheek_R;
      const whisker = side === 1 ? B.Whisker_L : B.Whisker_R;
      const inertia = 0.052 * (pitchSpeed + side * turnSpeed);
      const target = profile.ears * ((perk + cock * (side === 1 ? 18 : -7)) * unit - inertia);
      const cheekTarget = (this.smile * 0.007 + tension * 0.003) * this.motion - inertia * 0.025;
      const flick = (5 * tension + this.sniff * 9 + this.smile * 8) * unit - inertia;
      for (let i = 0; i < steps; i++) {
        const angle = this.spring(ear, target, 5, 0.65);
        bones[ear].rz = side * angle;
        bones[ear].rx = -0.48 * angle;
        bones[tip].rz = side * this.spring(tip, profile.tips * (angle * 0.58 - inertia), 7, 0.55);
        const lift = this.spring(cheek, cheekTarget, 6, 0.75);
        bones[cheek].ty = lift;
        bones[cheek].rz = side * 8 * lift;
        bones[whisker].rz = side * this.spring(whisker, profile.whiskers * flick, 9, 0.55);
      }
    }
  }

  private spring(bone: number, target: number, hz: number, damping: number): number {
    const w = TAU * hz;
    const x = this.position[bone], v = this.velocity[bone];
    const a = w * w * (target - x) - 2 * damping * w * v;
    this.velocity[bone] = v + a * STEP;
    this.position[bone] = x + this.velocity[bone] * STEP;
    return this.position[bone];
  }
}
