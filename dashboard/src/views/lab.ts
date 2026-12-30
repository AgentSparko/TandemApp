// <qse-lab>: the TandemLLM Lab. Installed plugins, one plugin's description (manifest, README,
// credits, paper, skills, files, audit), Install from GitHub, the registry, the engine's Lab
// status and the config; an enabled plugin's panel is imported from /dashboard/lab/<id>/app/
// panel.js into a slot and removed again when it is disabled.

import { css, html, nothing, LitElement, type TemplateResult } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { auth, type Me } from '../api/auth';
import { describeError } from '../api/client';
import { labApi, type LabConfig, type LabDetail, type LabEngineStatus, type LabPlugin, type LabRegistry, type LabResult, type LabTestResult } from '../api/lab';
import {
  CHAT_MODE_NOTE, LAB_HOST_OFF_NOTE, MANIFEST_RULES, READ_ONLY_NOTE, TABS, PanelLoader, auditWords, canWriteLab,
  configError, detailCounts, disablePlan, enablePlan, engineWords, envWords, kindWords, knobsText, labHostRunning,
  manifestRows, refusalOf, registryInstall, resultWords, safeExternalUrl, statusFor, tabTitle, type Ask, type LabTab,
} from '../lib/lab';
import { ApiError } from '../api/client';

const EMPTY: LabConfig = { engine_repo: '', engine_unit: '', backend_id: '', engine_python: '' };

@customElement('qse-lab')
export class QseLab extends LitElement {
  static styles = css`
    :host { display: block; }
    .lab-page { max-width: 1180px; margin: 0 auto; padding: 18px 20px 48px; color: inherit; font: inherit; }
    h1 { margin: 0 0 4px; font-size: 1.35rem; }
    .lab-sub { margin: 0 0 14px; opacity: .78; max-width: 78ch; }
    .lab-note { border: 1px solid #c9c3b4; border-left: 4px solid #4c7a9c; border-radius: 8px; padding: 9px 12px; margin: 0 0 12px; background: rgba(76,122,156,.08); }
    .lab-note.readonly { border-left-color: #b07a2a; background: rgba(176,122,42,.1); }
    .lab-note.bad { border-left-color: #b0433a; background: rgba(176,67,58,.09); }
    .lab-ask { border: 1px solid #b07a2a; border-radius: 10px; padding: 12px 14px; margin: 0 0 14px; background: rgba(176,122,42,.1); }
    .lab-ask p { margin: 0 0 10px; }
    .lab-tabs { display: flex; gap: 4px; flex-wrap: wrap; border-bottom: 1px solid #c9c3b4; margin: 0 0 16px; }
    .lab-tabs button { border: 0; background: none; padding: 9px 12px; font: inherit; cursor: pointer; border-bottom: 2px solid transparent; color: inherit; opacity: .8; }
    .lab-tabs button[aria-selected=true] { border-bottom-color: currentColor; opacity: 1; font-weight: 600; }
    .lab-tabs button:disabled { cursor: default; opacity: .5; }
    .lab-cols { display: grid; grid-template-columns: minmax(260px, 360px) minmax(0, 1fr); gap: 18px; align-items: start; }
    @media (max-width: 820px) { .lab-cols { grid-template-columns: 1fr; } }
    .lab-list ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
    .lab-list li { border: 1px solid #c9c3b4; border-radius: 10px; padding: 8px; }
    .lab-list li.on { border-color: #4c7a9c; }
    .lab-pick { display: block; width: 100%; text-align: left; border: 0; background: none; padding: 4px 6px; font: inherit; color: inherit; cursor: pointer; }
    .lab-pick strong { display: block; }
    .lab-badge { display: inline-block; font-size: .78rem; padding: 1px 7px; border-radius: 999px; border: 1px solid #c9c3b4; margin: 3px 4px 0 0; }
    .lab-badge.good { border-color: #4f8a5b; }
    .lab-badge.bad { border-color: #b0433a; }
    .lab-sum { display: block; opacity: .8; font-size: .9rem; margin-top: 4px; }
    .lab-row-actions { display: flex; gap: 6px; margin-top: 6px; padding: 0 6px 2px; }
    button.lab-btn, .lab-row-actions button, .lab-detail button, .lab-ask button, .lab-form button { font: inherit; cursor: pointer; border: 1px solid #9a9484; border-radius: 7px; padding: 5px 10px; background: transparent; color: inherit; }
    button.lab-btn.primary, .lab-ask button.primary, .lab-form button.primary { border-color: #4c7a9c; }
    button:disabled { opacity: .5; cursor: default; }
    .lab-detail { border: 1px solid #c9c3b4; border-radius: 10px; padding: 12px 14px; min-width: 0; }
    .lab-detail h2 { margin: 0 0 2px; font-size: 1.12rem; }
    .lab-meta { opacity: .75; font-size: .86rem; margin: 0 0 8px; word-break: break-all; }
    .lab-actions { display: flex; gap: 6px; flex-wrap: wrap; margin: 8px 0 10px; }
    .lab-kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 2px 12px; margin: 8px 0; font-size: .9rem; }
    .lab-kv dt { opacity: .7; }
    .lab-kv dd { margin: 0; word-break: break-word; }
    .lab-section { margin: 14px 0 0; }
    .lab-section h3 { margin: 0 0 6px; font-size: .92rem; text-transform: uppercase; letter-spacing: .04em; opacity: .75; }
    .lab-section pre { margin: 0; padding: 10px; border: 1px solid #c9c3b4; border-radius: 8px; overflow: auto; max-height: 300px; font-size: .84rem; white-space: pre-wrap; word-break: break-word; }
    .lab-section ul { margin: 0; padding-left: 18px; }
    .lab-panel-slot { margin-top: 10px; }
    .lab-panel-slot:empty { display: none; }
    .lab-full-bar { display: flex; gap: 10px; align-items: center; margin: 0 0 10px; }
    .lab-full-bar button { font: inherit; cursor: pointer; border: 1px solid #9a9484; border-radius: 7px; padding: 5px 10px; background: transparent; color: inherit; }
    .lab-full .lab-panel-slot { margin-top: 0; min-height: calc(100vh - 150px); }
    .lab-section h3 button { margin-left: 10px; font-size: .8rem; text-transform: none; letter-spacing: 0; }
    .lab-empty { opacity: .75; }
    .lab-form { display: grid; gap: 10px; max-width: 680px; }
    .lab-form label { display: grid; gap: 3px; font-size: .9rem; }
    .lab-form input[type=text], .lab-form input[type=url] { font: inherit; padding: 6px 8px; border: 1px solid #9a9484; border-radius: 7px; background: transparent; color: inherit; }
    .lab-hint { font-size: .84rem; opacity: .7; margin: 0; }
    .lab-engine-plugin { border: 1px solid #c9c3b4; border-radius: 8px; padding: 7px 9px; margin: 6px 0; font-size: .9rem; }
    .lab-audit { list-style: none; margin: 0; padding: 0; font-size: .84rem; }
    .lab-audit li { padding: 2px 0; border-bottom: 1px dashed #c9c3b4; }
  `;

