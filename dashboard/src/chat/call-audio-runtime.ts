// The only Web Audio code needed before the call stage loads. No capture or DSP imports.
export type CallAudioState = 'inactive' | 'activating' | 'running' | 'interrupted' | 'blocked' | 'failed' | 'disposed';

type AudioSession = { type: string };
const RESUME_TIMEOUT_MS = 1500;
// The browser session belongs to the page. A replacement call can activate
// before Lit disconnects the previous stage.
const sessions = new WeakMap<AudioSession, { previous: string; users: number }>();

export class CallAudioRuntime {
  context: AudioContext | null = null;
  state: CallAudioState = 'inactive';
  onChange?: (state: CallAudioState) => void;
  private restoreSession?: () => void;
  private timer?: ReturnType<typeof setTimeout>;

  private setState(state: CallAudioState): void {
    if (this.state === state) return;
    this.state = state;
    this.onChange?.(state);
  }

  private configureSession(): void {
    try {
      const session = (navigator as Navigator & { audioSession?: AudioSession }).audioSession;
      if (!session || this.restoreSession) return;
      const owner = sessions.get(session) ?? { previous: session.type, users: 0 };
      if (!owner.users) session.type = 'play-and-record';
      owner.users++;
      sessions.set(session, owner);
      this.restoreSession = () => {
        if (--owner.users) return;
        sessions.delete(session);
        session.type = owner.previous;
      };
    } catch { /* Optional, and some browsers expose a read-only session. */ }
  }

  private settle(): void {
    if (this.state === 'disposed') return;
    clearTimeout(this.timer);
    this.timer = undefined;
    // WebKit also reports "interrupted", outside TypeScript's AudioContextState.
    const state: string | undefined = this.context?.state;
    this.setState(state === 'running' || state === 'interrupted' ? state : state === 'suspended' ? 'blocked' : 'failed');
  }

  /** Start a silent frame on the click stack, even if resume is still pending. */
  activateFromGesture(): void {
    this.activate(true);
    const ctx = this.context;
    if (!ctx || ctx.state === 'closed' || !ctx.createBufferSource) return;
    let source: AudioBufferSourceNode | undefined;
    try {
      source = ctx.createBufferSource();
      source.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
      source.connect(ctx.destination);
      source.onended = () => source?.disconnect();
      source.start(0);
    } catch {
      source?.disconnect();
      this.fail();
    }
  }

  /** A gesture or foreground return can supersede a stalled background resume. */
  activate(retry = false): void {
    if (this.state === 'disposed') return;
    try {
      if (!this.context) {
        this.configureSession();
        const Ctor = window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!Ctor) throw new Error('Web Audio unavailable');
        this.context = new Ctor(); // Keep the native device rate for both graphs.
        this.context.onstatechange = () => this.settle();
      }
      const ctx = this.context;
      if (ctx.state === 'running' || ctx.state === 'closed') {
        this.settle();
      } else if (retry || this.timer === undefined) {
        clearTimeout(this.timer);
        this.setState('activating');
        const finish = () => {
          if (this.timer === timer) this.settle();
        };
        const timer = this.timer = setTimeout(finish, RESUME_TIMEOUT_MS);
        void ctx.resume().then(finish, finish);
      }
    } catch {
      this.fail();
    }
  }

  fail(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.state !== 'disposed') this.setState('failed');
  }

  dispose(): void {
    if (this.state === 'disposed') return;
    clearTimeout(this.timer);
    this.timer = undefined;
    const ctx = this.context;
    this.context = null;
    if (ctx) {
      ctx.onstatechange = null;
      void ctx.close().catch(() => undefined);
    }
    try { this.restoreSession?.(); } catch { /* best effort */ }
    this.restoreSession = undefined;
    this.setState('disposed');
    this.onChange = undefined;
  }
}
