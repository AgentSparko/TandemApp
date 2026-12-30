// <qse-hardware>: every metric of every Spark (VIS-248, concept §5 and §8.4, the v3 prototype's
// Hardware). Scope All (or a deployment's members): a matrix, one panel per metric group with a cell
// per Spark (its value now; a click scopes the page to that Spark and opens its sheet at the group)
// and the chart with Total · Stacked · Lines · Split · Table, each aggregated with its own operation;
// below a group what the newest samples add (memory split, cores, mounts and NVMe, interfaces, fabric
// ports with RDMA, thermal zones and fans). Scope one Spark: its full sheet (the memory split with
// the ceiling and the peak, its engines, its limits, every chart). Last the Host: the machine the
// controller runs on, the controller's own process and the RTT to each Spark. A field the board does
// not expose says so; history before the store began is a gap, never a line to zero. Today's System
// page stays below Hardware (#/hardware/system). The right sidebar: the node inspector.

import { html, nothing, type TemplateResult } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { fleet, isSpark, METRICS, sparksOf, type FleetHost, type FleetNode, type FleetSample, type MetricKey, type MetricSeries, type NodeMemory, type NodeSample } from '../../api/fleet';
import type { ChartEvent } from '../../charts/fleet-chart';
import '../../charts/fleet-chart';
import type { ChartMode, NodeSeries } from '../../charts/modes';
import { refreshContext, type ContextContent } from '../../lib/context';
import { absentWhy, aggregateNow, HW_GROUPS, holdWords, lastValue, NOT_EXPOSED, noSamples, type HwGroup } from '../../lib/monitor';
import { parseHash, setParams, type View } from '../../lib/router';
import { scopeParams, scopeSource } from '../../lib/scope';
import { gpuRuntimeBadge, gpuSourceBadge, isStandbyNode, mergeNodeGpus, summarizeNodeHardware } from '../../lib/sparks';
import { nodeChip, STATUS_GLYPH } from '../../ui/node-chip';
import { MonitorPage } from './base';
import { fmt, gpuCards, inspector, memBar, memLegend, span, typeBadge, vramBar } from './bits';
import { chartEvents, fromFleet } from './data';

const SAMPLES_ABSENT = 'This controller does not give a Spark’s newest sample yet (per core, mounts and NVMe, interfaces, fabric ports, zones and fans); a newer TandemApp does (GET /v1/fleet/nodes/{id}/sample).';

@customElement('qse-hardware')
export class QseHardware extends MonitorPage {
  protected readonly view: View = 'hardware';
  @state() private series: Partial<Record<MetricKey, MetricSeries>> = {};
  @state() private samples: Record<string, FleetSample | 'absent'> = {};
  @state() private memory: NodeMemory[] = [];
  @state() private host: FleetHost | 'absent' | null = null;
  @state() private rtt: MetricSeries | null = null;
  @state() private marks: ChartEvent[] = [];
  @state() private depNow: Record<string, { tps: number | null; req: number | null }> = {};
  @state() private inspected: string | null = null;
  private focused = '';

  protected scopeChanged(): void {
    this.series = {};
  }

  /** the Spark whose sheet shows: the scope's, or a fleet of one's only Spark (it has no scope to pick) */
  private get sheetNode(): FleetNode | null {
    const f = this.fleetState;
    if (!f) return null;
    const sc = this.resolved;
    if (sc.kind === 'node') return f.nodes.find((n) => n.id === sc.id) ?? null;
    const sp = sparksOf(f.nodes);
    return sp.length === 1 && sc.kind === 'all' ? sp[0] : null;
  }

  protected async load(isCurrent: () => boolean): Promise<void> {
    const s = this.resolved;
    const sheet = this.sheetNode;
    const src = sheet ? `node:${sheet.id}` : scopeSource(s);
    const nodes = sparksOf(this.inScope);
    const one = !!sheet;
    const metrics = one ? (Object.keys(METRICS) as MetricKey[]) : HW_GROUPS.map((g) => g.metric);
    const [answers, samples, mem, host, rtt] = await Promise.all([
      Promise.all(metrics.map((m) => fleet.metrics({ source: src, metric: m, range: s.range }).catch(() => null))),
      Promise.all(nodes.map((n) => fromFleet(() => fleet.sample(n.id)).catch(() => 'absent' as const))),
      fleet.memory().catch(() => null),
      fromFleet(() => fleet.host()).catch(() => null),
      fleet.metrics({ source: 'all', metric: 'rtt', range: s.range }).catch(() => null),
    ]);
    const deps = sheet ? (this.fleetState?.deployments ?? []).filter((d) => d.members.includes(sheet.id)) : [];
    const depNow = Object.fromEntries(
      await Promise.all(
        deps.map(async (d) => {
          const [t, r] = await Promise.all(['tps', 'req'].map((m) => fleet.metrics({ source: `deployment:${d.id}`, metric: m as MetricKey, range: '5m' }).catch(() => null)));
          const v = (x: MetricSeries | null) => (x ? aggregateNow(x.series.filter((y) => y.node === sheet!.id).map((y) => ({ v: lastValue(y.values) })), 'sum') : null);
          return [d.id, { tps: v(t), req: v(r) }] as const;
        }),
      ),
    );
    const first = answers.find((a): a is MetricSeries => !!a);
    const marks = first ? await chartEvents(first.t0).catch(() => []) : [];
    if (!isCurrent()) return;
    this.series = Object.fromEntries(metrics.map((m, i) => [m, answers[i]]).filter(([, a]) => a));
    this.samples = Object.fromEntries(nodes.map((n, i) => [n.id, samples[i]]));
    if (mem) this.memory = mem.nodes;
    this.host = host;
    this.rtt = rtt;
    this.marks = marks;
    this.depNow = depNow;
    refreshContext();
  }

