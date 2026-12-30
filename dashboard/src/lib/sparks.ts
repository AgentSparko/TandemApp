// What the Sparks pages compute (VIS-250, concept §8.6): the fleet list's rows with their sort keys
// and filters, a node's link and lease in words, the identity colours a node may take, the tags an
// edit sends, the actions a node offers and what a plan's job says. Pure: views/fleet/ draws it.

import type { ActionPlan, AgentJob, AvailabilityPolicy, FleetDeployment, FleetLink, FleetNode, NodeAction, NodeGpuSummary, NodeMemory, NodePatch, NodeStatus, SampleGpu } from '../api/fleet';
import type { ApiModelCard } from '../api/types';

export type SortKey = 'alias' | 'status' | 'serves' | 'mem' | 'temp' | 'power' | 'version' | 'link' | 'lease';
export type StatusFilter = 'all' | NodeStatus | 'drained';
export type KindFilter = 'all' | 'owned' | 'rented';

export const WOL_MAC_RE = /^(?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/;

/** True when a node is intentionally in on-demand standby rather than unexpectedly offline. */
export function isStandbyNode(n: Pick<FleetNode, 'status' | 'expected_offline'>): boolean {
  return n.status === 'standby' || n.expected_offline === true;
}

/** True when a node has no live telemetry (either unexpectedly off or in on-demand standby). */
export function isOfflineNode(n: Pick<FleetNode, 'status' | 'expected_offline'>): boolean {
  return n.status === 'off' || isStandbyNode(n);
}

/** Effective display status, normalizing `expected_offline` onto `standby`. */
export function effectiveNodeStatus(n: Pick<FleetNode, 'status' | 'expected_offline'>): NodeStatus {
  return isStandbyNode(n) ? 'standby' : n.status;
}

export interface NodeHardwareSummary {
  gpuLabel: string;
  countBadge: string | null;
  memoryBadge: string | null;
  runtimeBadge: string | null;
  pillText: string;
  discrete: boolean;
}

export type NodeMemoryWithHost = NodeMemory & {
  unified?: boolean;
  host_total?: number;
  host_used?: number;
};

export interface NodeMemoryDisplay {
  /** True when the node has discrete GPU VRAM separate from host RAM. */
  discrete: boolean;
  /** Discrete GPU VRAM total (GiB), null on unified-memory nodes. */
  vramTotal: number | null;
  /** Discrete GPU VRAM used (GiB), null when unknown or on unified-memory nodes. */
  vramUsed: number | null;
  /** Host RAM total (GiB). NEVER falls back to discrete VRAM capacity. */
  ramTotal: number | null;
  /** Host RAM used (GiB). */
  ramUsed: number | null;
}

/** Strictly separate Host RAM (used / total GiB) from Discrete GPU VRAM (vram_used / vram_total GiB).
 *  Never pairs host RAM usage with discrete GPU VRAM capacity. */
export function resolveNodeMemory(
  mem: NodeMemoryWithHost | null | undefined,
  liveHostRamUsed: number | null | undefined,
  node?: Pick<FleetNode, 'gpus'> | null,
): NodeMemoryDisplay {
  const m = mem as NodeMemoryWithHost | null | undefined;
  const gpuDiscrete = (node?.gpus ?? []).some((g) => g.memory_unified === false);
  const hasVram = m?.vram_total != null && Number.isFinite(m.vram_total) && m.vram_total > 0;
  const discrete = m?.unified === false ? true : m?.unified === true ? false : hasVram || gpuDiscrete;

  const ramUsed =
    liveHostRamUsed != null && Number.isFinite(liveHostRamUsed)
      ? liveHostRamUsed
      : m?.host_used != null && Number.isFinite(m.host_used)
        ? m.host_used
        : null;

  if (discrete) {
    const vramTotal = hasVram
      ? m!.vram_total!
      : (() => {
          const sum = (node?.gpus ?? []).reduce(
            (a, g) => a + (!g.memory_unified && g.vram_total_gib != null && g.vram_total_gib > 0 ? g.vram_total_gib : 0),
            0,
          );
          return sum > 0 ? Math.round(sum * 100) / 100 : null;
        })();
    const vramUsed =
      m?.vram_used != null && Number.isFinite(m.vram_used)
        ? m.vram_used
        : (() => {
            const discGpus = (node?.gpus ?? []).filter(
              (g) => !g.memory_unified && g.vram_total_gib != null && g.vram_total_gib > 0,
            );
            if (discGpus.length && discGpus.every((g) => g.vram_used_gib != null && Number.isFinite(g.vram_used_gib))) {
              return Math.round(discGpus.reduce((a, g) => a + g.vram_used_gib!, 0) * 100) / 100;
            }
            return null;
          })();
    // Strictly NEVER fall back to m.usable / m.vram_total for host RAM on a discrete-VRAM node.
    const ramTotal = m?.host_total != null && Number.isFinite(m.host_total) && m.host_total > 0 ? m.host_total : null;
    return { discrete: true, vramTotal, vramUsed, ramTotal, ramUsed };
  }

  const ramTotal =
    m?.host_total != null && Number.isFinite(m.host_total) && m.host_total > 0
      ? m.host_total
      : m?.usable != null && Number.isFinite(m.usable) && m.usable > 0
        ? m.usable
        : null;
  return { discrete: false, vramTotal: null, vramUsed: null, ramTotal, ramUsed };
}

export interface FleetMemoryTileSummary {
  /** 'vram' when every live node in scope is discrete-VRAM; 'ram' otherwise. */
  mode: 'vram' | 'ram';
  label: string;
  used: number | null;
  cap: number | null;
  /** Per-node values matching `mode` (VRAM used for 'vram', host RAM used for 'ram'). */
  byNode: Record<string, number | null>;
  vramTotal: number | null;
  vramUsed: number | null;
  ramUsed: number | null;
  ramCap: number | null;
  hasDiscrete: boolean;
}

/** Aggregate overview memory tile without ever pairing host RAM usage against discrete GPU VRAM. */
export function summarizeFleetMemoryTile(
  nodes: readonly Pick<FleetNode, 'id' | 'alias' | 'status' | 'expected_offline' | 'gpus'>[],
  memory: readonly NodeMemoryWithHost[],
  liveMemByNode: Record<string, number | null>,
): FleetMemoryTileSummary {
  const memById = new Map(memory.map((m) => [m.node, m]));
  const items = nodes.map((n) => {
    const off = isOfflineNode(n);
    const liveRam = off ? null : (liveMemByNode[n.id] ?? null);
    const m = off ? undefined : memById.get(n.id);
    return { node: n, off, d: resolveNodeMemory(m, liveRam, n) };
  });

  const live = items.filter((x) => !x.off);
  const discWithVram = live.filter((x) => x.d.discrete && x.d.vramTotal != null);
  const hasDiscrete = live.some((x) => x.d.discrete);

  const vramTotal = discWithVram.length
    ? Math.round(discWithVram.reduce((a, x) => a + x.d.vramTotal!, 0) * 100) / 100
    : null;
  const vramUsed =
    discWithVram.length && discWithVram.every((x) => x.d.vramUsed != null)
      ? Math.round(discWithVram.reduce((a, x) => a + x.d.vramUsed!, 0) * 100) / 100
      : null;

  const ramRep = live.filter((x) => x.d.ramUsed != null);
  const ramUsed = ramRep.length
    ? Math.round(ramRep.reduce((a, x) => a + x.d.ramUsed!, 0) * 100) / 100
    : null;
  const ramWithCap = live.filter((x) => x.d.ramTotal != null);
  const allRamCapped = ramRep.every((x) => x.d.ramTotal != null);
  const ramCap =
    ramWithCap.length && allRamCapped
      ? Math.round(ramWithCap.reduce((a, x) => a + x.d.ramTotal!, 0) * 100) / 100
      : null;

  const allDiscrete = live.length > 0 && discWithVram.length === live.length;
  if (allDiscrete && vramTotal != null) {
    const byNode: Record<string, number | null> = {};
    for (const x of items) byNode[x.node.id] = x.off ? null : x.d.vramUsed;
    return {
      mode: 'vram',
      label: 'VRAM used',
      used: vramUsed,
      cap: vramTotal,
      byNode,
      vramTotal,
      vramUsed,
      ramUsed,
      ramCap,
      hasDiscrete: true,
    };
  }

  const byNode: Record<string, number | null> = {};
  for (const x of items) byNode[x.node.id] = x.off ? null : x.d.ramUsed;
  return {
    mode: 'ram',
    label: hasDiscrete ? 'Host RAM used' : 'Memory used',
    used: ramUsed,
    cap: ramCap,
    byNode,
    vramTotal,
    vramUsed,
    ramUsed,
    ramCap,
    hasDiscrete,
  };
}

export type MergedGpu = NodeGpuSummary & Partial<Pick<SampleGpu, 'sm_mhz' | 'mem_mhz' | 'power_cap_w' | 'throttled' | 'throttle' | 'enc' | 'dec'>>;

/** Merge live sample GPU entries with node-level GPU summary entries so every GPU on the host is shown. */
export function mergeNodeGpus(sampleGpus?: SampleGpu[] | null, summaryGpus?: NodeGpuSummary[] | null): MergedGpu[] {
  const sg = sampleGpus ?? [];
  const ng = summaryGpus ?? [];
  if (sg.length) {
    return sg.map((g, i) => ({ ...(ng[i] ?? {}), ...g }));
  }
  return ng.map((g) => ({ ...g }));
}

const fmtGibBadge = (v: number): string => {
  const r = Math.round(v * 10) / 10;
  return Math.abs(r - Math.round(r)) < 0.05 ? String(Math.round(r)) : r.toFixed(1);
};

/** Infer a concise runtime badge (`CUDA`, `Vulkan`, `ROCm`, `Metal`, `DRM`) from GPU metadata. */
export function gpuRuntimeBadge(
  g: Pick<NodeGpuSummary, 'vendor' | 'driver' | 'source' | 'name' | 'memory_source'> | Pick<SampleGpu, 'vendor' | 'driver' | 'source' | 'name' | 'memory_source'>,
  cuda?: string | null,
): string | null {
  const src = (g.source ?? '').toLowerCase();
  const vendor = (g.vendor ?? '').toLowerCase();
  const drv = (g.driver ?? '').toLowerCase();
  const name = (g.name ?? '').toLowerCase();
  const msrc = (g.memory_source ?? '').toLowerCase();
  if (src === 'iokit' || vendor.includes('apple') || name.includes('apple')) return 'Metal';
  if (src === 'nvml' || src === 'nvidia-smi' || src === 'dcgm' || vendor.includes('nvidia') || name.includes('nvidia') || name.includes('gb10') || !!cuda) return 'CUDA';
  if (vendor.includes('intel') || drv === 'xe' || drv === 'i915' || name.includes('intel') || name.includes('arc')) return 'Vulkan';
  if (vendor.includes('amd') || drv === 'amdgpu' || name.includes('radeon') || name.includes('instinct')) return msrc === 'hal' || src === 'hal' ? 'Vulkan' : 'ROCm';
  if (src === 'hal' || msrc === 'hal') return 'Vulkan';
  if (src === 'drm-sysfs') return 'DRM';
  return null;
}

/** Human-readable telemetry source badge (`NVML`, `DRM`, `Vulkan/HAL`, `IOKit`, etc.). */
export function gpuSourceBadge(source?: string | null, memorySource?: string | null): string | null {
  if (!source) return memorySource === 'hal' ? 'HAL' : null;
  const s = source.toLowerCase();
  if (s === 'nvml') return 'NVML';
  if (s === 'nvidia-smi') return 'nvidia-smi';
  if (s === 'dcgm') return 'DCGM';
  if (s === 'iokit') return 'IOKit';
  if (s === 'hal') return 'Vulkan/HAL';
  if (s === 'drm-sysfs') return memorySource?.toLowerCase() === 'hal' ? 'DRM · HAL' : 'DRM';
  return source;
}

/** Summarize a node's GPU(s), memory mode (Unified vs discrete VRAM), and runtime for pills/cards. */
export function summarizeNodeHardware(
  n: Pick<FleetNode, 'hw' | 'dmi' | 'gpus'> & { inventory?: Partial<FleetNode['inventory']> },
  memory?: Pick<NodeMemory, 'usable' | 'vram_total'> | null,
): NodeHardwareSummary {
  const gpus = n.gpus ?? [];
  const countBadge = gpus.length > 1 ? `${gpus.length}× GPU` : null;
  if (gpus.length > 0) {
    const g0 = gpus[0];
    const gpuLabel = (g0.name?.trim() || n.hw || 'GPU').replace(/\s+/g, ' ');
    const anyDiscrete = gpus.some((g) => g.memory_unified === false) || (memory?.vram_total != null && memory.vram_total > 0);
    const allUnified = !anyDiscrete && gpus.every((g) => g.memory_unified === true);
    const sumVram = gpus.reduce((a, g) => a + (g.vram_total_gib != null && g.vram_total_gib > 0 ? g.vram_total_gib : 0), 0);
    const totalVram = sumVram > 0 ? sumVram : (memory?.vram_total != null && memory.vram_total > 0 ? memory.vram_total : null);
    let memoryBadge: string | null = null;
    if (allUnified) {
      const uniTotal = g0.vram_total_gib && g0.vram_total_gib > 0 ? g0.vram_total_gib : memory?.usable && memory.usable > 0 ? memory.usable : null;
      memoryBadge = uniTotal != null ? `Unified ${fmtGibBadge(uniTotal)} GiB` : 'Unified';
    } else if (totalVram != null) {
      memoryBadge = `${fmtGibBadge(totalVram)} GiB VRAM`;
    }
    const runtimeBadge = gpuRuntimeBadge(g0, n.inventory?.cuda);
    const parts = [countBadge, gpuLabel, memoryBadge, runtimeBadge].filter((x): x is string => !!x);
    return { gpuLabel, countBadge, memoryBadge, runtimeBadge, pillText: parts.join(' · '), discrete: anyDiscrete || (!allUnified && totalVram != null) };
  }
  const gpuLabel = /GX10/i.test(n.dmi) ? 'ASUS GX10' : (n.hw || 'GPU').replace(/^NVIDIA /, '').replace(/ Founders Edition$/, ' FE');
  const discrete = memory?.vram_total != null && memory.vram_total > 0;
  const memoryBadge = discrete ? `${fmtGibBadge(memory!.vram_total!)} GiB VRAM` : memory?.usable && memory.usable > 0 && /GB10|GX10|Spark/i.test(`${n.hw} ${n.dmi}`) ? `Unified ${fmtGibBadge(memory.usable)} GiB` : null;
  const runtimeBadge = n.inventory?.cuda ? 'CUDA' : null;
  const parts = [gpuLabel, memoryBadge, runtimeBadge].filter((x): x is string => !!x);
  return { gpuLabel, countBadge: null, memoryBadge, runtimeBadge, pillText: parts.join(' · '), discrete };
}

export type ModalityPill = 'Vision' | 'Audio' | 'TTS' | 'Tools' | 'Thinking';

/** Extract concise modality/capability pills from a `/v1/models` model card. */
export function modelCapabilityPills(card: ApiModelCard | null | undefined): ModalityPill[] {
  if (!card) return [];
  const caps = card.tandem?.capabilities ?? card.capabilities;
  const inMods = new Set((card.input_modalities ?? []).map((x) => x.toLowerCase()));
  const outMods = new Set((card.output_modalities ?? []).map((x) => x.toLowerCase()));
  const out: ModalityPill[] = [];
  if (caps?.vision || inMods.has('image')) out.push('Vision');
  if (caps?.audio_in || inMods.has('audio')) out.push('Audio');
  if (caps?.tts || caps?.audio_out || outMods.has('audio')) out.push('TTS');
  if (caps?.tools) out.push('Tools');
  if (caps?.thinking) out.push('Thinking');
  return out;
}

export interface SparkRow {
  node: FleetNode;
  deps: FleetDeployment[];
  mem: number | null;
  memCap: number | null;
  temp: number | null;
  power: number | null;
  link: string;
  /** the link's round trip (ms), null when there is none to time */
  rtt: number | null;
  lease: string;
}

const STATUS_RANK: Record<NodeStatus, number> = { alert: 0, off: 1, draining: 2, standby: 3, up: 4 };

/** The links that reach a node: its LAN or tunnel link, and its fabric ones. */
export function linksOf(id: string, links: FleetLink[]): FleetLink[] {
  return links.filter((l) => l.a === id || l.b === id);
}

/** "LAN · 0.4 ms", "tunnel · 38 ms", "the controller's own"; the fabric beside it, or none */
export function linkWords(n: Pick<FleetNode, 'id' | 'transport'>, links: FleetLink[]): { main: string; fabric: string; rtt: number | null } {
  const mine = linksOf(n.id, links);
  const reach = mine.find((l) => l.kind !== 'fabric');
  const fab = mine.filter((l) => l.kind === 'fabric');
  const rtt = reach?.rtt_ms ?? null;
  const kind = n.transport === 'tunnel' ? 'tunnel' : n.transport === 'ssh' ? 'SSH' : 'LAN';
  const main = !reach ? `${kind} · no link reported` : rtt == null ? `${kind} · the controller runs here` : `${kind} · ${rtt < 10 ? rtt.toFixed(1) : Math.round(rtt)} ms`;
  const fabric = fab.length ? fab.map((l) => `fabric ${l.speed} ${l.state === 'up' ? '✓' : l.state}`).join(' · ') : 'no fabric link';
  return { main, fabric, rtt };
}

/** "owned", "ends in 2 d 4 h", "ended" */
export function leaseWords(n: Pick<FleetNode, 'lease_end' | 'owned'>, now = Date.now() / 1000): string {
  if (n.lease_end == null) return n.owned ? 'owned' : 'no lease';
  const s = n.lease_end - now;
  if (s <= 0) return 'ended';
  if (s >= 86400) return `ends in ${Math.floor(s / 86400)} d ${Math.floor((s % 86400) / 3600)} h`;
  if (s >= 3600) return `ends in ${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  return `ends in ${Math.max(1, Math.floor(s / 60))} min`;
}

export interface RowInputs {
  nodes: FleetNode[];
  deployments: FleetDeployment[];
  links: FleetLink[];
  /** metric -> node -> value now */
  now: Partial<Record<'mem' | 'temp' | 'power', Record<string, number | null>>>;
  /** node -> usable memory, GiB */
  cap: Record<string, number>;
}

export function sparkRows(i: RowInputs, t = Date.now() / 1000): SparkRow[] {
  return i.nodes.map((n) => {
    const off = isOfflineNode(n);
    const v = (k: 'mem' | 'temp' | 'power') => (off ? null : (i.now[k]?.[n.id] ?? null));
    const lw = linkWords(n, i.links);
    return {
      node: n,
      deps: i.deployments.filter((d) => d.members.includes(n.id)),
      mem: v('mem'),
      memCap: i.cap[n.id] ?? null,
      temp: v('temp'),
      power: v('power'),
      link: lw.main,
      rtt: lw.rtt,
      lease: leaseWords(n, t),
    };
  });
}

/** Sorts a copy; a missing value sorts last either way. */
export function sortRows(rows: SparkRow[], key: SortKey, dir: 'asc' | 'desc'): SparkRow[] {
  const val = (r: SparkRow): string | number | null => {
    switch (key) {
      case 'alias':
        return r.node.alias.toLowerCase();
      case 'status':
        return STATUS_RANK[effectiveNodeStatus(r.node)] * 10 + (r.node.drain?.state === 'drained' ? 1 : 0);
      case 'serves':
        return r.deps.map((d) => d.name).join(' ').toLowerCase() || null;
      case 'mem':
        return r.mem;
      case 'temp':
        return r.temp;
      case 'power':
        return r.power;
      case 'version':
        return r.node.version ? r.node.version.split(/[.-]/).map((x) => (/^\d+$/.test(x) ? x.padStart(6, '0') : x)).join('.') : null;
      case 'link':
        return r.rtt ?? (r.link.includes('runs here') ? 0 : null);
      case 'lease':
        return r.node.lease_end;
    }
  };
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = val(a);
    const y = val(b);
    if (x == null && y == null) return a.node.alias.localeCompare(b.node.alias);
    if (x == null) return 1;
    if (y == null) return -1;
    const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
    return c ? sign * c : a.node.alias.localeCompare(b.node.alias);
  });
}

export interface RowFilter {
  q: string;
  status: StatusFilter;
  kind: KindFilter;
}

/** A row matches the text in its alias, tags, hardware, address, version or what it serves. */
export function filterRows(rows: SparkRow[], f: RowFilter): SparkRow[] {
  const q = f.q.trim().toLowerCase();
  return rows.filter((r) => {
    const n = r.node;
    if (f.kind === 'owned' && !n.owned) return false;
    if (f.kind === 'rented' && n.owned) return false;
    if (f.status === 'drained' && n.drain?.state !== 'drained') return false;
    if (f.status === 'standby' && !isStandbyNode(n)) return false;
    if (f.status !== 'all' && f.status !== 'drained' && f.status !== 'standby' && effectiveNodeStatus(n) !== f.status) return false;
    if (!q) return true;
    const gpuWords = (n.gpus ?? []).flatMap((g) => [g.name, g.vendor, g.driver, g.source, gpuRuntimeBadge(g, n.inventory?.cuda)]);
    const hay = [n.alias, ...n.tags, n.hw, n.dmi, n.address, n.version, effectiveNodeStatus(n), ...gpuWords, ...r.deps.map((d) => d.name)].filter(Boolean).join(' ').toLowerCase();
    return q.split(/\s+/).every((w) => hay.includes(w));
  });
}

/** Each identity colour 1..8 and the node that has it (another node's colour is not on offer). */
export function colourChoices(nodes: Pick<FleetNode, 'id' | 'alias' | 'colour'>[], self: string): { colour: number; usedBy: string | null }[] {
  return [1, 2, 3, 4, 5, 6, 7, 8].map((c) => ({ colour: c, usedBy: nodes.find((n) => n.colour === c && n.id !== self)?.alias ?? null }));
}

/** "desk, rented,  east" -> ["desk", "rented", "east"]: trimmed, once each, at most 16 */
export function parseTags(text: string): string[] {
  return [...new Set(text.split(',').map((t) => t.trim()).filter(Boolean))].slice(0, 16);
}

export interface EditDraft {
  alias: string;
  colour: number;
  icon: FleetNode['icon'];
  tags: string;
  availability_policy?: AvailabilityPolicy;
  wol_mac?: string;
}

/** The PATCH of an edit: only what changed; an error in words for what the controller refuses. */
export function editPatch(n: FleetNode, d: EditDraft, others: Pick<FleetNode, 'id' | 'alias' | 'colour'>[]): { patch: NodePatch | null; error?: string } {
  const alias = d.alias.trim();
  if (!alias || alias.length > 40) return { patch: null, error: 'An alias is 1 to 40 characters.' };
  if (others.some((o) => o.id !== n.id && o.alias.toLowerCase() === alias.toLowerCase())) return { patch: null, error: `Another Spark is called ${alias}.` };
  const held = others.find((o) => o.id !== n.id && o.colour === d.colour);
  if (held) return { patch: null, error: `Colour ${d.colour} is ${held.alias}’s.` };
  const tags = parseTags(d.tags);
  if (tags.some((t) => t.length > 32)) return { patch: null, error: 'A tag is at most 32 characters.' };
  const p: NodePatch = {};
  if (alias !== n.alias) p.alias = alias;
  if (d.colour !== n.colour) p.colour = d.colour;
  if (d.icon !== n.icon) p.icon = d.icon;
  if (tags.join('\n') !== n.tags.join('\n')) p.tags = tags;
  if (d.availability_policy !== undefined) {
    const cur = n.availability_policy ?? 'always_on';
    if (d.availability_policy !== cur) p.availability_policy = d.availability_policy;
  }
  if (d.wol_mac !== undefined) {
    const raw = d.wol_mac.trim();
    if (raw && !WOL_MAC_RE.test(raw)) return { patch: null, error: 'Wake-on-LAN MAC must be XX:XX:XX:XX:XX:XX.' };
    const nextMac = raw ? raw.toUpperCase() : null;
    const curMac = n.wol_mac ? n.wol_mac.trim().toUpperCase() : null;
    if (nextMac !== curMac) p.wol_mac = nextMac;
  }
  return { patch: Object.keys(p).length ? p : null };
}

export interface ActionButton {
  action: NodeAction;
  label: string;
  danger: boolean;
}

/** The actions a node's page offers: Drain or Undrain, Start/Stop/Restart engine, Reboot, Update, and Forget
 *  for an owned node or Release lease for a rented one. */
export function nodeActions(n: Pick<FleetNode, 'drain' | 'lease_end' | 'capabilities' | 'operational'>): ActionButton[] {
  const out: ActionButton[] = [
    n.drain ? { action: 'undrain', label: '◐ Undrain', danger: false } : { action: 'drain', label: '◐ Drain', danger: false },
  ];
  const engines = n.operational?.engines ?? [];
  const hasDown = engines.some((e) => e.http !== 'up');
  const hasUp = engines.some((e) => e.http === 'up');
  if (n.capabilities?.['engine.start']?.available && hasDown) {
    out.push({ action: 'start-engine', label: 'Start engine', danger: false });
  }
  if (n.capabilities?.['engine.stop']?.available && hasUp) {
    out.push({ action: 'stop-engine', label: 'Stop engine', danger: false });
  }
  out.push(
    { action: 'restart-engine', label: 'Restart engine', danger: false },
    { action: 'reboot', label: 'Reboot', danger: false },
    { action: 'update', label: 'Update', danger: false },
    n.lease_end != null ? { action: 'release-lease', label: 'Release lease…', danger: true } : { action: 'forget', label: 'Forget…', danger: true },
  );
  return out;
}

/** The button that runs a plan: what it says, and whether the alias must be typed first. */
export function confirmButton(p: Pick<ActionPlan, 'action' | 'title'>): { label: string; typeAlias: boolean } {
  const label: Record<NodeAction, string> = {
    drain: 'Drain',
    undrain: 'Undrain',
    'start-engine': 'Start engine',
    'stop-engine': 'Stop engine',
    'restart-engine': 'Restart engine',
    reboot: 'Reboot',
    update: 'Update',
    forget: 'Forget',
    'release-lease': 'Release and wipe',
  };
  return { label: label[p.action], typeAlias: p.action === 'release-lease' };
}

/** A job in words: "running since 14:02", "done: up after 41 s", "failed: …" */
export function jobWords(j: AgentJob | null | undefined, clock: (t: number) => string): string | null {
  if (!j || !j.state) return null;
  const sim = j.simulated ? ' (simulated)' : '';
  if (j.state === 'running') return `${j.action ?? 'job'} running${sim}${j.started_at ? ` since ${clock(j.started_at)}` : ''}`;
  return `${j.action ?? 'job'} ${j.state}${sim}${j.message ? `: ${j.message}` : ''}`;
}

/** The node's drain in one line for its page's banner, or null when it takes requests. */
export function drainLine(n: Pick<FleetNode, 'alias' | 'drain' | 'status'>): { title: string; text: string } | null {
  const d = n.drain;
  if (!d) return null;
  if (n.status === 'off') return { title: `${n.alias} is drained and off`, text: 'It takes no new requests when it is back, until Undrain.' };
  if (d.state === 'draining')
    return { title: `Draining: ${d.inflight} request${d.inflight === 1 ? '' : 's'} in flight`, text: `${n.alias} takes no new requests: they go to a fallback or wait for Retry-After. What runs finishes.` };
  return { title: 'Drained: nothing in flight', text: `${n.alias} can be updated or rebooted now. Undrain takes new requests again.` };
}
