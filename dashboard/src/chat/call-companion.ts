import { html, type TemplateResult } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { apiBase } from '../api/client';
import { LightElement } from '../ui/base';
import type { CompanionRenderer } from './call-companion-3d';
import { CompanionRig } from './call-companion-rig';
import type { CallSessionController, CallSnapshot } from './call-session';
import { VisemeAnalyzer } from './call-viseme';
import {
  COMPANION_OPTIONS, createEmptyVisemeFrame, type CompanionSpecies, type RigInput,
} from './companion-types';

const clamp = (n: number, max: number) => Math.max(0, Math.min(n, max));

@customElement('tandem-call-companion')
export class TandemCallCompanion extends LightElement {
  @property({ attribute: false }) controller!: CallSessionController;
  @property({ attribute: false }) snap!: CallSnapshot;
  @property({ type: Boolean, reflect: true }) docked = false;
  @property({ type: Boolean }) minimized = false;
  @property({ attribute: false }) fallback?: TemplateResult;

  private renderer?: CompanionRenderer;
  private observer?: ResizeObserver;
  private visibility?: IntersectionObserver;
  private motion?: MediaQueryList;
  private visible = false;
  private lost = false;
  private failed?: CompanionSpecies;
  private loaded?: CompanionSpecies;
  private pending?: AbortController;
  private active?: CallSessionController;
  private frame = 0;
  private previous = 0;
  private readonly analyzer = new VisemeAnalyzer();
  private readonly rig = new CompanionRig('shiba', Math.floor(Math.random() * 0x7fffffff));
  private readonly input: RigInput = {
    phase: '', micSpeaking: false, micMuted: false, pttActive: false, vadFinishing: false,
    micRms: 0, outputBusy: false, toolRunning: false, recentError: false, interruptSerial: 0,
    assistantText: '', docked: false, reducedMotion: false, viseme: createEmptyVisemeFrame(),
    inhaling: false, inhaleProgress: 0,
  };
  private errorUntil = 0;
  private mood = '';
  private portrait!: HTMLDivElement;
  private button!: HTMLButtonElement;
  private canvas!: HTMLCanvasElement;
  private size = 0;
  private left = 0;
  private topOffset = 0;
  private dragged = false;
  private drag?: { id: number; x: number; y: number; left: number; top: number; moved: boolean };
  private flip?: Animation;
  private bounds?: DOMRect;

  connectedCallback() {
    super.connectedCallback();
    this.motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    document.addEventListener('visibilitychange', this.sync);
    this.observer = new ResizeObserver(() => this.layout());
    this.observer.observe(this);
    this.visibility = new IntersectionObserver(([entry]) => {
      this.visible = entry.isIntersecting;
      this.sync();
    });
    this.visibility.observe(this);
  }

  disconnectedCallback() {
    this.observer?.disconnect();
    this.visibility?.disconnect();
    document.removeEventListener('visibilitychange', this.sync);
    this.visible = false;
    this.flip?.cancel();
    this.clear();
    super.disconnectedCallback();
  }

  firstUpdated() {
    this.portrait = this.querySelector('.cs-portrait')!;
    this.button = this.querySelector('button')!;
    this.canvas = this.querySelector('canvas')!;
  }

  updated(changes: Map<string, unknown>) {
    if (!this.isConnected) return;
    const prev = changes.get('snap') as CallSnapshot | undefined;
    const s = this.snap;
    if (changes.has('controller') && changes.get('controller')) this.clear();
    if (changes.has('snap')) {
      const input = this.input;
      input.phase = s.phase;
      input.micSpeaking = s.micSpeaking;
      input.micMuted = s.micMuted;
      input.pttActive = s.pttActive;
      input.vadFinishing = s.vadFinishing;
      // Use band RMS for the size of the listening nod. Raw mic samples stay in audio.
      let power = 0;
      for (const level of s.inputBars) power += level * level;
      input.micRms = Math.sqrt(power / Math.max(1, s.inputBars.length));
      input.outputBusy = s.outputBusy;
      input.toolRunning = s.turnBusy && s.liveTools.some(t => t.status === 'running');
      if (s.error || (prev && s.turnsFailed > prev.turnsFailed) ||
          (prev?.liveTools !== s.liveTools && s.liveTools.some(t => t.status === 'failed' || t.status === 'denied'))) {
        this.errorUntil = performance.now() + 2200;
      }
      input.interruptSerial = s.interruptSerial;
      input.assistantText = s.liveCaptions;
      if (prev?.companionId !== s.companionId) {
        this.pending?.abort();
        this.pending = this.failed = undefined;
      }
    }
    const transition = changes.has('docked');
    if (transition || prev?.screenOn !== s.screenOn || prev?.cameraOn !== s.cameraOn) this.layout(transition);
    else this.sync();
  }