  @state() private tab: LabTab = 'installed';
  @state() private plugins: LabPlugin[] = [];
  @state() private selected: string | null = null;
  @state() private detail: LabDetail | null = null;
  @state() private registry: LabRegistry | null = null;
  @state() private engine: LabEngineStatus | null = null;
  @state() private engineError: string | null = null;
  @state() private me: Me | null = null;
  @state() private loading = true;
  @state() private busy: string | null = null;
  @state() private notice = '';
  @state() private error = '';
  @state() private pending: Ask | null = null;
  @state() private panelError = '';
  @state() private full = false;
  @state() private installUrl = '';
  @state() private installRef = '';
  @state() private installSubdir = '';
  @state() private cfg: LabConfig = { ...EMPTY };

  private loader: PanelLoader | null = null;
  private loadSeq = 0;

  connectedCallback(): void {
    super.connectedCallback();
    void this.init();
  }

  private get canWrite(): boolean {
    return canWriteLab(this.me);
  }

  private async init(): Promise<void> {
    this.loading = true;
    try {
      const [me, list] = await Promise.all([auth.me(), labApi.plugins()]);
      this.me = me;
      this.plugins = list.plugins;
      if (this.selected && !this.plugins.some((p) => p.id === this.selected)) this.selected = null;
      if (!this.selected && this.plugins.length) this.selected = this.plugins[0].id;
      if (this.selected) await this.loadDetail(this.selected);
      await this.loadEngine();
    } catch (e) {
      this.error = describeError(e).message;
    } finally {
      this.loading = false;
      await this.updateComplete;
      await this.syncPanel();
    }
  }

