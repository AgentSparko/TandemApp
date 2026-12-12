// <qse-ocr>: OCR Gateway metrics (per-token, per-model, per-document), live on-demand worker pool,
// persistent live configuration editor, and quick PDF/image tester.

import { html, nothing, svg, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { describeError } from '../api/client';
import {
  ocrApi,
  type OcrConfigResponse,
  type OcrGatewayConfig,
  type OcrMetrics,
  type OcrModelConfig,
  type OcrModelStatus,
  type OcrRange,
  type OcrRunResult,
  type OcrStatus,
  type OcrTimelineBucket,
} from '../api/ocr';
import { compact, duration, fixed, ms } from '../lib/format';
import { navigate, parseHash } from '../lib/router';
import { LightElement, type Loadable } from '../ui/base';
import { copyButton, emptyState, errorState, icon, panel, skeleton, statTile } from '../ui/bits';
import '../styles/ocr.css';

type Tab = 'metrics' | 'compose' | 'pool' | 'config' | 'test';
let composeChunk: Promise<unknown> | null = null;
const loadCompose = () => (composeChunk ??= import('./ocr-compose'));
const RANGES: { id: OcrRange; label: string }[] = [
  { id: '24h', label: '24h' },
  { id: '7d', label: '7d' },
  { id: '30d', label: '30d' },
  { id: '90d', label: '90d' },
  { id: 'all', label: 'All' },
];

function fmtBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function fmtWhen(tsMs: number): string {
  const d = new Date(tsMs);
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function fmtShortTime(tsMs: number, range: OcrRange): string {
  const d = new Date(tsMs);
  if (range === '24h') return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

@customElement('qse-ocr')
export class QseOcr extends LightElement {
  @property({ attribute: false }) params: URLSearchParams = new URLSearchParams();

  @state() private range: OcrRange = '30d';
  @state() private filterModel: string | null = null;
  @state() private filterTokenId: string | null = null;
  @state() private filterTokenLabel: string | null = null;

  @state() private statusRes: Loadable<OcrStatus> = { state: 'loading' };
  @state() private metricsRes: Loadable<OcrMetrics> = { state: 'loading' };
  @state() private configRes: Loadable<OcrConfigResponse> = { state: 'loading' };

  @state() private busyModel: string | null = null;
  @state() private actionNote: string | null = null;
  @state() private actionErr: string | null = null;

  // Draft configuration state
  @state() private gwDraft: OcrGatewayConfig | null = null;
  @state() private modelDrafts: Record<string, OcrModelConfig> = {};
  @state() private savingGw = false;
  @state() private savingModel: string | null = null;
  @state() private reloadChanged = false;
  @state() private restartRequired: string[] = [];

  // Quick tester state
  @state() private testModel = '';
  @state() private testPages = '';
  @state() private testDpi = '';
  @state() private testPrompt = '';
  @state() private testFile: File | null = null;
  @state() private testRunning = false;
  @state() private testErr: string | null = null;
  @state() private testOut: OcrRunResult | null = null;

  private pollTimer: ReturnType<typeof setInterval> | null = null;

  private get tab(): Tab {
    const t = this.params.get('tab');
    return t === 'compose' || t === 'pool' || t === 'config' || t === 'test' ? t : 'metrics';
  }

  connectedCallback(): void {
    super.connectedCallback();
    void this.refreshAll(true);
    this.pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void this.refreshStatus();
        if (this.tab === 'metrics') void this.refreshMetrics();
      }
    }, 8000);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private setTab(t: Tab): void {
    const cur = Object.fromEntries(parseHash().params);
    if (t === 'metrics') delete cur.tab;
    else cur.tab = t;
    navigate('ocr', cur);
    if (t === 'config' && this.configRes.state !== 'ready') void this.refreshConfig();
    if (t === 'pool') void this.refreshStatus();
    if (t === 'metrics') void this.refreshMetrics();
  }

  private async refreshAll(init = false): Promise<void> {
    await Promise.all([this.refreshStatus(init), this.refreshMetrics(init), this.refreshConfig(init)]);
  }

  private async refreshStatus(showLoading = false): Promise<void> {
    if (showLoading) this.statusRes = { state: 'loading' };
    try {
      const data = await ocrApi.status();
      this.statusRes = { state: 'ready', data };
      if (!this.testModel && data.default_model) this.testModel = data.default_model;
    } catch (e) {
      const err = describeError(e);
      this.statusRes = { state: 'error', endpoint: err.endpoint || '/v1/ocr/status', message: err.message };
    }
  }

  private async refreshMetrics(showLoading = false): Promise<void> {
    if (showLoading) this.metricsRes = { state: 'loading' };
    try {
      const data = await ocrApi.metrics({
        range: this.range,
        model: this.filterModel,
        token_id: this.filterTokenId,
        limit: 80,
      });
      this.metricsRes = { state: 'ready', data };
    } catch (e) {
      const err = describeError(e);
      this.metricsRes = { state: 'error', endpoint: err.endpoint || '/v1/ocr/metrics', message: err.message };
    }
  }

  private async refreshConfig(showLoading = false): Promise<void> {
    if (showLoading) this.configRes = { state: 'loading' };
    try {
      const data = await ocrApi.config();
      this.configRes = { state: 'ready', data };
      this.gwDraft = { ...data.gateway };
      const drafts: Record<string, OcrModelConfig> = {};
      for (const [k, v] of Object.entries(data.models)) drafts[k] = { ...v };
      this.modelDrafts = drafts;
      if (!this.testModel && data.gateway.default_model) this.testModel = data.gateway.default_model;
    } catch (e) {
      const err = describeError(e);
      this.configRes = { state: 'error', endpoint: err.endpoint || '/v1/ocr/config', message: err.message };
    }
  }

  private setRange(r: OcrRange): void {
    this.range = r;
    void this.refreshMetrics(true);
  }

  private toggleTokenFilter(tokenId: string | null, label: string): void {
    const key = tokenId ?? '__session__';
    if (this.filterTokenId === key) {
      this.filterTokenId = null;
      this.filterTokenLabel = null;
    } else {
      this.filterTokenId = key;
      this.filterTokenLabel = label;
    }
    void this.refreshMetrics();
  }

  private toggleModelFilter(model: string): void {
    this.filterModel = this.filterModel === model ? null : model;
    void this.refreshMetrics();
  }

  private async doLoad(model: string): Promise<void> {
    this.busyModel = model;
    this.actionErr = null;
    this.actionNote = null;
    try {
      const r = await ocrApi.load(model);
      this.actionNote = `Loaded ${r.model} on :${r.port} (${r.load_ms ? `${Math.round(r.load_ms)} ms` : 'already warm'}).`;
      await this.refreshStatus();
    } catch (e) {
      this.actionErr = describeError(e).message;
    } finally {
      this.busyModel = null;
    }
  }

  private async doUnload(model?: string): Promise<void> {
    this.busyModel = model ?? '__all__';
    this.actionErr = null;
    this.actionNote = null;
    try {
      const r = await ocrApi.unload(model ? { model } : { all: true });
      this.actionNote = r.unloaded.length ? `Unloaded: ${r.unloaded.join(', ')}.` : 'No idle models were loaded.';
      await this.refreshStatus();
    } catch (e) {
      this.actionErr = describeError(e).message;
    } finally {
      this.busyModel = null;
    }
  }

  private async saveGateway(): Promise<void> {
    if (!this.gwDraft) return;
    this.savingGw = true;
    this.actionErr = null;
    this.actionNote = null;
    try {
      const out = await ocrApi.saveConfig({ gateway: this.gwDraft });
      this.configRes = { state: 'ready', data: out };
      this.gwDraft = { ...out.gateway };
      const evicted = out.evicted?.length ? ` Evicted: ${out.evicted.join(', ')}.` : '';
      this.actionNote = `Gateway settings saved and applied live.${evicted}`;
      await this.refreshStatus();
    } catch (e) {
      this.actionErr = describeError(e).message;
    } finally {
      this.savingGw = false;
    }
  }

  private async saveModel(mid: string): Promise<void> {
    const draft = this.modelDrafts[mid];
    if (!draft) return;
    this.savingModel = mid;
    this.actionErr = null;
    this.actionNote = null;
    try {
      const out = await ocrApi.saveConfig({
        models: {
          [mid]: {
            enabled: draft.enabled,
            dpi: draft.dpi,
            max_edge: draft.max_edge,
            parallel: draft.parallel,
            max_len: draft.max_len,
            default_max_tokens: draft.default_max_tokens,
            drafter: draft.drafter,
            reasoning_effort: draft.reasoning_effort,
            strip_markdown_fence: draft.strip_markdown_fence,
            mem_ceiling_gib: draft.mem_ceiling_gib,
            mem_peak_gib: draft.mem_peak_gib,
            default_prompt: draft.default_prompt,
          },
        },
        reload_changed: this.reloadChanged,
      });
      this.configRes = { state: 'ready', data: out };
      const drafts: Record<string, OcrModelConfig> = {};
      for (const [k, v] of Object.entries(out.models)) drafts[k] = { ...v };
      this.modelDrafts = drafts;
      this.restartRequired = out.restart_required ?? [];
      const extra = out.reloaded?.length
        ? ` Unloaded ${out.reloaded.join(', ')} so next request spawns with new flags.`
        : out.restart_required?.length
          ? ` Unload ${out.restart_required.join(', ')} to apply worker-spawn changes.`
          : '';
      this.actionNote = `Saved settings for ${mid}.${extra}`;
      await this.refreshStatus();
    } catch (e) {
      this.actionErr = describeError(e).message;
    } finally {
      this.savingModel = null;
    }
  }

  private async runQuickTest(e: Event): Promise<void> {
    e.preventDefault();
    if (!this.testFile || !this.testModel) return;
    this.testRunning = true;
    this.testErr = null;
    this.testOut = null;
    try {
      const dpiN = this.testDpi.trim() ? Number(this.testDpi) : null;
      this.testOut = await ocrApi.runFile(this.testFile, {
        model: this.testModel,
        pages: this.testPages,
        dpi: dpiN && Number.isFinite(dpiN) ? dpiN : null,
        prompt: this.testPrompt,
      });
      await Promise.all([this.refreshStatus(), this.refreshMetrics()]);
    } catch (err) {
      this.testErr = describeError(err).message;
    } finally {
      this.testRunning = false;
    }
  }

  render(): TemplateResult {
    const t = this.tab;
    if (t === 'compose') void loadCompose();
    return html`<div class="view-ocr">
      <div class="ocr-bar">
        <div class="seg" role="tablist" aria-label="OCR sections">
          <button type="button" class="seg-btn ${t === 'metrics' ? 'is-on' : ''}" role="tab" aria-selected=${t === 'metrics'} @click=${() => this.setTab('metrics')}>Overview &amp; Metrics</button>
          <button type="button" class="seg-btn ${t === 'compose' ? 'is-on' : ''}" role="tab" aria-selected=${t === 'compose'} @click=${() => this.setTab('compose')}>Multi-Model OCR</button>
          <button type="button" class="seg-btn ${t === 'pool' ? 'is-on' : ''}" role="tab" aria-selected=${t === 'pool'} @click=${() => this.setTab('pool')}>Models &amp; Pool</button>
          <button type="button" class="seg-btn ${t === 'config' ? 'is-on' : ''}" role="tab" aria-selected=${t === 'config'} @click=${() => this.setTab('config')}>Configuration</button>
          <button type="button" class="seg-btn ${t === 'test' ? 'is-on' : ''}" role="tab" aria-selected=${t === 'test'} @click=${() => this.setTab('test')}>Quick Test</button>
        </div>
        <div class="ocr-bar-right">
          ${t === 'metrics'
            ? html`<div class="seg" role="group" aria-label="Time range">
                ${RANGES.map((r) => html`<button type="button" class="seg-btn ${this.range === r.id ? 'is-on' : ''}" @click=${() => this.setRange(r.id)}>${r.label}</button>`)}
              </div>`
            : nothing}
          <button type="button" class="btn btn-sm" @click=${() => this.refreshAll()}>${icon('refresh')} Refresh</button>
        </div>
      </div>

      ${this.actionNote ? html`<div class="banner" role="status">${icon('check')} ${this.actionNote}</div>` : nothing}
      ${this.actionErr ? html`<div class="banner banner-offline" role="alert">${icon('warn')} ${this.actionErr}</div>` : nothing}

      ${t === 'metrics'
        ? this.renderAnalytics()
        : t === 'compose'
          ? html`<qse-ocr-compose
              .models=${this.statusRes.state === 'ready' ? Object.values(this.statusRes.data.models) : []}
              @ocr-compose-done=${() => void this.refreshAll()}
            ></qse-ocr-compose>`
          : t === 'pool'
            ? this.renderPool()
            : t === 'config'
              ? this.renderConfig()
              : this.renderTest()}
    </div>`;
  }

  private renderAnalytics(): TemplateResult {
    if (this.metricsRes.state === 'loading') return panel('OCR Metrics', skeleton(5));
    if (this.metricsRes.state === 'error') {
      return panel('OCR Metrics', errorState(this.metricsRes.endpoint, this.metricsRes.message, () => this.refreshMetrics(true)));
    }
    if (this.metricsRes.state !== 'ready') return panel('OCR Metrics', emptyState('No OCR metrics yet'));
    const m = this.metricsRes.data;
    const st = this.statusRes.state === 'ready' ? this.statusRes.data : null;
    const tot = m.totals;
    const errPct = tot.requests ? ((tot.error_requests / tot.requests) * 100).toFixed(1) : '0.0';

    return html`
      ${this.filterModel || this.filterTokenId
        ? html`<div class="ocr-filters">
            <span class="small muted">Active filters:</span>
            ${this.filterTokenId
              ? html`<span class="ocr-chip">token: ${this.filterTokenLabel ?? this.filterTokenId} <button type="button" aria-label="Clear token filter" @click=${() => { this.filterTokenId = null; this.filterTokenLabel = null; void this.refreshMetrics(); }}>×</button></span>`
              : nothing}
            ${this.filterModel
              ? html`<span class="ocr-chip">model: ${this.filterModel} <button type="button" aria-label="Clear model filter" @click=${() => { this.filterModel = null; void this.refreshMetrics(); }}>×</button></span>`
              : nothing}
          </div>`
        : nothing}

      <div class="ocr-stats">
        ${statTile({
          label: 'Documents',
          value: compact(tot.documents),
          sub: html`${m.by_input_type.map((x) => `${x.input_type}: ${x.documents}`).join(' · ') || 'none yet'}`,
        })}
        ${statTile({
          label: 'Pages Processed',
          value: compact(tot.pages),
          sub: tot.avg_pages_per_sec != null ? `${fixed(tot.avg_pages_per_sec, 2)} pages/s avg` : '—',
        })}
        ${statTile({
          label: 'Total Tokens',
          value: compact(tot.total_tokens),
          sub: html`in ${compact(tot.prompt_tokens)} · out ${compact(tot.completion_tokens)}`,
        })}
        ${statTile({
          label: 'Avg / Page',
          value: tot.avg_ms_per_page != null ? ms(tot.avg_ms_per_page) : '—',
          sub: tot.p50_ms != null ? `doc p50 ${ms(tot.p50_ms)} · p95 ${ms(tot.p95_ms ?? tot.p50_ms)}` : 'no timing yet',
        })}
        ${statTile({
          label: 'Active OCR Pool',
          value: st ? `${st.loaded_count} / ${st.max_loaded}` : '—',
          sub: st?.mem_available_gb != null ? `${fixed(st.mem_available_gb, 1)} GB free (floor ${fixed(st.mem_floor_gb, 0)} GB)` : 'gateway status',
        })}
        ${statTile({
          label: 'Errors / Cold Loads',
          value: `${tot.error_requests}`,
          unit: `(${errPct}%)`,
          warn: tot.error_requests > 0,
          sub: `${tot.cold_starts} cold load${tot.cold_starts === 1 ? '' : 's'} · ${fmtBytes(tot.doc_bytes)}`,
        })}
      </div>

      ${panel(
        'Pages & Requests Over Time',
        m.timeline.length ? this.renderTimeline(m.timeline, m.range) : emptyState('No OCR traffic in this window', 'Send a document via POST /v1/ocr, /v1/chat/completions, or the Test OCR tab to populate live metrics.'),
        { sub: `Window: ${m.range} · covers both /v1/ocr and vision /v1/chat/completions traffic` },
      )}

      <div class="ocr-split">
        ${panel(
          'Usage by API Token / Caller',
          m.by_token.length
            ? html`<div class="ocr-tbl-wrap"><table class="ocr-tbl">
                <thead>
                  <tr>
                    <th>Token / Caller</th>
                    <th class="num">Docs</th>
                    <th class="num">Pages</th>
                    <th class="num">Tokens In</th>
                    <th class="num">Tokens Out</th>
                    <th class="num">Avg / Page</th>
                    <th class="num">Errors</th>
                  </tr>
                </thead>
                <tbody>
                  ${m.by_token.map((row) => {
                    const key = row.token_id ?? '__session__';
                    const sel = this.filterTokenId === key;
                    return html`<tr class="is-click ${sel ? 'is-sel' : ''}" @click=${() => this.toggleTokenFilter(row.token_id, row.token_label)}>
                      <td>
                        <b>${row.token_label}</b>
                        ${row.token_last4 ? html` <code class="small">…${row.token_last4}</code>` : nothing}
                        ${row.user ? html`<div class="small muted">${row.user}</div>` : nothing}
                      </td>
                      <td class="num">${row.documents}</td>
                      <td class="num">${row.pages}</td>
                      <td class="num">${compact(row.prompt_tokens)}</td>
                      <td class="num">${compact(row.completion_tokens)}</td>
                      <td class="num">${row.avg_ms_per_page != null ? ms(row.avg_ms_per_page) : '—'}</td>
                      <td class="num ${row.errors ? 'err-ink' : ''}">${row.errors}</td>
                    </tr>`;
                  })}
                </tbody>
              </table></div>`
            : emptyState('No per-token OCR records yet', 'Click any token row once traffic arrives to filter documents by that API token.'),
          { sub: 'Click a row to filter metrics and recent documents by token' },
        )}

        ${panel(
          'Usage by OCR Model',
          m.by_model.length
            ? html`<div class="ocr-tbl-wrap"><table class="ocr-tbl">
                <thead>
                  <tr>
                    <th>Model</th>
                    <th>State</th>
                    <th class="num">Docs</th>
                    <th class="num">Pages</th>
                    <th class="num">Tokens</th>
                    <th class="num">Avg / Page</th>
                    <th class="num">Cold Loads</th>
                  </tr>
                </thead>
                <tbody>
                  ${m.by_model.map((row) => {
                    const live = st?.models[row.model];
                    const sel = this.filterModel === row.model;
                    return html`<tr class="is-click ${sel ? 'is-sel' : ''}" @click=${() => this.toggleModelFilter(row.model)}>
                      <td><code>${row.model}</code></td>
                      <td>
                        ${live?.loaded
                          ? html`<span class="ocr-badge is-ok">Loaded</span>`
                          : live?.loading
                            ? html`<span class="ocr-badge is-warn">Loading</span>`
                            : html`<span class="ocr-badge">Idle</span>`}
                      </td>
                      <td class="num">${row.documents}</td>
                      <td class="num">${row.pages}</td>
                      <td class="num">${compact(row.total_tokens)}</td>
                      <td class="num">${row.avg_ms_per_page != null ? ms(row.avg_ms_per_page) : '—'}</td>
                      <td class="num">${row.cold_starts}${row.avg_load_ms ? html` <span class="muted">(${fixed(row.avg_load_ms / 1000, 1)}s)</span>` : nothing}</td>
                    </tr>`;
                  })}
                </tbody>
              </table></div>`
            : emptyState('No per-model OCR metrics yet'),
          { sub: 'Click a model row to filter metrics and recent documents' },
        )}
      </div>

      ${panel(
        'Recent OCR Documents',
        m.recent.length
          ? html`<div class="ocr-tbl-wrap"><table class="ocr-tbl">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Token / User</th>
                  <th>Model</th>
                  <th>Input</th>
                  <th class="num">Pages</th>
                  <th class="num">Size</th>
                  <th class="num">Tokens</th>
                  <th class="num">Duration</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                ${m.recent.map(
                  (r) => html`<tr>
                    <td class="mono small">${fmtWhen(r.ts_ms)}</td>
                    <td>
                      <span>${r.token_label}</span>
                      ${r.token_last4 ? html` <code class="small">…${r.token_last4}</code>` : nothing}
                    </td>
                    <td><code>${r.model}</code></td>
                    <td>
                      <span class="ocr-badge">${r.input_type}</span>
                      <span class="small muted">${r.endpoint}</span>
                    </td>
                    <td class="num">${r.pages ?? '—'}</td>
                    <td class="num">${fmtBytes(r.doc_bytes)}</td>
                    <td class="num">${r.total_tokens != null ? compact(r.total_tokens) : '—'}</td>
                    <td class="num">
                      ${r.elapsed_ms != null ? ms(r.elapsed_ms) : '—'}
                      ${r.cold_start ? html` <span class="ocr-badge is-warn" title=${`Cold load ${r.load_ms ?? 0} ms`}>cold</span>` : nothing}
                    </td>
                    <td>
                      <span class="ocr-badge ${r.status === 200 ? 'is-ok' : 'is-err'}">${r.status}${r.error_type ? ` · ${r.error_type}` : ''}</span>
                    </td>
                  </tr>`,
                )}
              </tbody>
            </table></div>`
          : emptyState('No recent OCR documents recorded'),
        { sub: `Showing latest ${m.recent.length} document requests (no document content or filenames stored)` },
      )}
    `;
  }

  private renderTimeline(buckets: OcrTimelineBucket[], range: OcrRange): TemplateResult {
    const w = 720;
    const h = 140;
    const padL = 36;
    const padR = 12;
    const padT = 12;
    const padB = 24;
    const innerW = w - padL - padR;
    const innerH = h - padT - padB;
    const maxPages = Math.max(1, ...buckets.map((b) => Math.max(b.pages, b.requests)));
    const step = innerW / Math.max(1, buckets.length);
    const barW = Math.max(4, Math.min(28, step * 0.72));

    return html`<div class="ocr-chart-wrap">
      <svg class="ocr-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="OCR pages over time">
        ${svg`<line class="ocr-chart-axis" x1=${padL} y1=${padT + innerH} x2=${w - padR} y2=${padT + innerH} />`}
        ${svg`<text class="ocr-chart-lbl" x=${padL - 6} y=${padT + 8} text-anchor="end">${maxPages}</text>`}
        ${svg`<text class="ocr-chart-lbl" x=${padL - 6} y=${padT + innerH} text-anchor="end">0</text>`}
        ${buckets.map((b, i) => {
          const val = Math.max(b.pages, b.requests);
          const bh = Math.max(2, (val / maxPages) * innerH);
          const x = padL + i * step + (step - barW) / 2;
          const y = padT + innerH - bh;
          const eh = b.errors ? Math.max(2, (b.errors / maxPages) * innerH) : 0;
          const showLbl = buckets.length <= 8 || i === 0 || i === buckets.length - 1 || i === Math.floor(buckets.length / 2);
          return svg`<g>
            <rect class="ocr-chart-bar" x=${x} y=${y} width=${barW} height=${bh} rx="2">
              <title>${fmtWhen(b.ts_ms)}: ${b.pages} pages, ${b.documents} docs, ${b.errors} errors</title>
            </rect>
            ${eh ? svg`<rect class="ocr-chart-err" x=${x} y=${padT + innerH - eh} width=${barW} height=${eh} rx="1" />` : nothing}
            ${showLbl ? svg`<text class="ocr-chart-lbl" x=${x + barW / 2} y=${h - 6} text-anchor="middle">${fmtShortTime(b.ts_ms, range)}</text>` : nothing}
          </g>`;
        })}
      </svg>
    </div>`;
  }

  private renderPool(): TemplateResult {
    if (this.statusRes.state === 'loading') return panel('On-Demand OCR Worker Pool', skeleton(4));
    if (this.statusRes.state === 'error') {
      return panel('On-Demand OCR Worker Pool', errorState(this.statusRes.endpoint, this.statusRes.message, () => this.refreshStatus(true)));
    }
    if (this.statusRes.state !== 'ready') return panel('On-Demand OCR Worker Pool', emptyState('No OCR status'));
    const st = this.statusRes.data;
    const models = Object.values(st.models);
    const avail = st.mem_available_gb;
    const floor = st.mem_floor_gb;
    const memClass = avail == null ? '' : avail < floor + 4 ? 'is-err' : avail < floor + 12 ? 'is-warn' : '';
    const memPct = avail == null ? 0 : Math.min(100, Math.max(6, (avail / 120) * 100));
    const origin = location.origin;

    return html`
      ${panel(
        'On-Demand Worker Pool',
        html`
          <div class="ocr-stats" style="margin-bottom:14px">
            ${statTile({ label: 'Loaded Slots', value: `${st.loaded_count} / ${st.max_loaded}`, sub: `default: ${st.default_model}` })}
            ${statTile({ label: 'Idle Auto-Unload', value: duration(st.idle_timeout_s), sub: `${Math.round(st.idle_timeout_s)} s after last request` })}
            ${statTile({
              label: 'Host Memory Available',
              value: avail != null ? `${fixed(avail, 1)} GB` : '—',
              warn: avail != null && avail < floor + 8,
              sub: `safety floor: ${fixed(floor, 1)} GB (protects primary LLM)`,
            })}
          </div>
          ${avail != null
            ? html`<div class="ocr-mem-bar" style="margin-bottom:16px">
                <div class="ocr-mem-track"><div class="ocr-mem-fill ${memClass}" style="width:${memPct}%"></div></div>
                <span class="small muted">Memory headroom guard prevents OCR workers from starving the primary chat engine.</span>
              </div>`
            : nothing}
          <div class="ocr-cards">
            ${models.map((m) => this.renderModelCard(m, st.default_model))}
          </div>
        `,
        {
          sub: 'Models load lazily on first API call, evict LRU when slots fill, and unload automatically after idle timeout',
          tools: html`<button type="button" class="btn btn-sm" ?disabled=${this.busyModel !== null || st.loaded_count === 0} @click=${() => this.doUnload()}>
            ${this.busyModel === '__all__' ? 'Unloading…' : 'Unload All Idle'}
          </button>`,
        },
      )}

      ${panel(
        'API Quick Reference',
        html`
          <p class="small muted" style="margin-bottom:10px">Call any OCR model through the standard authenticated TandemApp endpoint using either Mistral-compatible <code>/v1/ocr</code> (PDF or image) or OpenAI <code>/v1/chat/completions</code>:</p>
          <pre class="ocr-code"># Upload PDF or image to /v1/ocr (Mistral-compatible + multipart)
curl -X POST ${origin}/v1/ocr \\
  -H "Authorization: Bearer &lt;YOUR_TANDEM_TOKEN&gt;" \\
  -F "model=${st.default_model}" \\
  -F "file=@document.pdf"

# Standard OpenAI Vision API
curl -X POST ${origin}/v1/chat/completions \\
  -H "Authorization: Bearer &lt;YOUR_TANDEM_TOKEN&gt;" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${st.default_model}","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"data:image/png;base64,..."}}]}]}'</pre>
        `,
        { tools: copyButton(`${origin}/v1/ocr`, 'Copy /v1/ocr URL') },
      )}
    `;
  }

  private renderModelCard(m: OcrModelStatus, defaultModel: string): TemplateResult {
    const disabled = m.enabled === false;
    const stateCls = disabled ? 'is-disabled' : m.loaded ? 'is-loaded' : m.loading ? 'is-loading' : '';
    const busy = this.busyModel === m.id;
    return html`<div class="ocr-card ${stateCls}">
      <div class="ocr-card-head">
        <div>
          <div class="ocr-card-name">${m.label} ${m.id === defaultModel ? html`<span class="ocr-badge">default</span>` : nothing}</div>
          <div class="ocr-card-id">${m.id}</div>
        </div>
        <span class="ocr-card-state ocr-badge ${disabled ? 'is-err' : m.loaded ? 'is-ok' : m.loading ? 'is-warn' : ''}">
          ${disabled ? 'Disabled' : m.loaded ? `Loaded · :${m.port}` : m.loading ? 'Loading…' : 'Unloaded'}
        </span>
      </div>

      <dl class="ocr-kv">
        <div><dt>Est. RAM</dt><dd>${fixed(m.need_gb, 1)} GB</dd></div>
        <div><dt>Parallel slots</dt><dd>${m.parallel}</dd></div>
        <div><dt>In-flight</dt><dd>${m.inflight}</dd></div>
        <div><dt>Load time</dt><dd>${m.load_ms != null ? `${fixed(m.load_ms / 1000, 1)}s` : '—'}</dd></div>
        <div><dt>Idle</dt><dd>${m.idle_s != null ? duration(m.idle_s) : '—'}</dd></div>
        <div><dt>Unload in</dt><dd>${m.unload_in_s != null ? duration(m.unload_in_s) : '—'}</dd></div>
        <div><dt>Pages (uptime)</dt><dd>${m.pages_total ?? 0}</dd></div>
        <div><dt>Avg / page</dt><dd>${m.avg_ms_per_page != null ? ms(m.avg_ms_per_page) : '—'}</dd></div>
      </dl>

      <div class="ocr-card-acts">
        ${m.loaded
          ? html`<button type="button" class="btn btn-sm" ?disabled=${busy || m.inflight > 0} @click=${() => this.doUnload(m.id)}>${busy ? 'Unloading…' : 'Unload'}</button>`
          : html`<button type="button" class="btn btn-sm btn-primary" ?disabled=${busy || disabled} @click=${() => this.doLoad(m.id)}>${busy ? 'Loading…' : 'Preload'}</button>`}
        <button type="button" class="btn btn-ghost btn-sm" @click=${() => { this.testModel = m.id; this.setTab('test'); }}>Test</button>
        <button type="button" class="btn btn-ghost btn-sm" @click=${() => this.setTab('config')}>Configure</button>
      </div>
    </div>`;
  }

  private renderConfig(): TemplateResult {
    if (this.configRes.state === 'loading') return panel('OCR Configuration', skeleton(5));
    if (this.configRes.state === 'error') {
      return panel('OCR Configuration', errorState(this.configRes.endpoint, this.configRes.message, () => this.refreshConfig(true)));
    }
    if (this.configRes.state !== 'ready') return panel('OCR Configuration', emptyState('No OCR configuration'));
    const cfg = this.configRes.data;
    const gw = this.gwDraft ?? cfg.gateway;
    const modelIds = Object.keys(cfg.models);

    const setGw = <K extends keyof OcrGatewayConfig>(k: K, v: OcrGatewayConfig[K]) => {
      this.gwDraft = { ...gw, [k]: v };
    };
    const setMod = <K extends keyof OcrModelConfig>(mid: string, k: K, v: OcrModelConfig[K]) => {
      const cur = this.modelDrafts[mid] ?? cfg.models[mid];
      this.modelDrafts = { ...this.modelDrafts, [mid]: { ...cur, [k]: v } };
    };

    return html`
      ${this.restartRequired.length
        ? html`<div class="banner" role="status">
            ${icon('info')} Worker-spawn settings changed for <b>${this.restartRequired.join(', ')}</b>. Unload to apply on next request.
            <button type="button" class="btn btn-sm" @click=${async () => { for (const m of this.restartRequired) await this.doUnload(m); this.restartRequired = []; }}>Unload now</button>
          </div>`
        : nothing}

      ${panel(
        'Gateway & Pool Settings',
        html`
          <div class="ocr-form">
            <div class="ocr-field">
              <label for="ocr-default-model">Default OCR model</label>
              <select id="ocr-default-model" .value=${gw.default_model} @change=${(e: Event) => setGw('default_model', (e.target as HTMLSelectElement).value)}>
                ${modelIds.map((id) => html`<option value=${id} ?selected=${gw.default_model === id}>${cfg.models[id].label} (${id})</option>`)}
              </select>
              <span class="ocr-hint">Used when a request omits <code>model</code> or sends <code>"default"</code></span>
            </div>

            <div class="ocr-field">
              <label for="ocr-max-loaded">Max co-resident OCR models</label>
              <input id="ocr-max-loaded" type="number" min="1" max="8" step="1" .value=${String(gw.max_loaded)} @input=${(e: Event) => setGw('max_loaded', Number((e.target as HTMLInputElement).value))} />
              <span class="ocr-hint">LRU idle model is evicted when slots fill (1–8)</span>
            </div>

            <div class="ocr-field">
              <label for="ocr-idle-min">Idle unload timeout (minutes)</label>
              <input id="ocr-idle-min" type="number" min="1" max="1440" step="1" .value=${String(Math.round(gw.idle_timeout_s / 60))} @input=${(e: Event) => setGw('idle_timeout_s', Math.max(10, Number((e.target as HTMLInputElement).value) * 60))} />
              <span class="ocr-hint">Currently ${Math.round(gw.idle_timeout_s)} seconds (${duration(gw.idle_timeout_s)})</span>
            </div>

            <div class="ocr-field">
              <label for="ocr-mem-floor">Host memory floor (GB)</label>
              <input id="ocr-mem-floor" type="number" min="0" max="100" step="0.5" .value=${String(gw.mem_floor_gb)} @input=${(e: Event) => setGw('mem_floor_gb', Number((e.target as HTMLInputElement).value))} />
              <span class="ocr-hint">Refuses/evicts OCR workers to preserve LLM headroom</span>
            </div>

            <div class="ocr-field">
              <label for="ocr-max-pages">Max pages per PDF</label>
              <input id="ocr-max-pages" type="number" min="1" max="500" step="1" .value=${String(gw.max_pages)} @input=${(e: Event) => setGw('max_pages', Number((e.target as HTMLInputElement).value))} />
              <span class="ocr-hint">Safety limit per single /v1/ocr request</span>
            </div>

            <div class="ocr-field">
              <label for="ocr-max-mb">Max upload size (MB)</label>
              <input id="ocr-max-mb" type="number" min="1" max="512" step="1" .value=${String(gw.max_doc_mb)} @input=${(e: Event) => setGw('max_doc_mb', Number((e.target as HTMLInputElement).value))} />
              <span class="ocr-hint">Applies to multipart uploads and remote document URLs</span>
            </div>

            <div class="ocr-field">
              <label for="ocr-req-to">Request timeout (seconds)</label>
              <input id="ocr-req-to" type="number" min="10" max="3600" step="10" .value=${String(gw.request_timeout_s)} @input=${(e: Event) => setGw('request_timeout_s', Number((e.target as HTMLInputElement).value))} />
              <span class="ocr-hint">Per-document upstream inference timeout</span>
            </div>

            <div class="ocr-field">
              <label class="ocr-check">
                <input type="checkbox" .checked=${gw.allow_private_urls} @change=${(e: Event) => setGw('allow_private_urls', (e.target as HTMLInputElement).checked)} />
                Allow private / LAN document URLs
              </label>
              <span class="ocr-hint">Keep off unless fetching PDFs from internal LAN hosts</span>
            </div>
          </div>

          <div class="ocr-form-acts">
            <button type="button" class="btn btn-primary btn-sm" ?disabled=${this.savingGw} @click=${() => this.saveGateway()}>
              ${this.savingGw ? 'Saving…' : 'Save Gateway Settings'}
            </button>
            <button type="button" class="btn btn-ghost btn-sm" @click=${() => this.refreshConfig()}>Reset</button>
            <span class="small muted">Changes apply immediately and persist across restarts (operator role or above).</span>
          </div>
        `,
        { sub: cfg.override_path ? `Override file: ${cfg.override_path}` : 'Live gateway policy' },
      )}

      ${panel(
        'Per-Model Settings',
        html`
          <div style="margin-bottom:12px">
            <label class="ocr-check" style="padding-top:0">
              <input type="checkbox" .checked=${this.reloadChanged} @change=${(e: Event) => (this.reloadChanged = (e.target as HTMLInputElement).checked)} />
              Automatically unload idle worker when spawn flags (parallel, drafter, max_len, memory ceiling) change
            </label>
          </div>
          <div style="display:flex;flex-direction:column;gap:14px">
            ${modelIds.map((mid) => {
              const m = this.modelDrafts[mid] ?? cfg.models[mid];
              const saving = this.savingModel === mid;
              return html`<div class="ocr-card ${m.enabled ? (m.loaded ? 'is-loaded' : '') : 'is-disabled'}">
                <div class="ocr-card-head">
                  <div>
                    <div class="ocr-card-name">${m.label}</div>
                    <div class="ocr-card-id">${m.id} · aliases: ${m.aliases.join(', ') || 'none'}</div>
                  </div>
                  <label class="ocr-check" style="padding-top:0;margin-left:auto">
                    <input type="checkbox" .checked=${m.enabled} @change=${(e: Event) => setMod(mid, 'enabled', (e.target as HTMLInputElement).checked)} />
                    Enabled
                  </label>
                </div>

                <div class="ocr-form">
                  <div class="ocr-field">
                    <label>PDF Render DPI</label>
                    <input type="number" min="36" max="600" .value=${String(m.dpi)} @input=${(e: Event) => setMod(mid, 'dpi', Number((e.target as HTMLInputElement).value))} />
                  </div>
                  <div class="ocr-field">
                    <label>Max Edge (px, 0 = native)</label>
                    <input type="number" min="0" max="4096" .value=${String(m.max_edge)} @input=${(e: Event) => setMod(mid, 'max_edge', Number((e.target as HTMLInputElement).value))} />
                  </div>
                  <div class="ocr-field">
                    <label>Default Max Tokens</label>
                    <input type="number" min="64" max="32768" .value=${String(m.default_max_tokens)} @input=${(e: Event) => setMod(mid, 'default_max_tokens', Number((e.target as HTMLInputElement).value))} />
                  </div>
                  <div class="ocr-field">
                    <label>Parallel Slots</label>
                    <input type="number" min="1" max="16" .value=${String(m.parallel)} @input=${(e: Event) => setMod(mid, 'parallel', Number((e.target as HTMLInputElement).value))} />
                  </div>
                  <div class="ocr-field">
                    <label>Drafter</label>
                    <select .value=${m.drafter} @change=${(e: Event) => setMod(mid, 'drafter', (e.target as HTMLSelectElement).value as 'none' | 'lookup' | 'mtp')}>
                      <option value="none" ?selected=${m.drafter === 'none'}>none</option>
                      <option value="lookup" ?selected=${m.drafter === 'lookup'}>lookup (lossless tree)</option>
                      <option value="mtp" ?selected=${m.drafter === 'mtp'}>mtp (speculative)</option>
                    </select>
                  </div>
                  <div class="ocr-field">
                    <label>Reasoning Effort</label>
                    <select .value=${m.reasoning_effort ?? ''} @change=${(e: Event) => setMod(mid, 'reasoning_effort', (e.target as HTMLSelectElement).value || null)}>
                      <option value="" ?selected=${!m.reasoning_effort}>default</option>
                      <option value="off" ?selected=${m.reasoning_effort === 'off'}>off</option>
                      <option value="none" ?selected=${m.reasoning_effort === 'none'}>none</option>
                      <option value="low" ?selected=${m.reasoning_effort === 'low'}>low</option>
                      <option value="medium" ?selected=${m.reasoning_effort === 'medium'}>medium</option>
                      <option value="high" ?selected=${m.reasoning_effort === 'high'}>high</option>
                    </select>
                  </div>
                  <div class="ocr-field">
                    <label>Memory Ceiling (GiB)</label>
                    <input type="number" min="2" max="110" .value=${String(m.mem_ceiling_gib)} @input=${(e: Event) => setMod(mid, 'mem_ceiling_gib', Number((e.target as HTMLInputElement).value))} />
                  </div>
                  <div class="ocr-field">
                    <label class="ocr-check">
                      <input type="checkbox" .checked=${m.strip_markdown_fence} @change=${(e: Event) => setMod(mid, 'strip_markdown_fence', (e.target as HTMLInputElement).checked)} />
                      Strip outer markdown fence
                    </label>
                  </div>
                  <div class="ocr-field is-wide">
                    <label>Default Prompt (blank = model native prompt)</label>
                    <textarea .value=${m.default_prompt} @input=${(e: Event) => setMod(mid, 'default_prompt', (e.target as HTMLTextAreaElement).value)}></textarea>
                  </div>
                </div>

                <div class="ocr-form-acts">
                  <button type="button" class="btn btn-primary btn-sm" ?disabled=${saving} @click=${() => this.saveModel(mid)}>
                    ${saving ? 'Saving…' : `Save ${mid}`}
                  </button>
                </div>
              </div>`;
            })}
          </div>
        `,
        { sub: 'Configure per-model DPI, resolution cap, token budget, concurrency, drafter, and default OCR prompt' },
      )}
    `;
  }

  private renderTest(): TemplateResult {
    const models =
      this.statusRes.state === 'ready'
        ? Object.values(this.statusRes.data.models).filter((m) => m.enabled !== false)
        : [];
    const u = this.testOut?.usage_info;
    const combinedMd = this.testOut?.pages.map((p) => (this.testOut!.pages.length > 1 ? `<!-- Page ${p.index + 1} -->\n${p.markdown}` : p.markdown)).join('\n\n---\n\n') ?? '';

    return html`
      ${panel(
        'Test OCR Document',
        html`
          <form @submit=${(e: Event) => this.runQuickTest(e)}>
            <div class="ocr-form">
              <div class="ocr-field">
                <label for="ocr-test-model">Model</label>
                <select id="ocr-test-model" .value=${this.testModel} @change=${(e: Event) => (this.testModel = (e.target as HTMLSelectElement).value)}>
                  ${models.map((m) => html`<option value=${m.id} ?selected=${this.testModel === m.id}>${m.label} (${m.loaded ? 'warm' : 'loads on demand'})</option>`)}
                </select>
              </div>
              <div class="ocr-field">
                <label for="ocr-test-file">PDF or Image</label>
                <input id="ocr-test-file" type="file" accept=".pdf,image/*" @change=${(e: Event) => {
                  const files = (e.target as HTMLInputElement).files;
                  this.testFile = files?.[0] ?? null;
                }} />
              </div>
              <div class="ocr-field">
                <label for="ocr-test-pages">Pages (optional, e.g. 0-1)</label>
                <input id="ocr-test-pages" type="text" placeholder="all pages" .value=${this.testPages} @input=${(e: Event) => (this.testPages = (e.target as HTMLInputElement).value)} />
              </div>
              <div class="ocr-field">
                <label for="ocr-test-dpi">DPI override (optional)</label>
                <input id="ocr-test-dpi" type="number" min="72" max="600" placeholder="model default" .value=${this.testDpi} @input=${(e: Event) => (this.testDpi = (e.target as HTMLInputElement).value)} />
              </div>
              <div class="ocr-field is-wide">
                <label for="ocr-test-prompt">Prompt override (optional)</label>
                <input id="ocr-test-prompt" type="text" placeholder="Leave blank for model default OCR prompt" .value=${this.testPrompt} @input=${(e: Event) => (this.testPrompt = (e.target as HTMLInputElement).value)} />
              </div>
            </div>

            <div class="ocr-form-acts">
              <button type="submit" class="btn btn-primary btn-sm" ?disabled=${this.testRunning || !this.testFile || !this.testModel}>
                ${this.testRunning ? 'Running OCR…' : 'Run OCR'}
              </button>
              ${this.testFile ? html`<span class="small muted">${this.testFile.name} (${fmtBytes(this.testFile.size)})</span>` : nothing}
            </div>
          </form>
        `,
        { sub: 'Uploads directly to POST /v1/ocr and records into OCR metrics' },
      )}

      ${this.testErr ? html`<div class="banner banner-offline" role="alert">${icon('warn')} ${this.testErr}</div>` : nothing}

      ${this.testOut
        ? panel(
            `Result · ${this.testOut.model}`,
            html`
              ${u
                ? html`<div class="ocr-stats" style="margin-bottom:12px">
                    ${statTile({ label: 'Pages', value: String(u.pages_processed ?? this.testOut.pages.length) })}
                    ${statTile({ label: 'Duration', value: u.elapsed_ms != null ? ms(u.elapsed_ms) : '—', sub: u.cold_start ? `cold load ${ms(u.load_ms ?? 0)}` : 'warm' })}
                    ${statTile({ label: 'Tokens', value: compact(u.total_tokens ?? 0), sub: `in ${compact(u.prompt_tokens ?? 0)} · out ${compact(u.completion_tokens ?? 0)}` })}
                    ${statTile({ label: 'Throughput', value: u.pages_per_sec != null ? `${fixed(u.pages_per_sec, 2)}` : '—', unit: 'pages/s' })}
                  </div>`
                : nothing}
              <pre class="ocr-md-out">${combinedMd}</pre>
            `,
            { tools: copyButton(combinedMd, 'Copy Markdown') },
          )
        : nothing}
    `;
  }
}
