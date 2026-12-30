import { html, nothing } from 'lit';
import { callModes, aecModes } from '../chat/call-duplex';
import { acquireMedia } from '../chat/call-media';
import { customElement, state } from 'lit/decorators.js';
import { LightElement } from '../ui/base';
import { call } from '../chat/remote';
import { locate, type LocationMode } from '../chat/call-location';
import type { CallAvailability, Voice } from '../chat/call-wire';

interface Settings {
  call_mode: string;
  aec_mode: string;
  default_model: string;
  default_voice: string;
  background_model: string | null;
  delegation_enabled: boolean;
  progress_mode: 'quiet' | 'important' | 'conversational';
  preferred_mic_id: string | null;
  preferred_speaker_id: string | null;
  location_mode: LocationMode;
  interruption_mode: string;
  input_mode: string;
  thinking_default: boolean;
  tools_default: boolean;
  camera_default: boolean;
  share_chat_location: boolean;
  approximate: boolean;
}
interface Catalog {
  models: string[];
  omni_models: string[];
  model: string;
  speech_model: string;
  speech_backend: string;
  speech_streaming?: boolean;
  availability: CallAvailability;
  voice?: string;
  voices: (Voice | string)[];
}
const settings = '/omni/settings';
const voices = '/omni/voices';
const post = (body: object) => ({ method: 'POST', body: JSON.stringify(body) });
const value = (e: Event) => (e.target as HTMLSelectElement).value;
const options = (ids: string[]) => ids.map(id => [id, id]);

@customElement('qse-omni')
export class Omni extends LightElement {
  @state() private prefs?: Settings;
  @state() private catalog?: Catalog;
  @state() private devices: MediaDeviceInfo[] = [];
  @state() private busy = false;
  @state() private notice = '';
  @state() private playing = '';
  @state() private testing = false;
  private sample?: HTMLAudioElement;
  private meter?: AudioContext;
  private mic?: MediaStream;
  private frame = 0;
  private generation = 0;

  connectedCallback() {
    super.connectedCallback();
    void this.load();
    void this.listDevices();
    navigator.mediaDevices?.addEventListener?.('devicechange', this.listDevices);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.stopAudio();
    this.stopMic();
    navigator.mediaDevices?.removeEventListener?.('devicechange', this.listDevices);
  }

  private listDevices = async () => {
    this.devices = await navigator.mediaDevices?.enumerateDevices?.().catch(() => []) ?? [];
  };

  private async run(action: () => Promise<void>) {
    if (this.busy) return;
    this.busy = true;
    this.notice = '';
    try {
      await action();
    } catch (e) {
      this.notice = (e as Error).message;
    } finally {
      this.busy = false;
    }
  }

  load() {
    return this.run(async () => {
      this.prefs = await call<Settings>(settings);
      this.catalog = await call<Catalog>(voices);
    });
  }

  save(patch: Partial<Settings>) {
    return this.run(async () => {
      if ('preferred_mic_id' in patch) this.stopMic();
      if ('default_model' in patch || 'preferred_speaker_id' in patch) this.stopAudio();
      this.prefs = await call<Settings>(settings, { ...post(patch), method: 'PATCH' });
      if ('default_model' in patch || 'default_voice' in patch) {
        this.catalog = undefined;
        this.catalog = await call<Catalog>(voices);
      }
      this.notice = 'Saved';
    });
  }

  private get route() {
    return '?model=' + encodeURIComponent(this.catalog!.model);
  }

  private stopAudio() {
    if (this.sample) {
      this.sample.pause();
      URL.revokeObjectURL(this.sample.src);
      this.sample = undefined;
    }
    this.playing = '';
  }

  preview(v: Voice) {
    const stop = this.playing === v.id;
    this.stopAudio();
    if (stop) return;
    return this.run(async () => {
      this.playing = v.id;
      try {
        const blob = await call<Blob>(voices + '/preview' + this.route, post({ voice: v.id, language: v.language }), true);
        if (!this.playing) return;
        const audio = this.sample = new Audio(URL.createObjectURL(blob));
        audio.onended = audio.onerror = () => { if (this.sample === audio) this.stopAudio(); };
        if (this.prefs?.preferred_speaker_id) await audio.setSinkId?.(this.prefs.preferred_speaker_id).catch(() => {});
        if (audio === this.sample) await audio.play();
      } catch (e) {
        this.stopAudio();
        throw e;
      }
    });
  }