  private async refresh(): Promise<void> {
    try {
      const list = await labApi.plugins();
      this.plugins = list.plugins;
      if (this.selected && !this.plugins.some((p) => p.id === this.selected)) {
        this.selected = null;
        this.detail = null;
        this.loader?.clear();
      } else if (this.selected) {
        await this.loadDetail(this.selected);
      }
    } catch (e) {
      this.error = describeError(e).message;
    }
    await this.updateComplete;
    await this.syncPanel();
  }

  private async loadDetail(id: string): Promise<void> {
    const seq = ++this.loadSeq;
    try {
      const d = await labApi.plugin(id);
      if (seq === this.loadSeq) this.detail = d;
    } catch (e) {
      if (seq === this.loadSeq) {
        this.detail = null;
        this.error = describeError(e).message;
      }
    }
  }

  private async loadEngine(): Promise<void> {
    try {
      this.engine = await labApi.engine();
      this.engineError = null;
      this.cfg = { ...EMPTY, ...(this.engine?.config ?? {}) };
    } catch (e) {
      this.engine = null;
      this.engineError = describeError(e).message;
    }
  }

  private async select(id: string): Promise<void> {
    if (this.selected === id) return;
    this.selected = id;
    this.full = false;
    this.error = '';
    this.notice = '';
    this.panelError = '';
    this.detail = null;
    this.loader?.clear();
    await this.loadDetail(id);
    await this.updateComplete;
    await this.syncPanel();
  }

  private panelSlot(): HTMLElement | null {
    return (this.renderRoot as ShadowRoot).querySelector('.lab-panel-slot') as HTMLElement | null;
  }

  private ensureLoader(): PanelLoader {
    if (!this.loader) {
      this.loader = new PanelLoader({
        create: (tag) => document.createElement(tag),
        append: (el) => {
          const slot = this.panelSlot();
          if (slot && el instanceof Node) slot.appendChild(el);
        },
        remove: (el) => {
          if (el instanceof HTMLElement) el.remove();
        },
      });
    }
    return this.loader;
  }

  private async syncPanel(): Promise<void> {
    const p = this.plugins.find((x) => x.id === this.selected);
    if (!p || !p.enabled || !p.panel) {
      this.loader?.clear();
      this.panelError = '';
      return;
    }
    try {
      this.panelError = '';
      await this.ensureLoader().show(p);
    } catch (e) {
      this.panelError = `The panel did not load: ${describeError(e).message}`;
    }
  }

  /** The panel as a page of its own. The panel element is moved into the full-page slot, not
   *  imported again, so the plugin keeps whatever it was showing. */
  private async setFull(on: boolean): Promise<void> {
    this.full = on;
    await this.updateComplete;
    const el = this.loader?.element;
    const slot = this.panelSlot();
    if (el instanceof Node && slot && el.parentElement !== slot) slot.appendChild(el);
  }

  private switchTab(t: LabTab): void {
    this.tab = t;
    this.full = false;
    this.error = '';
    this.notice = '';
    if (t === 'registry' && !this.registry) void this.loadRegistry();
    if (t === 'engine') void this.loadEngine();
  }

  private async loadRegistry(): Promise<void> {
    this.busy = 'registry';
    try {
      this.registry = await labApi.registry();
    } catch (e) {
      this.registry = { plugins: [], error: describeError(e).message };
    } finally {
      this.busy = null;
    }
  }

  private async doEnable(id: string, confirmed = false): Promise<void> {
    const p = this.plugins.find((x) => x.id === id);
    if (!p) return;
    const plan = enablePlan(p, confirmed);
    if (plan.confirm) {
      this.pending = plan;
      return;
    }
    this.pending = null;
    this.busy = `enable:${id}`;
    this.error = '';
    try {
      const r = await labApi.enable(id, plan.confirmRestart);
      this.notice = resultWords(r, 'enable');
      await this.refresh();
      await this.loadEngine();
    } catch (e) {
      await this.failed(e, 'enable', id);
    } finally {
      this.busy = null;
    }
  }

  private async doDisable(id: string, confirmed = false, cascade = false): Promise<void> {
    const p = this.plugins.find((x) => x.id === id);
    if (!p) return;
    const dependants = cascade ? [] : this.plugins.filter((x) => x.enabled && x.requires.includes(id)).map((x) => x.id);
    const plan = disablePlan(p, dependants, confirmed, cascade);
    if (plan.confirm) {
      this.pending = plan;
      return;
    }
    this.pending = null;
    this.busy = `disable:${id}`;
    this.error = '';
    try {
      const r = await labApi.disable(id, plan.confirmRestart, plan.cascade);
      this.loader?.onDisabled(id);
      this.notice = resultWords(r, 'disable');
      await this.refresh();
      await this.loadEngine();
    } catch (e) {
      await this.failed(e, 'disable', id);
    } finally {
      this.busy = null;
    }
  }

