// The Lab page's logic without a browser: the write right and the read-only note, the confirm
// question a restart-class plugin asks (and the server's 409 refusal in the page's words), the
// panel loader (one panel at a time, removed on disable, re-evaluated on a later enable), the
// registry's install shape, and the menu/router entry under Settings.

import { afterEach, describe, expect, it } from 'vitest';
import type { LabDetail, LabEngineStatus, LabPlugin } from '../src/api/lab.ts';
import {
  CHAT_MODE_NOTE, LAB_HOST_OFF_NOTE, MANIFEST_RULES, PanelLoader, READ_ONLY_NOTE, auditWords, canWriteLab, configError,
  detailCounts, disablePlan, enablePlan, engineWords, envWords, kindWords, knobsText, labHostRunning, manifestRows,
  needsRestart, panelSlotFor, panelTag, panelUrl, refusalOf, registryInstall, resultWords, safeExternalUrl,
  statusFor, tabTitle, TABS, verifyWords,
} from '../src/lib/lab.ts';
import { MENU, crumb, menuNow, sectionOf, setRights, setViews } from '../src/lib/menu.ts';
import { VIEWS, parseHash } from '../src/lib/router.ts';

function plugin(over: Partial<LabPlugin> = {}): LabPlugin {
  return {
    id: 'packed-kv', name: 'Packed KV', version: '0.1.0', summary: '2-bit KV cache', kind: 'app', reload: 'none',
    enabled: true, installed_at: '2026-12-30T14:00:00Z', source: '', files: ['lab.toml'], requires: [], stack_commit: '',
    panel: true, ui_element: 'lab-packed-kv', has_patch: false, has_ext: false, has_app: true,
    env_ok: true, knobs: {}, ...over,
  };
}

function panelRig() {
  const children: unknown[] = [];
  const created: string[] = [];
  const removed: unknown[] = [];
  const host = {
    create: (tag: string) => { created.push(tag); return { tag }; },
    append: (el: unknown) => { children.push(el); },
    remove: (el: unknown) => { removed.push(el); const i = children.indexOf(el); if (i >= 0) children.splice(i, 1); },
  };
  return { host, children, created, removed };
}

afterEach(() => {
  setRights(null);
  setViews(null);
});

describe('Lab panel loading', () => {
  it('asks for /dashboard/lab/<id>/app/panel.js, versioned, and a new URL after an unload', () => {
    expect(panelUrl('packed-kv', '0.1.0')).toBe('/dashboard/lab/packed-kv/app/panel.js?v=0.1.0');
    expect(panelUrl('packed-kv', '0.1.0', 2)).toBe('/dashboard/lab/packed-kv/app/panel.js?v=0.1.0&n=2');
    expect(panelUrl('a/b', '1')).toBe('/dashboard/lab/a%2Fb/app/panel.js?v=1');
    expect(panelTag(plugin())).toBe('lab-packed-kv');
    expect(panelTag(plugin({ ui_element: '' }))).toBe('lab-packed-kv');
    expect(panelSlotFor(plugin())).toBe(true);
    expect(panelSlotFor(plugin({ enabled: false }))).toBe(false);
    expect(panelSlotFor(plugin({ panel: false }))).toBe(false);
  });

  it('loads one panel, reuses it for the same plugin, removes it on disable and re-imports after', async () => {
    const { host, children, created, removed } = panelRig();
    const urls: string[] = [];
    const loader = new PanelLoader(host, async (url) => { urls.push(url); return {}; });
    const p = plugin();

    await expect(loader.show(p)).resolves.toBe(true);
    expect(urls).toEqual(['/dashboard/lab/packed-kv/app/panel.js?v=0.1.0']);
    expect(children.length).toBe(1);
    expect(created).toEqual(['lab-packed-kv']);
    expect(loader.current).toBe('packed-kv');

    await expect(loader.show(p)).resolves.toBe(true);
    expect(urls.length).toBe(1);
    expect(children.length).toBe(1);

    loader.onDisabled('packed-kv');
    expect(children).toEqual([]);
    expect(removed.length).toBe(1);
    expect(loader.current).toBeNull();

    await expect(loader.show(p)).resolves.toBe(true);
    expect(urls.length).toBe(2);
    expect(urls[1]).toBe('/dashboard/lab/packed-kv/app/panel.js?v=0.1.0&n=1');
    expect(children.length).toBe(1);
  });

  it('hands out the panel element so the view can move it into its full-page slot', async () => {
    const { host, children } = panelRig();
    const loader = new PanelLoader(host, async () => ({}));
    expect(loader.element).toBeNull();
    await loader.show(plugin());
    expect(loader.element).toBe(children[0]);
    loader.clear();
    expect(loader.element).toBeNull();
  });

  it('clears the slot for a disabled plugin or one without a panel, and uses the manifest element', async () => {
    const { host, children, created } = panelRig();
    const loader = new PanelLoader(host, async () => ({}));
    await loader.show(plugin({ id: 'other', ui_element: 'lab-other', panel: true }));
    expect(created).toEqual(['lab-other']);
    expect(children.length).toBe(1);
    await expect(loader.show(plugin({ enabled: false }))).resolves.toBe(false);
    expect(children).toEqual([]);
    expect(loader.current).toBeNull();
    await loader.show(plugin({ panel: false }));
    expect(children).toEqual([]);
  });
});

