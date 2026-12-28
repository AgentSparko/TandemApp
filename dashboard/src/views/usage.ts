// Usage — a year of tokens at a glance. Hero: tokens this year over the heatmap.
// Stat tiles today / 7 d / 30 d / year with the input-cached-output-reasoning split, trends,
// speed over time, top days, model/client filters kept in the URL hash.
//
// VIS-254: one ledger at a time, said on the page. This server's (/v1/dashboard/*) by default: every
// request that came to it, the ones sent straight to its engine included. TandemApp's controller's
// (/v1/fleet/ledger/*, `?ledger=fleet`): what its gateway relayed, each row with its Spark and
// deployment; a Spark or a deployment picked (the scope bar, or the Spark and Deployment filters
// here) reads it, filtered. A request the gateway relayed to an engine is a row in both ledgers, so
// no figure adds them up. With a fleet, By Spark (views/fleet-scope.ts) always reads the controller's
// ledger: tokens per day stacked by Spark, and each Spark's requests, tokens, kWh and tokens per kWh.
// SRV-733: once the page's own /v1 reaches the controller (the data plane runs through it, the
// fleet store's `gateway`), the controller's ledger is the default, one Spark or many: every client
// request once, with its Spark and deployment; this server's stays a click away (`?ledger=here`).

import { html, nothing, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { api, describeError } from '../api/client';
import type { BackendRef, LedgerSource, Summary, Totals, Usage, UsageBucket } from '../api/types';
import { groupRows, groupWindow, type GroupBy, type GroupRow } from '../lib/usage-groups';
import { onFleet, type FleetState } from '../lib/fleet-state';
import { currentScope, onScope, resolveScope, setScope, type Scope } from '../lib/scope';
import { isFleet, ledgerFor } from '../lib/where';
import { nodeChip } from '../ui/node-chip';
import { loadFleetScope } from './perf-history';
import { compact, dateLong, exact, fixed, money, ms, tps } from '../lib/format';
import { compareRows, relayedBackends } from '../lib/relayed';
import { buildHeatGrid, bucketDayKey, streaks, yearWindow, type HeatGrid, type HeatMetric } from '../lib/heatmap';
import { setParams } from '../lib/router';
import { addDays, browserTz, dayKey, diffDays, todayKey } from '../lib/time';
import { LightElement, type Loadable } from '../ui/base';
import { icon, panel, skeleton, statTile, errorState, emptyState } from '../ui/bits';

/** SEC-28: what a reader without the right `users` sees for another account's username */
const ANOTHER = 'another account';

type Range = '30d' | '90d' | '365d' | 'custom';

const SPLIT: { key: 'uncached' | 'cached' | 'completion' | 'reasoning'; name: string; color: string }[] = [
  { key: 'uncached', name: 'input', color: 'cobalt' },
  { key: 'cached', name: 'cached input', color: 'aqua' },
  { key: 'completion', name: 'output', color: 'orange' },
  { key: 'reasoning', name: 'reasoning', color: 'violet' },
];

function split(t: { prompt_tokens: number; cached_tokens: number; completion_tokens: number; reasoning_tokens: number }) {
  return {
    uncached: Math.max(0, t.prompt_tokens - t.cached_tokens),
    cached: t.cached_tokens,
    completion: Math.max(0, t.completion_tokens - t.reasoning_tokens),
    reasoning: t.reasoning_tokens,
  };
}

function sumBuckets(b: UsageBucket[]): Pick<Totals, 'requests' | 'errors' | 'prompt_tokens' | 'cached_tokens' | 'completion_tokens' | 'reasoning_tokens' | 'total_tokens'> {
  const out = { requests: 0, errors: 0, prompt_tokens: 0, cached_tokens: 0, completion_tokens: 0, reasoning_tokens: 0, total_tokens: 0 };
  for (const x of b) {
    out.requests += x.requests;
    out.errors += x.errors;
    out.prompt_tokens += x.prompt_tokens;
    out.cached_tokens += x.cached_tokens;
    out.completion_tokens += x.completion_tokens;
    out.reasoning_tokens += x.reasoning_tokens;
    out.total_tokens += x.total_tokens;
  }
  return out;
}

@customElement('qse-usage')
export class QseUsage extends LightElement {
  @property({ attribute: false }) summary: Loadable<Summary> = { state: 'loading' };
  @property({ attribute: false }) params: URLSearchParams = new URLSearchParams();
  @state() private usage: Loadable<Usage> = { state: 'loading' };
  @state() private custom: Loadable<Usage> | null = null;
  /** the engine's own year and each relayed backend's (0.11.3), for the comparison table */
  @state() private byBackend: { engine: Usage; relayed: { ref: BackendRef; usage: Usage }[] } | null = null;
  @state() private metric: HeatMetric = 'total_tokens';
  @state() private fleet: FleetState | null = null;
  @state() private scope: Scope = currentScope();
  /** SRV-873: the range's sums per token or per user (accounts on: the ledger names tokens) */
  @state() private groups: { by: GroupBy; rows: GroupRow[] } | null = null;
  @state() private groupBy: GroupBy = 'token';
  /** the controller's summary, for the hero when the page reads its ledger */
  @state() private fleetSummary: Loadable<Summary> = { state: 'loading' };
  private tz = browserTz();
  private lastKey = '';
  private timer: ReturnType<typeof setInterval> | null = null;
  private unsub: (() => void)[] = [];

  connectedCallback(): void {
    super.connectedCallback();
    this.timer = setInterval(() => document.visibilityState === 'visible' && this.load(true), 60_000);
    this.unsub.push(
      onFleet((f) => {
        this.fleet = f;
        this.reloadOnKey();
      }),
      onScope((s) => {
        this.scope = s;
        this.reloadOnKey();
      }),
    );
  }
  disconnectedCallback(): void {
    if (this.timer) clearInterval(this.timer);
    this.unsub.forEach((u) => u());
    this.unsub = [];
    super.disconnectedCallback();
  }

  updated(changed: Map<string, unknown>): void {
    if (changed.has('params')) this.reloadOnKey();
  }
  private reloadOnKey(): void {
    const key = `${this.model}|${this.client}|${this.backend}|${this.user}|${this.token}|${this.internal}|${this.range}|${this.from}|${this.to}|${this.ledger}|${this.node}|${this.deployment}`;
    if (key !== this.lastKey) {
      this.lastKey = key;
      void this.load();
    }
  }

  /** VIS-254: the scope as the fleet knows it (a forgotten Spark reads as All) */
  private get scoped(): Scope {
    return this.fleet ? resolveScope(this.scope, this.fleet) : this.scope;
  }
  /** the Spark or deployment the page is filtered to: the scope's */
  private get node(): string | null {
    return this.scoped.kind === 'node' ? (this.scoped.id ?? null) : null;
  }
  private get deployment(): string | null {
    return this.scoped.kind === 'deployment' ? (this.scoped.id ?? null) : null;
  }
  /** the ledger this page reads: this server's, or the controller's (lib/where.ts ledgerFor) */
  private get ledger(): LedgerSource {
    const picked = this.params.get('ledger') === 'fleet' ? 'fleet' : this.params.get('ledger') === 'here' ? 'here' : null;
    return ledgerFor(this.fleet, this.scoped, picked);
  }
  /** the summary the hero reads: the one of the ledger on the page */
  private get shownSummary(): Loadable<Summary> {
    return this.ledger === 'fleet' ? this.fleetSummary : this.summary;
  }

  private get model() {
    return this.params.get('model');
  }
  private get client() {
    return this.params.get('client');
  }
  /** 1.3: a backend id, or `engine` for the engine's own rows */
  private get backend() {
    return this.params.get('backend');
  }
  private get user() {
    return this.params.get('user');
  }
  /** SRV-873: one API token's rows */
  private get token() {
    return this.params.get('token');
  }
  /** VIS-60: count TandemLLM's own calls too (the router's question to the engine); off by default */
  private get internal() {
    return this.params.get('internal') === '1';
  }
  private get range(): Range {
    const r = this.params.get('range');
    return r === '30d' || r === '365d' || r === 'custom' ? r : '90d';
  }
  private get from() {
    return this.params.get('from');
  }
  private get to() {
    return this.params.get('to');
  }

  private loadSeq = 0;

  private async load(quiet = false): Promise<void> {
    // load() is called directly (updated() on param change, the 60 s interval): a later call
    // supersedes this one, so every read of the params happens before the first await and a
    // response that lands after a param change is discarded instead of showing the old selection.
    const my = ++this.loadSeq;
    const mine = () => my === this.loadSeq;
    const { model, client, backend, user, token, internal, range, from: customFrom, to: customTo, ledger, node, deployment } =
      { model: this.model, client: this.client, backend: this.backend, user: this.user, token: this.token, internal: this.internal, range: this.range, from: this.from, to: this.to, ledger: this.ledger, node: this.node, deployment: this.deployment };
    if (!quiet) this.usage = { state: 'loading' };
    const today = todayKey(this.tz);
    const { from, to } = yearWindow(today);
    if (ledger === 'fleet') {
      api.summary(this.tz, 'fleet').then(
        (d) => mine() && (this.fleetSummary = { state: 'ready', data: d }),
        (e) => mine() && (this.fleetSummary = { state: 'error', endpoint: describeError(e).endpoint, message: describeError(e).message }),
      );
    }
    const where = { ledger, node, deployment, token };
    try {
      const u = await api.usage({ from, to, bucket: 'day', tz: this.tz, model, client, backend, user, internal, ...where });
      if (!mine()) return; // a newer load owns the view now
      this.usage = { state: 'ready', data: u };
      void this.loadGroups(u, mine);
      // the engine against each relayed backend (a cloud model), over the same year and filters
      const rel = backend ? [] : relayedBackends(u);
      if (rel.length) {
        const q = { from, to, bucket: 'day' as const, tz: this.tz, model, client, user, internal, ...where };
        const [engine, ...others] = await Promise.all([api.usage({ ...q, own: true }), ...rel.map((ref) => api.usage({ ...q, backend: ref.id }))]);
        if (!mine()) return;
        this.byBackend = { engine, relayed: rel.map((ref, i) => ({ ref, usage: others[i] })) };
      } else this.byBackend = null;
    } catch (e) {
      if (!mine()) return;
      const d = describeError(e);
      this.usage = { state: 'error', endpoint: d.endpoint, message: d.message };
    }
    if (!mine()) return;
    if (range === 'custom' && customFrom && customTo) {
      this.custom = { state: 'loading' };
      try {
        const u = await api.usage({ from: customFrom, to: customTo, bucket: 'day', tz: this.tz, model, client, backend, user, internal, ...where });
        if (mine()) this.custom = { state: 'ready', data: u };
      } catch (e) {
        if (!mine()) return;
        const d = describeError(e);
        this.custom = { state: 'error', endpoint: d.endpoint, message: d.message };
      }
    } else this.custom = null;
  }

  /** SRV-873: the range's sums per token or per user, when the ledger names tokens */
  private async loadGroups(u: Usage, mine: () => boolean = () => true): Promise<void> {
    if (!u.dimensions.tokens) return void (this.groups = null);
    const by = this.groupBy;
    const w = groupWindow(this.range, this.from, this.to, todayKey(this.tz));
    try {
      const g = await api.usage({ ...w, bucket: 'day', tz: this.tz, model: this.model, client: this.client, backend: this.backend, user: this.user, token: this.token, internal: this.internal, ledger: this.ledger, node: this.node, deployment: this.deployment, group: by });
      if (mine() && by === this.groupBy) this.groups = { by, rows: groupRows(g.groups ?? [], by) };
    } catch {
      if (mine()) this.groups = null;
    }
  }
  private setGroup(by: GroupBy) {
    this.groupBy = by;
    if (this.usage.state === 'ready') void this.loadGroups(this.usage.data);
  }

  private setRange(r: Range) {
    if (r === 'custom') {
      const today = todayKey(this.tz);
      setParams({ range: 'custom', from: this.from ?? addDays(today, -44), to: this.to ?? today });
    } else setParams({ range: r === '90d' ? null : r, from: null, to: null });
  }

  /** The buckets the trend charts show. */
  private chartBuckets(u: Usage): { buckets: UsageBucket[]; note: string } {
    if (this.range === 'custom') {
      if (this.custom?.state === 'ready') return { buckets: this.custom.data.buckets, note: `${dateLong(this.custom.data.from)} – ${dateLong(this.custom.data.to)}` };
      return { buckets: [], note: 'custom range' };
    }
    const n = this.range === '30d' ? 30 : this.range === '90d' ? 90 : 365;
    return { buckets: u.buckets.slice(-n), note: `last ${n} days` };
  }

  render() {
    const filtered = !!(this.model || this.client || this.backend || this.user || this.token || this.internal || this.node || this.deployment);
    const fleet = isFleet(this.fleet);
    if (fleet) void loadFleetScope();
    return html`
      <div class="view view-usage">
        ${this.renderHero(filtered)}
        ${this.renderFilters()}
        ${this.renderLedger()}
        ${this.renderHeatmap()}
        ${this.renderCharts()}
        ${fleet ? html`<qse-usage-fleet .window=${this.byNodeWindow()}></qse-usage-fleet>` : nothing}
        ${this.renderBackends()}
        ${this.renderGroups()}
        ${this.renderTopDays()}
      </div>
    `;
  }

  /** By Spark's period: the range shown, its filters (the controller's ledger) */
  private byNodeWindow() {
    const today = todayKey(this.tz);
    const custom = this.range === 'custom' && this.from && this.to;
    const n = this.range === '30d' ? 30 : this.range === '365d' ? 365 : 90;
    return { from: custom ? (this.from as string) : addDays(today, -(n - 1)), to: custom ? (this.to as string) : today, tz: this.tz, model: this.model, client: this.client, user: this.user, internal: this.internal };
  }

  /** VIS-254: which ledger the numbers above and below come from; a fleet may switch, and so may
   *  a page whose data plane runs through the controller (SRV-733: then the controller's is the
   *  default) */
  private renderLedger(): TemplateResult | typeof nothing {
    const f = this.fleet;
    const ledger = this.ledger;
    const gw = !!f?.gateway;
    // one Spark reads this server's ledger, as before the fleet: nothing to say unless asked for the other
    if (!isFleet(f) && !gw && ledger === 'here') return nothing;
    const forced = this.node || this.deployment;
    const words =
      ledger === 'fleet'
        ? gw
          ? `TandemApp's controller: every request clients sent to this address's /v1, each once with its Spark${forced ? ', filtered to the scope' : ''}. A request sent straight to an engine (the Chat tab's) is in that engine's own ledger, not here.`
          : `TandemApp's controller: the requests its gateway relayed, each with its Spark${forced ? ', filtered to the scope' : ''}. A request sent straight to an engine is in that engine's own ledger, not here.`
        : "this server's: every request that came to it, the ones its proxy relayed and the ones sent straight to its engine. Its own engine's rows name no Spark.";
    return html`<div class="ledger-line small" data-ledger=${ledger}>
      <span class="eyebrow">Ledger</span>
      ${isFleet(f) || gw
        ? html`<div class="seg" role="radiogroup" aria-label="ledger">
            <button type="button" role="radio" class="seg-btn ${ledger === 'here' ? 'is-on' : ''}" aria-checked=${ledger === 'here'} ?disabled=${!!forced} title=${forced ? 'a Spark or a deployment needs the controller’s ledger' : 'this server’s ledger'} @click=${() => setParams({ ledger: gw ? 'here' : null })}>This server</button>
            <button type="button" role="radio" class="seg-btn ${ledger === 'fleet' ? 'is-on' : ''}" aria-checked=${ledger === 'fleet'} @click=${() => setParams({ ledger: gw ? null : 'fleet' })}>TandemApp controller</button>
          </div>`
        : nothing}
      <span class="muted">${words}</span>
    </div>`;
  }

  // ---- hero + stat tiles ------------------------------------------------------------------
  private renderHero(filtered: boolean): TemplateResult {
    const s = this.shownSummary;
    const u = this.usage;
    if (s.state === 'loading' || (filtered && u.state === 'loading')) return html`<section class="hero">${skeleton(2, 'skeleton-hero')}</section>`;
    if (s.state === 'error') return html`<section class="hero">${errorState(s.endpoint, s.message)}</section>`;
    if (s.state === 'empty') return html`<section class="hero">${emptyState('No ledger yet')}</section>`;
    const sum = s.data;
    const today = todayKey(this.tz);

    // Windows: from the summary, or from the filtered usage buckets when a filter is on.
    let windows: { key: string; label: string; t: ReturnType<typeof sumBuckets> }[];
    let year: ReturnType<typeof sumBuckets>;
    let streak = { current: sum.streak.current_days, longest: sum.streak.longest_days, activeDays: sum.windows['365d'].active_days };
    if (filtered && u.state === 'ready') {
      const b = u.data.buckets;
      const win = (n: number) => sumBuckets(b.slice(-n));
      windows = [
        { key: 'today', label: 'Today', t: win(1) },
        { key: '7d', label: '7 days', t: win(7) },
        { key: '30d', label: '30 days', t: win(30) },
        { key: '365d', label: 'Year', t: win(365) },
      ];
      year = win(365);
      streak = streaks(b, today);
    } else {
      windows = [
        { key: 'today', label: 'Today', t: sum.windows.today },
        { key: '7d', label: '7 days', t: sum.windows['7d'] },
        { key: '30d', label: '30 days', t: sum.windows['30d'] },
        { key: '365d', label: 'Year', t: sum.windows['365d'] },
      ];
      year = sum.windows['365d'];
    }
    const ledgerAge = sum.ledger.since ? diffDays(dayKey(Date.parse(sum.ledger.since), this.tz), today) : null;

    return html`
      <section class="hero">
        <div class="hero-main">
          <div class="hero-figure">
            <span class="hero-number num" title=${exact(year.total_tokens) + ' tokens'}>${compact(year.total_tokens, 2)}</span>
            <span class="hero-caption">tokens in the last year${filtered ? html` <em>filtered</em>` : nothing}</span>
          </div>
          <dl class="hero-facts">
            <div><dt>requests</dt><dd class="num">${exact(year.requests)}</dd></div>
            <div><dt>active days</dt><dd class="num">${streak.activeDays}</dd></div>
            <div><dt>current streak</dt><dd class="num">${streak.current}<span class="unit">d</span></dd></div>
            <div><dt>longest streak</dt><dd class="num">${streak.longest}<span class="unit">d</span></dd></div>
            ${this.yearCost() != null ? html`<div data-fact="cost"><dt>cost, priced models</dt><dd class="num" title="at the prices set per model under Backends; models without a price count nothing">${money(this.yearCost())}</dd></div>` : nothing}
          </dl>
        </div>
        <div class="stats" role="list">
          ${windows.map((w) => this.renderWindow(w.key, w.label, w.t))}
        </div>
        ${ledgerAge != null && ledgerAge < 7
          ? html`<p class="note note-info">History starts on ${dateLong(sum.ledger.since as string)} — the ledger is ${ledgerAge === 0 ? 'new today' : `${ledgerAge} day${ledgerAge === 1 ? '' : 's'} old`}; there is no backfill.</p>`
          : nothing}
      </section>
    `;
  }

  private renderWindow(key: string, label: string, t: ReturnType<typeof sumBuckets> & Partial<Totals>): TemplateResult {
    const sp = split(t);
    const total = Math.max(1, sp.uncached + sp.cached + sp.completion + sp.reasoning);
    return html`<div class="stat stat-window" role="listitem" data-window=${key}>
      <div class="stat-label">${label}</div>
      <div class="stat-value"><span class="num" title=${exact(t.total_tokens) + ' tokens'}>${compact(t.total_tokens)}</span><span class="stat-unit">tokens</span></div>
      <div class="stat-sub"><span class="num">${exact(t.requests)}</span> requests${(t.errors ?? 0) > 0 || (t.refused ?? 0) > 0 ? html` <span class="stat-err"><span class="num">${(t.errors ?? 0) + (t.refused ?? 0)}</span> failed</span>` : nothing}</div>
      <div class="split" role="img" aria-label=${SPLIT.map((s) => `${s.name} ${exact(sp[s.key])}`).join(', ')}>
        ${SPLIT.map((s) => (sp[s.key] > 0 ? html`<span class="split-seg" style="width:${(sp[s.key] / total) * 100}%;background:var(--series-${s.color})" title="${s.name} ${exact(sp[s.key])}"></span>` : nothing))}
      </div>
      <div class="split-legend">
        ${SPLIT.map((s) => html`<span><i class="swatch" style="background:var(--series-${s.color})"></i>${s.name} <b class="num">${compact(sp[s.key])}</b></span>`)}
      </div>
    </div>`;
  }

  /** 1.3: the year's cost at the models' prices; null when no row had a price */
  private yearCost(): number | null {
    if (this.usage.state !== 'ready') return null;
    const c = this.usage.data.totals.cost_micros;
    return c == null ? null : c;
  }

  // ---- filters --------------------------------------------------------------------------
  private renderFilters(): TemplateResult {
    const dims: Usage['dimensions'] = this.usage.state === 'ready' ? this.usage.data.dimensions : { models: [], clients: [] };
    const chips: TemplateResult[] = [];
    if (this.model) chips.push(html`<button class="chip" @click=${() => setParams({ model: null })}>model ${this.model} ${icon('x')}</button>`);
    if (this.client) {
      const c = dims.clients.find((x) => x.id === this.client);
      chips.push(html`<button class="chip" @click=${() => setParams({ client: null })}>client ${c?.label ?? this.client} ${icon('x')}</button>`);
    }
    if (this.backend) {
      const b = dims.backends?.find((x) => x.id === this.backend);
      chips.push(html`<button class="chip" @click=${() => setParams({ backend: null })}>backend ${b?.label ?? this.backend} ${icon('x')}</button>`);
    }
    if (this.user) chips.push(html`<button class="chip" @click=${() => setParams({ user: null })}>user ${this.user} ${icon('x')}</button>`);
    if (this.token) chips.push(html`<button class="chip" @click=${() => setParams({ token: null })}>token ${dims.tokens?.find((t) => t.id === this.token)?.label ?? this.token} ${icon('x')}</button>`);
    if (this.internal) chips.push(html`<button class="chip" @click=${() => setParams({ internal: null })}>with internal calls ${icon('x')}</button>`);
    const f = this.fleet;
    const node = this.node ? f?.nodes.find((n) => n.id === this.node) : null;
    if (node) chips.push(html`<button class="chip" data-chip="node" @click=${() => setScope({ kind: 'all' })}>Spark ${nodeChip(node, { status: false })} ${icon('x')}</button>`);
    const dep = this.deployment ? f?.deployments.find((d) => d.id === this.deployment) : null;
    if (dep) chips.push(html`<button class="chip" data-chip="deployment" @click=${() => setScope({ kind: 'all' })}>deployment ${dep.name} ${icon('x')}</button>`);
    return html`<div class="toolbar" role="group" aria-label="filters and range">
      <label class="field">
        <span>Metric</span>
        <select @change=${(e: Event) => (this.metric = (e.target as HTMLSelectElement).value as HeatMetric)} .value=${this.metric}>
          <option value="total_tokens">total tokens</option>
          <option value="completion_tokens">output tokens</option>
          <option value="requests">requests</option>
        </select>
      </label>
      <label class="field">
        <span>Model</span>
        <select @change=${(e: Event) => setParams({ model: (e.target as HTMLSelectElement).value || null })} .value=${this.model ?? ''}>
          <option value="">all</option>
          ${dims.models.map((m) => html`<option value=${m} ?selected=${m === this.model}>${m}</option>`)}
        </select>
      </label>
      <label class="field">
        <span>Client</span>
        <select @change=${(e: Event) => setParams({ client: (e.target as HTMLSelectElement).value || null })} .value=${this.client ?? ''}>
          <option value="">all</option>
          ${dims.clients.map((c) => html`<option value=${c.id} ?selected=${c.id === this.client}>${c.label ?? c.id} (${c.kind})</option>`)}
        </select>
      </label>
      ${dims.backends?.length
        ? html`<label class="field" data-filter="backend">
            <span>Backend</span>
            <select @change=${(e: Event) => setParams({ backend: (e.target as HTMLSelectElement).value || null })} .value=${this.backend ?? ''}>
              <option value="">all</option>
              ${dims.backends.map((b) => html`<option value=${b.id} ?selected=${b.id === this.backend}>${b.label ?? b.id}</option>`)}
            </select>
          </label>`
        : nothing}
      ${dims.users?.length
        ? html`<label class="field" data-filter="user">
            <span>User</span>
            <select @change=${(e: Event) => setParams({ user: (e.target as HTMLSelectElement).value || null })} .value=${this.user ?? ''}>
              <option value="">all</option>
              ${dims.users.map((u) => html`<option value=${u} ?selected=${u === this.user} ?disabled=${u === ANOTHER}>${u}</option>`)}
            </select>
          </label>`
        : nothing}
      ${dims.tokens?.length
        ? html`<label class="field" data-filter="token">
            <span>Token</span>
            <select @change=${(e: Event) => setParams({ token: (e.target as HTMLSelectElement).value || null })} .value=${this.token ?? ''}>
              <option value="">all</option>
              ${dims.tokens.map((t) => html`<option value=${t.id} ?selected=${t.id === this.token}>${t.label ?? t.id}${t.owner ? ` (${t.owner})` : ''}</option>`)}
            </select>
          </label>`
        : nothing}
      ${isFleet(f)
        ? html`<label class="field" data-filter="node">
              <span>Spark</span>
              <select @change=${(e: Event) => {
                const v = (e.target as HTMLSelectElement).value;
                setScope(v ? { kind: 'node', id: v } : { kind: 'all' });
              }} .value=${this.node ?? ''}>
                <option value="">all</option>
                ${f.nodes.map((n) => html`<option value=${n.id} ?selected=${n.id === this.node}>${n.alias}</option>`)}
              </select>
            </label>
            <label class="field" data-filter="deployment">
              <span>Deployment</span>
              <select @change=${(e: Event) => {
                const v = (e.target as HTMLSelectElement).value;
                setScope(v ? { kind: 'deployment', id: v } : { kind: 'all' });
              }} .value=${this.deployment ?? ''}>
                <option value="">all</option>
                ${f.deployments.map((d) => html`<option value=${d.id} ?selected=${d.id === this.deployment}>${d.name}</option>`)}
              </select>
            </label>`
        : nothing}
      <label class="switch" data-filter="internal" title="TandemLLM's own calls to itself (the router's question to the engine). Off: Usage counts what clients sent.">
        <input type="checkbox" .checked=${this.internal} @change=${(e: Event) => setParams({ internal: (e.target as HTMLInputElement).checked ? '1' : null })} />
        <span>show internal</span>
      </label>
      <div class="seg" role="radiogroup" aria-label="range">
        ${(['30d', '90d', '365d', 'custom'] as Range[]).map(
          (r) => html`<button role="radio" aria-checked=${this.range === r} class="seg-btn ${this.range === r ? 'is-on' : ''}" @click=${() => this.setRange(r)}>${r === 'custom' ? 'custom' : r.replace('d', ' d')}</button>`,
        )}
      </div>
      ${this.range === 'custom'
        ? html`<label class="field"><span>From</span><input type="date" .value=${this.from ?? ''} max=${todayKey(this.tz)} @change=${(e: Event) => setParams({ from: (e.target as HTMLInputElement).value })} /></label>
            <label class="field"><span>To</span><input type="date" .value=${this.to ?? ''} max=${todayKey(this.tz)} @change=${(e: Event) => setParams({ to: (e.target as HTMLInputElement).value })} /></label>`
        : nothing}
      ${chips.length ? html`<div class="chips">${chips}</div>` : nothing}
    </div>`;
  }

  // ---- heatmap --------------------------------------------------------------------------
  private renderHeatmap(): TemplateResult {
    const body = (() => {
      const u = this.usage;
      if (u.state === 'loading') return skeleton(4, 'skeleton-heat');
      if (u.state === 'error') return errorState(u.endpoint, u.message, () => this.load());
      if (u.state === 'empty') return emptyState('No usage recorded yet');
      const today = todayKey(this.tz);
      const grid: HeatGrid = buildHeatGrid(u.data.buckets, { from: u.data.from, to: u.data.to, metric: this.metric, today });
      const label = this.metric === 'requests' ? 'requests' : this.metric === 'completion_tokens' ? 'output tokens' : 'tokens';
      const active = u.data.buckets.filter((b) => b.requests > 0).length;
      return html`<qse-heatmap .grid=${grid} .metricLabel=${label} .cell=${12} .gap=${3}></qse-heatmap>
        <p class="panel-foot">${active} active day${active === 1 ? '' : 's'} of ${u.data.buckets.length}; colour steps are quantiles of the non-zero days, so a quiet month still shows its shape. Days are local (${u.data.tz}).</p>`;
    })();
    const metricName = this.metric === 'requests' ? 'Requests per day' : this.metric === 'completion_tokens' ? 'Output tokens per day' : 'Tokens per day';
    return panel(metricName, body, { sub: 'the last 365 days, Monday first, today outlined', cls: 'panel-heat', id: 'heatmap' });
  }

  // ---- charts ---------------------------------------------------------------------------
  private renderCharts(): TemplateResult {
    const u = this.usage;
    if (u.state !== 'ready') return html`<div class="grid-2">${panel('Tokens per day', u.state === 'loading' ? skeleton(3) : nothing)}${panel('Requests per day', u.state === 'loading' ? skeleton(3) : nothing)}</div>`;
    const c = this.custom;
    if (this.range === 'custom' && c && c.state !== 'ready') {
      return html`<div class="grid-2">${panel('Tokens per day', c.state === 'loading' ? skeleton(3) : c.state === 'error' ? errorState(c.endpoint, c.message) : nothing)}</div>`;
    }
    const activeUsage = this.range === 'custom' && c && c.state === 'ready' ? c.data : u.data;
    const { buckets, note } = this.chartBuckets(u.data);
    const labels = buckets.map((b) => {
      const d = bucketDayKey(b);
      return buckets.length > 120 ? d.slice(0, 7) : d.slice(5);
    });
    const spl = buckets.map((b) => split(b));
    const thinkingReqs = activeUsage.totals.thinking_requests ?? 0;
    const totalReasoningTok = activeUsage.totals.reasoning_tokens ?? 0;
    const unsplitReasoning = thinkingReqs > 0 && (totalReasoningTok === 0 || (thinkingReqs >= 5 && totalReasoningTok < thinkingReqs));
    const reasoningWindow = this.range === 'custom' ? 'in this range' : 'in the last 365 days';
    const fmtTok = (v: number) => compact(v);
    return html`
      <div class="grid-2">
        ${panel(
          'Tokens per day',
          html`<qse-bars
              .series=${SPLIT.map((s) => ({ name: s.name, color: s.color as never, values: spl.map((x) => x[s.key]) }))}
              .labels=${labels}
              .format=${fmtTok}
              unit="tok"
              .height=${220}
              aria-label="tokens per day, split by input, cached input, output and reasoning"
            ></qse-bars>
            ${unsplitReasoning
              ? html`<p class="panel-foot xs muted" data-unsplit-reasoning>${exact(thinkingReqs)} thinking request${thinkingReqs === 1 ? '' : 's'} ran ${reasoningWindow}, but the upstream usage payload omitted <code>completion_tokens_details.reasoning_tokens</code> — reasoning tokens are included in output.</p>`
              : nothing}`,
          { sub: note, id: 'chart-tokens' },
        )}
        ${panel(
          'Requests per day',
          html`<qse-ribbon .series=${[{ name: 'requests', color: 'cobalt', values: buckets.map((b) => b.requests) }]} .labels=${labels} .format=${(v: number) => exact(v)} .height=${220} aria-label="requests per day"></qse-ribbon>`,
          { sub: note, id: 'chart-requests' },
        )}
        ${panel(
          'Decode speed',
          html`<qse-ribbon
            .series=${[{ name: 'p50', color: 'cobalt', values: buckets.map((b) => b.decode_tps_p50), band: buckets.map((b) => b.decode_tps_p90), bandName: 'p90' }]}
            .labels=${labels}
            .format=${(v: number) => String(Math.round(v))}
            unit="tok/s"
            .height=${200}
            aria-label="decode tokens per second, p50 and p90 per day"
          ></qse-ribbon>`,
          { sub: 'tok/s per day, p50 and p90; replays and errors excluded', id: 'chart-decode' },
        )}
        ${panel(
          'Time to first token',
          html`<qse-ribbon
            .series=${[{ name: 'p50', color: 'orange', values: buckets.map((b) => b.ttft_ms_p50), band: buckets.map((b) => b.ttft_ms_p90), bandName: 'p90' }]}
            .labels=${labels}
            .format=${(v: number) => ms(v)}
            log
            .height=${200}
            aria-label="time to first token, p50 and p90 per day, log scale"
          ></qse-ribbon>`,
          { sub: 'per day, p50 and p90, log scale', id: 'chart-ttft' },
        )}
      </div>
    `;
  }

  // ---- the engine against the relayed backends ------------------------------------------
  private renderBackends(): TemplateResult | typeof nothing {
    const bb = this.byBackend;
    if (!bb) return nothing;
    const rows = compareRows(bb.engine, bb.relayed);
    return panel(
      'Engine and relayed backends',
      html`<div class="table-scroll"><table class="table table-backends" data-testid="backend-compare">
          <thead><tr><th>Backend</th><th class="num-col">Requests</th><th class="num-col">Prompt</th><th class="num-col">Cached</th><th class="num-col">Output</th><th class="num-col">Decode p50</th><th class="num-col">TTFT p50</th><th class="num-col">Cost</th></tr></thead>
          <tbody>
            ${rows.map(
              (r) => html`<tr data-backend=${r.id}>
                <td class="cell-wrap">${r.name}${r.kind !== 'engine' ? html` <span class="muted">${r.kind}</span>` : nothing}</td>
                <td class="num-col num">${exact(r.requests)}</td>
                <td class="num-col num" title=${exact(r.prompt)}>${compact(r.prompt)}</td>
                <td class="num-col num" title=${exact(r.cached)}>${compact(r.cached)}</td>
                <td class="num-col num" title=${exact(r.completion)}>${compact(r.completion)}</td>
                <td class="num-col num">${r.decodeP50 == null ? '—' : `${fixed(r.decodeP50, 1)} tok/s`}</td>
                <td class="num-col num">${ms(r.ttftP50)}</td>
                <td class="num-col num">${r.own ? '—' : money(r.cost)}</td>
              </tr>`,
            )}
          </tbody>
        </table></div>`,
      { sub: "the last year, per backend: the engine's own requests and each one the proxy relayed (a cloud model's TTFT holds the network and its queue)", id: 'backends' },
    );
  }

  // ---- SRV-873: per token, per user ------------------------------------------------------
  private renderGroups(): TemplateResult | typeof nothing {
    const g = this.groups;
    if (!g) return nothing;
    const seg = (by: GroupBy, label: string) => html`<button type="button" class="seg-btn ${g.by === by ? 'is-on' : ''}" aria-pressed=${g.by === by} data-group=${by} @click=${() => this.setGroup(by)}>${label}</button>`;
    return panel(
      g.by === 'token' ? 'By token' : 'By user',
      g.rows.length
        ? html`<div class="table-scroll"><table class="table" data-testid="usage-groups">
            <thead><tr><th>${g.by === 'token' ? 'Token' : 'User'}</th><th class="num-col">Requests</th><th class="num-col">Refused</th><th class="num-col">Tokens</th><th class="num-col">Cost</th></tr></thead>
            <tbody>${g.rows.map(
              (r) => html`<tr data-key=${r.key ?? ''}>
                <td class="cell-wrap">${r.key != null && g.by === 'token' ? html`<a href="#/usage?token=${encodeURIComponent(r.key)}" @click=${(e: Event) => (e.preventDefault(), setParams({ token: r.key }))}>${r.name}</a>` : r.name}${r.sub ? html` <span class="muted">${r.sub}</span>` : nothing}</td>
                <td class="num-col num">${exact(r.requests)}</td><td class="num-col num">${exact(r.refused)}</td>
                <td class="num-col num" title=${exact(r.tokens)}>${compact(r.tokens)}</td><td class="num-col num">${money(r.cost)}</td>
              </tr>`,
            )}</tbody></table></div>`
        : emptyState('No requests in this range'),
      { sub: 'the range of the charts, each sum the ledger’s rows', id: 'usage-groups', tools: html`<div class="seg" role="group" aria-label="Group by">${seg('token', 'Token')}${seg('user', 'User')}</div>` },
    );
  }

  // ---- top days -------------------------------------------------------------------------
  private renderTopDays(): TemplateResult {
    const u = this.usage;
    const body = (() => {
      if (u.state === 'loading') return skeleton(5);
      if (u.state !== 'ready') return nothing;
      const dims = u.data.dimensions.clients;
      if (u.data.top_days.length === 0) return emptyState('No days with usage in the last year');
      return html`<table class="table table-top">
        <thead><tr><th>Day</th><th class="num-col">Tokens</th><th class="num-col">Requests</th><th>Top client</th></tr></thead>
        <tbody>
          ${u.data.top_days.map((d) => {
            const c = dims.find((x) => x.id === d.top_client);
            return html`<tr>
              <td>${dateLong(d.date)}</td>
              <td class="num-col num" title=${exact(d.total_tokens)}>${compact(d.total_tokens)}</td>
              <td class="num-col num">${exact(d.requests)}</td>
              <td class="cell-wrap">${c ? html`${c.label ?? c.id}${c.label !== c.kind ? html` <span class="muted">${c.kind}</span>` : nothing}` : (d.top_client ?? '—')}</td>
            </tr>`;
          })}
        </tbody>
      </table>`;
    })();
    return panel('Top days', body, { sub: 'the ten heaviest days of the last year', id: 'top-days' });
  }
}

export { tps as _tps };