  updated(): void {
    // a cell's click or a link (?focus=temp, ?focus=host) scrolls to its group once
    const focus = parseHash().params.get('focus');
    // once the figures are in: the groups above have their height then
    if (!focus || focus === this.focused || !Object.keys(this.series).length || !this.host) return;
    const el = this.querySelector<HTMLElement>(`#hw-${CSS.escape(focus)}`);
    if (!el) return;
    this.focused = focus;
    setParams({ focus: null });
    // after the charts drew at their height
    setTimeout(() => {
      el.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      el.classList.add('is-focus');
      setTimeout(() => el.classList.remove('is-focus'), 1600);
    }, 250);
  }

  private sample(id: string): NodeSample | null {
    const x = this.samples[id];
    return x && x !== 'absent' ? x.sample : null;
  }
  /** why a Spark's series is empty: the newest sample says, else what its other figures say */
  private why(metric: MetricKey, n: FleetNode): string {
    const others = (['power', 'temp', 'mem', 'cpu'] as MetricKey[]).some((k) => this.series[k]?.series.some((x) => x.node === n.id && x.values.some((v) => v != null)));
    return absentWhy(metric, n, this.sample(n.id), this.hostNode(), others);
  }
  private hostNode(): string | null {
    return this.host && this.host !== 'absent' ? this.host.node : null;
  }

  /** a cell of the matrix: the Spark scopes the page and opens its sheet at this group */
  private toSheet(id: string, group: string): void {
    setParams({ ...scopeParams({ ...this.scope, kind: 'node', id }), focus: group });
  }

  private nodeSeries(m: MetricSeries): NodeSeries[] {
    const nodes = this.fleetState?.nodes ?? [];
    return m.series.map((s) => {
      const n = nodes.find((x) => x.id === s.node);
      return { id: s.node, alias: n?.alias ?? s.node, colour: n?.colour ?? 1, values: s.values };
    });
  }

  private chart(id: string, m: MetricSeries | undefined, mode: ChartMode, height: number): TemplateResult {
    if (!m) return html`<div class="skeleton" style=${`height:${height}px`}></div>`;
    const info = METRICS[m.metric];
    return html`<qse-fleet-chart chart-id=${`hw-${id}`} .series=${this.nodeSeries(m)} agg=${m.agg} unit=${m.unit} .t0=${m.t0} .step=${m.step_s} .decimals=${info.decimals} .cap=${m.cap} .max=${info.max ?? null} .events=${this.marks} mode=${mode} .height=${height} aria-label=${`${info.label} over ${m.range}`}></qse-fleet-chart>`;
  }

