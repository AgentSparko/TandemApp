// Regression & stress coverage for:
// 1. Time-range filters (5m / 1h / 6h / 24h / 7d) across Overview, Performance (Live/Requests/History), Events
// 2. Long provider model catalogs (75+ models): compact preview + Show all + bounded scroll + inline search on desktop & mobile
// 3. Single left-nav icon column (no doubled .istrip + .lpanel icons on desktop, tablet, or phone)
// 4. Overview Deployments defaulting to active-only (hiding 0 tok/s idle models) with Active/All toggle
// 5. Usage Tokens per day transparent note when thinking_requests > 0 and reasoning_tokens == 0
import { expect, test, type Page } from '@playwright/test';
import { IS_MOCK, login, setMode } from './helpers';

const SHOTS = process.env.QA_SHOTS_DIR || '';

/** Intercepts fleet endpoints to mirror a live multi-provider deployment: 1 active local Spark
 *  serving TandemLLM (~42 tok/s) + 4 idle OCR models, plus DeepSeek (2 idle) and Google Gemini (75 idle). */
async function mountLargeCatalog(page: Page) {
  const geminiModels = Array.from({ length: 75 }, (_, i) => `models/gemini-${String(i + 1).padStart(2, '0')}-flash`);
  const ocrModels = ['lightonocr-3-1b', 'lightonocr-3-4b', 'ocria-1', 'paddleocr-vl-1.8'];
  const dsModels = ['deepseek-flash', 'deepseek-v4-pro'];

  const extraNodes = [
    {
      id: 'b-deepseek',
      alias: 'DeepSeek (cloud)',
      colour: 2,
      icon: 'cloud',
      tags: [],
      class: 'backend',
      backend: {
        id: 'deepseek',
        kind: 'deepseek',
        cloud: true,
        url: 'https://api.deepseek.com',
        key_set: true,
        state: 'up',
        error: null,
        latency_ms: 82,
        models: dsModels,
        routes: [],
        figures: 'gateway',
        engine_api: null,
      },
      hw: 'cloud API',
      dmi: '',
      owned: false,
      transport: 'https',
      address: 'api.deepseek.com:443',
      version: '',
      status: 'up',
      status_text: 'up',
      since: 1700000000,
      lease_end: null,
      cost_per_hour: null,
      inventory: { ram_gb: 0, gpu: '', vram_gb: 0, cpu: '', cores: 0, disk_gb: 0, nics: [] },
      pairing: { state: 'paired', via: null, fingerprint: null, paired_at: null, host_key: null },
      drain: null,
    },
    {
      id: 'b-gemini',
      alias: 'Google Gemini',
      colour: 4,
      icon: 'cloud',
      tags: [],
      class: 'backend',
      backend: {
        id: 'gemini',
        kind: 'gemini',
        cloud: true,
        url: 'https://generativelanguage.googleapis.com',
        key_set: true,
        state: 'up',
        error: null,
        latency_ms: 64,
        models: geminiModels,
        routes: [],
        figures: 'gateway',
        engine_api: null,
      },
      hw: 'cloud API',
      dmi: '',
      owned: false,
      transport: 'https',
      address: 'generativelanguage.googleapis.com:443',
      version: '',
      status: 'up',
      status_text: 'up',
      since: 1700000000,
      lease_end: null,
      cost_per_hour: null,
      inventory: { ram_gb: 0, gpu: '', vram_gb: 0, cpu: '', cores: 0, disk_gb: 0, nics: [] },
      pairing: { state: 'paired', via: null, fingerprint: null, paired_at: null, host_key: null },
      drain: null,
    },
  ];

  const mkDep = (id: string, name: string, member: string, pack = '') => ({
    id,
    name,
    model: name,
    pack,
    type: 'single',
    members: [member],
    api_id: name,
    ctx: 131072,
    status: 'serving',
    status_text: 'serving',
    record: false,
    state: 'serving',
    managed: false,
  });

  await page.route('**/v1/fleet/nodes', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { nodes: { id: string }[] };
    const first = body.nodes[0];
    await route.fulfill({ response: res, json: { ...body, nodes: [first, ...extraNodes] } });
  });

  await page.route('**/v1/fleet/deployments', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { deployments: unknown[] };
    const deps = [
      mkDep('dep-tandem', 'TandemLLM', 'desk', 'exl3-sc'),
      ...ocrModels.map((m) => mkDep(`dep-${m}`, m, 'desk')),
      ...dsModels.map((m) => mkDep(`dep-${m}`, m, 'b-deepseek')),
      ...geminiModels.map((m) => mkDep(`dep-${m}`, m, 'b-gemini')),
    ];
    await route.fulfill({ response: res, json: { ...body, deployments: deps } });
  });

  await page.route(/\/v1\/fleet\/metrics(\?|$)/, async (route) => {
    const url = new URL(route.request().url());
    const source = url.searchParams.get('source') ?? '';
    const metric = url.searchParams.get('metric') ?? '';
    if (source.startsWith('deployment:')) {
      const depId = source.slice('deployment:'.length);
      const val = depId === 'dep-tandem' ? 42 : 0;
      const now = Math.floor(Date.now() / 1000);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: {
          contract_version: '1.0',
          source,
          metric,
          range: url.searchParams.get('range') ?? '5m',
          step_s: 30,
          timestamps: [now - 60, now - 30, now],
          series: [{ node: depId === 'dep-tandem' ? 'desk' : 'b-gemini', values: [val, val, val] }],
        },
      });
      return;
    }
    const res = await route.fetch();
    const body = (await res.json()) as { series?: { node: string; values: (number | null)[] }[] };
    if (body.series) {
      const deskSeries = body.series.filter((s) => s.node === 'desk');
      const len = deskSeries[0]?.values.length ?? 3;
      const zeros = Array(len).fill(0);
      body.series = [
        ...deskSeries,
        { node: 'b-deepseek', values: zeros },
        { node: 'b-gemini', values: zeros },
      ];
    }
    await route.fulfill({ response: res, json: body });
  });
}

