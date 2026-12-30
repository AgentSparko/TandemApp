// <tandem-call-stage>: live interactive video + voice call stage with streaming thinking chips,
// mid-call tool execution cards, inline permission prompts, instant barge-in, camera/screen share,
// VAD + Push-to-Talk, 24 kHz WebAudio playback, quick text nudge, and collapsible transcript drawer.

import { html, nothing, svg, type TemplateResult } from 'lit';
import { repeat } from 'lit/directives/repeat.js';
import { customElement, property, state } from 'lit/decorators.js';
import { LightElement } from '../ui/base';
import type { ChatBackend } from './backend';
import type { CallTask } from './call-wire';
import type { CallAudioRuntime } from './call-audio-runtime';
import './call-companion';
import { COMPANION_OPTIONS, normalizeCompanionId, type CompanionId } from './companion-types';
import { call, saveOmniSettings, type OmniSettings } from './remote';
import { callModes, aecModes, turnPaces, duplexSensitivities } from './call-duplex';
import { CallSessionController, type CallLiveTool, type CallSnapshot, type CallTranscriptTurn } from './call-session';
import { toolLabel, type Capabilities, type ModelInfo } from './types';

function glyph(path: TemplateResult): TemplateResult {
  return svg`<svg class="icon" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${path}</g></svg>`;
}

const I = {
  mic: () => glyph(svg`<rect x="7.2" y="3" width="5.6" height="9" rx="2.8"/><path d="M4.5 9.8a5.5 5.5 0 0 0 11 0M10 15.3V18M7.5 18h5"/>`),
  micOff: () => glyph(svg`<path d="M7.2 6.8V5.8a2.8 2.8 0 0 1 5.6 0v3.4M12.3 11.4A2.8 2.8 0 0 1 7.2 9.8V9"/><path d="M4.5 9.8a5.5 5.5 0 0 0 9.1 4.1M15.4 10.6c.1-.3.1-.5.1-.8M10 15.3V18M7.5 18h5M3.5 3.5l13 13"/>`),
  cam: () => glyph(svg`<rect x="2.5" y="5" width="10.5" height="10" rx="1.8"/><path d="m13 8.5 4.5-2.5v8L13 11.5z"/>`),
  camOff: () => glyph(svg`<path d="M7.2 5h4a1.8 1.8 0 0 1 1.8 1.8v4M13 13.2a1.8 1.8 0 0 1-1.8 1.8H4.3a1.8 1.8 0 0 1-1.8-1.8V6.8c0-.5.2-1 .6-1.3M13 8.5l4.5-2.5v8l-2.3-1.3M3.5 3.5l13 13"/>`),
  flip: () => glyph(svg`<path d="M4 7.5a6.2 6.2 0 0 1 10.6-2.4L16.5 7M16 12.5a6.2 6.2 0 0 1-10.6 2.4L3.5 13"/><path d="M16.5 3.8V7h-3.2M3.5 16.2V13h3.2"/>`),
  screen: () => glyph(svg`<rect x="2.5" y="3.5" width="15" height="10" rx="1.6"/><path d="M7 17h6M10 13.5V17M7.5 9.2 10 6.8l2.5 2.4M10 6.8v4.4"/>`),
  speaker: () => glyph(svg`<path d="M3.5 8h3l4-3.5v11L6.5 12h-3z"/><path d="M13.5 7.4a3.8 3.8 0 0 1 0 5.2M15.8 5.2a6.8 6.8 0 0 1 0 9.6"/>`),
  speakerOff: () => glyph(svg`<path d="M3.5 8h3l4-3.5v11L6.5 12h-3zM13.5 8l4 4M17.5 8l-4 4"/>`),
  think: () => glyph(svg`<circle cx="10" cy="10" r="6.5"/><path d="M10 6.5v3.5l2.4 1.6"/>`),
  tools: () => glyph(svg`<path d="m12.8 4.2 3 3-7.6 7.6H5.2v-3zM10.8 6.2l3 3"/>`),
  interrupt: () => glyph(svg`<rect x="5" y="5" width="10" height="10" rx="1.6"/>`),
  end: () => glyph(svg`<path d="M3.5 12.2c2.2-2 10.8-2 13 0l-1.3 2.4a1.2 1.2 0 0 1-1.4.5l-2.2-.7a1 1 0 0 1-.7-1v-1h-1.8v1a1 1 0 0 1-.7 1l-2.2.7a1.2 1.2 0 0 1-1.4-.5z"/>`),
  drawer: () => glyph(svg`<rect x="2.5" y="3.5" width="15" height="13" rx="1.6"/><path d="M12 3.5v13M5.5 7.5h4M5.5 10.5h3"/>`),
  min: () => glyph(svg`<path d="M4.5 14h11"/>`),
  expand: () => glyph(svg`<path d="M12 3.5h4.5V8M8 16.5H3.5V12M16.5 3.5 11.2 8.8M3.5 16.5l5.3-5.3"/>`),
  check: () => glyph(svg`<path d="m4.5 10.5 3.6 3.6 7.4-8.2"/>`),
  x: () => glyph(svg`<path d="m5.5 5.5 9 9M14.5 5.5l-9 9"/>`),
  warn: () => glyph(svg`<path d="M10 3.2 2.8 16h14.4zM10 8.2v3.3M10 13.8h.01"/>`),
  send: () => glyph(svg`<path d="M3 10 17 3.8 13.6 16.8 10 11.5z"/>`),
  ptt: () => glyph(svg`<path d="M5 10a5 5 0 0 1 10 0M7.5 10a2.5 2.5 0 0 1 5 0M10 10v6"/>`),
};

function stateLabel(s: CallSnapshot): string {
  switch (s.phase) {
    case 'waiting':
      return 'Preparing';
    case 'connecting':
      return 'Connecting';
    case 'cooldown':
      return 'Finishing audio';
    case 'listening':
      if (s.micMuted) return 'Muted';
      if (s.vadFinishing) return 'Finishing…';
      return s.canListen && (s.inputMode === 'vad' || s.pttActive) ? 'Listening' : 'Ready';
    case 'thinking':
      return 'Thinking';
    case 'tool_running':
      return 'Running tool';
    case 'speaking':
      return 'Speaking';
    case 'error':
      return 'Error';
    case 'ended':
      return 'Ended';
    default:
      return 'Ready';
  }
}