describe('Lab write right and the read-only note', () => {
  const me = (permissions: string[]) => ({ authenticated: true, permissions }) as never;
  it('admins and owners write; viewers, operators and the signed-out do not', () => {
    expect(canWriteLab(me(['read', 'trust', 'settings:write']))).toBe(true);
    expect(canWriteLab(me(['read', 'settings:write', 'fleet:write']))).toBe(false);
    expect(canWriteLab(me(['read']))).toBe(false);
    expect(canWriteLab({ authenticated: false, permissions: ['trust'] } as never)).toBe(false);
    expect(canWriteLab(null)).toBe(false);
    expect(READ_ONLY_NOTE).toMatch(/Read-only/);
    expect(READ_ONLY_NOTE).toMatch(/admin or owner/);
  });
  it('names the tabs and the chat-mode limit', () => {
    expect(TABS).toEqual(['installed', 'install', 'registry', 'engine']);
    expect(tabTitle('registry')).toBe('Registry');
    expect(CHAT_MODE_NOTE).toMatch(/chat mode/);
    expect(CHAT_MODE_NOTE).toMatch(/cannot run there/);
  });
});

describe('Confirmation before a restart-class plugin changes', () => {
  it('a none/hot plugin enables with no question; a patch/restart plugin asks and says what it interrupts', () => {
    expect(enablePlan(plugin())).toEqual({ confirm: false, id: 'packed-kv', confirmRestart: false, cascade: false });
    const hot = plugin({ kind: 'extension', reload: 'hot', has_ext: true });
    expect(enablePlan(hot).confirm).toBe(false);
    const patch = plugin({ id: 'expert-reduction', name: 'Expert reduction', kind: 'patch', reload: 'restart', has_patch: true, panel: false });
    const ask = enablePlan(patch);
    expect(ask.confirm).toBe(true);
    if (ask.confirm) {
      expect(ask.action).toBe('enable');
      expect(ask.message).toMatch(/restarts the engine/);
      expect(ask.message).toMatch(/in flight/);
      expect(ask.message).toMatch(/applies its patch/);
    }
    expect(enablePlan(patch, true)).toEqual({ confirm: false, id: 'expert-reduction', confirmRestart: true, cascade: false });
    // a server refusal on a hot plugin (the Lab host was off) is confirmed like any restart
    expect(enablePlan(hot, true)).toEqual({ confirm: false, id: 'packed-kv', confirmRestart: true, cascade: false });
    expect(needsRestart(plugin({ reload: 'restart' }))).toBe(true);
    expect(needsRestart(hot)).toBe(false);
  });

  it('a patch plugin does not disable without confirmation', () => {
    const patch = plugin({ id: 'expert-reduction', name: 'Expert reduction', kind: 'patch', reload: 'restart', has_patch: true, panel: false });
    const ask = disablePlan(patch);
    expect(ask.confirm).toBe(true);
    if (ask.confirm) {
      expect(ask.action).toBe('disable');
      expect(ask.message).toMatch(/restarts the engine/);
      expect(ask.message).toMatch(/in flight/);
      expect(ask.message).toMatch(/reverts its patch/);
    }
    expect(disablePlan(patch, [], true)).toEqual({ confirm: false, id: 'expert-reduction', confirmRestart: true, cascade: false });
    const app = plugin();
    expect(disablePlan(app).confirm).toBe(false);
  });

  it('dependants turn a disable into one cascading question', () => {
    const base = plugin({ id: 'base', name: 'Base patch', kind: 'patch', reload: 'restart', has_patch: true, panel: false });
    const ask = disablePlan(base, ['child']);
    expect(ask.confirm).toBe(true);
    if (ask.confirm) {
      expect(ask.cascade).toBe(true);
      expect(ask.message).toMatch(/child depend/);
      expect(ask.message).toMatch(/base, child/);
      expect(ask.message).toMatch(/restarts the engine/);
    }
    expect(disablePlan(base, ['child'], true, false)).toEqual({ confirm: false, id: 'base', confirmRestart: true, cascade: true });
    expect(disablePlan(base, [], true)).toEqual({ confirm: false, id: 'base', confirmRestart: true, cascade: false });
  });

  it("turns the server's 409 into the same question, with its words and dependants", () => {
    const nc = refusalOf({ error: { type: 'needs_confirmation', message: 'disabling x restarts the engine; pass confirm_restart=true' } });
    expect(nc).toEqual({ type: 'needs_confirmation', message: 'disabling x restarts the engine; pass confirm_restart=true' });
    const dep = refusalOf({ error: { type: 'needs_dependants', message: 'y is required by enabled plugin(s) child', dependants: ['child'] } });
    expect(dep?.type).toBe('needs_dependants');
    expect(dep?.dependants).toEqual(['child']);
    expect(refusalOf({ error: { type: 'permission_denied', message: 'no' } })).toBeNull();
    expect(refusalOf({ error: { type: 'needs_confirmation', message: 'm' } })?.message).toBe('m');
    expect(refusalOf(undefined)).toBeNull();
    expect(refusalOf({ error: { type: 'needs_confirmation' } })?.message).toBe('The Lab asked to confirm.');
  });
});

