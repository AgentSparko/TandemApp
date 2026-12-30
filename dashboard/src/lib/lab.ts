// The Lab page's logic without a DOM: which controls need the write right, when an action asks
// first (a restart-class plugin never enables or disables without confirm_restart), how a
// plugin's panel module is loaded and unloaded, and the registry's install shape.

import type { Me } from '../api/auth';
import type { LabConfig, LabDetail, LabEnginePlugin, LabEngineStatus, LabPlugin, LabRegistryEntry, LabResult } from '../api/lab';
import { LAB_PANEL_BASE } from '../api/lab';
import { httpsUrl } from '../setup/community';

/** An https URL or null, with the app's helper (as the community cards use it): a javascript:,
 *  data: or plain http link in a manifest, README or registry entry is dropped. */
export const safeExternalUrl = httpsUrl;

/** The Engine tab's words when the engine answers but has no Lab host: a state of the Lab, not an
 *  error (the page says so and the browser console stays clean). */
export const LAB_HOST_OFF_NOTE = 'The Lab host is not running on this engine. It is switched on by enabling an engine plugin; the engine status and the plugin knobs appear after the restart.';
export const labHostRunning = (e: LabEngineStatus | null): boolean => !!e && e.lab_host !== false;

/** tests.verify in a few words: verify passed / verify failed / verify not run */
export const verifyWords = (ok: boolean | null | undefined): string => ok === true ? 'verify passed' : ok === false ? 'verify failed' : 'verify not run';

/** Rules a manifest or patch must follow, shown in the plugin's detail so the reader is not
 *  surprised: versions are semver, and a patch may not change file modes. */
export const MANIFEST_RULES = 'plugin.version must be MAJOR.MINOR.PATCH with an optional -suffix (1.0 is refused); a patch may not change file modes (a 100755 script is refused).';

/** The server's write right for the Lab (`lab_write` → trust): admins and owners. */
export const LAB_WRITE_RIGHT = 'trust';
export const canWriteLab = (me: Me | null | undefined): boolean => !!me?.authenticated && me.permissions.includes(LAB_WRITE_RIGHT);
export const READ_ONLY_NOTE = 'Read-only — you can see the Lab, the plugins and the engine status. Installing, enabling, disabling and removing plugins needs an admin or owner.';

export const TABS = ['installed', 'install', 'registry', 'engine'] as const;
export type LabTab = (typeof TABS)[number];
export const tabTitle = (t: LabTab): string => ({ installed: 'Installed', install: 'Install from GitHub', registry: 'Registry', engine: 'Engine & Lab host' })[t];

export const kindWords = (p: { kind?: string; reload?: string }): string => `${p.kind || 'app'} · ${p.reload || 'none'}`;
export const needsRestart = (p: Pick<LabPlugin, 'reload' | 'has_patch'>): boolean => p.reload === 'restart' || !!p.has_patch;
export const panelSlotFor = (p: LabPlugin): boolean => p.enabled && p.panel && !!p.ui_element;
export const panelTag = (p: Pick<LabPlugin, 'id' | 'ui_element'>): string => p.ui_element || `lab-${p.id}`;

/** `/dashboard/lab/<id>/app/panel.js`; `nonce` > 0 makes the browser evaluate it afresh after an
 *  unload (ES modules cannot be deleted from a browser's module map, so a new URL is the drop). */
export function panelUrl(id: string, version = '', nonce = 0): string {
  const q = [`v=${encodeURIComponent(version || '0')}`];
  if (nonce > 0) q.push(`n=${nonce}`);
  return `${LAB_PANEL_BASE}/${encodeURIComponent(id)}/app/panel.js?${q.join('&')}`;
}

/** The panel loader's host: the view passes the real slot; tests a plain object. */
export interface PanelHost {
  create(tag: string): unknown;
  append(el: unknown): void;
  remove(el: unknown): void;
}
export type PanelImporter = (url: string) => Promise<unknown>;

/** Loads one plugin's panel at a time, removes it when the plugin is disabled, and re-evaluates
 *  its module (new URL) on a later enable. */
export class PanelLoader {
  private loaded: { id: string; url: string; el: unknown; tag: string } | null = null;
  private seq = new Map<string, number>();
  private importer: PanelImporter;
  private host: PanelHost;
  constructor(host: PanelHost, importer?: PanelImporter) {
    this.host = host;
    this.importer = importer ?? ((url: string) => import(/* @vite-ignore */ url));
  }
  get current(): string | null {
    return this.loaded?.id ?? null;
  }
  /** The panel element in the slot, if one is loaded (the view moves it into its full-page slot). */
  get element(): unknown {
    return this.loaded?.el ?? null;
  }
  /** Show `p`'s panel if it is enabled and has one; returns true when a panel is in the slot. */
  async show(p: LabPlugin): Promise<boolean> {
    if (!panelSlotFor(p)) {
      this.clear();
      return false;
    }
    const nonce = this.seq.get(p.id) ?? 0;
    const url = panelUrl(p.id, p.version, nonce);
    if (this.loaded && this.loaded.id === p.id && this.loaded.url === url) return true;
    this.clear();
    await this.importer(url);
    const tag = panelTag(p);
    const el = this.host.create(tag);
    this.host.append(el);
    this.loaded = { id: p.id, url, el, tag };
    return true;
  }
  /** Remove the panel from its slot (a disable, an uninstall, or another plugin selected). */
  clear(): void {
    if (!this.loaded) return;
    const { id, el } = this.loaded;
    this.host.remove(el);
    this.loaded = null;
    this.seq.set(id, (this.seq.get(id) ?? 0) + 1);
  }
  /** The plugin was disabled/removed: unload it if it is the one showing. */
  onDisabled(id: string): void {
    if (this.loaded?.id === id) this.clear();
  }
}