  // The host occupies only the flex remainder below prompts, camera tools and
  // notices. Its bottom edge is above the separate captions and controls rows.
  private layout(transition = false) {
    if (!this.portrait || !this.isConnected) return;
    const w = this.clientWidth, h = this.clientHeight;
    const desired = this.docked ? (w < 600 ? Math.min(112, Math.max(88, w * .28))
      : Math.min(168, Math.max(136, w * .19))) : Math.min(480, w * .78);
    const pip = this.parentElement?.querySelector<HTMLElement>('.cs-pip');
    const available = pip ? Math.max(w - pip.offsetWidth - 8, h - pip.offsetHeight - 8) : w;
    const size = Math.floor(Math.min(w, h, desired, available));
    this.size = size < (this.docked ? 64 : 120) ? 0 : size;
    this.toggleAttribute('data-small', !this.size);
    this.input.docked = this.docked;
    const before = this.bounds;
    if (transition) {
      this.flip?.cancel();
      this.drag = undefined;
      this.dragged = false;
    }
    this.portrait.style.width = this.size + 'px';
    const x = w - this.size, y = h - this.size;
    if (!this.docked) this.place(x / 2, y / 2);
    else if (this.dragged) this.place(this.left, this.topOffset);
    else this.place(x, y);
    this.renderer?.resize(this.size, this.size, this.docked);
    // Measure the destination independently of any in-progress transform.
    const area = this.getBoundingClientRect();
    const after = this.bounds = new DOMRect(area.left + this.left, area.top + this.topOffset, this.size, this.size);
    if (transition && this.active && before?.width && after.width && !this.motion?.matches) {
      const transform = `translate(${before.left - after.left}px,${before.top - after.top}px) scale(${before.width / after.width})`;
      this.flip = this.portrait.animate([{ transform }, { transform: 'none' }], {
        duration: 320, easing: 'cubic-bezier(.22,.77,.24,1)',
      });
    }
    this.sync();
  }

  private place(x: number, y: number) {
    const w = this.clientWidth, h = this.clientHeight;
    x = clamp(x, w - this.size);
    y = clamp(y, h - this.size);
    const pip = this.parentElement?.querySelector<HTMLElement>('.cs-pip');
    if (pip && x < pip.offsetWidth + 8 && y + this.size > h - pip.offsetHeight - 8) {
      const right = pip.offsetWidth + 8, above = h - pip.offsetHeight - 8 - this.size;
      if (above >= 0 && (y - above < right - x || right + this.size > w)) y = above;
      else x = right;
    }
    this.left = x;
    this.topOffset = y;
    this.portrait.style.left = x + 'px';
    this.portrait.style.top = y + 'px';
    const tool = this.closest('.cs-stage')?.querySelector<HTMLElement>('.cs-overlay-stack');
    this.input.toolCardTarget = { x: tool?.offsetWidth && w ? 1 - (x + this.size / 2) / w : -.7, y: .85 };
  }

  private sync = () => {
    if (!this.canvas || !this.isConnected) return;
    const s = this.snap;
    const id = s.companionId;
    if (!s.callId || s.phase === 'ended' || s.audioState === 'disposed' || id === 'off') {
      this.clear();
      return;
    }
    if (!this.visible || document.hidden || this.minimized || !this.size || this.lost || this.failed === id) {
      this.pending?.abort();
      this.pending = undefined;
      this.pause();
      return;
    }
    // A replacement may be in flight while the current animal keeps playing.
    if (!this.pending && this.loaded !== id) void this.load(id);
    if (this.loaded && !this.active) {
      this.active = this.controller;
      this.active.setCompanionActive(true);
      this.frame = requestAnimationFrame(this.tick);
    }
  };

