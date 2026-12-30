// Generalized multi-GPU fleet, discrete vs unified VRAM, standby / Wake-on-LAN,
// modality capability pills, and non-CUDA Add Node wizard option serialization.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockFleet, MOCK_PAIR } from '../mock/fleet.ts';
import { wakeNode, type AddSession, type FleetNode } from '../src/api/fleet.ts';
import type { ApiModelCard, HostGpu } from '../src/api/types.ts';
import { buildCheckBody, buildInstallOption, defaultEngineModeFor, defaultInstallDraft } from '../src/lib/addspark.ts';
import { readout, type FleetState } from '../src/lib/fleet-state.ts';
import { absentWhy, liveValues } from '../src/lib/monitor.ts';
import {
  editPatch,
  effectiveNodeStatus,
  filterRows,
  gpuRuntimeBadge,
  gpuSourceBadge,
  isOfflineNode,
  isStandbyNode,
  mergeNodeGpus,
  modelCapabilityPills,
  resolveNodeMemory,
  sortRows,
  sparkRows,
  summarizeFleetMemoryTile,
  summarizeNodeHardware,
} from '../src/lib/sparks.ts';
import { topoNodeHwLine } from '../src/lib/topology.ts';
import { STATUS_GLYPH, statusWords } from '../src/ui/node-chip.ts';
import { gpuMemoryWords, gpuSourceLabel } from '../src/views/hosts.ts';

const FDIR = join(__dirname, '..', '..', 'contracts', 'fleet-v1');
const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
const schema: Record<string, ReturnType<typeof ajv.compile>> = {};
for (const f of readdirSync(FDIR)) if (f.endsWith('.schema.json')) ajv.addSchema(JSON.parse(readFileSync(join(FDIR, f), 'utf8')), f);
for (const f of readdirSync(FDIR)) if (f.endsWith('.schema.json')) schema[f.replace('.schema.json', '')] = ajv.getSchema(f)!;
function valid(name: string, data: unknown): void {
  if (!schema[name](data)) throw new Error(`${name}: ${ajv.errorsText(schema[name].errors, { separator: '\n' })}`);
}

const T0 = Date.parse('2026-10-28T12:00:00Z');

function baseNode(over: Partial<FleetNode> = {}): FleetNode {
  return {
    id: 'n1',
    alias: 'Workstation',
    colour: 2,
    icon: 'desk',
    tags: [],
    class: 'spark',
    hw: 'Linux GPU Workstation',
    dmi: 'Custom Workstation',
    owned: true,
    transport: 'lan',
    address: '192.0.2.50:7700',
    version: '0.25.0',
    status: 'up',
    status_text: 'up',
    since: T0 / 1000 - 3600,
    lease_end: null,
    cost_per_hour: null,
    inventory: { serial: 'SN-01', os: 'Ubuntu 24.04', kernel: '6.12', driver: null, cuda: null, cx7: null, disk: '2 TB', nics: 'eth0' },
    pairing: { state: 'paired', via: 'ssh', fingerprint: 'aa'.repeat(32), paired_at: T0 / 1000 - 3600, host_key: null },
    drain: null,
    ...over,
  };
}