  private async failed(e: unknown, action: 'enable' | 'disable', id: string): Promise<void> {
    const body = e instanceof ApiError ? e.body : undefined;
    const refusal = refusalOf(body);
    if (refusal) {
      // the server refused without confirmation, or a dependency stopped it: ask with its words
      this.pending = {
        confirm: true, id, action,
        ...(refusal.type === 'needs_dependants' ? { cascade: true } : {}),
        message: refusal.message,
      };
      this.error = '';
      return;
    }
    this.error = describeError(e).message;
  }

  private async confirmPending(): Promise<void> {
    const ask = this.pending;
    if (!ask) return;
    this.pending = null;
    if (ask.action === 'enable') await this.doEnable(ask.id, true);
    else await this.doDisable(ask.id, true, ask.cascade === true);
  }

  private async doUninstall(id: string): Promise<void> {
    const p = this.plugins.find((x) => x.id === id);
    if (!p) return;
    if (!window.confirm(`Remove ${p.name || p.id}? Its files in the Lab directory are deleted.`)) return;
    this.busy = `uninstall:${id}`;
    this.error = '';
    try {
      const r = await labApi.uninstall(id);
      this.loader?.onDisabled(id);
      this.notice = resultWords(r, 'uninstall');
      if (this.selected === id) {
        this.selected = null;
        this.detail = null;
      }
      await this.refresh();
    } catch (e) {
      this.error = describeError(e).message;
    } finally {
      this.busy = null;
    }
  }

  private async doInstall(): Promise<void> {
    const url = this.installUrl.trim();
    if (!url) {
      this.error = 'A repository URL (or a local git path) is required.';
      return;
    }
    this.busy = 'install';
    this.error = '';
    this.notice = '';
    try {
      const r = await labApi.install({
        url,
        ...(this.installRef.trim() ? { ref: this.installRef.trim() } : {}),
        ...(this.installSubdir.trim() ? { subdir: this.installSubdir.trim() } : {}),
      });
      this.installUrl = '';
      this.installRef = '';
      this.installSubdir = '';
      this.tab = 'installed';
      await this.refresh();
      const id = (r as LabResult & { plugin?: { id?: string } }).plugin?.id;
      if (id) await this.select(id);
      this.notice = resultWords(r, 'install');     // select() clears the notice; set it after
    } catch (e) {
      this.error = describeError(e).message;
    } finally {
      this.busy = null;
    }
  }

  private async saveConfig(): Promise<void> {
    const bad = configError(this.cfg);
    if (bad) {
      this.error = bad;
      return;
    }
    this.busy = 'config';
    this.error = '';
    try {
      const r = await labApi.config({
        engine_repo: this.cfg.engine_repo.trim(),
        engine_unit: this.cfg.engine_unit.trim(),
        backend_id: this.cfg.backend_id.trim(),
        engine_python: (this.cfg.engine_python || '').trim(),
      });
      this.cfg = { ...EMPTY, ...r.config };
      this.notice = 'Lab settings saved.';
      await this.loadEngine();
    } catch (e) {
      this.error = describeError(e).message;
    } finally {
      this.busy = null;
    }
  }

  private setCfg(key: keyof LabConfig, value: string): void {
    this.cfg = { ...this.cfg, [key]: value };
  }

  private renderAsk(): TemplateResult {
    const ask = this.pending!;
    return html`<div class="lab-ask" role="alertdialog" aria-live="assertive">
      <p>${ask.message}</p>
      <button class="primary" ?disabled=${!!this.busy} @click=${() => this.confirmPending()}>${ask.cascade ? 'Disable all and restart' : ask.action === 'enable' ? 'Restart and enable' : 'Restart and disable'}</button>
      <button ?disabled=${!!this.busy} @click=${() => (this.pending = null)}>Cancel</button>
    </div>`;
  }