  private async load(id: CompanionSpecies) {
    const request = this.pending = new AbortController();
    const { signal } = request;
    try {
      if (!this.renderer) {
        // Probe the actual canvas, avoiding a second scarce Safari GL context.
        if (!this.canvas.getContext('webgl2', { alpha: true, antialias: true, powerPreference: 'high-performance' })) {
          throw Error('WebGL2 unavailable');
        }
        const { CompanionRenderer } = await import('./call-companion-3d');
        if (signal.aborted) return;
        const renderer = new CompanionRenderer(lost => {
          this.lost = lost;
          this.sync();
        });
        renderer.mount(this.canvas);
        this.renderer = renderer;
        this.renderer.resize(this.size, this.size, this.docked);
      }
      await this.renderer.load(id, `${apiBase()}/v1/chat-app/omni/companions/${id}.glb`, signal);
      if (signal.aborted) return;
      this.loaded = id;
      this.rig.setSpecies(id);
      this.mood = '';
    } catch {
      if (!signal.aborted) this.failed = id;
    } finally {
      if (this.pending === request) {
        this.pending = undefined;
        this.sync();
      }
    }
  }

  private tick = (now: number) => {
    if (!this.active || !this.loaded || !this.renderer) return;
    if (document.hidden || this.minimized) return this.pause();
    const dt = this.previous ? (now - this.previous) / 1000 : 1 / 60;
    this.previous = now;
    const probe = this.active.playbackProbe;
    const input = this.input;
    input.reducedMotion = !!this.motion?.matches;
    input.recentError = now < this.errorUntil;
    input.viseme = this.analyzer.sample(probe, dt);
    input.inhaling = !!probe?.inhaling;
    input.inhaleProgress = probe?.inhaleProgress ?? 0;
    const pose = this.rig.step(input, dt);
    try {
      this.renderer.render(pose);
    } catch {
      this.failed = this.loaded;
      this.pause();
      return;
    }
    if (this.mood !== pose.mood) {
      this.mood = pose.mood;
      const label = COMPANION_OPTIONS.find(o => o.id === this.loaded)!.label;
      this.button.setAttribute('aria-label', `Pet ${label}, ${pose.mood}`);
      this.dataset.species = this.loaded;
    }
    this.toggleAttribute('data-petting', pose.petting);
    this.frame = requestAnimationFrame(this.tick);
  };

  private pause() {
    if (!this.active) return;
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = this.previous = 0;
    this.active?.setCompanionActive(false);
    this.active = undefined;
    this.drag = undefined;
    this.analyzer.reset();
    this.mood = '';
    delete this.dataset.species;
    this.removeAttribute('data-petting');
  }

  private clear() {
    if (!this.renderer && !this.pending && !this.failed) return;
    this.pause();
    this.pending?.abort();
    this.pending = undefined;
    this.renderer?.dispose();
    this.renderer = undefined;
    this.loaded = this.failed = undefined;
    this.lost = false;
    this.rig.reset();
  }

  private down(e: PointerEvent) {
    if (!e.isPrimary || e.button !== 0) return;
    this.flip?.cancel();
    this.button.setPointerCapture(e.pointerId);
    this.drag = { id: e.pointerId, x: e.clientX, y: e.clientY, left: this.left, top: this.topOffset, moved: false };
  }

  private move(e: PointerEvent) {
    const drag = this.drag;
    if (!drag || drag.id !== e.pointerId) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.hypot(dx, dy) >= 7) drag.moved = true;
    if (!this.docked || !drag.moved) return;
    this.dragged = true;
    this.place(drag.left + dx, drag.top + dy);
    this.bounds = this.portrait.getBoundingClientRect();
  }

  private up(e: PointerEvent) {
    if (this.drag?.id !== e.pointerId) return;
    this.move(e);
    if (!this.drag.moved) this.rig.pet();
    this.drag = undefined;
  }

  render() {
    return html`<div class="cs-portrait">
      <button type="button" class="cs-pet" @pointerdown=${this.down} @pointermove=${this.move}
        @pointerup=${this.up} @lostpointercapture=${() => { this.drag = undefined; }}
        @click=${(e: MouseEvent) => { if (!e.detail) this.rig.pet(); }}>
        <canvas aria-hidden="true"></canvas>
      </button>
      ${this.fallback}
    </div>`;
  }
}