  // ---- what a group's samples add ----------------------------------------------------------------
  private extra(kind: NonNullable<HwGroup['extra']>, nodes: FleetNode[], one: boolean): TemplateResult {
    const row = (n: FleetNode, body: TemplateResult) => html`<div class="hw-x-row">${one ? nothing : nodeChip(n, { status: false })}<div class="hw-x-body">${body}</div></div>`;
    const rows = nodes.map((n) => {
      const s = this.sample(n.id);
      const x = this.samples[n.id];
      if (x === 'absent') return nothing;
      if (!s) return row(n, html`<span class="muted small">${x?.note ?? 'no sample'}</span>`);
      switch (kind) {
        case 'gpu': {
          const g = s.gpus ?? [];
          if (!g.length) return row(n, html`<span class="muted small">no GPU in the sample</span>`);
          return row(
            n,
            html`<div class="hw-gpu-rows">${g.map((x, idx) => {
              const rt = gpuRuntimeBadge(x, n.inventory.cuda);
              const src = gpuSourceBadge(x.source, x.memory_source);
              const vram =
                x.memory_unified === true
                  ? 'Unified'
                  : x.vram_total_gib != null && x.vram_total_gib > 0
                    ? `VRAM ${x.vram_used_gib != null ? `${fmt(x.vram_used_gib, 1)} / ` : ''}${fmt(x.vram_total_gib, 1)} GiB${x.memory_source ? ` (${x.memory_source.toUpperCase()})` : ''}`
                    : null;
              return html`<span class="small hw-gpu-item" data-gpu-index=${x.index ?? idx}>
                <b>${g.length > 1 ? `GPU ${x.index ?? idx} · ` : ''}${x.name ?? 'GPU'}</b>
                ${rt ? html` <span class="hw-pill">${rt}</span>` : nothing}
                ${src ? html` <span class="hw-pill muted">${src}</span>` : nothing}
                ${vram ? html` <span class="hw-pill num">${vram}</span>` : nothing}
                ${x.util != null ? html` · util <span class="num">${fmt(x.util)} %</span>` : nothing}
                ${x.temp_c != null ? html` · <span class="num">${fmt(x.temp_c)} °C</span>` : nothing}
                ${x.power_w != null ? html` · <span class="num">${fmt(x.power_w)} W</span>` : nothing}
                ${x.enc != null || x.dec != null ? html` · enc <span class="num">${x.enc == null ? NOT_EXPOSED : `${fmt(x.enc)} %`}</span> · dec <span class="num">${x.dec == null ? NOT_EXPOSED : `${fmt(x.dec)} %`}</span>` : nothing}
                ${x.throttled != null
                  ? html` · clock events ${x.throttle?.filter((r) => r !== 'gpu_idle').length ? html`<span class="warn-ink">${x.throttle.filter((r) => r !== 'gpu_idle').map((r) => r.replace(/_/g, ' ')).join(', ')}</span>` : html`<span class="ok-ink">none</span>`}`
                  : nothing}
              </span>`;
            })}</div>`,
          );
        }
        case 'mem': {
          const m = this.memory.find((x) => x.node === n.id);
          const vramTotal = s.memory?.vram_total ?? m?.vram_total ?? null;
          const vramUsed = s.memory?.vram_used ?? m?.vram_used ?? null;
          const isDiscrete = s.memory?.unified === false || (vramTotal != null && vramTotal > 0);
          return row(
            n,
            html`${isDiscrete && vramTotal != null && vramTotal > 0
                ? html`<div class="hw-vram-line" data-hw-vram>
                    <span class="xs muted">Discrete VRAM</span>
                    <span class="xs num">${vramUsed != null ? `${fmt(vramUsed, 1)} / ` : ''}${fmt(vramTotal, 1)} GiB</span>
                    ${vramBar(vramUsed, vramTotal, true)}
                  </div>`
                : nothing}
              ${memBar(m, true)}
              <span class="xs muted num">${isDiscrete ? 'Host RAM · ' : ''}${s.memory?.available != null ? `MemAvailable ${fmt(s.memory.available, 1)} GiB` : ''}${s.memory?.swap_total != null ? ` · swap ${fmt(s.memory.swap_used ?? 0, 1)} of ${fmt(s.memory.swap_total, 0)} GiB` : ''}</span>`,
          );
        }
        case 'cores': {
          const cores = s.cpu?.cores ?? [];
          if (!cores.length) return row(n, html`<span class="muted small">per core: ${NOT_EXPOSED}</span>`);
          const perf = cores.filter((c) => c.kind === 'performance').length;
          return row(
            n,
            html`<div class="cores" role="img" aria-label=${`${n.alias}: ${cores.length} cores`} style=${`--n:${cores.length}`}>${cores.map((c) => html`<i class=${c.kind === 'efficiency' ? 'is-e' : 'is-p'} style=${`height:${Math.max(3, c.util ?? 0)}%;--c:var(--n${((n.colour - 1) % 4) + 1})`} title=${`core ${c.cpu}${c.kind ? ` (${c.kind})` : ''}: ${fmt(c.util)} %${c.mhz ? ` at ${c.mhz} MHz` : ''}`}></i>`)}</div>
              <div class="cores-lbl xs muted"><span>${perf ? `${perf} performance · ${cores.length - perf} efficiency cores` : `${cores.length} cores`}</span><span class="num">load ${s.cpu?.load?.map((l) => fmt(l, 2)).join(' / ') ?? '—'} · ${s.cpu?.temp_c != null ? `${fmt(s.cpu.temp_c)} °C` : `temperature ${NOT_EXPOSED}`}</span></div>`,
          );
        }
        case 'disk': {
          const d = s.disks ?? {};
          return row(
            n,
            html`<span class="small">${(d.fs ?? []).map((f) => html`<span class="hw-pill num">${f.path} ${fmt(f.free_gb, 0)} of ${fmt(f.total_gb, 0)} GB free</span>`)}
              ${(d.nvme ?? []).length ? (d.nvme ?? []).map((x) => html`<span class="hw-pill num">${x.name} ${fmt(x.temp_c)} °C</span>`) : html`<span class="hw-pill muted">NVMe temperature ${NOT_EXPOSED}</span>`}
              ${(d.devices ?? []).map((x) => html`<span class="hw-pill num">${x.name} r ${fmt(x.read_mbps, 1)} · w ${fmt(x.write_mbps, 1)} MB/s${x.busy != null ? ` · ${fmt(x.busy * 100)} % busy` : ''}</span>`)}</span>`,
          );
        }
        case 'lan':
          return row(n, html`<span class="small">${(s.net?.lan ?? []).map((l) => html`<span class="hw-pill num">${l.iface} ${l.state ?? ''} · ${l.speed_mbps ? `${l.speed_mbps >= 1000 ? `${l.speed_mbps / 1000} Gb/s` : `${l.speed_mbps} Mb/s`}` : 'speed —'} · rx ${fmt(l.rx_mbps, 2)} tx ${fmt(l.tx_mbps, 2)} MB/s</span>`)}</span>`);
        case 'fabric': {
          const ports = s.net?.fabric ?? [];
          if (!ports.length) return row(n, html`<span class="muted small">no ConnectX port: ${NOT_EXPOSED}</span>`);
          return row(
            n,
            html`<span class="small">${ports.map(
              (p) =>
                html`<span class="hw-pill num ${p.state === 'up' ? '' : 'muted'}">${p.iface} ${p.state ?? ''}${p.speed_mbps ? ` · ${p.speed_mbps / 1000}G` : ''}${p.mtu ? ` · MTU ${p.mtu}` : ''}${p.rx_gbps != null ? ` · rx ${fmt(p.rx_gbps, 2)} tx ${fmt(p.tx_gbps, 2)} Gb/s` : ''}${p.rdma ? ` · RDMA ${p.rdma.device ?? ''} ${p.rdma.state ?? ''}${p.rdma.rx_gbps != null ? ` ${fmt(p.rdma.rx_gbps, 2)} / ${fmt(p.rdma.tx_gbps, 2)} Gb/s` : ''}` : ''}</span>`,
            )}</span>`,
          );
        }
      }
    });
    return html`<div class="hw-x">${rows}</div>`;
  }