  private renderDetail(d: LabDetail): TemplateResult {
    const p = d.plugin;
    const ep = statusFor(this.engine, p.id);
    const rows = manifestRows(d);
    const paperHref = d.paper ? safeExternalUrl(d.paper.url) : null;
    const unit: LabTestResult | undefined = d.tests?.unit ?? p.unit ?? undefined;
    const verify: LabTestResult | undefined = d.tests?.verify ?? p.verify ?? undefined;
    const busy = !!this.busy;
    return html`
      <h2>${p.name || p.id} <span class="lab-badge">${p.version}</span></h2>
      <p class="lab-meta">${p.id} · ${kindWords(p)} · ${p.enabled ? 'enabled' : 'disabled'}${p.source ? ` · from ${p.source}` : ''}</p>
      ${this.panelError ? html`<div class="lab-note bad" role="alert">${this.panelError}</div>` : nothing}
      <div class="lab-actions">
        ${p.enabled
          ? html`<button ?disabled=${!this.canWrite || busy} @click=${() => this.doDisable(p.id)}>Disable</button>`
          : html`<button class="primary" ?disabled=${!this.canWrite || busy} @click=${() => this.doEnable(p.id)}>Enable</button>`}
        <button ?disabled=${!this.canWrite || busy || p.enabled} title=${p.enabled ? 'Disable it first' : ''} @click=${() => this.doUninstall(p.id)}>Uninstall</button>
        <button ?disabled=${busy} @click=${() => this.select(p.id)}>Reload</button>
      </div>
      ${!this.canWrite ? html`<p class="lab-hint">${READ_ONLY_NOTE}</p>` : nothing}
      ${p.requires.length ? html`<p class="lab-hint">Requires, on the engine stack: ${p.requires.join(', ')}</p>` : nothing}
      ${p.needs?.length ? html`<p class="lab-hint">Needs these plugins enabled first: ${p.needs.join(', ')}</p>` : nothing}
      ${p.summary ? html`<p>${p.summary}</p>` : nothing}
      ${p.verify_ok === false ? html`<div class="lab-note bad" role="alert">tests.verify failed — the plugin stays enabled. Disable it to go back to the engine without it.${verify?.reason ? ` ${verify.reason}` : ''}</div>` : nothing}
      <dl class="lab-kv">
        ${p.enabled ? html`<dt>Engine</dt><dd>${engineWords(ep)}</dd>` : nothing}
        ${p.stack_commit ? html`<dt>Stack commit</dt><dd><code>${p.stack_commit.slice(0, 12)}</code></dd>` : nothing}
        ${p.env?.length ? html`<dt>Env knobs</dt><dd><code>${knobsText(p.knobs)}</code> <span class="lab-badge ${p.env_ok === true ? 'good' : p.env_ok === false ? 'bad' : ''}" title=${envWords(p)}>${envWords(p)}</span></dd>` : nothing}
        ${rows.map((r) => html`<dt>${r.label}</dt><dd>${r.value}</dd>`)}
      </dl>
      <p class="lab-hint">${detailCounts(d)}</p>
      ${p.enabled && p.panel
        ? html`<div class="lab-section"><h3>Panel <button ?disabled=${busy} @click=${() => this.setFull(true)}>Open full page</button></h3><div class="lab-panel-slot" data-plugin=${p.id}></div></div>`
        : p.panel ? html`<p class="lab-hint">This plugin has a panel; enable it to load it here.</p>` : nothing}
      ${d.paper ? html`<div class="lab-section"><h3>Paper</h3>
        <p>${paperHref ? html`<a href=${paperHref} target="_blank" rel="noopener noreferrer">${d.paper.title || paperHref}</a>` : d.paper.title || 'Untitled'}</p>
        <p class="lab-hint">${[d.paper.authors, d.paper.license].filter(Boolean).join(' · ')}</p></div>` : nothing}
      ${d.readme ? html`<div class="lab-section"><h3>README</h3><pre>${d.readme}</pre></div>` : nothing}
      ${d.credits ? html`<div class="lab-section"><h3>Credits</h3><pre>${d.credits}</pre></div>` : nothing}
      ${d.skills.length ? html`<div class="lab-section"><h3>Skills</h3><ul>${d.skills.map((s) => html`<li><strong>${s.name}</strong>${s.description ? ` — ${s.description}` : ''}</li>`)}</ul></div>` : nothing}
      <div class="lab-section"><h3>Tests</h3>
        ${this.renderTest('tests.unit', unit)}
        ${this.renderTest('tests.verify', verify)}
        <p class="lab-hint">${MANIFEST_RULES}</p>
      </div>
      <div class="lab-section"><h3>Files</h3><ul>${d.files.map((f) => html`<li><code>${f}</code></li>`)}</ul></div>
      ${d.audit.length ? html`<div class="lab-section"><h3>Audit</h3><ul class="lab-audit">${d.audit.slice(-12).reverse().map((a) => html`<li>${auditWords(a)}</li>`)}</ul></div>` : nothing}
    `;
  }