describe('multi-GPU & discrete vs unified hardware formatting', () => {
  it('formats unified GB10, discrete Intel Arc Vulkan, multi-GPU AMD ROCm, and Apple Metal cleanly', () => {
    const gb10 = baseNode({
      hw: 'NVIDIA DGX Spark',
      dmi: 'ASUS Ascent GX10',
      inventory: { serial: 'S1', os: 'DGX OS', kernel: '6.11', driver: '580.95', cuda: '13.0', cx7: null, disk: null, nics: null },
      gpus: [{ index: 0, name: 'NVIDIA GB10', vendor: 'nvidia', driver: '580.95', source: 'nvml', memory_unified: true, vram_total_gib: 128 }],
    });
    const gb10Sum = summarizeNodeHardware(gb10);
    expect(gb10Sum.discrete).toBe(false);
    expect(gb10Sum.memoryBadge).toBe('Unified 128 GiB');
    expect(gb10Sum.runtimeBadge).toBe('CUDA');
    expect(gb10Sum.pillText).toBe('NVIDIA GB10 · Unified 128 GiB · CUDA');

    const arc = baseNode({
      gpus: [
        {
          index: 0,
          name: 'Intel Arc Pro B70',
          vendor: 'intel',
          driver: 'xe',
          source: 'drm-sysfs',
          vram_total_gib: 32,
          vram_used_gib: 14.5,
          vram_free_gib: 17.5,
          memory_unified: false,
          memory_source: 'hal',
        },
      ],
    });
    const arcSum = summarizeNodeHardware(arc);
    expect(arcSum.discrete).toBe(true);
    expect(arcSum.memoryBadge).toBe('32 GiB VRAM');
    expect(arcSum.runtimeBadge).toBe('Vulkan');
    expect(arcSum.pillText).toBe('Intel Arc Pro B70 · 32 GiB VRAM · Vulkan');
    expect(topoNodeHwLine(arc)).toBe('Intel Arc Pro B70 · 32 GiB VRAM · Vulkan');
    expect(gpuSourceBadge('drm-sysfs', 'hal')).toBe('DRM · HAL');
    expect(gpuSourceBadge('hal')).toBe('Vulkan/HAL');

    const dualAmd = baseNode({
      gpus: [
        { index: 0, name: 'AMD Radeon PRO W7900', vendor: 'amd', driver: 'amdgpu', source: 'drm-sysfs', vram_total_gib: 48, memory_unified: false },
        { index: 1, name: 'AMD Radeon PRO W7900', vendor: 'amd', driver: 'amdgpu', source: 'drm-sysfs', vram_total_gib: 48, memory_unified: false },
      ],
    });
    const amdSum = summarizeNodeHardware(dualAmd);
    expect(amdSum.countBadge).toBe('2× GPU');
    expect(amdSum.memoryBadge).toBe('96 GiB VRAM');
    expect(amdSum.runtimeBadge).toBe('ROCm');
    expect(amdSum.pillText).toBe('2× GPU · AMD Radeon PRO W7900 · 96 GiB VRAM · ROCm');

    expect(gpuRuntimeBadge({ source: 'iokit', vendor: 'apple', name: 'Apple M4 Max' })).toBe('Metal');
    expect(gpuSourceBadge('iokit')).toBe('IOKit');
    expect(gpuSourceBadge('nvml')).toBe('NVML');
  });

  it('formats HostGpu source badges and discrete vs unified memory accurately', () => {
    const baseGpu: HostGpu = {
      index: 0,
      name: 'Intel Arc Pro B70',
      uuid: null,
      utilization: 0.42,
      memory_used_bytes: 16 * 1024 ** 3,
      memory_total_bytes: 32 * 1024 ** 3,
      memory_unified: false,
      power_w: 110,
      power_limit_w: 150,
      temperature_c: 58,
      sm_clock_mhz: 2400,
      mem_clock_mhz: null,
      source: 'drm-sysfs',
      vendor: 'intel',
      driver: 'xe',
      pci_bus_id: '0000:03:00.0',
      memory_source: 'hal',
    };
    expect(gpuSourceLabel(baseGpu)).toBe('DRM · Vulkan/HAL');
    expect(gpuSourceLabel({ source: 'drm-sysfs', memory_source: 'sysfs' })).toBe('DRM');
    expect(gpuSourceLabel({ source: 'hal' })).toBe('Vulkan/HAL');
    expect(gpuSourceLabel({ source: 'iokit' })).toBe('IOKit');
    expect(gpuSourceLabel({ source: 'nvml' })).toBe('NVML');
    expect(gpuMemoryWords(baseGpu)).toContain('of');
    expect(gpuMemoryWords({ ...baseGpu, memory_unified: true })).toBe('unified with the CPU');
  });

  it('merges every GPU on multi-GPU hosts and falls back to summary GPUs when sample is absent', () => {
    const merged = mergeNodeGpus(
      [
        { index: 0, name: 'Intel Arc Pro B70', util: 62, temp_c: 64, vram_used_gib: 18.2, vram_total_gib: 32, memory_unified: false, memory_source: 'hal' },
        { index: 1, name: 'Intel Arc Pro B70', util: 48, temp_c: 61, vram_used_gib: 12.0, vram_total_gib: 32, memory_unified: false, memory_source: 'hal' },
      ],
      [
        { index: 0, vendor: 'intel', driver: 'xe', pci_bus_id: '0000:03:00.0' },
        { index: 1, vendor: 'intel', driver: 'xe', pci_bus_id: '0000:04:00.0' },
      ],
    );
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({ index: 0, vendor: 'intel', driver: 'xe', util: 62, vram_used_gib: 18.2 });
    expect(merged[1]).toMatchObject({ index: 1, pci_bus_id: '0000:04:00.0', util: 48, vram_used_gib: 12.0 });

    const standbyFallback = mergeNodeGpus(null, [{ index: 0, name: 'Intel Arc Pro B70', vram_total_gib: 32, memory_unified: false }]);
    expect(standbyFallback).toHaveLength(1);
    expect(standbyFallback[0].vram_total_gib).toBe(32);
  });
});