  private board(nodes: FleetNode[], one: boolean): TemplateResult {
    return html`<section class="panel" id="hw-board" data-group="board">
      <header class="panel-head"><div class="panel-titles"><h2 class="panel-title">Board</h2><p class="panel-sub">thermal zones, fans and uptime from the newest sample</p></div></header>
      <div class="hw-x">
        ${nodes.map((n) => {
          const s = this.sample(n.id);
          const z = s?.board?.zones ?? [];
          const fans = s?.board?.fans ?? [];
          return html`<div class="hw-x-row">${one ? nothing : nodeChip(n, { status: false })}<div class="hw-x-body small">
            ${!s
              ? html`<span class="muted">${this.samples[n.id] === 'absent' ? SAMPLES_ABSENT : ((this.samples[n.id] as FleetSample | undefined)?.note ?? 'no sample')}</span>`
              : html`<span class="hw-pill num">${z.length ? `${z.length} zones · hottest ${fmt(Math.max(...z.map((x) => x.temp_c)), 1)} °C` : `thermal zones ${NOT_EXPOSED}`}</span>
                  <span class="hw-pill num">${fans.length ? fans.map((f) => `${f.name.split('/').pop()} ${fmt(f.rpm)} rpm`).join(' · ') : html`<span class="muted">fan ${NOT_EXPOSED}</span>`}</span>
                  <span class="hw-pill num">up ${s.board?.uptime_s != null ? span(s.board.uptime_s) : '—'}</span>
                  ${one && z.length ? html`<div class="hw-zones">${z.map((x) => html`<span class="hw-pill num">${x.type ?? x.zone} ${fmt(x.temp_c, 1)} °C</span>`)}</div>` : nothing}`}
          </div></div>`;
        })}
      </div>
    </section>`;
  }

  /** SRV-749: the members of the scope that are backends by URL: nothing reads their machines */
  private noFigures(ns: FleetNode[]): TemplateResult | typeof nothing {
    if (!ns.length) return nothing;
    const local = ns.filter((n) => !n.backend?.cloud);
    return html`<section class="panel" data-no-figures>
      <header class="panel-head"><div class="panel-titles"><h2 class="panel-title">No host figures</h2><p class="panel-sub">${ns.map((n) => nodeChip(n))}</p></div></header>
      <p class="small">GPU, memory, power and temperature are read by TandemNode on the machine itself. ${ns.length === 1 ? `${ns[0].alias} is` : 'These are'} reached by URL only, so no host figures are available. What the gateway measures for a backend (requests and time to first token) is on <a href="#/performance">Performance</a>.</p>
      ${local.length ? html`<p class="small hw-nofig-act"><a class="btn btn-sm" href="#/add-spark" data-install-node>Install TandemNode on ${local.length === 1 ? 'its machine' : 'their machines'}</a> <span class="muted">Add Spark installs it and pairs the machine; its figures then show here.</span></p>` : html`<p class="small muted">A cloud API has no machine to read.</p>`}
    </section>`;
  }