describe('Registry, engine status and result words', () => {
  it('maps a registry entry to an install body, or null when it names no repository', () => {
    expect(registryInstall({ id: 'x', url: 'https://github.com/o/r' })).toEqual({ url: 'https://github.com/o/r' });
    expect(registryInstall({ id: 'x', repo: 'https://github.com/o/r', ref: 'v1', subdir: 'plugins/x' })).toEqual({ url: 'https://github.com/o/r', ref: 'v1', subdir: 'plugins/x' });
    expect(registryInstall({ id: 'x', source: 'https://github.com/o/r' })).toEqual({ url: 'https://github.com/o/r' });
    expect(registryInstall({ id: 'x', repo: '  ' })).toBeNull();
    expect(registryInstall({ id: 'x' })).toBeNull();
    expect(registryInstall({ id: 'x', url: '  ', repo: 'https://github.com/o/r' })).toEqual({ url: 'https://github.com/o/r' });
  });

  it('reads the engine status for a plugin and says its state in words', () => {
    const engine = {
      backend: { id: 'engine', label: 'Engine', url: 'http://127.0.0.1:8120/v1' },
      status: { plugins: [
        { id: 'a', enabled: true, loaded: true, routes: ['/v1/lab/a/', '/v1/lab/a/x'] },
        { id: 'b', enabled: true, loaded: false },
        { id: 'c', enabled: true, loaded: false, load_error: 'ImportError: no module' },
      ] },
      host_on: true, config: { engine_repo: '', engine_unit: '', backend_id: '' }, safe_mode: false,
    } as unknown as LabEngineStatus;
    expect(statusFor(engine, 'a')?.loaded).toBe(true);
    expect(statusFor(engine, 'zzz')).toBeNull();
    expect(statusFor(null, 'a')).toBeNull();
    expect(engineWords(statusFor(engine, 'a'))).toMatch(/loaded · 2 route prefixes/);
    expect(engineWords(statusFor(engine, 'b'))).toMatch(/enabled, not loaded/);
    expect(engineWords(statusFor(engine, 'c'))).toMatch(/not loaded: ImportError/);
    expect(engineWords(null)).toMatch(/has not reported/);
  });

  it('validates the config form before sending it', () => {
    expect(configError({ engine_repo: '/home/engine', engine_unit: 'tandem-engine-8020', backend_id: 'engine' })).toBeNull();
    expect(configError({ engine_repo: '', engine_unit: '', backend_id: '' })).toBeNull();
    expect(configError({ engine_repo: 'relative/path', engine_unit: '', backend_id: '' })).toMatch(/absolute path/);
    expect(configError({ engine_repo: '/x', engine_unit: 'two units', backend_id: '' })).toMatch(/unit name/);
  });

  it('reports the effective knobs with env_ok, in words', () => {
    expect(knobsText({ NEMOCHONK_MOE_TOPK: '7' })).toBe('NEMOCHONK_MOE_TOPK=7');
    expect(knobsText({ A: '1', B: '2' })).toBe('A=1 B=2');
    expect(knobsText(undefined)).toBe('');
    const p = plugin({ env: ['NEMOCHONK_MOE_TOPK'], knobs: { NEMOCHONK_MOE_TOPK: '7' }, env_ok: true });
    expect(envWords(p)).toBe('effective');
    expect(envWords({ ...p, env_ok: false, missing: ['NEMOCHONK_MOE_TOPK'] })).toBe('missing in the engine environment: NEMOCHONK_MOE_TOPK');
    expect(envWords({ ...p, env_ok: false, missing: [] })).toBe('missing in the engine environment: NEMOCHONK_MOE_TOPK');
    expect(envWords({ ...p, env_ok: null })).toBe('not checked (engine environment not read)');
    expect(envWords({ ...p, enabled: false })).toBe('not checked (disabled)');
    expect(envWords(plugin())).toBe('');
    expect(resultWords({ id: 'x', enabled: true, restarted: true, env_ok: true, knobs: { NEMOCHONK_MOE_TOPK: '7' } }, 'enable'))
      .toBe('x enabled; the engine restarted. Knobs effective: NEMOCHONK_MOE_TOPK=7.');
    expect(resultWords({ id: 'x', enabled: true, restarted: true, env_ok: false, knobs: { NEMOCHONK_MOE_TOPK: '7' }, missing: ['NEMOCHONK_MOE_TOPK'] }, 'enable'))
      .toBe('x enabled; the engine restarted. Knobs missing in the engine environment: NEMOCHONK_MOE_TOPK.');
  });

  it('words the Lab host state, the verify result and the manifest rules', () => {
    expect(LAB_HOST_OFF_NOTE).toMatch(/Lab host is not running on this engine/);
    expect(labHostRunning(null)).toBe(false);
    expect(labHostRunning({ lab_host: false } as never)).toBe(false);
    expect(labHostRunning({ lab_host: true } as never)).toBe(true);
    expect(labHostRunning({} as never)).toBe(true);
    expect(verifyWords(true)).toBe('verify passed');
    expect(verifyWords(false)).toBe('verify failed');
    expect(verifyWords(null)).toBe('verify not run');
    expect(verifyWords(undefined)).toBe('verify not run');
    expect(MANIFEST_RULES).toMatch(/MAJOR\.MINOR\.PATCH/);
    expect(MANIFEST_RULES).toMatch(/100755/);
    expect(configError({ engine_repo: '', engine_unit: '', backend_id: '', engine_python: 'relative/py' })).toMatch(/engine_python must be an absolute path/);
    expect(resultWords({ id: 'x', enabled: true, restarted: true, verify_ok: true }, 'enable')).toBe('x enabled; the engine restarted. Verify passed.');
    expect(resultWords({ id: 'x', enabled: true, restarted: true, verify_ok: false }, 'enable')).toBe('x enabled; the engine restarted. Verify failed.');
  });

  it('drops non-https links from a manifest, README or registry entry', () => {
    expect(safeExternalUrl('https://arxiv.org/abs/2612.13386')).toBe('https://arxiv.org/abs/2612.13386');
    expect(safeExternalUrl('javascript:alert(1)')).toBeNull();
    expect(safeExternalUrl('data:text/html,hi')).toBeNull();
    expect(safeExternalUrl('http://example.invalid/')).toBeNull();
    expect(safeExternalUrl('not a url')).toBeNull();
    expect(safeExternalUrl('')).toBeNull();
    expect(safeExternalUrl(undefined)).toBeNull();
  });

  it('summarises a result for the notice line', () => {
    expect(resultWords({ ok: true }, 'install')).toMatch(/Installed \(disabled\)/);
    expect(resultWords({ uninstalled: 'x' }, 'uninstall')).toBe('Removed x.');
    expect(resultWords({ id: 'x', enabled: true, restarted: true, loaded: true }, 'enable')).toBe('x enabled; the engine restarted and loaded.');
    expect(resultWords({ id: 'x', enabled: true, already: true }, 'enable')).toBe('x was already enabled.');
    expect(resultWords({ id: 'x', enabled: false, restarted: true, disabled: ['x', 'y'] }, 'disable')).toBe('x disabled (x, y); the engine restarted.');
    expect(resultWords({ id: 'x', enabled: false, already: true }, 'disable')).toBe('x was already disabled.');
  });
});