/** Enabling is a one-click action for none/hot; a restart-class plugin asks first and says what
 *  the restart interrupts. `confirmed` is the user's answer to that question. */
export interface Ask {
  confirm: true;
  id: string;
  action: 'enable' | 'disable';
  cascade?: boolean;
  message: string;
}
export type Plan = { confirm: false; id: string; confirmRestart: boolean; cascade: boolean } | Ask;

export function enablePlan(p: LabPlugin, confirmed = false): Plan {
  if (needsRestart(p) && !confirmed) {
    return {
      confirm: true, id: p.id, action: 'enable',
      message: `Enabling ${p.name || p.id} restarts the engine and interrupts every request in flight` +
        (p.has_patch ? ', and applies its patch to the engine checkout' : '') +
        '. Continue?',
    };
  }
  return { confirm: false, id: p.id, confirmRestart: confirmed, cascade: false };
}

export function disablePlan(p: LabPlugin, dependants: string[] = [], confirmed = false, cascade = false): Plan {
  const all = [p.id, ...dependants];
  if ((needsRestart(p) || dependants.length > 0) && !confirmed) {
    return {
      confirm: true, id: p.id, action: 'disable',
      ...(dependants.length ? { cascade: true } : {}),
      message: dependants.length
        ? `${dependants.join(', ')} depend${dependants.length === 1 ? 's' : ''} on ${p.name || p.id}; disable ${all.join(', ')} together? This restarts the engine and interrupts every request in flight.`
        : `Disabling ${p.name || p.id} restarts the engine and interrupts every request in flight` +
          (p.has_patch ? ', and reverts its patch on the engine checkout' : '') + '. Continue?',
    };
  }
  return { confirm: false, id: p.id, confirmRestart: confirmed, cascade: dependants.length > 0 || cascade };
}

/** A 409 from the server, in the page's terms: the server refused without confirmation (or a
 *  dependency stopped it); the page asks the same question with the server's words. */
export interface ServerRefusal {
  type: string;
  message: string;
  dependants?: string[];
}
export function refusalOf(body: unknown): ServerRefusal | null {
  const err = (body as { error?: { type?: string; message?: string; dependants?: unknown } } | null)?.error;
  if (!err || typeof err.type !== 'string') return null;
  if (err.type !== 'needs_confirmation' && err.type !== 'needs_dependants') return null;
  return {
    type: err.type,
    message: typeof err.message === 'string' && err.message ? err.message : 'The Lab asked to confirm.',
    ...(Array.isArray(err.dependants) ? { dependants: err.dependants.map(String) } : {}),
  };
}

/** The plugin's declared knobs as "K=V K2=V2"; empty when it declares none. */
export function knobsText(knobs: Record<string, string> | undefined): string {
  return Object.entries(knobs || {}).map(([k, v]) => `${k}=${v}`).join(' ');
}

/** What a plugin's status says about its knobs in the engine's effective environment (read
 *  from /proc/<pid>/environ after the restart): effective, missing, not yet checked. */
export function envWords(p: { enabled?: boolean; env?: string[]; env_ok?: boolean | null; missing?: string[] }): string {
  if (!p.env?.length) return '';
  if (!p.enabled) return 'not checked (disabled)';
  if (p.env_ok === true) return 'effective';
  if (p.env_ok === false) return `missing in the engine environment: ${(p.missing?.length ? p.missing : p.env).join(', ')}`;
  return 'not checked (engine environment not read)';
}

/** "Enabling the Lab host in chat mode": the conductor holds the engine's one extension slot, so
 *  the Lab host cannot run there. The page shows this beside the engine status. */
export const CHAT_MODE_NOTE = 'In chat mode TandemApp’s conductor holds the engine’s one extension slot, so the Lab host cannot run there; the Lab host needs an engine-mode backend.';

/** The registry entry as an install body; null when the entry names no repository. */
export function registryInstall(e: LabRegistryEntry): { url: string; ref?: string; subdir?: string } | null {
  const url = [e.url, e.repo, e.source].find((x) => typeof x === 'string' && x.trim()) as string | undefined;
  if (!url) return null;
  return {
    url: url.trim(),
    ...(typeof e.ref === 'string' && e.ref.trim() ? { ref: e.ref.trim() } : {}),
    ...(typeof e.subdir === 'string' && e.subdir.trim() ? { subdir: e.subdir.trim() } : {}),
  };
}