  // ---- scope All: the matrix ----------------------------------------------------------------------
  private matrix(nodes: FleetNode[]): TemplateResult {
    const sc = this.resolved;
    const dep = sc.kind === 'deployment' ? this.fleetState?.deployments.find((d) => d.id === sc.id) : null;
    const anyDiscrete = nodes.some((n) => this.sample(n.id)?.memory?.unified === false || (this.memory.find((m) => m.node === n.id)?.vram_total ?? 0) > 0 || (n.gpus?.some((g) => g.memory_unified === false) ?? false));
    return html`${dep ? html`<p class="panel inset small muted">Hardware is per Spark: the ${nodes.length} member${nodes.length === 1 ? '' : 's'} of ${dep.name}, their whole boxes.</p>` : nothing}
      <div class="hw-grid">
        ${HW_GROUPS.map((g) => {
          const m = this.series[g.metric];
          const info = METRICS[g.metric];
          const absent = m && noSamples(m.series.flatMap((x) => x.values));
          const title = g.id === 'mem' && anyDiscrete ? 'Memory (Host RAM & VRAM)' : g.title;
          return html`<section class="panel hw-group" id=${`hw-${g.id}`} data-group=${g.id}>
            <header class="panel-head"><div class="panel-titles"><h2 class="panel-title">${title}</h2><p class="panel-sub">${g.metric === 'power' && nodes.every((n) => this.sample(n.id) && !this.sample(n.id)!.gpus?.some((x) => x.power_cap_w != null)) ? `${g.sub} · power cap ${NOT_EXPOSED}` : g.sub}</p></div></header>
            <div class="hw-cells" role="list">
              ${nodes.map((n) => {
                const standby = isStandbyNode(n);
                const v = standby ? null : m ? lastValue(m.series.find((x) => x.node === n.id)?.values ?? []) : null;
                return html`<button type="button" role="listitem" class="hw-cell ${standby ? 'is-standby' : ''}" data-node=${n.id} title=${`${n.alias}: open its sheet at ${title}`} @click=${() => this.toSheet(n.id, g.id)}>${nodeChip(n, { status: false })}<b class="num">${v == null ? '—' : fmt(v, info.decimals)}</b><span class="muted xs">${standby ? `${STATUS_GLYPH.standby} standby` : v == null ? this.why(g.metric, n) : info.unit}</span></button>`;
              })}
            </div>
            ${absent ? html`<p class="hw-absent small muted">${nodes.length === 1 ? this.why(g.metric, nodes[0]) : `No Spark in scope gives this: ${this.why(g.metric, nodes[0])}`}.</p>` : this.chart(g.id, m, g.mode, 180)}
            ${g.extra ? this.extra(g.extra, nodes, false) : nothing}
          </section>`;
        })}
        ${this.board(nodes, false)}
      </div>`;
  }