describe('The Lab in the menu and the router, under Settings', () => {
  it('routes #/lab to the lab view and has the section name', () => {
    expect(VIEWS).toContain('lab');
    expect(parseHash('#/lab').view).toBe('lab');
    expect(sectionOf('lab')).toBe('lab');
    expect(crumb('lab')).toEqual({ group: 'Settings', label: 'Lab' });
  });

  it('shows Lab only to those with trust, keeps the Settings tail, and never edits MENU', () => {
    const menuIds = () => menuNow().flatMap((g) => g.items.map((i) => i.id));
    expect(MENU.flatMap((g) => g.items.map((i) => i.id))).not.toContain('lab');
    setRights(['read', 'self']);
    expect(menuIds()).not.toContain('lab');
    expect(menuNow().find((g) => g.label === 'Settings')!.items.map((i) => i.label)).toEqual(['Get started', 'Add engine', 'Add Spark', 'App', 'Account']);
    setRights(['read', 'self', 'users']);
    expect(menuNow().find((g) => g.label === 'Settings')!.items.map((i) => i.label).slice(-2)).toEqual(['Account', 'Users & access']);
    setRights(['read', 'self', 'users', 'trust']);
    expect(menuIds()).toContain('lab');
    expect(menuNow().find((g) => g.label === 'Settings')!.items.map((i) => i.label)).toEqual(['Get started', 'Add engine', 'Add Spark', 'App', 'Lab', 'Account', 'Users & access']);
    setRights(null);
    expect(menuNow()).toBe(MENU);
    expect(menuIds()).not.toContain('lab');
    // a hidden role-view set does not hide Lab: it is not one of the role-viewed sections
    setRights(['read', 'self', 'users', 'trust']);
    setViews(['chat']);
    expect(menuNow().flatMap((g) => g.items.map((i) => i.id))).toContain('lab');
  });
});