  create(name: string, language: string, file: File) {
    return this.run(async () => {
      if (!file?.size || file.size > 750_000 || !/\.wav$/i.test(file.name)) throw Error('Choose a WAV under 750 KB.');
      const bytes = new Uint8Array(await file.arrayBuffer());
      let raw = '';
      for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
      const id = name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_');
      await call(voices + this.route, post({ name: name.trim(), language, id: /[a-z0-9]/.test(id) ? id : 'v' + Date.now(), reference_audio: btoa(raw) }));
      this.querySelector('form')?.reset();
      this.catalog = await call<Catalog>(voices);
    });
  }

  deleteVoice(v: Voice) {
    if (v.builtin !== false || !confirm('Delete ' + (v.name || v.id) + '?')) return;
    return this.run(async () => {
      this.stopAudio();
      await call(voices + '/' + encodeURIComponent(v.id) + this.route, { method: 'DELETE' });
      this.catalog = await call<Catalog>(voices);
    });
  }

  private stopMic() {
    this.generation++;
    if (this.frame) cancelAnimationFrame(this.frame);
    this.mic?.getTracks().forEach(t => t.stop());
    void this.meter?.close();
    this.meter = this.mic = undefined;
    this.testing = false;
  }

  private async testMic() {
    if (this.testing) return this.stopMic();
    this.testing = true;
    const generation = ++this.generation;
    try {
      const ctx = this.meter = new AudioContext();
      const id = this.prefs?.preferred_mic_id;
      const mic = await acquireMedia('audio', id ? [{ deviceId: { ideal: id } }] : [], () => generation === this.generation);
      if (generation !== this.generation) return mic.getTracks().forEach(t => t.stop());
      this.mic = mic;
      void this.listDevices();
      const analyser = ctx.createAnalyser();
      ctx.createMediaStreamSource(mic).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      const tick = () => {
        analyser.getFloatTimeDomainData(samples);
        const meter = this.querySelector('meter');
        if (meter) meter.value = Math.sqrt(samples.reduce((s, x) => s + x * x, 0) / samples.length);
        this.frame = requestAnimationFrame(tick);
      };
      tick();
    } catch {
      if (generation !== this.generation) return;
      this.stopMic();
      this.notice = 'Microphone unavailable';
    }
  }