test.describe('UI polish & fixes', () => {
  test.use({ serviceWorkers: 'block' });
  test.skip(!IS_MOCK, 'uses the mock fleet');

  test.beforeEach(async ({ request }) => {
    await setMode(request, 'ok');
    await request.post('/__mock/fleet', { data: { reset: true } });
  });

  test('no doubled left-sidebar icons across desktop expanded/collapsed, Chat, tablet, and 375px phone', async ({ page }, info) => {
    test.skip(info.project.name === 'webkit-phone', 'desktop/tablet/phone resize test');
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, '#/overview', '?fleet=fleet4&chat=mock');

    // Desktop expanded on Overview: .lpanel visible, .istrip collapsed to width 0 (no doubled icons!)
    await expect(page.locator('.lpanel')).toBeVisible();
    expect(await page.locator('.istrip').evaluate((el) => el.getBoundingClientRect().width)).toBe(0);
    expect(await page.locator('.lpanel').evaluate((el) => el.getBoundingClientRect().width)).toBeGreaterThan(200);

    // Desktop collapsed: .lpanel collapses to 0, .istrip expands cleanly with aligned indicator
    await page.locator('.side-btn[data-side="left"]').click();
    await expect.poll(() => page.locator('.lpanel').evaluate((el) => el.getBoundingClientRect().width)).toBe(0);
    await expect.poll(() => page.locator('.istrip').evaluate((el) => el.getBoundingClientRect().width)).toBeGreaterThanOrEqual(44);
    const off = () => page.evaluate(() => Math.abs(document.querySelector('.istrip .ind')!.getBoundingClientRect().top - document.querySelector('.istrip a.is-on')!.getBoundingClientRect().top));
    await expect.poll(off).toBeLessThan(2);
    await page.locator('.side-btn[data-side="left"]').click();
    await expect.poll(() => page.locator('.istrip').evaluate((el) => el.getBoundingClientRect().width)).toBe(0);

    // Chat owns .lpanel (conversation list), so .istrip stays visible beside it
    await page.locator('.lpanel .nav-i[data-section="chat"]').click();
    await expect(page.locator('.shell')).toHaveClass(/has-own-panel/);
    await expect.poll(() => page.locator('.istrip').evaluate((el) => el.getBoundingClientRect().width)).toBeGreaterThanOrEqual(44);
    await expect(page.locator('.lpanel qse-chat-rail .ch-new')).toBeInViewport();

    // Tablet (820px) on Chat: opening left drawer slides Chat's conversation history sidebar into viewport
    await page.setViewportSize({ width: 820, height: 1000 });
    await expect(page.locator('.shell')).toHaveAttribute('data-w', 'tablet');
    await page.locator('.side-btn[data-side="left"]').click();
    await expect(page.locator('.lpanel qse-chat-rail .ch-new')).toBeInViewport();
    await expect.poll(() => page.locator('.lpanel').evaluate((el) => Math.round(el.getBoundingClientRect().left))).toBeGreaterThanOrEqual(44);
    await page.keyboard.press('Escape');

    // Phone (375px) on Chat: opening left drawer shows both .istrip and Chat's history rail in viewport
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(page.locator('.shell')).toHaveAttribute('data-w', 'phone');
    await page.locator('.side-btn[data-side="left"]').click();
    await expect(page.locator('.istrip')).toBeInViewport();
    await expect(page.locator('.lpanel qse-chat-rail .ch-new')).toBeInViewport();
    await expect.poll(() => page.locator('.lpanel').evaluate((el) => Math.round(el.getBoundingClientRect().left))).toBeGreaterThanOrEqual(44);
    await page.keyboard.press('Escape');

    // Tablet (820px) on Overview: opening left drawer anchors .lpanel at x=0 (covering .istrip)
    await page.setViewportSize({ width: 820, height: 1000 });
    await page.locator('.istrip a.strip-i[data-section="overview"]').click();
    await expect(page.locator('.shell')).toHaveAttribute('data-w', 'tablet');
    await page.locator('.side-btn[data-side="left"]').click();
    await expect(page.locator('.lpanel')).toBeInViewport();
    await expect.poll(() => page.locator('.lpanel').evaluate((el) => Math.round(el.getBoundingClientRect().left))).toBe(0);
    await page.keyboard.press('Escape');

    // Phone (375px) on Overview: opening left drawer shows ONLY .lpanel at x=0 (.istrip hidden)
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(page.locator('.shell')).toHaveAttribute('data-w', 'phone');
    await page.locator('.side-btn[data-side="left"]').click();
    await expect(page.locator('.lpanel')).toBeInViewport();
    await expect(page.locator('.istrip')).toBeHidden();
    await expect.poll(() => page.locator('.lpanel').evaluate((el) => Math.round(el.getBoundingClientRect().left))).toBe(0);
  });

  test('75-model provider catalog stays compact, searchable, scrollable, and Overview shows only active deployments by default', async ({ page }, info) => {
    test.skip(info.project.name === 'webkit-phone', 'explicit desktop + 375px viewport check');
    await page.setViewportSize({ width: 1440, height: 900 });
    await mountLargeCatalog(page);

    const depMetricCalls: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/v1/fleet/metrics') && req.url().includes('source=deployment%3A')) {
        depMetricCalls.push(req.url());
      }
    });

    await login(page, '#/overview', '?fleet=fleet4');
    await expect(page.locator('.ncard[data-node="b-gemini"]')).toBeVisible();

    // 1. Member card stays compact (< 420px tall instead of ~3000px) and never storms 75 metric calls for idle cloud node
    const geminiCard = page.locator('.ncard[data-node="b-gemini"]');
    const collapsedH = await geminiCard.evaluate((el) => el.getBoundingClientRect().height);
    expect(collapsedH).toBeLessThan(420);
    expect(depMetricCalls.length).toBeLessThan(15);

    // 2. Clicking Show all (75) expands bounded scrollable list with search without navigating away
    await geminiCard.locator('[data-model-toggle]').click();
    await expect(page).toHaveURL(/#\/overview/);
    const scrollBox = geminiCard.locator('.ml-scroll');
    await expect(scrollBox).toBeVisible();
    const scrollDims = await scrollBox.evaluate((el) => ({ sh: el.scrollHeight, ch: el.clientHeight }));
    expect(scrollDims.sh).toBeGreaterThan(scrollDims.ch);
    await geminiCard.locator('.ml-search').fill('gemini-42');
    await expect(geminiCard.locator('.ml-item')).toHaveCount(1);
    await expect(geminiCard.locator('.ml-item')).toContainText('models/gemini-42-flash');

    if (SHOTS) {
      // Open right sidebar so screenshot shows Sparks sidebar compacted too
      await page.locator('.side-btn[data-side="right"]').click();
      await expect(page.locator('aside.ctx .mini-now')).toHaveCount(3);
      await page.screenshot({ path: `${SHOTS}/qa-overview-dark-75models.png`, fullPage: true });
    }

    await geminiCard.locator('[data-model-toggle]').click();
    await expect(geminiCard.locator('.ml-search')).toHaveCount(0);

    // 3. Right sidebar Sparks card stays compact and scrollable
    if (await page.locator('.shell.ctx-closed').count()) {
      await page.locator('.side-btn[data-side="right"]').click();
    }
    const sideGemini = page.locator('aside.ctx .mini-now').filter({ hasText: 'Google Gemini' });
    expect(await sideGemini.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThan(180);
    await sideGemini.locator('[data-model-toggle]').click();
    await expect(sideGemini.locator('.ml-scroll')).toBeVisible();
    await sideGemini.locator('.ml-search').fill('gemini-75');
    await expect(sideGemini.locator('.ml-item')).toHaveCount(1);

    // 4. Overview Deployments shows ONLY active model (TandemLLM) by default; All reveals search + scrollbox
    await expect(page.locator('.dep-row')).toHaveCount(1);
    await expect(page.locator('.dep-row[data-dep="dep-tandem"]')).toBeVisible();
    await page.locator('[data-panel="deployments"] [data-dep-filter="all"]').click();
    await expect(page.locator('[data-panel="deployments"] .dep-list-scroll')).toBeVisible();
    await page.locator('[data-panel="deployments"] .ml-search').fill('deepseek-v4');
    await expect(page.locator('.dep-row')).toHaveCount(1);
    await expect(page.locator('.dep-row')).toContainText('deepseek-v4-pro');

    // Switching scope to Desk (<=8 deployments) clears stale search filter so rows are never trapped hidden
    await page.locator('qse-scope-bar .scope-dd-btn').click();
    await page.locator('.scope-menu .scope-opt[data-scope="desk"]').click();
    await expect(page.locator('.dep-row')).toHaveCount(5);
    await page.locator('qse-scope-bar .scope-dd-btn').click();
    await page.locator('.scope-menu .scope-opt[data-scope="all"]').click();
    await expect(page.locator('[data-panel="deployments"] .dep-list-scroll')).toBeVisible();

    // 5. Scope bar dropdown caps Deployments to 6 with Show all + search + scrollbar
    await page.locator('qse-scope-bar .scope-dd-btn').click();
    await expect(page.locator('.scope-menu [data-scope-deps-toggle]')).toContainText('Show all deployments');
    await page.locator('.scope-menu [data-scope-deps-toggle]').click();
    await expect(page.locator('.scope-menu .scope-dep-scroll')).toBeVisible();
    await page.locator('.scope-menu .ml-search').fill('gemini-12');
    await expect(page.locator('.scope-menu .scope-dep-scroll .scope-opt')).toHaveCount(1);
    await page.keyboard.press('Escape');

    // 6. Light theme desktop screenshot
    if (SHOTS) {
      await page.locator('.btn-theme').click();
      await page.locator('[data-panel="deployments"] [data-dep-filter="active"]').click();
      await page.screenshot({ path: `${SHOTS}/qa-overview-light-75models.png`, fullPage: true });
      await page.locator('.btn-theme').click();
    }

    // 7. Mobile (375px) layout: zero horizontal overflow, Show all + scroll + scope sheet work cleanly
    await page.setViewportSize({ width: 375, height: 812 });
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
    await geminiCard.locator('[data-model-toggle]').click();
    await expect(geminiCard.locator('.ml-scroll')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
    if (SHOTS) {
      await page.screenshot({ path: `${SHOTS}/qa-overview-mobile-375.png`, fullPage: true });
    }
    await page.locator('.scope-chip').click();
    await expect(page.locator('.scope-sheet [data-scope-deps-toggle]')).toBeVisible();
    await page.locator('.scope-sheet [data-scope-deps-toggle]').click();
    await expect(page.locator('.scope-sheet .scope-dep-scroll')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
  });

  test('time-range filters (5m, 1h, 6h, 24h, 7d) work across Overview, Performance Live, Performance Requests, and Events', async ({ page }, info) => {
    test.skip(info.project.name === 'webkit-phone', 'desktop range verification');
    await page.setViewportSize({ width: 1440, height: 900 });

    const metricRanges: string[] = [];
    const eventSinces: string[] = [];
    page.on('request', (req) => {
      const u = new URL(req.url());
      if (u.pathname.endsWith('/v1/fleet/metrics')) {
        const r = u.searchParams.get('range');
        if (r) metricRanges.push(r);
      }
      if (u.pathname.endsWith('/v1/fleet/events')) {
        const s = u.searchParams.get('since');
        if (s) eventSinces.push(s);
      }
    });

    // Overview: switching 5m -> 1h -> 6h -> 24h -> 7d requests each range
    await login(page, '#/overview', '?fleet=fleet4');
    const bar = page.locator('qse-scope-bar');
    for (const r of ['1h', '6h', '24h', '7d'] as const) {
      metricRanges.length = 0;
      await bar.getByRole('button', { name: r, exact: true }).click();
      await expect(bar.getByRole('button', { name: r, exact: true })).toHaveAttribute('aria-pressed', 'true');
      await expect.poll(() => metricRanges.includes(r)).toBe(true);
    }

    // Performance -> Requests (Screenshot 1 bug!): 7d renders fleet-chart over 7d, 6h fetches ONLY 6h, 5m returns to live stack
    await page.goto('./?fleet=fleet4#/performance?tab=requests');
    await expect(page.locator('qse-parallel qse-stack')).toBeVisible();
    metricRanges.length = 0;
    await bar.getByRole('button', { name: '7d', exact: true }).click();
    await expect(page.locator('qse-parallel qse-fleet-chart')).toBeVisible();
    await expect.poll(() => metricRanges.includes('7d')).toBe(true);
    if (SHOTS) {
      await page.screenshot({ path: `${SHOTS}/qa-perf-requests-7d.png` });
    }
    metricRanges.length = 0;
    await bar.getByRole('button', { name: '6h', exact: true }).click();
    await expect.poll(() => metricRanges.includes('6h')).toBe(true);
    expect(metricRanges).not.toContain('7d');
    await bar.getByRole('button', { name: '5m', exact: true }).click();
    await expect(page.locator('qse-parallel qse-stack')).toBeVisible();

    // Performance -> Live: 24h and 6h both update Cache sources window (6h never reverts to "last hour")
    await page.goto('./?fleet=fleet4#/performance');
    metricRanges.length = 0;
    await bar.getByRole('button', { name: '24h', exact: true }).click();
    await expect.poll(() => metricRanges.includes('24h')).toBe(true);
    await expect(page.locator('#cache-sources')).toContainText('last 24 h');
    await bar.getByRole('button', { name: '6h', exact: true }).click();
    await expect(page.locator('#cache-sources')).toContainText('last 6 h');

    // Performance -> History: clicking 24h then 6h stays on 24 h (does not jump to 7 d)
    await page.goto('./?fleet=fleet4#/performance?tab=history');
    await bar.getByRole('button', { name: '24h', exact: true }).click();
    await expect(page.locator('qse-perf-history [role="radio"][aria-checked="true"]')).toContainText('24 h');
    await bar.getByRole('button', { name: '6h', exact: true }).click();
    await expect(page.locator('qse-perf-history [role="radio"][aria-checked="true"]')).toContainText('24 h');

    // Events & Alerts: switching to 24h and back to 6h passes since= and updates subtitle
    await page.goto('./?fleet=fleet4#/events');
    eventSinces.length = 0;
    await bar.getByRole('button', { name: '24h', exact: true }).click();
    await expect.poll(() => eventSinces.length > 0).toBe(true);
    await expect(page.locator('[data-panel="timeline"]')).toContainText('24 h');
    eventSinces.length = 0;
    await bar.getByRole('button', { name: '6h', exact: true }).click();
    await expect.poll(() => eventSinces.length > 0).toBe(true);
    await expect(page.locator('[data-panel="timeline"]')).toContainText('6 h');
  });

  test('Usage Tokens per day shows clear footnote when thinking_requests > 0 but reasoning_tokens == 0', async ({ page }, info) => {
    test.skip(info.project.name === 'webkit-phone', 'desktop usage check');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.route(/\/v1\/.*\/usage(\?|$)/, async (route) => {
      const res = await route.fetch();
      const data = (await res.json()) as {
        totals?: { thinking_requests: number; reasoning_tokens: number };
        buckets?: { reasoning_tokens: number }[];
      };
      if (data?.totals && Array.isArray(data.buckets)) {
        data.totals.thinking_requests = 3135;
        data.totals.reasoning_tokens = 0;
        for (const b of data.buckets) b.reasoning_tokens = 0;
      }
      await route.fulfill({ response: res, json: data });
    });

    await login(page, '#/usage', '?fleet=fleet4');
    await expect(page.locator('[data-unsplit-reasoning]')).toBeVisible();
    await expect(page.locator('[data-unsplit-reasoning]')).toContainText('3,135 thinking requests');
    await expect(page.locator('[data-unsplit-reasoning]')).toContainText('completion_tokens_details.reasoning_tokens');
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test('Usage Tokens per day does NOT show false-positive unsplit note on 30d when 365d reasoning_tokens are present', async ({ page }, info) => {
    test.skip(info.project.name === 'webkit-phone', 'desktop usage check');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.route(/\/v1\/.*\/usage(\?|$)/, async (route) => {
      const res = await route.fetch();
      const data = (await res.json()) as {
        totals?: { thinking_requests: number; reasoning_tokens: number };
        buckets?: { reasoning_tokens: number }[];
      };
      if (data?.totals && Array.isArray(data.buckets)) {
        data.totals.thinking_requests = 3000;
        data.totals.reasoning_tokens = 600000;
        for (const b of data.buckets) b.reasoning_tokens = 0;
        if (data.buckets.length) data.buckets[data.buckets.length - 1].reasoning_tokens = 2000;
      }
      await route.fulfill({ response: res, json: data });
    });

    await login(page, '#/usage?range=30d', '?fleet=fleet4');
    await expect(page.locator('#chart-tokens qse-bars')).toBeVisible();
    await expect(page.locator('[data-unsplit-reasoning]')).toHaveCount(0);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });
});