describe('Detail helpers', () => {
  it('reads the manifest rows, counts and the audit line', () => {
    const detail = {
      plugin: plugin({ kind: 'patch', reload: 'restart', has_patch: true }),
      manifest: {
        plugin: { id: 'packed-kv', version: '0.1.0', kind: 'patch', license: 'MIT', homepage: 'https://example.invalid/p' },
        engine: { base_commit: 'abc1234', models: ['nemochonk-*'] },
        reload: { class: 'restart', reason: 'touches an op' },
      },
      readme: '# Hi', credits: 'credits', paper: { title: 'A paper', url: 'https://arxiv.org/abs/1' },
      skills: [{ name: 'tuning', description: 'how to tune' }], files: ['lab.toml', 'README.md', 'CREDITS.md'],
      audit: [{ ts: '2026-12-30T14:00:00Z', actor: 'appowner', action: 'enable', id: 'packed-kv', version: '0.1.0', outcome: 'ok' }],
      stack_commit: 'abc', requires: [],
    } as unknown as LabDetail;
    const rows = manifestRows(detail);
    expect(rows.map((r) => r.label)).toEqual(expect.arrayContaining(['Id', 'Version', 'Kind', 'License', 'Homepage', 'Engine', 'Models', 'Paper']));
    expect(rows.find((r) => r.label === 'Kind')!.value).toBe('patch · restart');
    expect(rows.find((r) => r.label === 'Engine')!.value).toBe('base abc1234');
    expect(rows.find((r) => r.label === 'Models')!.value).toBe('nemochonk-*');
    expect(detailCounts(detail)).toBe('3 files · 1 skill · 1 audit line');
    expect(auditWords(detail.audit[0])).toBe('2026-12-30 14:00:00Z · appowner · enable · ok');
    expect(kindWords({ kind: 'app', reload: 'none' })).toBe('app · none');
  });
});