  // ---- scope one Spark: its sheet ------------------------------------------------------------------
  private sheet(n: FleetNode): TemplateResult {
    const f = this.fleetState!;
    const s = this.sample(n.id);
    const mem = this.memory.find((m) => m.node === n.id);
    const deps = f.deployments.filter((d) => d.members.includes(n.id));
    const allGpus = mergeNodeGpus(s?.gpus, n.gpus);
    const standby = isStandbyNode(n);
    const hw = summarizeNodeHardware(n, mem);
    const ttft = lastValue(this.series.ttft?.series[0]?.values ?? []);
    const powerCaps = allGpus.filter((g) => g.power_cap_w != null);
    const throttleReasons = [...new Set(allGpus.flatMap((g) => (g.throttle ?? []).filter((r) => r !== 'gpu_idle')))];
    const anyThrottleRead = allGpus.some((g) => g.throttled != null);
    const vramTotal = s?.memory?.vram_total ?? mem?.vram_total ?? (allGpus.reduce((a, g) => a + (g.memory_unified === false && g.vram_total_gib ? g.vram_total_gib : 0), 0) || null);
    const vramUsed = s?.memory?.vram_used ?? mem?.vram_used ?? (allGpus.some((g) => g.vram_used_gib != null) ? allGpus.reduce((a, g) => a + (g.vram_used_gib ?? 0), 0) : null);
    const vramAvail = s?.memory?.vram_available ?? mem?.vram_available ?? (vramTotal != null && vramUsed != null ? Math.max(0, vramTotal - vramUsed) : null);
    const isDiscrete = s?.memory?.unified === false || (vramTotal != null && vramTotal > 0) || allGpus.some((g) => g.memory_unified === false);
    const vramSrc = allGpus.find((g) => g.memory_source)?.memory_source ?? null;
    // a field the newest sample lacks: the board does not expose it; without a sample, nothing is known
    const na = html`<span class="muted">${standby ? 'standby (on-demand host offline)' : s ? NOT_EXPOSED : 'no sample from this Spark yet'}</span>`;
    return html`<section class="panel hw-head" data-sheet=${n.id}>
        <header class="panel-head"><div class="panel-titles"><h2 class="panel-title">${nodeChip(n, { lg: true })} <span class="hw-pill num">${hw.pillText}</span> ${standby ? html`<span class="standby-pill" data-status="standby"><span aria-hidden="true">${STATUS_GLYPH.standby}</span> Standby</span>` : nothing}</h2><p class="panel-sub">${[n.dmi || n.hw, `${n.transport === 'tunnel' ? 'SSH tunnel' : n.transport === 'ssh' ? 'SSH' : 'LAN'} ${n.address}`, n.inventory.os, n.inventory.kernel ? `kernel ${n.inventory.kernel}` : null, n.inventory.driver ? `driver ${n.inventory.driver}` : null, n.inventory.cuda ? `CUDA ${n.inventory.cuda}` : null].filter(Boolean).join(' · ')}</p></div><div class="panel-tools"><a class="btn btn-sm" href=${`#/sparks/${encodeURIComponent(n.id)}`}>Node page</a></div></header>
        ${isDiscrete
          ? html`<div class="hw-mem-split">
              ${vramTotal != null && vramTotal > 0
                ? html`<div class="hw-mem-block" data-hw-vram>
                    <div class="row-between eyebrow hw-mem-t"><span>Discrete VRAM${vramSrc ? ` · ${vramSrc.toUpperCase()}` : ''}</span><span class="num">${vramUsed != null ? `${fmt(vramUsed, 1)} / ` : ''}${fmt(vramTotal, 1)} GiB${vramAvail != null ? ` · ${fmt(vramAvail, 1)} free` : ''}</span></div>
                    ${vramBar(vramUsed, vramTotal, false, vramSrc)}
                  </div>`
                : nothing}
              <div class="hw-mem-block" data-hw-ram>
                <div class="row-between eyebrow hw-mem-t"><span>Host RAM · ${mem ? `${mem.usable} GiB usable` : s?.memory?.total ? `${fmt(s.memory.total, 1)} GiB total` : 'host memory'}</span>${s?.memory?.available != null ? html`<span class="num">${fmt(s.memory.available, 1)} GiB available</span>` : nothing}</div>
                ${memBar(mem)}${mem ? memLegend(mem) : nothing}
              </div>
            </div>`
          : html`<div class="eyebrow hw-mem-t">Engine memory split · ${mem ? `${mem.usable} GiB usable` : 'unified memory'}</div>
              ${memBar(mem)}${mem ? memLegend(mem) : nothing}`}
      </section>
      ${allGpus.length
        ? html`<section class="panel" data-panel="gpus">
            <header class="panel-head"><div class="panel-titles"><h2 class="panel-title">GPUs <span class="xs muted num">${allGpus.length}</span></h2><p class="panel-sub">Per-GPU telemetry, VRAM and runtime details</p></div></header>
            ${gpuCards(allGpus, n.inventory.cuda, s?.memory?.unified)}
          </section>`
        : nothing}
      <div class="hw-grid">
        ${deps.map(
          (d) => html`<section class="panel" data-engine=${d.id}>
            <header class="panel-head"><div class="panel-titles"><h2 class="panel-title">${typeBadge(d.type)} ${d.name}</h2><p class="panel-sub">engine on ${n.alias} · ${d.pack || d.model} · ctx ${fmt(d.ctx / 1024)}k${d.type === 'split' ? ` · stage ${d.members.indexOf(n.id) + 1} of ${d.members.length}` : ''}</p></div></header>
            <dl class="kv">
              <div><dt>status</dt><dd class=${d.status === 'serving' ? 'ok-ink' : 'warn-ink'}>${d.status_text}</dd></div>
              <div><dt>decode</dt><dd class="num">${fmt(this.depNow[d.id]?.tps)} tok/s</dd></div>
              <div><dt>active requests</dt><dd class="num">${fmt(this.depNow[d.id]?.req)}</dd></div>
              <div><dt>TTFT p50</dt><dd class="num">${ttft == null ? 'no request ended in the window' : `${fmt(ttft)} ms`}</dd></div>
              <div><dt>API id</dt><dd class="num">${d.api_id}</dd></div>
            </dl>
            ${n.pairing.state === 'local' ? html`<p class="xs muted">KV use, prefix cache and MTP acceptance of this box’s engine: <a href="#/hardware/system">System</a>.</p>` : nothing}
          </section>`,
        )}
        <section class="panel" data-panel="limits">
          <header class="panel-head"><div class="panel-titles"><h2 class="panel-title">Limits</h2><p class="panel-sub">read from the node, not assumed</p></div></header>
          <dl class="kv">
            <div><dt>power cap</dt><dd>${powerCaps.length ? powerCaps.map((g, i) => `${powerCaps.length > 1 ? `GPU ${g.index ?? i}: ` : ''}${fmt(g.power_cap_w)} W`).join(' · ') : na}</dd></div>
            <div><dt>GPU clock events</dt><dd>${!anyThrottleRead ? na : throttleReasons.length ? html`<span class="warn-ink">${throttleReasons.map((r) => r.replace(/_/g, ' ')).join(', ')}</span>` : html`<span class="ok-ink">none</span>`}</dd></div>
            <div><dt>GPU temperature rule</dt><dd>85 °C for ${holdWords(60)}</dd></div>
            <div><dt>engine ceiling</dt><dd class="num">${mem ? `${mem.ceiling} GiB · peak ${fmt(mem.peak, 1)} in 24 h` : html`<span class="muted">no memory split from this node</span>`}</dd></div>
            <div><dt>swap</dt><dd class="num">${s?.memory?.swap_total != null ? `${fmt(s.memory.swap_used ?? 0, 1)} of ${fmt(s.memory.swap_total, 0)} GiB used` : na}</dd></div>
            <div><dt>fan</dt><dd>${s?.board?.fans?.length ? s.board.fans.map((x) => `${fmt(x.rpm)} rpm`).join(' · ') : na}</dd></div>
            <div><dt>CPU temperature</dt><dd class="num">${s?.cpu?.temp_c != null ? `${fmt(s.cpu.temp_c, 1)} °C` : na}</dd></div>
            <div><dt>GPU memory</dt><dd>${isDiscrete && vramTotal != null ? `discrete VRAM (${fmt(vramTotal, 1)} GiB)` : s?.memory?.unified ? 'unified with the system' : na}</dd></div>
            <div><dt>uptime</dt><dd class="num">${s?.board?.uptime_s != null ? span(s.board.uptime_s) : na}</dd></div>
          </dl>
          ${this.samples[n.id] && this.samples[n.id] !== 'absent' && (this.samples[n.id] as FleetSample).note ? html`<p class="xs muted">${(this.samples[n.id] as FleetSample).note}</p>` : nothing}
        </section>
      </div>
      <div class="hw-grid">
        ${[...HW_GROUPS.map((x) => x.metric), 'rtt' as const].map((k) => {
          const m = this.series[k];
          const g = HW_GROUPS.find((x) => x.metric === k);
          const info = METRICS[k];
          const absent = m && noSamples(m.series[0]?.values ?? []);
          const extra = g?.extra;
          return html`<section class="panel hw-group" id=${`hw-${g?.id ?? k}`} data-group=${g?.id ?? k}>
            <header class="panel-head"><div class="panel-titles"><h2 class="panel-title">${g?.title ?? info.label}</h2><p class="panel-sub">${info.unit}${m ? ` · now ${fmt(lastValue(m.series[0]?.values ?? []), info.decimals)}` : ''}</p></div></header>
            ${absent ? html`<p class="hw-absent small muted">${this.why(k, n)}.</p>` : this.chart(`n-${k}`, m, 'lines', 150)}
            ${extra ? this.extra(extra, [n], true) : nothing}
          </section>`;
        })}
        ${this.board([n], true)}
      </div>`;
  }

  // ---- the host ------------------------------------------------------------------------------------
  private hostSection(): TemplateResult {
    const h = this.host;
    const f = this.fleetState!;
    if (h === 'absent' || h == null) {
      return html`<section class="hw-host" id="hw-host" data-host><div class="eyebrow">Host</div><p class="panel inset small muted">${h === 'absent' ? 'This controller does not report its machine yet; a newer TandemApp does (GET /v1/fleet/host).' : 'Reading the host…'}</p></section>`;
    }
    const node = h.node ? f.nodes.find((n) => n.id === h.node) : null;
    const rtt = this.rtt;
    const rttAbsent = !rtt || noSamples(rtt.series.flatMap((x) => x.values));
    const c = h.controller;
    return html`<section class="hw-host" id="hw-host" data-host>
      <div class="hw-host-h"><div><div class="eyebrow">Host</div><h2>${h.name} <span class="muted small">runs TandemApp and the controller${h.os ? ` · ${h.os}` : ''}${node ? html` · it is ${nodeChip(node, { status: false })}` : ''}</span></h2></div><a class="btn btn-ghost btn-sm" href="#/app">Controller settings</a></div>
      ${h.may_sleep ? html`<div class="panel is-warn small"><span class="warn-ink">⚠</span> This machine may sleep. While it sleeps the API is down and no metrics are stored. Keep it awake, or move the controller to a Spark.</div>` : nothing}
      <div class="mtiles is-4">
        <div class="mtile"><div class="mtile-label">CPU</div><div class="mtile-val num">${fmt(h.cpu.util)}<span class="u">%</span></div><div class="mtile-sub">${h.cpu.cores ? `${h.cpu.cores} cores` : 'cores —'}</div></div>
        <div class="mtile"><div class="mtile-label">Memory</div><div class="mtile-val num">${fmt(h.memory.used_gib, 1)}<span class="u">/ ${fmt(h.memory.total_gib, 1)} GiB</span></div><div class="mtile-sub">the whole machine</div></div>
        <div class="mtile"><div class="mtile-label">Controller CPU</div><div class="mtile-val num">${fmt(c.cpu, 1)}<span class="u">%</span></div><div class="mtile-sub">of one core · ${c.threads} threads</div></div>
        <div class="mtile"><div class="mtile-label">Controller memory</div><div class="mtile-val num">${fmt(c.rss_mib)}<span class="u">MiB</span></div><div class="mtile-sub">up ${span(c.uptime_s)}</div></div>
      </div>
      <section class="panel" data-panel="rtt">
        <header class="panel-head"><div class="panel-titles"><h2 class="panel-title">RTT to each Spark</h2><p class="panel-sub">ms · from the controller to each agent · max of the scope</p></div></header>
        ${rttAbsent ? html`<p class="hw-absent small muted">${node && f.nodes.length === 1 ? `The controller runs on ${node.alias} itself: no network between them to time.` : 'No round trip timed in this range yet.'}</p>` : this.chart('host-rtt', rtt!, 'lines', 160)}
      </section>
    </section>`;
  }

  // ---- the sidebar -------------------------------------------------------------------------------
  protected context(): ContextContent {
    const all = this.fleetState;
    // the inspector reads a machine: the Sparks only (SRV-749)
    const f = all && { ...all, nodes: sparksOf(all.nodes) };
    if (!f || !f.nodes.length) return { title: 'Node inspector', body: html`<p class="muted small">The node inspector shows a Spark of the fleet once TandemApp’s controller answers on this server.</p>` };
    const sc = this.resolved;
    const id = this.inspected && f.nodes.some((n) => n.id === this.inspected) ? this.inspected : sc.kind === 'node' ? sc.id! : (this.inScope[0]?.id ?? f.nodes[0].id);
    const n = f.nodes.find((x) => x.id === id) ?? f.nodes[0];
    const now = Object.fromEntries((['tps', 'temp', 'power', 'gpu'] as MetricKey[]).map((k) => [k, this.sample(n.id)?.node?.[k] ?? lastValue(this.series[k]?.series.find((x) => x.node === n.id)?.values ?? [])]));
    if (now.tps == null) now.tps = f.tps[n.id] ?? null;
    return {
      title: 'Node inspector',
      body: html`${f.nodes.length > 1 ? html`<div class="insp-pick" role="group" aria-label="Spark">${f.nodes.map((x) => html`<button type="button" class="btn btn-ghost btn-sm ${x.id === id ? 'is-on' : ''}" aria-pressed=${x.id === id} @click=${() => ((this.inspected = x.id), refreshContext())}>${nodeChip(x)}</button>`)}</div>` : nothing}
        ${inspector({ node: n, deps: f.deployments, now, memory: this.memory.find((m) => m.node === n.id) ?? null, sample: this.sample(n.id) })}`,
    };
  }

  render() {
    const f = this.fleetState;
    const one = this.sheetNode;
    const head = html`<header class="page-head" data-page="hardware">
      <div class="eyebrow">Monitor</div>
      <h1>Hardware</h1>
      <p class="page-sub">${one && !isSpark(one) ? html`${one.alias} is a backend reached by its URL: there is no machine to read.` : one && f && sparksOf(f.nodes).length === 1 ? html`${one.alias}, the fleet’s one Spark: every figure it gives, and the machine the controller runs on.` : one ? html`${one.alias}: the full sheet. Pick All Sparks in the scope bar for the matrix.` : 'Every metric group for the scope. Each chart has its own Total · Stacked · Lines · Split · Table switch; a cell opens that Spark’s sheet.'} <a href="#/hardware/system">System</a> keeps this server’s engine, memory plan and limits.</p>
    </header>`;
    if (!f) return html`${head}<div class="skeleton" style="height:240px"></div>`;
    const nodes = sparksOf(this.inScope);
    const backs = this.inScope.filter((n) => !isSpark(n));
    return html`${head}${this.noFigures(backs)}${one && isSpark(one) ? this.sheet(one) : nodes.length ? this.matrix(nodes) : nothing}${this.hostSection()}`;
  }
}