  private renderTest(label: string, r: LabTestResult | undefined): TemplateResult {
    if (!r) return html``;
    return html`<div class="lab-engine-plugin">
      <strong>${label}</strong> <span class="lab-badge ${r.status === 'passed' ? 'good' : r.status === 'failed' ? 'bad' : ''}">${r.status || 'not run'}</span>
      ${r.command ? html`<div class="lab-meta"><code>${r.command}</code></div>` : nothing}
      ${r.reason ? html`<div class="lab-hint">${r.reason}</div>` : nothing}
      ${r.output ? html`<pre>${r.output}</pre>` : nothing}
    </div>`;
  }

  private renderInstalled(): TemplateResult {
    const busy = !!this.busy;
    return html`<div class="lab-cols">
      <section class="lab-list" aria-label="Installed plugins">
        ${this.plugins.length === 0
          ? html`<p class="lab-empty">No Lab plugins are installed yet. Install one from GitHub, or pick one from the Registry.</p>`
          : html`<ul>${this.plugins.map((p) => html`<li class=${p.enabled ? 'on' : ''}>
              <button class="lab-pick" aria-pressed=${this.selected === p.id} @click=${() => this.select(p.id)}>
                <strong>${p.name || p.id}</strong>
                <span class="lab-badge">${kindWords(p)}</span>
                <span class="lab-badge ${p.enabled ? 'good' : ''}">${p.enabled ? 'enabled' : 'disabled'}</span>
                ${p.requires.length ? html`<span class="lab-badge">stack needs ${p.requires.join(', ')}</span>` : nothing}
                ${p.needs?.length ? html`<span class="lab-badge">needs ${p.needs.join(', ')}</span>` : nothing}
                ${p.env?.length ? html`<span class="lab-badge ${p.env_ok === true ? 'good' : p.env_ok === false ? 'bad' : ''}" title=${knobsText(p.knobs)}>${envWords(p)}</span>` : nothing}
                ${p.verify_ok === true ? html`<span class="lab-badge good">verified</span>` : p.verify_ok === false ? html`<span class="lab-badge bad">verify failed</span>` : nothing}
                <span class="lab-sum">${p.summary || p.error || ''}</span>
              </button>
              <div class="lab-row-actions">
                ${p.enabled
                  ? html`<button ?disabled=${!this.canWrite || busy} @click=${() => this.doDisable(p.id)}>Disable</button>`
                  : html`<button ?disabled=${!this.canWrite || busy} @click=${() => this.doEnable(p.id)}>Enable</button>`}
                <button ?disabled=${busy} @click=${() => this.select(p.id)}>Details</button>
              </div>
            </li>`)}</ul>`}
      </section>
      <section class="lab-detail" aria-label="Plugin detail">
        ${this.detail ? this.renderDetail(this.detail) : html`<p class="lab-empty">Select a plugin to read its description, paper, credits, skills, files and audit lines.</p>`}
      </section>
    </div>`;
  }

  private renderInstall(): TemplateResult {
    return html`<form class="lab-form" @submit=${(e: Event) => { e.preventDefault(); void this.doInstall(); }}>
      <label>Repository URL
        <input type="text" name="url" placeholder="https://github.com/owner/repo" .value=${this.installUrl} ?disabled=${!this.canWrite || this.busy === 'install'} @input=${(e: Event) => (this.installUrl = (e.target as HTMLInputElement).value)} />
      </label>
      <label>Branch or tag <span class="lab-hint">(optional; the default branch when empty)</span>
        <input type="text" name="ref" .value=${this.installRef} ?disabled=${!this.canWrite || this.busy === 'install'} @input=${(e: Event) => (this.installRef = (e.target as HTMLInputElement).value)} />
      </label>
      <label>Subdirectory <span class="lab-hint">(optional; a repo that holds several plugins, e.g. plugins/my-plugin)</span>
        <input type="text" name="subdir" .value=${this.installSubdir} ?disabled=${!this.canWrite || this.busy === 'install'} @input=${(e: Event) => (this.installSubdir = (e.target as HTMLInputElement).value)} />
      </label>
      <div><button class="primary" type="submit" ?disabled=${!this.canWrite || this.busy === 'install'}>${this.busy === 'install' ? 'Installing…' : 'Install (disabled)'}</button></div>
      <p class="lab-hint">The Lab clones the repository, checks its manifest, files, patch and leaks, and installs it disabled. Turning it on is a separate step. Patch plugins check the engine stack at install.</p>
      ${!this.canWrite ? html`<p class="lab-hint">${READ_ONLY_NOTE}</p>` : nothing}
    </form>`;
  }