function audioBlocked(s: CallSnapshot): boolean {
  return s.audioState === 'blocked' || s.audioState === 'interrupted' || s.audioState === 'failed';
}

function captionHint(s: CallSnapshot): string {
  if (s.phase === 'ended') return 'This call has ended.';
  if (s.phase === 'error') return 'Input paused. Retry to reconnect.';
  if (s.phase === 'waiting' || s.phase === 'connecting') return 'Microphone and camera paused.';
  if (s.phase === 'tool_running') return s.detail || 'Running tools...';
  if (s.turnBusy || s.outputBusy) return stateLabel(s) + '...';
  if (!s.canListen) return 'Type a message below.';
  if (s.pttActive) return 'Release to send.';
  if (s.inputMode === 'ptt') return 'Hold Space or Talk to speak.';
  return s.micSpeaking ? 'Hearing you...' : 'Speak naturally or type below.';
}

function fmtElapsed(startedAtMs: number | null, nowMs: number): string {
  if (!startedAtMs) return '00:00';
  const totalSec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

@customElement('tandem-call-stage')
export class TandemCallStage extends LightElement {
  @property({ attribute: false }) backend: ChatBackend | null = null;
  @property({ attribute: false }) audioRuntime?: CallAudioRuntime;
  @property({ attribute: false }) caps: Capabilities | null = null;
  @property({ type: String }) conversationId = '';
  @property({ type: String }) defaultModel = '';
  @property({ type: Boolean }) defaultThinking = false;
  @property({ type: Boolean }) minimized = false;

  @state() private snap: CallSnapshot | null = null;
  @state() private moreOpen = false;
  @state() private fitPreview = false;
  @state() private drawerOpen = false;
  @state() private thinkingExpanded = false;
  @state() private nudgeText = '';
  @state() private noticeDismissed = false;
  @state() private companionWarning = false;
  @state() private mockPrefsPending = false;
  @state() private nowMs = Date.now();

  private controller: CallSessionController | null = null;
  private unsub: (() => void) | null = null;
  private clockTimer: ReturnType<typeof setInterval> | null = null;
  private startedForConv: string | null = null;
  private spaceHeld = false;
  private choice = 0;

  connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    this.clockTimer = setInterval(() => {
      if (this.snap && this.snap.phase !== 'ended' && this.snap.phase !== 'idle') {
        this.nowMs = Date.now();
      }
    }, 1000);
    this.ensureSession();
  }

  disconnectedCallback(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    if (this.clockTimer) {
      clearInterval(this.clockTimer);
      this.clockTimer = null;
    }
    this.teardownSession();
    super.disconnectedCallback();
  }

  willUpdate(changed: Map<string, unknown>): void {
    // Let the native dialog restore focus to the invoking button before Lit removes it.
    if (changed.has('moreOpen') && !this.moreOpen) this.querySelector('dialog')?.close();
  }

  updated(changed: Map<string, unknown>): void {
    if ((changed.has('backend') || changed.has('conversationId')) && this.backend && this.conversationId && this.startedForConv !== this.conversationId) {
      this.teardownSession();
      this.ensureSession();
    }
    if (changed.has('moreOpen') && this.moreOpen) this.querySelector('dialog')?.showModal();
    if (changed.has('drawerOpen') && this.drawerOpen) this.querySelector<HTMLButtonElement>('.cs-drawer-head button')?.focus();
    this.syncVideoElements();
    if (changed.has('snap')) {
      const cap = this.querySelector<HTMLElement>('.cs-captions-text');
      if (cap) cap.scrollTop = cap.scrollHeight;
    }
  }

  private ensureSession(retryModel?: string): void {
    if (!this.backend || !this.conversationId || this.controller) return;
    this.startedForConv = this.conversationId;
    this.noticeDismissed = false;
    this.companionWarning = this.mockPrefsPending = false;
    const ctrl = new CallSessionController({ backend: this.backend, audioRuntime: this.audioRuntime });
    this.controller = ctrl;
    this.snap = ctrl.snapshot;
    this.unsub = ctrl.subscribe((s) => {
      const prev = this.snap;
      if ((s.pendingPermission && s.pendingPermission.id !== prev?.pendingPermission?.id)
        || (s.error && s.error !== prev?.error)
        || (s.micNotice && s.micNotice !== prev?.micNotice)
        || (audioBlocked(s) && prev && !audioBlocked(prev))) {
        this.moreOpen = this.drawerOpen = false;
        this.querySelector?.('.cs-stage-overlays')?.scrollTo(0, 0);
      }
      this.snap = s;
      // The in-browser mock admits calls locally, without chatd's stored defaults.
      if (s.callId && !prev?.callId && this.backend?.kind === 'mock') {
        this.mockPrefsPending = true;
        void call<OmniSettings>('/omni/settings').then(settings => {
          if (this.controller === ctrl && this.mockPrefsPending) ctrl.setCompanion(normalizeCompanionId(settings.companion_id));
        }).catch(() => undefined).finally(() => {
          if (this.controller === ctrl) this.mockPrefsPending = false;
        });
      }
      if (s.mediaNotice && s.mediaNotice !== prev?.mediaNotice) this.noticeDismissed = false;
    });

    void ctrl.start(this.conversationId, {
      model: retryModel ?? (this.backend.kind === 'mock' ? this.caps?.calls?.default_model ?? this.defaultModel : undefined),
      mode: 'video',
      ...(this.backend.kind === 'remote' ? {} : { thinking: this.defaultThinking, tools_enabled: true, video_enabled: true }),
      speak_tool_cues: true,
      replace: true,
    });
  }

  private teardownSession(): void {
    this.unsub?.();
    this.unsub = null;
    const ctrl = this.controller;
    this.controller = null;
    this.startedForConv = null;
    if (ctrl) {
      void ctrl.end();
    }
  }

  private chooseCompanion(ctrl: CallSessionController, id: CompanionId) {
    this.mockPrefsPending = this.companionWarning = false;
    ctrl.setCompanion(id);
    const choice = ++this.choice;
    void saveOmniSettings({ companion_id: id }).catch(() => {
      if (this.controller === ctrl && this.choice === choice) this.companionWarning = true;
    });
  }

  private syncVideoElements(): void {
    const ctrl = this.controller;
    if (!ctrl || this.minimized) return;
    const main = this.querySelector<HTMLVideoElement>('.cs-video');
    const active = ctrl.mediaCapture.activeStream;
    if (main && main.srcObject !== active) {
      main.srcObject = active;
      if (active) void main.play().catch(() => undefined);
    }
    const pip = this.querySelector<HTMLVideoElement>('.cs-pip');
    const pipStream = ctrl.mediaCapture.pipStream;
    if (pip && pip.srcObject !== pipStream) {
      pip.srcObject = pipStream;
      if (pipStream) void pip.play().catch(() => undefined);
    }
  }

  private fire(name: string, detail: unknown = {}): void {
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
  }

  private async handleEnd(keep?: boolean): Promise<void> {
    const ctrl = this.controller;
    const dialog = this.querySelector<HTMLDialogElement>('.cs-task-end');
    if (dialog && keep === undefined) return dialog.showModal();
    dialog?.close();
    await ctrl?.end(keep);
    if (ctrl === this.controller) this.fire('call-closed');
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    if (this.minimized || this.moreOpen) return;
    if (e.key === 'Escape') this.drawerOpen = false;
    if (e.code !== 'Space' || e.repeat) return;
    const snap = this.snap;
    const el = e.target instanceof HTMLElement ? e.target : null;
    if (!snap || snap.phase === 'ended' || el?.isContentEditable || el?.closest('input, textarea, select, summary')) return;
    if (!el?.closest('.cs-ptt-btn') && (snap.inputMode !== 'ptt' || el?.closest('button'))) return;
    e.preventDefault();
    this.spaceHeld = true;
    this.controller?.beginPtt();
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    if (e.code !== 'Space' || !this.spaceHeld) return;
    e.preventDefault();
    this.spaceHeld = false;
    this.controller?.endPtt();
  };

  private async sendNudge(e: Event): Promise<void> {
    e.preventDefault();
    const draft = this.nudgeText;
    const controller = this.controller;
    if (!draft.trim() || !controller) return;
    if (await controller.sendText(draft.trim()) && controller === this.controller && draft === this.nudgeText) {
      this.nudgeText = '';
    }
  }

  private sortedModels(): { model: ModelInfo; isOmni: boolean }[] {
    const omniSet = new Set(this.caps?.calls?.omni_models ?? []);
    const all = this.caps?.models ?? [];
    const mapped = all.map((model) => ({
      model,
      isOmni:
        omniSet.has(model.id) ||
        Boolean(model.capabilities?.audio_in && (model.capabilities?.audio_out || model.capabilities?.tts)) ||
        Boolean(model.input_modalities?.includes('audio') && model.output_modalities?.includes('audio')),
    }));
    // Omni models first, preserving relative order
    return [...mapped.filter((x) => x.isOmni), ...mapped.filter((x) => !x.isOmni)];
  }

  // ---- render ---------------------------------------------------------------------------------

  render() {
    const snap = this.snap;
    if (!snap) return nothing;
    if (this.minimized) return this.renderMinimizedBar(snap);
    return this.renderFullStage(snap);
  }

  private renderEndOptions(s: CallSnapshot) {
    if (s.phase === 'ended' || !s.tasks.some(t => !t.finished)) return nothing;
    return html`<dialog class="cs-sheet cs-task-end" aria-label="End call">
      <p>Keep background tasks running after this call?</p>
      <div class="cs-perm-actions">
        <button class="btn btn-primary" @click=${() => this.handleEnd(true)}>Keep tasks</button>
        <button class="btn" @click=${() => this.handleEnd(false)}>Stop tasks</button>
        <button class="btn btn-ghost" @click=${() => this.querySelector<HTMLDialogElement>('.cs-task-end')?.close()}>Stay</button>
      </div>
    </dialog>`;
  }

  private renderAudioRecovery(s: CallSnapshot) {
    const blocked = audioBlocked(s);
    if ((!blocked && !s.micNotice) || s.phase === 'ended' || s.phase === 'error') return nothing;
    return html`<div class="cs-notice cs-notice-warn" role="alert">
      ${!this.minimized && s.micNotice ? html`<span>${s.micNotice}</span>` : nothing}
      <button type="button" class="btn btn-primary" @click=${() => this.controller?.enableAudio()}>
        ${blocked ? 'Tap to enable audio' : 'Retry microphone'}
      </button>
    </div>`;
  }

  private renderMinimizedBar(s: CallSnapshot): TemplateResult {
    const busy = s.turnBusy || s.assistantAudioActive;
    const recovery = this.renderAudioRecovery(s);
    return html`<div class="cs-mini" role="region" aria-label="Active live call">
      <span class="cs-status cs-st-${s.phase}">
        <span class="cs-status-dot" aria-hidden="true"></span>
        <span>${stateLabel(s)}</span>
      </span>
      ${recovery === nothing ? html`<span class="cs-mini-model">${s.model || 'Live call'}</span>` : recovery}
      ${s.locationStatus === 'granted' ? html`<span>Location shared</span>` : nothing}
      <span class="cs-mini-time num">${fmtElapsed(s.startedAtMs, this.nowMs)}</span>
      ${s.pendingPermission ? html`<span class="cs-mini-perm">Permission needed</span>` : nothing}
      <span class="grow"></span>
      <button type="button" class="btn btn-ghost btn-sm ${s.micMuted ? 'is-muted' : ''}" title=${s.micMuted ? 'Unmute microphone' : 'Mute microphone'} @click=${() => this.controller?.setMicMuted(!s.micMuted)}>
        ${s.micMuted ? I.micOff() : I.mic()}
      </button>
      ${busy ? html`<button type="button" class="btn btn-sm cs-btn-interrupt" title="Interrupt" @click=${() => this.controller?.interrupt()}>${I.interrupt()} <span>Interrupt</span></button>` : nothing}
      <button type="button" class="btn btn-sm" title="Expand live call" @click=${() => this.fire('call-minimize', { minimized: false })}>${I.expand()} <span>Expand</span></button>
      <button type="button" class="btn btn-sm cs-btn-end" title="End call" @click=${() => void this.handleEnd()}>${I.end()} <span>End</span></button>
      ${this.renderEndOptions(s)}
    </div>`;
  }

  private renderFullStage(s: CallSnapshot): TemplateResult {
    const ctrl = this.controller!;
    const models = this.sortedModels();
    const hasVideo = Boolean(ctrl.mediaCapture.activeStream);
    const hasPip = Boolean(ctrl.mediaCapture.pipStream);
    const facing = ctrl.mediaCapture.facingMode;
    const cameraLabel = facing === 'user' ? 'Front camera' : facing === 'environment' ? 'Back camera' : 'Camera';
    const cameraClass = `${facing === 'user' ? ' is-mirror' : ''}${this.fitPreview ? ' is-fit' : ''}`;
    const busy = s.turnBusy || s.assistantAudioActive;
    const ended = s.phase === 'ended';
    const failed = s.phase === 'error';
    const waiting = s.phase === 'waiting';
    const disabled = ended || failed || waiting || s.phase === 'connecting';
    const select = <T extends string>(label: string, value: T, options: string[][], change: (v: T) => void) => html`
      <label class="field cs-setting">${label}
        <select aria-label=${label} ?disabled=${disabled} @change=${(e: Event) => change((e.target as HTMLSelectElement).value as T)}>
          ${options.map(([id, title]) => html`<option value=${id} ?selected=${value === id}>${title}</option>`)}
        </select>
      </label>`;
    const canShareScreen = typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function';
    const a = s.availability;
    const preparing = a?.state === 'standby' ? 'The workstation is asleep.'
      : a?.state === 'waking' ? 'Starting the workstation…'
      : a?.state === 'busy' ? 'The model is busy. Checking again shortly…'
      : 'Loading the voice and vision model…';
    const activeBars = s.assistantAudioActive || s.phase === 'speaking' ? s.outputBars : s.inputBars;
    const barTone = s.assistantAudioActive || s.phase === 'speaking' ? 'out' : s.micSpeaking || s.pttActive ? 'in' : 'idle';
    const warning = this.companionWarning ? html`<div class="cs-notice cs-notice-warn cs-save-warning" role="status">
      Changed for this call. Couldn't save the default.
      <button class="btn btn-ghost btn-icon" aria-label="Dismiss save warning" @click=${() => this.companionWarning = false}>${I.x()}</button>
    </div>` : nothing;

    const perm = s.pendingPermission;
    const active = s.tasks.filter(t => !t.finished);
    const current = active.find(t => t.permission) ?? active[0];
    const minimize = () => {
      if (s.pttActive) ctrl.endPtt();
      this.moreOpen = this.drawerOpen = false;
      this.fire('call-minimize', { minimized: true });
    };
    const more = html`<button type="button" class="cs-ctl cs-more" aria-haspopup="dialog" aria-expanded=${this.moreOpen}
      aria-label="More call controls" @click=${() => (this.moreOpen = true)}><span aria-hidden="true">⋯</span><span>More</span></button>`;
    const turn = s.telemetry;
    const server = turn?.server;
    const telemetry = html`<div class="cs-telemetry num" aria-label="Live telemetry">
      <span class="cs-tel-item" title="Call duration">${fmtElapsed(s.startedAtMs, this.nowMs)}</span>
      ${s.ttfaMs != null ? html`<span class="cs-tel-item" title="Time to first audio">TTFA <strong>${s.ttfaMs} ms</strong></span>` : nothing}
      ${s.ttsRtf != null ? html`<span class="cs-tel-item" title="TTS real-time factor">RTF <strong>${s.ttsRtf.toFixed(2)}x</strong></span>` : nothing}
      ${!disabled && !s.ttsAvailable ? html`<span class="cs-tel-item cs-tel-warn" title="Text-only fallback (TTS unavailable)">text-only</span>` : nothing}
    </div>`;
    const picker = s.cameras.length ? html`<select class="cs-cam-select" aria-label="Camera device" @change=${(e: Event) => void ctrl.switchCamera((e.target as HTMLSelectElement).value)}>
      ${s.cameras.map((c) => html`<option value=${c.deviceId} ?selected=${c.deviceId === s.selectedCameraId}>${c.label}</option>`)}
    </select>` : nothing;
    const fit = html`<button class="cs-ctl" title="Fit or fill camera preview"
      @click=${() => (this.fitPreview = !this.fitPreview)}>${this.fitPreview ? 'Fill' : 'Fit'} preview</button>`;
    const share = canShareScreen ? html`<button type="button" class="cs-ctl ${s.screenOn ? 'is-on' : ''}" ?disabled=${disabled || !s.vision} aria-pressed=${s.screenOn} title=${s.screenOn ? 'Stop screen share' : 'Share screen'} @click=${() => void ctrl.toggleScreen()}>
      ${I.screen()}
      <span>Screen</span>
    </button>` : nothing;
    const secondary = html`
      <div class="cs-seg" role="radiogroup" aria-label="Voice input mode">
        <button type="button" role="radio" aria-checked=${s.inputMode === 'vad'} class="cs-seg-btn ${s.inputMode === 'vad' ? 'is-on' : ''}" ?disabled=${disabled} title="Automatic voice activity detection" @click=${() => ctrl.setInputMode('vad')}>VAD</button>
        <button type="button" role="radio" aria-checked=${s.inputMode === 'ptt'} class="cs-seg-btn ${s.inputMode === 'ptt' ? 'is-on' : ''}" ?disabled=${disabled} title="Hold Space or Talk button to speak" @click=${() => ctrl.setInputMode('ptt')}>PTT</button>
      </div>
      <button type="button" class="cs-pill-ctl ${s.thinking ? 'is-on' : ''}" ?disabled=${disabled} aria-pressed=${s.thinking} title="Toggle live thinking stream" @click=${() => ctrl.updateSettings({ thinking: !s.thinking })}>
        ${I.think()}
        <span>Thinking</span>
      </button>
      <button type="button" class="cs-pill-ctl ${s.toolsEnabled ? 'is-on' : ''}" ?disabled=${disabled} aria-pressed=${s.toolsEnabled} title="Toggle mid-call tools" @click=${() => ctrl.updateSettings({ tools: !s.toolsEnabled })}>
        ${I.tools()}
        <span>Tools</span>
      </button>
      ${s.callMode !== 'full_duplex' && s.inputMode === 'vad'
        ? html`<button
            type="button"
            class="cs-pill-ctl ${s.autoBargeIn ? 'is-on' : ''}"
            ?disabled=${disabled}
            aria-pressed=${s.autoBargeIn}
            title="Speaker-safe / Headphones (Barge-in)"
            @click=${() => ctrl.setAutoBargeIn(!s.autoBargeIn)}
          >
            ${I.ptt()}
            <span>${s.autoBargeIn ? 'Headphones (Barge-in)' : 'Speaker-safe'}</span>
          </button>`
        : nothing}
    `;

    return html`<section class="cs-shell" role="region" aria-label="Live video and voice call">
      <header class="cs-topbar">
        <div class="cs-topbar-left">
          <span class="cs-status cs-st-${s.phase}">
            <span class="cs-status-dot" aria-hidden="true"></span>
            <span class="cs-status-word">${stateLabel(s)}</span>
          </span>
          ${s.callMode === 'full_duplex' ? html`<span class="cs-badge cs-mode-badge">Full-duplex</span>` : nothing}
          ${models.length
            ? html`<label class="cs-model-wrap" title="Call model">
                <span class="sr-only">Model</span>
                <select class="cs-model-select" ?disabled=${disabled} @change=${(e: Event) => ctrl.updateSettings({ model: (e.target as HTMLSelectElement).value })}>
                  ${!models.some((m) => m.model.id === s.model) && s.model ? html`<option value=${s.model} selected>${s.model}</option>` : nothing}
                  ${models.map((m) => html`<option value=${m.model.id} ?selected=${m.model.id === s.model}>${m.model.name}${m.isOmni ? ' [omni]' : ''}</option>`)}
                </select>
              </label>`
            : html`<span class="cs-badge">${s.model || 'model'}</span>`}
          ${s.locationStatus === 'granted' ? html`<span class="cs-badge">Location shared</span>` : nothing}
          <span class="cs-badge cs-node-badge" title="Voice">${s.voice}</span>
        </div>
        <div class="cs-topbar-right">
          ${telemetry}
          <button type="button" class="btn btn-ghost btn-icon cs-top-btn ${s.speakerMuted ? 'is-muted' : ''}" title=${s.speakerMuted ? 'Unmute audio output' : 'Mute audio output'} aria-label=${s.speakerMuted ? 'Unmute audio output' : 'Mute audio output'} aria-pressed=${s.speakerMuted} @click=${() => ctrl.setSpeakerMuted(!s.speakerMuted)}>
            ${s.speakerMuted ? I.speakerOff() : I.speaker()}
          </button>
          <button type="button" class="btn btn-ghost btn-icon cs-top-btn cs-wide ${this.drawerOpen ? 'is-on' : ''}" title="Transcript drawer" aria-label="Transcript drawer" aria-pressed=${this.drawerOpen} @click=${() => (this.drawerOpen = !this.drawerOpen)}>
            ${I.drawer()}
            ${s.transcript.length ? html`<span class="cs-top-count num">${s.transcript.length}</span>` : nothing}
          </button>
          <button type="button" class="btn btn-ghost btn-icon cs-top-btn cs-wide" title="Minimize call" aria-label="Minimize call" @click=${minimize}>
            ${I.min()}
          </button>
          <button type="button" class="btn btn-ghost btn-icon cs-top-btn cs-wide" title="Close and end call" aria-label="Close and end call" @click=${() => void this.handleEnd()}>
            ${I.x()}
          </button>
          ${more}
        </div>
      </header>

      <div class="cs-body ${this.drawerOpen ? 'has-drawer' : ''}">
        <div class="cs-stage-col">
          <div class="cs-stage ${hasVideo ? 'is-video' : 'is-audio'}">
            ${hasVideo ? html`<video class="cs-video ${s.screenOn ? 'is-screen' : `is-camera${cameraClass}`}" muted playsinline autoplay></video>` : nothing}
            <div class="cs-stage-overlays">
              ${perm
                ? html`<div class="cs-perm-card" role="alertdialog" aria-label="Tool permission required">
                    <div class="cs-perm-head">
                      <span class="cs-perm-title">${toolLabel(perm.name)}</span>
                      <span class="cs-risk-tag">${perm.risk}</span>
                    </div>
                    <p class="cs-perm-summary">${perm.summary}</p>
                    <div class="cs-perm-actions">
                      <button type="button" class="btn btn-primary btn-sm" @click=${() => this.controller?.replyPermission(perm.id, 'allow')}>Allow</button>
                      <button type="button" class="btn btn-ghost btn-sm" @click=${() => this.controller?.replyPermission(perm.id, 'deny')}>Deny</button>
                    </div>
                  </div>`
                : nothing}
              ${s.error
                ? html`<div class="cs-notice cs-notice-err" role="alert">
                    ${I.warn()}
                    <span>${s.error}</span>
                  </div>`
                : nothing}
              ${current ? html`<button class="btn btn-sm cs-task-pill" @click=${() => this.drawerOpen = true}>
                ${current.permission ? 'Approval needed' : active.length === 1 ? current.status : active.length + ' tasks'}
                · ${current.title} · ${current.elapsed_s}s
              </button>` : nothing}
              ${this.renderAudioRecovery(s)}
              ${!this.moreOpen ? warning : nothing}
              ${waiting ? html`<div class="cs-acoustic cs-preparing" role="status">
                  <strong>Preparing your video call</strong>
                  <span>${preparing}</span>
                  ${a?.state === 'standby'
                    ? a.can_wake && this.backend?.wakeCallNode
                      ? html`<button class="btn" @click=${() => void ctrl.wake()}>Wake workstation</button>`
                      : html`<span>Start the workstation, then retry.</span>`
                    : html`<span class="muted">A cold start can take a few minutes.</span>`}
                </div>` : nothing}
              ${s.mediaNotice && !this.noticeDismissed
                ? html`<div class="cs-notice cs-notice-warn" role="status">
                    ${I.warn()}
                    <span>${s.mediaNotice}</span>
                    ${s.canRetryCamera && !s.cameraOn && s.vision && !disabled
                      ? html`<button type="button" class="btn btn-primary btn-sm" @click=${() => void ctrl.retryCamera()}>Retry camera</button>`
                      : nothing}
                    <button type="button" class="btn btn-ghost btn-icon" aria-label="Dismiss notice" @click=${() => (this.noticeDismissed = true)}>${I.x()}</button>
                  </div>`
                : nothing}

              ${s.cameraOn && !disabled
                ? html`<div class="cs-cam-tools">
                    <label class="cs-cam-picker">
                      <span>${cameraLabel}${picker !== nothing ? ' ▾' : ''}</span>
                      ${picker}
                    </label>
                    <button type="button" class="btn btn-ghost cs-cam-flip" aria-label="Flip camera" @click=${() => void ctrl.switchCamera()}>${I.flip()} Flip</button>
                    <div class="cs-wide">${fit}</div>
                  </div>`
                : s.screenOn ? html`<div class="cs-cam-tools">Screen share</div>` : nothing}
              ${this.renderOverlayStrip(s)}
              ${!waiting ? html`<div class="cs-companion-space">
                ${hasPip ? html`<video class="cs-pip${cameraClass}" muted playsinline autoplay aria-label="Camera preview"></video>` : nothing}
                <tandem-call-companion .controller=${ctrl} .snap=${s} .docked=${hasVideo}
                  .minimized=${this.minimized} ?hidden=${this.mockPrefsPending}
                  .fallback=${html`<div class="cs-acoustic">
                    <div class="cs-eq cs-eq-${barTone}" aria-hidden="true">
                      ${activeBars.map((v) => html`<span class="cs-eq-bar" style="height:${Math.max(8, Math.round(v * 100))}%"></span>`)}
                    </div>
                    ${!hasVideo ? html`<div class="cs-acoustic-meta">
                      <span class="cs-acoustic-state">${ended ? 'Call ended' : s.detail || stateLabel(s)}</span>
                      <span class="cs-acoustic-sub muted">${disabled ? '' : !s.canListen ? 'Text input ready below' : s.inputMode === 'ptt' ? 'Hold Space or Talk to speak' : 'Hands-free voice detection active'}</span>
                    </div>` : nothing}
                  </div>`}>
                </tandem-call-companion>
              </div>` : nothing}
            </div>

            <div class="cs-captions-bar">
              <div class="cs-meter cs-meter-${barTone}" aria-hidden="true" title="Audio level">
                ${activeBars.map((v) => html`<span class="cs-meter-bar" style="height:${Math.max(14, Math.round(v * 100))}%"></span>`)}
              </div>
              <div class="cs-captions-text" aria-live="polite">
                ${s.liveCaptions
                  ? html`<p class="cs-caption-line">${s.liveCaptions}</p>`
                  : html`<p class="cs-caption-hint muted">${captionHint(s)}</p>`}
              </div>
            </div>
          </div>

          <form class="cs-nudge" @submit=${(e: Event) => this.sendNudge(e)}>
            <label class="sr-only" for="cs-nudge-input">Type a message during the call</label>
            <input id="cs-nudge-input" type="text" placeholder=${ended ? 'Call ended' : 'Type a message or follow-up nudge...'} .value=${this.nudgeText} ?disabled=${disabled} @input=${(e: Event) => (this.nudgeText = (e.target as HTMLInputElement).value)} />
            <button type="submit" class="btn btn-sm cs-nudge-send" ?disabled=${disabled || !this.nudgeText.trim()} title="Send text turn" aria-label="Send text turn">${I.send()}<span>Send</span></button>
          </form>

          <footer class="cs-dock" aria-label="Call controls">
            <button type="button" class="cs-ctl ${s.micMuted ? 'is-off' : s.micSpeaking ? 'is-live' : ''}" ?disabled=${disabled || !s.audioIn} aria-pressed=${!s.micMuted} title=${s.micMuted ? 'Unmute mic' : 'Mute mic'} @click=${() => ctrl.setMicMuted(!s.micMuted)}>
              ${s.micMuted ? I.micOff() : I.mic()}
              <span>${s.micMuted ? 'Muted' : 'Mic'}</span>
            </button>
            <button type="button" class="cs-ctl ${s.cameraOn ? 'is-on' : ''}" ?disabled=${disabled || !s.vision} aria-pressed=${s.cameraOn} title=${s.cameraOn ? 'Turn camera off' : 'Turn camera on'} @click=${() => void ctrl.toggleCamera()}>
              ${s.cameraOn ? I.cam() : I.camOff()}
              <span>Camera</span>
            </button>
            <div class="cs-dock-group cs-wide">${share}${secondary}</div>
            <div class="cs-primary">
              ${ended || failed || (waiting && a?.state === 'standby')
                ? html`<button type="button" class="cs-ctl is-on" title="Reconnect live call" @click=${() => {
                    this.teardownSession();
                    this.ensureSession(s.model || undefined);
                  }}>
                    ${I.cam()}
                    <span>${ended ? 'Reconnect' : 'Retry'}</span>
                  </button>`
                : busy && !disabled
                  ? html`<button type="button" class="cs-ctl cs-btn-interrupt" title="Interrupt assistant (instant barge-in)" @click=${() => ctrl.interrupt()}>
                      ${I.interrupt()}
                      <span>Interrupt</span>
                    </button>`
                  : html`<button type="button" class="cs-ctl cs-ptt-btn ${s.pttActive ? 'is-live' : ''} ${s.inputMode === 'vad' ? 'cs-quick-talk' : ''}"
                      ?disabled=${disabled || !s.audioIn || !s.micReady} title="Hold to talk"
                      @pointerdown=${(e: PointerEvent) => {
                        if (!e.isPrimary || e.button !== 0) return;
                        e.preventDefault();
                        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                        ctrl.beginPtt();
                      }}
                      @lostpointercapture=${() => ctrl.endPtt()}
                      @pointerup=${() => ctrl.endPtt()}
                      @pointercancel=${() => ctrl.endPtt()}>
                      ${I.ptt()}<span>${s.pttActive ? 'Release' : 'Talk'}</span>
                    </button>`}
            </div>
            ${more}
            <button type="button" class="cs-ctl cs-btn-end" title=${ended ? 'Close call view' : 'End live call'} @click=${() => void this.handleEnd()}>
              ${I.end()}
              <span>${ended ? 'Close' : waiting ? 'Cancel' : 'End call'}</span>
            </button>
          </footer>
        </div>

        ${this.drawerOpen ? this.renderTranscriptDrawer(s) : nothing}
      </div>
      ${this.moreOpen ? html`<dialog class="cs-sheet" aria-label="Call controls" @close=${() => (this.moreOpen = false)}
        @click=${(e: Event) => { if (e.target === e.currentTarget) this.moreOpen = false; }}>
        <div class="cs-sheet-grid">
          <button class="cs-ctl" @click=${minimize}>${I.min()} Minimize call</button>
          <button class="cs-ctl" @click=${() => (this.moreOpen = false)}>${I.x()} Close menu</button>
          <label class="field field-block">Voice
            <select aria-label="Voice" ?disabled=${disabled} @change=${(e: Event) => ctrl.updateSettings({ voice: (e.target as HTMLSelectElement).value })}>
              ${(s.voices.length ? s.voices : [s.voice]).map(entry => {
                const v = typeof entry === 'string' ? { id: entry } : entry;
                return html`<option value=${v.id} ?selected=${v.id === s.voice}>${v.name || v.id}</option>`;
              })}
            </select>
            <small>Applies to next reply</small>
          </label>
          ${select('Companion', s.companionId, COMPANION_OPTIONS.map(({ id, label }) => [id, label]),
            id => this.chooseCompanion(ctrl, id))}
          ${warning}
          <div class="field field-block cs-location">
            <span>Location: ${{ off: 'Off', ask: 'Ask', call: 'On' }[s.locationMode]}${s.locationStatus ? ' · ' + s.locationStatus : ''}</span>
            <div class="cs-seg" role="group" aria-label="Location">
              ${(['off', 'ask', 'call'] as const).map(mode => html`
                <button type="button" class="cs-seg-btn ${s.locationMode === mode ? 'is-on' : ''}"
                  aria-pressed=${s.locationMode === mode} ?disabled=${disabled} @click=${() => ctrl.setLocation(mode)}>
                  ${{ off: 'Off', ask: 'Ask each time', call: 'Allow this call' }[mode]}
                </button>`)}
            </div>
            <small>Model + rounded area for OpenStreetMap.</small>
          </div>
          ${select('Turn-end pace', s.turnPace, turnPaces, v => ctrl.setTurnPace(v))}
          ${s.callMode === 'full_duplex'
            ? select('Duplex sensitivity', s.duplexSensitivity, duplexSensitivities, v => ctrl.setDuplexSensitivity(v)) : nothing}
          ${select('Conversation Mode', s.callMode, callModes, call_mode => ctrl.updateSettings({ call_mode }))}
          ${select('Software Echo Cancellation', s.aecMode, aecModes, aec_mode => ctrl.updateSettings({ aec_mode }))}
          ${secondary}
          ${share}
          ${s.cameraOn ? html`${fit}<label>Camera device ${picker === nothing ? cameraLabel : picker}</label>` : nothing}
          <button class="cs-ctl cs-transcript" @click=${() => {
            this.moreOpen = false;
            this.drawerOpen = !this.drawerOpen;
          }}>${I.drawer()} ${this.drawerOpen ? 'Close transcript' : 'Transcript'}</button>
          <details><summary>Diagnostics</summary>
            <div class="num">AEC ${s.aec?.active ? `${s.aec.erleDb.toFixed(1)} dB ERLE · ${s.aec.delayMs.toFixed(1)} ms` : s.aecMode === 'off' ? 'off' : 'idle'}
              ${s.callMode === 'full_duplex' ? ` · p_speak ${s.pSpeak?.toFixed(2) ?? '—'}` : nothing}</div>
            <div>${waiting ? 'Preparing model' : s.micNotice ? 'Microphone blocked' : audioBlocked(s) ? 'Audio suspended' : !s.ttsAvailable ? 'Speech unavailable' : s.micReady ? 'Ready' : 'Waiting for microphone'}
              · ${s.voice} · ${s.speechStreaming === true ? 'PCM 24 kHz' : s.speechStreaming === false ? 'WAV' : 'Auto'}</div>${telemetry}
            <div>${s.node} · Audio ${s.audioState} · ${s.framesSent} frames</div>
            ${turn ? html`<div class="num">Audible TTFA ${turn.audibleTtfaMs ?? '—'} ms · Underruns ${turn.outputUnderruns}</div>` : nothing}
            ${server ? html`<div class="num">
              First text ${server.first_content_token_ms ?? '—'} ms · First clause ${server.first_clause_ready_ms ?? '—'} ms
              · Synthesis ${server.first_tts_synth_ms ?? '—'} ms · PCM sent ${server.first_pcm_sent_ms ?? '—'} ms
              · Total ${server.turn_total_ms ?? '—'} ms<br>
              Tokens · Prompt ${server.prompt_tokens ?? '—'} · Cached ${server.cached_tokens ?? '—'}
              · Reasoning ${server.reasoning_tokens ?? '—'} · Output ${server.completion_tokens ?? '—'}<br>
              Tools ${server.tool_schema_count} · Images ${server.current_images} current, ${server.prior_images} prior
              ${server.cancel_origin ? html`<br>Cancelled · ${server.cancel_origin.replaceAll('_', ' ')}` : nothing}
            </div>` : nothing}
          </details>
        </div>
      </dialog>` : nothing}
      ${this.renderEndOptions(s)}
    </section>`;
  }

  private renderOverlayStrip(s: CallSnapshot): TemplateResult | typeof nothing {
    const showThinking = Boolean((s.turnBusy && s.liveThinking) || s.phase === 'thinking');
    const hasTools = s.turnBusy && s.liveTools.length > 0;
    if (!showThinking && !hasTools) return nothing;
    return html`<div class="cs-overlay-stack">
      ${showThinking
        ? html`<div class="cs-think-chip ${s.phase === 'thinking' ? 'is-live' : ''} ${this.thinkingExpanded ? 'is-open' : ''}">
            <button type="button" class="cs-think-head" aria-expanded=${this.thinkingExpanded} @click=${() => (this.thinkingExpanded = !this.thinkingExpanded)}>
              <span class="cs-think-dot" aria-hidden="true"></span>
              <span class="cs-think-label">Thinking</span>
              <span class="cs-think-preview">${this.thinkingExpanded ? '' : (s.liveThinking.trim().split('\n').pop() ?? '').slice(0, 90)}</span>
            </button>
            ${this.thinkingExpanded && s.liveThinking ? html`<div class="cs-think-body">${s.liveThinking}</div>` : nothing}
          </div>`
        : nothing}

      ${hasTools ? html`<div class="cs-tool-list">${s.liveTools.map((t) => this.renderToolChip(t))}</div>` : nothing}
    </div>`;
  }

  private renderToolChip(t: CallLiveTool): TemplateResult {
    return html`<div class="cs-tool-chip cs-tool-${t.status}">
      <span class="cs-tool-ico" aria-hidden="true">
        ${t.status === 'running' ? html`<span class="cs-spin"></span>` : t.status === 'done' ? I.check() : t.status === 'asking' ? I.warn() : I.x()}
      </span>
      <div class="cs-tool-body">
        <div class="cs-tool-head">
          <code class="cs-tool-name">${toolLabel(t.name)}</code>
          ${t.label && t.label !== t.name ? html`<span class="cs-tool-label">${t.label}</span>` : nothing}
        </div>
        ${t.summary ? html`<div class="cs-tool-summary">${t.summary}</div>` : nothing}
      </div>
    </div>`;
  }

  private renderTask(t: CallTask) {
    const perm = t.permission;
    return html`<article class="cs-turn cs-task">
      <strong>${t.title}</strong>
      <div class="cs-turn-meta">${t.status} · ${t.elapsed_s}s · Step ${t.step}
        ${!t.finished ? html`<button class="btn btn-sm" @click=${() => this.controller?.cancelTask(t.task_id)}>Cancel</button>` : nothing}
      </div>
      ${perm ? html`<div role="alert">${perm.summary}</div>
        <div class="cs-perm-actions">
          <button class="btn btn-primary btn-sm" @click=${() => this.controller?.replyPermission(perm.id, 'allow')}>Allow once</button>
          <button class="btn btn-sm" @click=${() => this.controller?.replyPermission(perm.id, 'deny')}>Deny</button>
        </div>` : t.summary}
      ${t.artifact || t.diff ? html`<details class="cs-turn-det">
        <summary>Expand report and diff</summary>
        <div class="cs-turn-pre">${t.artifact}
${t.diff}</div>
      </details>` : nothing}
    </article>`;
  }

  private renderTranscriptDrawer(s: CallSnapshot): TemplateResult {
    return html`<aside class="cs-drawer" aria-label="Live call transcript">
      <header class="cs-drawer-head">
        <h2>Transcript</h2>
        <span class="cs-drawer-count num">${s.transcript.length}</span>
        <button type="button" class="btn btn-ghost btn-icon" aria-label="Close transcript" @click=${() => (this.drawerOpen = false)}>${I.x()}</button>
      </header>
      <div class="cs-drawer-body">
        ${repeat([...s.tasks].reverse().sort((a, b) => Number(a.finished) - Number(b.finished)
          || Number(!!b.permission) - Number(!!a.permission)), t => t.task_id, t => this.renderTask(t))}
        ${s.turnBusy && s.liveThinking ? html`<div class="cs-turn">Thinking<div class="cs-turn-pre">${s.liveThinking}</div></div>` : nothing}
        ${s.turnBusy ? s.liveTools.map(t => this.renderToolChip(t)) : nothing}
        ${!s.tasks.length && s.transcript.length === 0
          ? html`<p class="cs-drawer-empty muted small">Turns from this call appear here and sync automatically to the chat thread.</p>`
          : s.transcript.map((t) => this.renderTranscriptTurn(t))}
      </div>
    </aside>`;
  }

  private renderTranscriptTurn(t: CallTranscriptTurn): TemplateResult {
    return html`<article class="cs-turn cs-turn-${t.role}">
      <header class="cs-turn-meta">
        <span class="cs-turn-role">${t.role === 'user' ? 'You' : 'Assistant'}</span>
        ${t.framesAttached ? html`<span class="cs-turn-tag num">${t.framesAttached} frame${t.framesAttached === 1 ? '' : 's'}</span>` : nothing}
        ${t.interrupted ? html`<span class="cs-turn-tag cs-turn-int">Interrupted</span>` : nothing}
        ${t.ttfaMs != null ? html`<span class="cs-turn-tag num">${t.ttfaMs} ms</span>` : nothing}
      </header>
      ${t.reasoning
        ? html`<details class="cs-turn-det">
            <summary>Thinking</summary>
            <div class="cs-turn-pre">${t.reasoning}</div>
          </details>`
        : nothing}
      ${t.toolCalls?.length
        ? html`<details class="cs-turn-det">
            <summary>${t.toolCalls.length} tool call${t.toolCalls.length === 1 ? '' : 's'}</summary>
            <ul class="cs-turn-tools">
              ${t.toolCalls.map((tc) => html`<li><code>${toolLabel(tc.name)}</code> <span class="muted">(${tc.status})</span>${tc.summary ? html` — ${tc.summary}` : nothing}</li>`)}
            </ul>
          </details>`
        : nothing}
      ${t.text ? html`<p class="cs-turn-text">${t.text}</p>` : nothing}
    </article>`;
  }
}
