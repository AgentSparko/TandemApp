import { expect, test, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { IS_MOCK, login } from './helpers';
import type { TandemCallCompanion } from '../src/chat/call-companion';

const settings = '/v1/chat-app/omni/settings';
const host = 'tandem-call-companion';
const canvas = host + ' canvas';
const menu = '.cs-more:visible';
const species = ['shiba', 'fox', 'kitten', 'owl'];

test.skip(!IS_MOCK, 'Uses the in-browser call and synthetic media devices');
test.use({ serviceWorkers: 'block' });

async function open(page: Page, noGL = false) {
  const requests: string[] = [];
  const violations: string[] = [];
  page.on('request', req => {
    if (req.url().includes('/omni/companions/')) requests.push(req.url());
  });
  page.on('console', msg => {
    if (/shader error|WebGL: INVALID|^CSP:/i.test(msg.text())) violations.push(msg.text());
  });
  // Match the dashboard's CSP, including per-script hashes. Embedded images
  // have blob: only in img-src, so the fetch-based bitmap loader would fail.
  await page.route(/\/dashboard\/\?chat=mock$/, async route => {
    const response = await route.fetch();
    const hashes = [...(await response.text()).matchAll(/<script(?![^>]*\bsrc=)[^>]*>(.*?)<\/script>/gis)]
      .map(m => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`);
    const csp = `default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; script-src 'self' ${hashes.join(' ')}; style-src 'self' 'unsafe-inline'`;
    await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } });
  });
  await page.addInitScript(disable => {
    // Cover both texture loading paths. The microphone's separate worklet
    // can hit script-src on WebKit and fall back to a script processor.
    document.addEventListener('securitypolicyviolation', e => {
      if (['img-src', 'connect-src'].includes(e.effectiveDirective)) console.error('CSP:', e.effectiveDirective, e.blockedURI);
    });
    if (disable) {
      const get = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...args: unknown[]) {
        return type === 'webgl2' ? null : Reflect.apply(get, this, [type, ...args]);
      } as typeof get;
    }
    const video = () => {
      const c = document.createElement('canvas');
      c.width = 640;
      c.height = 360;
      const stream = c.captureStream(5);
      const ctx = c.getContext('2d')!;
      ctx.fillStyle = '#273444';
      ctx.fillRect(0, 0, c.width, c.height);
      return stream;
    };
    Object.defineProperty(navigator, 'mediaDevices', { value: {
      enumerateDevices: async () => [],
      getUserMedia: async ({ audio }: MediaStreamConstraints) =>
        audio ? new AudioContext().createMediaStreamDestination().stream : video(),
      getDisplayMedia: async () => video(),
    } });
  }, noGL);
  const documentResponse = page.waitForResponse(r => r.request().resourceType() === 'document');
  await login(page, '#/chat/c_explain', '?chat=mock');
  expect((await documentResponse).headers()['content-security-policy']).toContain("connect-src 'self';");
  const start = page.getByRole('button', { name: 'Live video call' });
  await expect(start).toBeVisible();
  expect(requests).toEqual([]);
  expect(await page.evaluate(() => '__THREE__' in window)).toBe(false);
  await start.click();
  await page.getByTitle('Turn camera off').click();
  await expect(page.locator('.cs-stage.is-audio')).toBeVisible();
  return { requests, violations };
}

async function pick(page: Page, id: string) {
  await page.locator(menu).first().click();
  await page.getByLabel('Companion', { exact: true }).selectOption(id);
  await page.getByRole('button', { name: 'Close menu' }).click();
}

async function painted(page: Page, id: string, docked = false) {
  await expect(page.locator(host)).toHaveAttribute('data-species', id);
  await expect(page.locator(canvas)).toBeVisible();
  // Read before compositing discards the framebuffer. A visible but empty canvas
  // (shader compilation failure, bad camera or unbound skin) must fail this test.
  const result = await page.locator(canvas).evaluate(async (c: HTMLCanvasElement) => {
    const gl = c.getContext('webgl2')!;
    let calls = 0, triangles = 0;
    const indexed = gl.drawElements, arrays = gl.drawArrays;
    gl.drawElements = (mode, count, type, offset) => {
      calls++;
      triangles += count / 3;
      indexed.call(gl, mode, count, type, offset);
    };
    gl.drawArrays = (mode, start, count) => {
      calls++;
      triangles += count / 3;
      arrays.call(gl, mode, start, count);
    };
    await new Promise(requestAnimationFrame);
    gl.drawElements = indexed;
    gl.drawArrays = arrays;
    const pixel = new Uint8Array(4);
    gl.readPixels(c.width >> 1, c.height >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    return { alpha: pixel[3], error: gl.getError(), side: Math.max(c.width, c.height), css: c.clientWidth, calls, triangles };
  });
  expect(result.error).toBe(0);
  expect(result.alpha).toBeGreaterThan(200);
  expect(result.calls).toBeGreaterThan(0);
  expect(result.calls).toBeLessThanOrEqual(10);
  expect(result.triangles).toBeLessThanOrEqual(12_500);
  expect(result.side).toBeLessThanOrEqual(docked ? 320 : 640);
  expect(result.side).toBeLessThanOrEqual(Math.ceil(result.css * 1.5));
}

async function layout(page: Page, docked: boolean) {
  const phone = page.viewportSize()!.width === 390;
  const [min, max] = docked ? phone ? [88, 112] : [136, 168] : phone ? [240, 310] : [320, 480];
  await expect.poll(() => page.locator(canvas).evaluate((c, { min, max, docked }) => {
    const b = c.getBoundingClientRect();
    const area = document.querySelector('.cs-companion-space')!.getBoundingClientRect();
    if (b.width < min || b.width > max || b.top < area.top - 1 || b.left < area.left - 1 ||
        b.right > area.right + 1 || b.bottom > area.bottom + 1) return 'outside';
    if (!docked && (Math.abs(b.left + b.right - area.left - area.right) > 2 ||
        Math.abs(b.top + b.bottom - area.top - area.bottom) > 2)) return 'off centre';
    for (const other of document.querySelectorAll('.cs-captions-bar,.cs-nudge,.cs-dock,.cs-cam-tools,.cs-pip,.cs-perm-card,.cs-notice,.cs-overlay-stack')) {
      const r = other.getBoundingClientRect();
      if (r.width && r.left < b.right && r.right > b.left && r.top < b.bottom && r.bottom > b.top) return other.className;
    }
    return 'clear';
  }, { min, max, docked })).toBe('clear');
}

test('real companions render under the dashboard CSP and switch in the same live call @mock', async ({ page }) => {
  const { requests, violations } = await open(page);
  await painted(page, 'shiba');
  await layout(page, false);
  const transitions = await page.locator('.cs-portrait').evaluateHandle(element => {
    const durations: EffectTiming['duration'][] = [];
    const animate = element.animate.bind(element);
    element.animate = (frames, options) => {
      durations.push(typeof options === 'number' ? options : options?.duration);
      return animate(frames, options);
    };
    return durations;
  });
  const initial = await page.locator(canvas).elementHandle();
  const id = await page.locator(host).evaluate((h: TandemCallCompanion) => h.snap.callId);
  for (const name of species.slice(1)) {
    await pick(page, name);
    await painted(page, name);
    await expect.poll(async () => (await (await page.request.get(settings)).json()).companion_id).toBe(name);
  }
  expect(requests.map(url => url.split('/').pop())).toEqual(species.map(name => name + '.glb'));
  for (const name of species) {
    const response = await page.request.get(`/v1/chat-app/omni/companions/${name}.glb`);
    expect(response.headers()['content-type']).toBe('model/gltf-binary');
    const file = `../chatd/companions/${name}.glb`;
    if (existsSync(file)) expect((await response.body()).equals(readFileSync(file))).toBe(true);
    else expect(response.headers()['x-companion-fixture']).toBe('1');
  }
  await page.getByTitle('Turn camera on').click();
  await layout(page, true);
  expect(await transitions.jsonValue()).toEqual([320]);
  await painted(page, 'owl', true);
  expect(await initial!.evaluate(c => c === document.querySelector('tandem-call-companion canvas'))).toBe(true);
  expect(await page.locator(host).evaluate((h: TandemCallCompanion) => h.snap.callId)).toBe(id);
  await page.locator('#cs-nudge-input').fill('Check the live captions');
  await page.getByLabel('Send text turn').click();
  await expect(page.locator('.cs-caption-line')).toContainText('Check the live captions');
  await layout(page, true);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByTitle('Turn camera off').click();
  await layout(page, false);
  expect(await transitions.jsonValue()).toEqual([320]);
  expect(violations).toEqual([]);
});

test('pet by touch or keyboard, then drag the dock clear of video, PiP and controls @mock', async ({ page }) => {
  await open(page);
  await painted(page, 'shiba');
  const pet = page.getByRole('button', { name: /Pet Shiba puppy/ });
  if (page.viewportSize()!.width === 390) await pet.tap();
  else await pet.click();
  await expect(pet).toHaveAttribute('aria-label', /happy/);
  await expect(page.locator(host)).not.toHaveAttribute('data-petting', '');
  await pet.press('Space');
  await expect(page.locator(host)).toHaveAttribute('data-petting', '');
  await page.getByTitle('Turn camera on').click();
  await layout(page, true);
  await expect(page.locator(host)).not.toHaveAttribute('data-petting', '');
  const area = (await page.locator('.cs-companion-space').boundingBox())!;
  const dock = (await pet.boundingBox())!;
  expect(dock.x + dock.width).toBeCloseTo(area.x + area.width, 0);
  expect(dock.y + dock.height).toBeCloseTo(area.y + area.height, 0);
  async function drag(x: number, y: number) {
    const b = (await pet.boundingBox())!;
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(x, y, { steps: 4 });
    await page.mouse.up();
    await layout(page, true);
    await expect(page.locator(host)).not.toHaveAttribute('data-petting', '');
  }
  await drag(1, 1);
  expect((await pet.boundingBox())!.x).toBeCloseTo(area.x, 0);
  expect((await pet.boundingBox())!.y).toBeCloseTo(area.y, 0);
  await page.locator(menu).first().click();
  await page.locator('.cs-sheet').getByTitle('Share screen').click();
  await page.getByRole('button', { name: 'Close menu' }).click();
  await expect(page.locator('.cs-pip')).toBeVisible();
  await drag(1, page.viewportSize()!.height - 1);
  await drag(page.viewportSize()!.width - 1, page.viewportSize()!.height - 1);
  await pet.press('Enter');
  await expect(page.locator(host)).toHaveAttribute('data-petting', '');
});

test('Off and unavailable WebGL use the equalizer without requesting an animal @mock', async ({ page }) => {
  await page.request.patch(settings, { data: { companion_id: 'off' } });
  const { requests } = await open(page, true);
  const eq = page.locator('.cs-eq:visible .cs-eq-bar');
  await expect(eq).toHaveCount(12);
  await pick(page, 'kitten');
  await expect(eq).toHaveCount(12);
  expect(requests).toEqual([]);
  expect(await page.evaluate(() => '__THREE__' in window)).toBe(false);
});

test('context loss, a broken GLB and Off preserve the call and its waveform @mock', async ({ page }) => {
  await open(page);
  await painted(page, 'shiba');
  const eq = page.locator('.cs-eq:visible .cs-eq-bar');
  const gl = await page.locator(canvas).evaluateHandle((c: HTMLCanvasElement) => c.getContext('webgl2')!.getExtension('WEBGL_lose_context')!);
  await gl.evaluate(ext => ext.loseContext());
  await expect(eq).toHaveCount(12);
  await gl.evaluate(ext => ext.restoreContext());
  await painted(page, 'shiba');
  // Corrupt only the albedo. GLTFLoader can still resolve the scene.
  await page.route('**/companions/fox.glb', async route => {
    const response = await route.fetch();
    const body = await response.body();
    const end = 20 + body.readUInt32LE(12);
    const gltf = JSON.parse(body.toString('utf8', 20, end));
    const view = gltf.bufferViews[gltf.images[0].bufferView];
    const start = end + 8 + view.byteOffset;
    body.fill(0, start, start + view.byteLength);
    await route.fulfill({ response, body });
  });
  await pick(page, 'fox');
  await expect(eq).toHaveCount(12);
  await pick(page, 'owl');
  await painted(page, 'owl');
  await pick(page, 'off');
  await expect(eq).toHaveCount(12);
  await expect(page.locator(canvas)).toBeHidden();
  await expect(page.getByTitle('Turn camera on')).toBeEnabled();
});

test('slow and failed saves never stall local changes or overwrite the latest choice @mock', async ({ page }) => {
  await open(page);
  await painted(page, 'shiba');
  const saves: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/omni/settings', async route => {
    const id = route.request().postDataJSON().companion_id;
    saves.push(id);
    if (id === 'fox') await held;
    await route.fulfill({ status: 503 });
  });
  await pick(page, 'fox');
  await painted(page, 'fox');
  await pick(page, 'kitten');
  await painted(page, 'kitten');
  expect(saves).toEqual(['fox']);
  release();
  await expect(page.locator('.cs-save-warning')).toBeVisible();
  expect(saves).toEqual(['fox', 'kitten']);
  await page.getByTitle('Turn camera on').click(); // A new session.ready follows this media change.
  await layout(page, true);
  await painted(page, 'kitten', true);
  await page.getByLabel('Dismiss save warning').click();
  await expect(page.locator('.cs-save-warning')).toHaveCount(0);
});

test('hidden and minimized calls stop sampling the playback clock and resume cleanly @mock', async ({ page }) => {
  await open(page);
  await painted(page, 'shiba');
  const sampleCount = await page.locator(host).evaluateHandle((h: TandemCallCompanion) => {
    const ctrl = h.controller;
    const read = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ctrl), 'playbackProbe')!.get!;
    let count = 0;
    Object.defineProperty(ctrl, 'playbackProbe', { get() { count++; return read.call(ctrl); } });
    return () => count;
  });
  const samples = () => sampleCount.evaluate(read => read());
  async function paused() {
    const start = await samples();
    await page.evaluate(async () => {
      for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
    });
    expect(await samples()).toBe(start);
  }
  await expect.poll(samples).toBeGreaterThan(0);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await paused();
  await page.evaluate(() => {
    Reflect.deleteProperty(document, 'hidden');
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await painted(page, 'shiba');
  if (page.viewportSize()!.width === 390) {
    await page.locator(menu).first().click();
    await page.locator('.cs-sheet .cs-transcript').click();
    await expect(page.locator('.cs-drawer')).toBeVisible();
    await expect(page.locator(host)).not.toHaveAttribute('data-species', 'shiba');
    await paused();
    await page.getByLabel('Close transcript').click();
    await painted(page, 'shiba');
  }
  await page.locator(menu).first().click();
  await page.locator('.cs-sheet').getByRole('button', { name: 'Minimize call' }).click();
  await expect(page.locator('.cs-mini')).toBeVisible();
  await paused();
  await page.getByTitle('Expand live call').click();
  await painted(page, 'shiba');
});