  render() {
    const s = this.prefs, c = this.catalog;
    const select = (key: keyof Settings, label: string, items: string[][]) => html`
      <label class="field field-block">${label}
        <select style="max-width:100%" name=${key} ?disabled=${this.busy} @change=${(e: Event) => this.save({ [key]: value(e) || (key === 'default_model' ? '' : null) })}>
          ${items.map(([id, title]) => html`<option value=${id} ?selected=${id === (s?.[key] ?? '')}>${title}</option>`)}
        </select>
      </label>`;
    const toggle = (key: keyof Settings, label: string) => html`
      <label class="switch"><input type="checkbox" name=${key} ?disabled=${this.busy} .checked=${!!s?.[key]} @change=${() => this.save({ [key]: !s?.[key] })}>${label}</label>`;
    const devices = (kind: MediaDeviceKind) => [['', 'System default'], ...this.devices.filter(d => d.kind === kind && d.deviceId)
      .map((d, i) => [d.deviceId, d.label || 'Device ' + (i + 1)])];
    const a = c?.availability;
    return html`<div class="view" style="overflow-wrap:anywhere">
      <div class="toolbar"><h2>Omni &amp; Voice</h2><span class="grow small muted" role="status">${this.busy ? 'Working…' : this.notice}</span>
        <button class="btn btn-sm" ?disabled=${this.busy} @click=${this.load}>Refresh</button></div>
      ${s ? html`<section class="panel">
        <h3 class="panel-title">Models &amp; pipeline
          ${a ? html`<span class="pill ${a.ready ? 'pill-ok' : 'pill-muted'}">${a.ready ? 'Ready' : a.reason === 'speech_unavailable' ? 'Speech unavailable' : a.state}</span>` : nothing}
          ${c?.speech_streaming ? html`<span class="pill">PCM 24 kHz</span>` : nothing}
        </h3>
        <div class="grid-2">
          ${select('default_model', 'Conversation model', [['', 'Automatic'], ...options(c?.omni_models ?? [])])}
          ${select('background_model', 'Background model', [['', 'None'], ...options(c?.models ?? [])])}
          ${toggle('delegation_enabled', 'Talk While It Works (async delegation)')}
          ${select('progress_mode', 'Progress updates', [['quiet', 'Quiet'], ['important', 'Important'], ['conversational', 'Conversational']])}
        </div>
        ${c ? html`<p class="panel-foot">${c.model} · Speech via ${c.speech_model} on ${c.speech_backend}</p>` : nothing}
      </section>
      <div class="grid-2 grid-2-wide">
        <section class="panel">
          <h3 class="panel-title">Voice library</h3>
          ${c?.voices.length ? c.voices.map(entry => {
            const v = typeof entry === 'string' ? { id: entry } : entry;
            const active = v.id === c.voice;
            return html`<div class="toolbar" style="border-bottom:1px solid var(--rule);padding-bottom:12px">
              <button class="btn ${active ? 'btn-primary' : ''}" aria-pressed=${active} ?disabled=${this.busy} @click=${() => this.save({ default_voice: v.id })}>${v.name || v.id}</button>
              ${active ? html`<span class="pill pill-ok">Default</span>` : nothing}
              ${[v.language, v.has_spk_emb && (v.builtin ? 'CAM++' : 'Embedding'), v.has_ref_audio && 'Ref audio', v.has_prompt_mel && 'Prompt'].filter(Boolean).map(tag => html`<span class="badge">${tag}</span>`)}
              <span class="grow"></span>
              <button class="btn btn-sm" ?disabled=${this.busy} @click=${() => this.preview(v)}>${this.playing === v.id ? 'Stop' : 'Play sample'}</button>
              ${v.builtin === false ? html`<button class="btn btn-ghost btn-sm" ?disabled=${this.busy} @click=${() => this.deleteVoice(v)}>Delete</button>` : nothing}
            </div>`;
          }) : html`<p class="panel-foot">No presets available.</p>`}
          <details><summary>Create custom voice</summary>
            <form @submit=${(e: SubmitEvent) => {
              e.preventDefault();
              const data = new FormData(e.target as HTMLFormElement);
              void this.create(String(data.get('name')), String(data.get('language')), data.get('file') as File);
            }}>
              <p class="panel-foot">Only upload audio you have permission to use.</p>
              <div class="toolbar">
                <label class="field field-block">Name<input required name="name" maxlength="48"></label>
                <label class="field field-block">Language<input required name="language" value="en" maxlength="15" size="6"></label>
                <label class="field field-block">Reference audio · WAV<input required name="file" type="file" accept=".wav,audio/wav"></label>
                <button class="btn btn-primary" ?disabled=${this.busy || !a?.ready}>Create voice</button>
              </div>
            </form>
          </details>
        </section>
        <section class="panel">
          <h3 class="panel-title">Call defaults</h3>
          <div class="toolbar">
            ${select('call_mode', 'Conversation Mode', callModes)}
            ${select('aec_mode', 'Software Echo Cancellation', aecModes)}
            ${select('input_mode', 'Input', [['vad', 'VAD · Hands-free'], ['ptt', 'PTT · Hold to talk']])}
            ${select('interruption_mode', 'Interruptions', [['speaker_safe', 'Speaker-safe'], ['headphones', 'Headphones — Auto barge-in']])}
          </div>
          <div class="toolbar">${toggle('thinking_default', 'Thinking')}${toggle('tools_default', 'Tools')}${toggle('camera_default', 'Camera')}</div>
          ${select('location_mode', 'Location sharing', [['off', 'Off'], ['ask', 'Ask every time'], ['call', 'Allow for this call']])}
          <p class="panel-foot">Confirm each call. The model gets your location and OpenStreetMap gets a rounded area.</p>
          <div class="toolbar">${toggle('approximate', 'Approximate only')}${s.location_mode !== 'off' ? toggle('share_chat_location', 'Ask in text chat') : nothing}
            <button class="btn btn-sm" @click=${async () => {
              const { status } = await locate(s.approximate);
              this.notice = status[0].toUpperCase() + status.slice(1);
            }}>Test location</button>
          </div>
        </section>
      </div>
      <section class="panel" style="margin-top:16px">
        <h3 class="panel-title">Audio devices</h3>
        <div class="toolbar">
          ${select('preferred_mic_id', 'Microphone', devices('audioinput'))}
          <button class="btn" @click=${this.testMic}>${this.testing ? 'Stop test' : 'Test microphone'}</button>
          ${this.testing ? html`<meter aria-label="Microphone level" max=".25"></meter>` : nothing}
          ${typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype
            ? select('preferred_speaker_id', 'Speaker', devices('audiooutput'))
            : html`<span class="small muted">System speaker</span>`}
        </div>
      </section>` : nothing}
    </div>`;
  }
}