/** The engine's Lab status entry for a plugin id, when the engine answered. */
export function statusFor(engine: LabEngineStatus | null, id: string): LabEnginePlugin | null {
  return engine?.status?.plugins?.find((p) => p.id === id) ?? null;
}

/** The engine's own words for a plugin's state: loaded, enabled but not loaded, load error. */
export function engineWords(e: LabEnginePlugin | null): string {
  if (!e) return 'the engine has not reported it';
  if (e.load_error) return `not loaded: ${e.load_error}`;
  if (!e.enabled) return 'disabled in the engine';
  if (e.loaded) return e.routes?.length ? `loaded · ${e.routes.length} route prefix${e.routes.length === 1 ? '' : 'es'}` : 'loaded';
  return 'enabled, not loaded (a patch plugin has no engine extension)';
}

/** Whether Save in the Engine tab may send the form: repo must be an absolute path, unit has no
 *  spaces; empty values clear a field. The server validates again. */
export function configError(cfg: LabConfig): string | null {
  const repo = cfg.engine_repo.trim();
  if (repo && !repo.startsWith('/')) return 'engine_repo must be an absolute path to the engine git checkout.';
  const py = (cfg.engine_python || '').trim();
  if (py && !py.startsWith('/')) return 'engine_python must be an absolute path to an executable interpreter.';
  if (cfg.engine_unit.trim() && /\s/.test(cfg.engine_unit.trim())) return 'engine_unit is one systemd unit name (no spaces).';
  return null;
}

/** A short line for one audit row. */
export function auditWords(r: { ts?: string; actor?: string; action?: string; outcome?: string }): string {
  const when = (r.ts ?? '').replace('T', ' ');
  return `${when} · ${r.actor || 'unknown'} · ${r.action || '?'} · ${r.outcome || '?'}`;
}

/** The manifest's useful rows for the detail view (the whole table is shown as key/value). */
export function manifestRows(detail: LabDetail): { label: string; value: string }[] {
  const p = (detail.manifest?.plugin ?? {}) as Record<string, unknown>;
  const eng = (detail.manifest?.engine ?? {}) as Record<string, unknown>;
  const rows: { label: string; value: string }[] = [];
  const add = (label: string, v: unknown) => {
    if (v != null && String(v).trim()) rows.push({ label, value: String(v) });
  };
  add('Id', p.id);
  add('Version', p.version);
  add('Kind', (detail.manifest?.reload as Record<string, unknown> | undefined)?.class ? kindWords({ kind: String(p.kind ?? ''), reload: String((detail.manifest.reload as Record<string, unknown>).class ?? '') }) : p.kind);
  add('License', p.license);
  add('Homepage', p.homepage);
  add('Engine', eng.ext_api ? `ext_api ${eng.ext_api}` : eng.base_commit ? `base ${eng.base_commit}` : '');
  add('Models', Array.isArray(eng.models) ? eng.models.join(', ') : eng.models);
  const paper = detail.paper;
  add('Paper', paper?.title);
  return rows;
}

/** "12 files · 3 skills · 2 audit lines" under a detail's head. */
export function detailCounts(d: LabDetail): string {
  return `${d.files.length} file${d.files.length === 1 ? '' : 's'} · ${d.skills.length} skill${d.skills.length === 1 ? '' : 's'} · ${d.audit.length} audit line${d.audit.length === 1 ? '' : 's'}`;
}

/** A result's one-line outcome: "Enabled packed-kv (restarted)" etc. */
export function resultWords(r: LabResult, action: string): string {
  if (action === 'install') return r.ok ? 'Installed (disabled). Enable it when you are ready.' : 'Installed.';
  if (action === 'uninstall') return `Removed ${r.uninstalled || 'the plugin'}.`;
  const id = r.id || 'the plugin';
  if (action === 'enable') {
    if (r.already) return `${id} was already enabled.`;
    const base = r.loaded === false && r.reload === 'restart'
      ? `${id} enabled; the engine restarted.`
      : `${id} enabled${r.restarted ? '; the engine restarted' : ''}${r.loaded === true ? ' and loaded' : ''}.`;
    const knobs = r.knobs && Object.keys(r.knobs).length
      ? (r.env_ok === false
        ? ` Knobs missing in the engine environment: ${(r.missing?.length ? r.missing : Object.keys(r.knobs)).join(', ')}.`
        : r.env_ok === true ? ` Knobs effective: ${knobsText(r.knobs)}.` : '')
      : '';
    const verify = r.verify_ok === true ? ' Verify passed.' : r.verify_ok === false ? ' Verify failed.' : '';
    return base + knobs + verify;
  }
  if (action === 'disable') {
    if (r.already) return `${id} was already disabled.`;
    const many = (r.disabled || []).length > 1 ? ` (${(r.disabled || []).join(', ')})` : '';
    return `${id} disabled${many}${r.restarted ? '; the engine restarted' : ''}.`;
  }
  return 'Done.';
}