describe('standby state, availability policy, and Wake-on-LAN', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('treats standby calmly across status words, fleet readout, live values, filtering, and sorting', () => {
    const upNode = baseNode({ id: 'a', alias: 'Alpha', status: 'up', colour: 1 });
    const standbyNode = baseNode({
      id: 'b',
      alias: 'ArcBox',
      status: 'standby',
      status_text: 'standby (on-demand host offline)',
      availability_policy: 'on_demand',
      expected_offline: true,
      wol_mac: 'AA:BB:CC:DD:EE:FF',
      colour: 2,
      gpus: [{ name: 'Intel Arc Pro B70', vendor: 'intel', driver: 'xe', source: 'drm-sysfs', vram_total_gib: 32, memory_unified: false }],
    });
    const offNode = baseNode({ id: 'c', alias: 'Broken', status: 'off', status_text: 'not reachable', colour: 3 });

    expect(STATUS_GLYPH.standby).toBe('◌');
    expect(isStandbyNode(standbyNode)).toBe(true);
    expect(isOfflineNode(standbyNode)).toBe(true);
    expect(effectiveNodeStatus(standbyNode)).toBe('standby');
    expect(statusWords(standbyNode)).toBe('standby');
    expect(statusWords({ status: 'off', status_text: 'not reachable', expected_offline: true })).toBe('standby');

    // Live values drop standby readings (never show stale values as live)
    expect(liveValues({ a: 55, b: 40, c: 20 }, [upNode, standbyNode, offNode])).toEqual({ a: 55, b: null, c: null });
    expect(absentWhy('gpu', standbyNode, null, null)).toBe('standby (on-demand host offline)');

    // Fleet readout marks standby as muted/drain (never an alert!)
    const fs: FleetState = { nodes: [upNode, standbyNode, offNode], deployments: [], alerts: [], tps: { a: 80 }, gateway: true };
    const r = readout(fs);
    const swB = r.swatches.find((s) => s.id === 'b')!;
    expect(swB.alert).toBe(false);
    expect(swB.drain).toBe(true);
    expect(swB.title).toBe('ArcBox · standby');

    // Rows, filtering by status and GPU runtime text, sorting puts standby calmly after off/alert
    const rows = sparkRows({ nodes: [upNode, standbyNode, offNode], deployments: [], links: [], now: { temp: { a: 60, b: 70, c: 80 } }, cap: {} });
    expect(rows.find((x) => x.node.id === 'b')!.temp).toBeNull();
    expect(filterRows(rows, { q: '', status: 'standby', kind: 'all' }).map((x) => x.node.id)).toEqual(['b']);
    expect(filterRows(rows, { q: '', status: 'off', kind: 'all' }).map((x) => x.node.id)).toEqual(['c']);
    expect(filterRows(rows, { q: 'vulkan arc', status: 'all', kind: 'all' }).map((x) => x.node.id)).toEqual(['b']);
    expect(sortRows(rows, 'status', 'asc').map((x) => x.node.id)).toEqual(['c', 'b', 'a']);
  });

  it('validates availability_policy and wol_mac in editPatch', () => {
    const n = baseNode({ alias: 'Box', colour: 2, icon: 'desk', tags: [], availability_policy: 'always_on', wol_mac: null });
    expect(
      editPatch(n, { alias: 'Box', colour: 2, icon: 'desk', tags: '', availability_policy: 'on_demand', wol_mac: 'aa:bb:cc:dd:ee:ff' }, [n]),
    ).toEqual({ patch: { availability_policy: 'on_demand', wol_mac: 'AA:BB:CC:DD:EE:FF' } });

    expect(
      editPatch(n, { alias: 'Box', colour: 2, icon: 'desk', tags: '', availability_policy: 'always_on', wol_mac: 'not-a-mac' }, [n]).error,
    ).toContain('XX:XX:XX:XX:XX:XX');

    const withMac = baseNode({ ...n, wol_mac: 'AA:BB:CC:DD:EE:FF' });
    expect(editPatch(withMac, { alias: 'Box', colour: 2, icon: 'desk', tags: '', wol_mac: '' }, [withMac])).toEqual({
      patch: { wol_mac: null },
    });
  });

  it('calls POST /v1/fleet/nodes/{id}/wake via wakeNode and validates mock standby + WoL endpoints', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('/v1/fleet/nodes/arc%201/wake');
      expect(init?.method).toBe('POST');
      return new Response(JSON.stringify({ ok: true, node: 'arc 1', mac: 'AA:BB:CC:DD:EE:FF' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const res = await wakeNode('arc 1');
    expect(res).toEqual({ ok: true, node: 'arc 1', mac: 'AA:BB:CC:DD:EE:FF' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // MockFleet: PATCH availability_policy + wol_mac -> standby when offline -> POST /wake
    const m = new MockFleet({ scenario: 'node-down', now: T0 / 1000 });
    const q = new URLSearchParams();
    const patchBody = { availability_policy: 'on_demand', wol_mac: 'aa:bb:cc:dd:ee:ff' };
    valid('node-patch', { availability_policy: 'on_demand', wol_mac: 'AA:BB:CC:DD:EE:FF' });

    // Before configuring wol_mac, /wake returns 409 no_wol_mac
    const noMac = m.handle('POST', '/v1/fleet/nodes/r3/wake', q, null, T0);
    expect(noMac.status).toBe(409);
    expect(noMac.body).toMatchObject({ error: { type: 'no_wol_mac' } });

    const patched = m.handle('PATCH', '/v1/fleet/nodes/r3', q, patchBody, T0);
    expect(patched.status).toBe(200);
    valid('node', patched.body);
    expect(patched.body).toMatchObject({ availability_policy: 'on_demand', wol_mac: 'AA:BB:CC:DD:EE:FF' });

    // After R-3 goes offline in node-down (+40s), on_demand policy surfaces it as standby
    const later = m.handle('GET', '/v1/fleet/nodes/r3', q, null, T0 + 40_000);
    expect(later.status).toBe(200);
    valid('node', later.body);
    expect(later.body).toMatchObject({ status: 'standby', expected_offline: true });

    const woke = m.handle('POST', '/v1/fleet/nodes/r3/wake', q, null, T0 + 41_000);
    expect(woke.status).toBe(200);
    expect(woke.body).toEqual({ ok: true, node: 'r3', mac: 'AA:BB:CC:DD:EE:FF' });
  });
});

describe('Add Node wizard runtime & engine_mode option serialization', () => {
  it('serializes runtime in check body and engine_mode / port / id / kind in install options', () => {
    const checkVulkan = buildCheckBody({ targets: ['t1'], runtime: 'vulkan' });
    valid('add-run', checkVulkan);
    expect(checkVulkan).toEqual({ targets: ['t1'], runtime: 'vulkan' });

    expect(defaultEngineModeFor('cuda')).toBe('managed_script');
    expect(defaultEngineModeFor('auto')).toBe('managed_script');
    expect(defaultEngineModeFor('vulkan')).toBe('attach_engine');
    expect(defaultEngineModeFor('rocm')).toBe('attach_engine');
    expect(defaultEngineModeFor('metal')).toBe('attach_engine');

    const attachDraft = defaultInstallDraft({ runtime: 'vulkan', engine_mode: null, install: null });
    expect(attachDraft).toMatchObject({ runtime: 'vulkan', engine_mode: 'attach_engine', engine_port: '8124', engine_id: 'omni', engine_kind: 'tandemllm' });

    const attachBuilt = buildInstallOption(attachDraft);
    expect(attachBuilt.error).toBeUndefined();
    expect(attachBuilt.option).toEqual({
      runtime: 'vulkan',
      engine_mode: 'attach_engine',
      engine: false,
      engine_port: 8124,
      engine_id: 'omni',
      engine_kind: 'tandemllm',
    });
    valid('add-run', { options: { t1: attachBuilt.option } });

    const skipBuilt = buildInstallOption({ ...attachDraft, engine_mode: 'skip' });
    expect(skipBuilt.option).toEqual({ runtime: 'vulkan', engine_mode: 'skip', engine: false });
    valid('add-run', { options: { t1: skipBuilt.option } });

    const managedBuilt = buildInstallOption({ ...attachDraft, runtime: 'cuda', engine_mode: 'managed_script' }, { upgrade: true });
    expect(managedBuilt.option).toEqual({ runtime: 'cuda', engine_mode: 'managed_script', engine: true, upgrade: true });
    valid('add-run', { options: { t1: managedBuilt.option } });

    // Reject invalid port or engine id for attach_engine
    expect(buildInstallOption({ ...attachDraft, engine_port: '0' }).error).toContain('1 and 65535');
    expect(buildInstallOption({ ...attachDraft, engine_id: 'bad/id' }).error).toContain('without "/"');
  });

  it('MockWizard accepts runtime on /check and attach_engine options on /install, valid against fleet-v1 schemas', () => {
    const m = new MockFleet({ scenario: 'fleet4', now: T0 / 1000 });
    const q = new URLSearchParams();
    m.handle('POST', '/v1/fleet/discovery', q, {}, T0);
    m.handle('POST', '/v1/fleet/discovery/scan', q, { subnet: '192.0.2.0/24' }, T0 + 3500);
    const sid = (m.handle('POST', '/v1/fleet/add', q, {}, T0 + 9000).body as AddSession).id;
    const rows = (m.handle('GET', '/v1/fleet/discovery', q, null, T0 + 9100).body as { rows: { id: string; addresses: string[] }[] }).rows;
    const bareRow = rows.find((r) => r.addresses.includes(MOCK_PAIR.bare))!.id;
    const s1 = m.handle('POST', `/v1/fleet/add/${sid}/targets`, q, { row: bareRow }, T0 + 9100).body as AddSession;
    const tid = s1.targets[0].id;
    const fp = (m.handle('POST', `/v1/fleet/add/${sid}/targets/${tid}/hostkey`, q, {}, T0 + 9200).body as AddSession).targets[0].host_key!.fingerprint;
    m.handle('POST', `/v1/fleet/add/${sid}/targets/${tid}/connect`, q, { method: 'ssh', user: 'spark', password: MOCK_PAIR.password, host_key: fp }, T0 + 9300);

    // First check triggers the canned clock warning; second check clears it, preserving runtime: 'vulkan'
    m.handle('POST', `/v1/fleet/add/${sid}/check`, q, buildCheckBody({ runtime: 'vulkan' }), T0 + 9400);
    const checked = m.handle('POST', `/v1/fleet/add/${sid}/check`, q, buildCheckBody({ targets: [tid], runtime: 'vulkan' }), T0 + 9500);
    expect(checked.status).toBe(200);
    valid('add-session', checked.body);
    expect((checked.body as AddSession).targets[0].runtime).toBe('vulkan');

    const instBody = {
      options: {
        [tid]: buildInstallOption({ runtime: 'vulkan', engine_mode: 'attach_engine', engine_port: '8124', engine_id: 'omni', engine_kind: 'tandemllm' }).option!,
      },
    };
    valid('add-run', instBody);
    const inst = m.handle('POST', `/v1/fleet/add/${sid}/install`, q, instBody, T0 + 9600);
    expect(inst.status).toBe(200);
    valid('add-session', inst.body);
    const t = (inst.body as AddSession).targets[0];
    expect(t.engine_mode).toBe('attach_engine');
    expect(t.install?.options).toMatchObject({ runtime: 'vulkan', engine_mode: 'attach_engine', engine_port: 8124, engine_id: 'omni', engine: false });
    expect(t.install?.steps?.find((st) => st.id === 'engine')?.state).toBe('skip');
  });
});

describe('model capability & modality pills', () => {
  it('extracts Vision, Audio, TTS, Tools, and Thinking pills from /v1/models cards', () => {
    const omni: ApiModelCard = {
      id: 'omni-30b',
      input_modalities: ['text', 'image', 'audio'],
      output_modalities: ['text', 'audio'],
      tandem: {
        capabilities: { vision: true, audio_in: true, audio_out: true, tts: true, tools: true, thinking: true },
      },
    };
    expect(modelCapabilityPills(omni)).toEqual(['Vision', 'Audio', 'TTS', 'Tools', 'Thinking']);

    const modalitiesOnly: ApiModelCard = {
      id: 'vlm-7b',
      input_modalities: ['text', 'image'],
      output_modalities: ['text'],
    };
    expect(modelCapabilityPills(modalitiesOnly)).toEqual(['Vision']);

    const plain: ApiModelCard = { id: 'plain-text' };
    expect(modelCapabilityPills(plain)).toEqual([]);
    expect(modelCapabilityPills(null)).toEqual([]);
  });
});

describe('Host RAM vs Discrete VRAM strict separation & typed GPU summary schema', () => {
  it('never pairs Host RAM usage (68 GiB) with GPU VRAM capacity (24 GiB) on discrete hosts', () => {
    const rtxNode = baseNode({
      id: 'ws1',
      alias: 'RTX-Box',
      gpus: [
        {
          index: 0,
          name: 'NVIDIA RTX 4090',
          vendor: 'NVIDIA',
          driver: 'nvidia',
          source: 'nvml',
          vram_total_gib: 24,
          vram_used_gib: 12,
          vram_free_gib: 12,
          memory_unified: false,
          memory_source: 'nvml',
        },
      ],
    });
    const memWithHost = {
      node: 'ws1',
      weights: 10,
      kv: 1,
      cache: 0.5,
      other: 0.5,
      page: 2,
      ceiling: 24,
      peak: 12,
      usable: 24,
      host_total: 128,
      host_used: 68,
      unified: false,
      vram_total: 24,
      vram_used: 12,
      vram_available: 12,
    };
    valid('memory', { contract_version: '1.0', unit: 'GiB', nodes: [memWithHost] });

    // Discrete node with host_total: VRAM 12/24 and RAM 68/128 strictly separated
    const disp = resolveNodeMemory(memWithHost, 68, rtxNode);
    expect(disp).toEqual({
      discrete: true,
      vramTotal: 24,
      vramUsed: 12,
      ramTotal: 128,
      ramUsed: 68,
    });

    // Legacy discrete payload missing host_total & vram_used: ramTotal MUST be null (NEVER 24!)
    const legacyDiscrete = {
      node: 'ws1',
      weights: 0,
      kv: 0,
      cache: 0,
      other: 0,
      page: 1,
      ceiling: 24,
      peak: 0,
      usable: 24,
      vram_total: 24,
    };
    const legacyDisp = resolveNodeMemory(legacyDiscrete, 68, { gpus: [{ memory_unified: false, vram_total_gib: 24 }] });
    expect(legacyDisp).toEqual({
      discrete: true,
      vramTotal: 24,
      vramUsed: null,
      ramTotal: null,
      ramUsed: 68,
    });

    // Overview tile for single discrete node reports VRAM (12 / 24) and Host RAM (68 / 128) separately
    const tileSingle = summarizeFleetMemoryTile([rtxNode], [memWithHost], { ws1: 68 });
    expect(tileSingle.mode).toBe('vram');
    expect(tileSingle.label).toBe('VRAM used');
    expect(tileSingle.used).toBe(12);
    expect(tileSingle.cap).toBe(24);
    expect(tileSingle.ramUsed).toBe(68);
    expect(tileSingle.ramCap).toBe(128);

    // Overview tile for mixed unified GB10 + discrete RTX workstation never sums 128 RAM + 24 VRAM
    const gb10Node = baseNode({
      id: 'gb10',
      alias: 'Spark-1',
      gpus: [{ index: 0, name: 'NVIDIA GB10', vendor: 'NVIDIA', memory_unified: true, vram_total_gib: 128 }],
    });
    const gb10Mem = {
      node: 'gb10',
      weights: 20,
      kv: 10,
      cache: 5,
      other: 7,
      page: 4,
      ceiling: 128,
      peak: 42,
      usable: 128,
      host_total: 128,
      host_used: 42,
      unified: true,
    };
    const tileMixed = summarizeFleetMemoryTile([gb10Node, rtxNode], [gb10Mem, memWithHost], { gb10: 42, ws1: 68 });
    expect(tileMixed.mode).toBe('ram');
    expect(tileMixed.label).toBe('Host RAM used');
    expect(tileMixed.used).toBe(110);
    expect(tileMixed.cap).toBe(256); // 128 GB10 + 128 Workstation Host RAM (NOT 152!)
    expect(tileMixed.vramUsed).toBe(12);
    expect(tileMixed.vramTotal).toBe(24);

    // Mixed fleet where discrete node lacks host_total omits ramCap rather than pairing 110 against 128
    const tileMixedLegacy = summarizeFleetMemoryTile([gb10Node, rtxNode], [gb10Mem, legacyDiscrete], { gb10: 42, ws1: 68 });
    expect(tileMixedLegacy.mode).toBe('ram');
    expect(tileMixedLegacy.used).toBe(110);
    expect(tileMixedLegacy.cap).toBeNull();
    expect(tileMixedLegacy.vramTotal).toBe(24);
  });

  it('validates typed gpus items in node.schema.json and rejects untyped extra keys', () => {
    const validNode = baseNode({
      gpus: [
        {
          index: 0,
          name: 'Intel Arc Pro B70',
          vendor: 'Intel',
          driver: 'xe',
          source: 'drm-sysfs',
          pci_bus_id: '0000:0a:00.0',
          vram_total_gib: 32,
          vram_used_gib: 18,
          vram_free_gib: 14,
          memory_unified: false,
          memory_source: 'hal',
          util: 42,
          temp_c: 54,
          power_w: 95,
        },
      ],
    });
    valid('node', validNode);
    valid('nodes', { contract_version: '1.0', nodes: [validNode] });

    const invalidNode = { ...validNode, gpus: [{ index: 0, bogus_field: 123 }] };
    expect(schema.node(invalidNode)).toBe(false);
    expect(schema.nodes({ contract_version: '1.0', nodes: [invalidNode] })).toBe(false);
  });
});