  private renderRegistry(): TemplateResult {
    if (!this.registry) {
      return html`<p class="lab-empty">${this.busy === 'registry' ? 'Loading the registry…' : 'The registry has not loaded.'}</p>`;
    }
    const r = this.registry;
    return html`
      <p class="lab-hint">${r.fetched_at ? `Index fetched ${r.fetched_at}` : ''}${r.cached ? ' (cached)' : ''}${r.error ? ` — ${r.error}` : ''}</p>
      ${r.plugins.length === 0
        ? html`<p class="lab-empty">The registry lists no plugins.</p>`
        : html`<div>${r.plugins.map((e) => {
            const src = registryInstall(e);
            const href = safeExternalUrl(e.homepage);
            return html`<div class="lab-engine-plugin">
              <strong>${e.name || e.id}</strong> <span class="lab-badge">${e.id}${e.version ? ` ${e.version}` : ''}</span>${e.kind ? html`<span class="lab-badge">${e.kind}</span>` : nothing}
              ${e.summary ? html`<div class="lab-sum">${e.summary}</div>` : nothing}
              <div class="lab-actions">
                ${href ? html`<a href=${href} target="_blank" rel="noopener noreferrer">Homepage</a>` : nothing}
                <button ?disabled=${!this.canWrite || !src} title=${src ? '' : 'This entry names no repository'} @click=${() => {
                  if (!src) return;
                  this.installUrl = src.url;
                  this.installRef = src.ref || '';
                  this.installSubdir = src.subdir || '';
                  this.tab = 'install';
                }}>Use in Install…</button>
              </div>
            </div>`;
          })}</div>`}
      <div class="lab-actions"><button ?disabled=${this.busy === 'registry'} @click=${() => this.loadRegistry()}>Reload registry</button></div>`;
  }

  private renderEngine(): TemplateResult {
    const e = this.engine;
    const busy = !!this.busy;
    const st = e && e.status ? e.status : null;
    const listed = st?.plugins || [];
    return html`
      <div class="lab-section"><h3>Engine's Lab status</h3>
        ${this.engineError ? html`<div class="lab-note bad" role="alert">The engine could not be asked: ${this.engineError}</div>` : nothing}
        ${e && !labHostRunning(e) ? html`
          <div class="lab-note" role="status">${LAB_HOST_OFF_NOTE}</div>
          <p class="lab-hint">Backend <strong>${e.backend.label}</strong> (${e.backend.id}) · Lab host ${e.host_on ? 'on in run/serve.env; the engine has not been restarted with it' : 'off'} · safe mode ${e.safe_mode ? 'ON' : 'off'}</p>
        ` : st && e ? html`
          <p class="lab-hint">Backend <strong>${e.backend.label}</strong> (${e.backend.id}) · Lab host ${e.host_on ? 'on' : 'off'} · safe mode ${e.safe_mode || st.safe_mode ? 'ON' : 'off'} · Lab ${st.lab || '?'} · ext_api ${st.ext_api || '?'}</p>
          ${st.state_error ? html`<div class="lab-note bad">State error: ${st.state_error}</div>` : nothing}
          ${listed.length === 0 ? html`<p class="lab-empty">The engine lists no Lab plugins.</p>` : html`${listed.map((p) => html`<div class="lab-engine-plugin">
            <strong>${p.id}</strong> <span class="lab-badge">${p.enabled ? 'enabled' : 'disabled'}</span> <span class="lab-badge">${p.loaded ? 'loaded' : 'not loaded'}</span>
            <span class="lab-hint">${engineWords(p)}</span>
            ${p.errors && Object.keys(p.errors).length ? html`<div class="lab-hint">errors: ${Object.entries(p.errors).map(([k, v]) => `${k}×${v}`).join(', ')}</div>` : nothing}
            ${p.health && Object.keys(p.health).length ? html`<div class="lab-hint">health: ${JSON.stringify(p.health)}</div>` : nothing}
          </div>`)}`}
        ` : html`<p class="lab-empty">${this.engineError ? 'No engine status.' : 'No engine status yet.'}</p>`}
        <p class="lab-hint">${CHAT_MODE_NOTE}</p>
      </div>
      <div class="lab-section"><h3>Lab settings</h3>
        <form class="lab-form" @submit=${(ev: Event) => { ev.preventDefault(); void this.saveConfig(); }}>
          <label>Engine checkout (git) — <code>engine_repo</code>
            <input type="text" name="engine_repo" placeholder="/path/to/TandemEngine" .value=${this.cfg.engine_repo} ?disabled=${!this.canWrite || busy} @input=${(ev: Event) => this.setCfg('engine_repo', (ev.target as HTMLInputElement).value)} />
          </label>
          <label>Engine systemd user unit — <code>engine_unit</code>
            <input type="text" name="engine_unit" placeholder="tandem-engine-8020" .value=${this.cfg.engine_unit} ?disabled=${!this.canWrite || busy} @input=${(ev: Event) => this.setCfg('engine_unit', (ev.target as HTMLInputElement).value)} />
          </label>
          <label>Engine Python interpreter — <code>engine_python</code> <span class="lab-hint">(an executable file; runs a plugin's tests.unit / tests.verify, CPU only)</span>
            <input type="text" name="engine_python" placeholder="/path/to/python" .value=${this.cfg.engine_python || ''} ?disabled=${!this.canWrite || busy} @input=${(ev: Event) => this.setCfg('engine_python', (ev.target as HTMLInputElement).value)} />
          </label>
          <label>Engine backend — <code>backend_id</code> <span class="lab-hint">(empty: the first enabled TandemEngine)</span>
            <input type="text" name="backend_id" placeholder="engine" .value=${this.cfg.backend_id} ?disabled=${!this.canWrite || busy} @input=${(ev: Event) => this.setCfg('backend_id', (ev.target as HTMLInputElement).value)} />
          </label>
          <div><button class="primary" type="submit" ?disabled=${!this.canWrite || busy}>Save Lab settings</button></div>
          <p class="lab-hint">Restarting is done with systemctl --user (no sudo); the Lab polls the backend's /health and falls back to safe-mode on failure. In chat mode TandemApp's conductor holds the engine's one extension slot, so the Lab host cannot run there.</p>
        </form>
      </div>`;
  }

  render(): TemplateResult {
    if (this.full && this.detail) {
      const p = this.detail.plugin;
      return html`<div class="lab-page lab-full">
        <div class="lab-full-bar"><strong>${p.name || p.id}</strong><button @click=${() => this.setFull(false)}>Back to the plugin</button></div>
        ${this.panelError ? html`<div class="lab-note bad" role="alert">${this.panelError}</div>` : nothing}
        <div class="lab-panel-slot" data-plugin=${p.id}></div>
      </div>`;
    }
    return html`<div class="lab-page">
      <h1>Lab</h1>
      <p class="lab-sub">Experiments and ported papers for this TandemLLM engine: install a plugin, turn it on, use its panel or routes, turn it off and remove it. Patches live on the engine checkout's <code>lab/stack</code> branch and revert exactly.</p>
      ${!this.canWrite && !this.loading ? html`<div class="lab-note readonly" role="note">${READ_ONLY_NOTE}</div>` : nothing}
      ${this.notice ? html`<div class="lab-note" role="status">${this.notice}</div>` : nothing}
      ${this.error ? html`<div class="lab-note bad" role="alert">${this.error}</div>` : nothing}
      ${this.pending ? this.renderAsk() : nothing}
      <nav class="lab-tabs" role="tablist" aria-label="Lab pages">
        ${TABS.map((t) => html`<button role="tab" aria-selected=${this.tab === t} ?disabled=${this.loading || !!this.busy} @click=${() => this.switchTab(t)}>${tabTitle(t)}</button>`)}
      </nav>
      ${this.loading
        ? html`<p class="lab-empty">Loading the Lab…</p>`
        : this.tab === 'installed' ? this.renderInstalled()
        : this.tab === 'install' ? this.renderInstall()
        : this.tab === 'registry' ? this.renderRegistry()
        : this.renderEngine()}
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'qse-lab': QseLab;
  }
}
