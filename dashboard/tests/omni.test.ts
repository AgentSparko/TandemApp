import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TemplateResult } from 'lit';
import { locate } from '../src/chat/call-location';
import { Omni } from '../src/views/omni';
import { RemoteChatBackend } from '../src/chat/remote';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('one-shot device location', () => {
  it('distinguishes unavailable, denial and both timeout paths', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', {});
    expect((await locate()).status).toBe('unavailable');
    const getCurrentPosition = vi.fn();
    vi.stubGlobal('navigator', { geolocation: { getCurrentPosition } });
    for (const [code, status] of [[1, 'denied'], [2, 'unavailable'], [3, 'timeout']]) {
      getCurrentPosition.mockImplementationOnce((_, error) => error({ code }));
      expect(await locate()).toEqual({ status });
    }
    const stalled = locate();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await stalled).toEqual({ status: 'timeout' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('limits precision before a fix leaves the device', async () => {
    const coords = { latitude: 12.34567, longitude: 45.67891, accuracy: 9 };
    vi.stubGlobal('navigator', { geolocation: { getCurrentPosition: (ok: PositionCallback) => ok({ coords } as GeolocationPosition) } });
    expect(await locate(true)).toMatchObject({ status: 'granted', location: { lat: 12.35, lon: 45.68, approximate: true } });
    expect(await locate()).toMatchObject({ location: { lat: 12.346, lon: 45.679 } });
  });

  it('requires explicit consent for text context and sends no fix after denial', async () => {
    const getCurrentPosition = vi.fn(ok => ok({ coords: { latitude: 10, longitude: 20, accuracy: 5 } }));
    vi.stubGlobal('navigator', { geolocation: { getCurrentPosition } });
    vi.stubGlobal('confirm', vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true));
    const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ share_chat_location: true, location_mode: 'ask' }));
    vi.stubGlobal('fetch', send);
    const backend = new RemoteChatBackend();
    for (const client_msg_id of ['1', '2']) await backend.send('conv', { client_msg_id, text: 'nearby' });
    expect(getCurrentPosition).toHaveBeenCalledOnce();
    expect(JSON.parse(String(send.mock.calls[1][1].body))).not.toHaveProperty('location');
    expect(JSON.parse(String(send.mock.calls[3][1].body))).toMatchObject({ location: { lat: 10, lon: 20 } });
  });
});

describe('Omni & Voice', () => {
  it('shows all five companions in Call defaults and persists only the selected companion', async () => {
    const fetch = vi.fn(async (url: string, init: RequestInit) =>
      Response.json(url.endsWith('settings') ? JSON.parse(String(init.body || '{"companion_id":"fox"}')) : { voices: [] }));
    vi.stubGlobal('fetch', fetch);
    const page = new Omni();
    await page.load();
    const panels = page.render().values.find(v => (v as TemplateResult)?.strings?.some(s => s.includes('Call defaults'))) as TemplateResult;
    const field = panels.values.find(v => (v as TemplateResult)?.values?.includes('Companion')) as TemplateResult;
    expect(field.values).toContain('companion_id');
    const options = field.values.find(Array.isArray) as TemplateResult[];
    expect(options.map(o => o.values)).toEqual([
      ['shiba', false, 'Shiba puppy'], ['fox', true, 'Red fox cub'], ['kitten', false, 'Tabby kitten'],
      ['owl', false, 'Snowy owl'], ['off', false, 'Off (waveform)'],
    ]);
    const change = field.values[field.strings.findIndex(s => s.endsWith('@change='))] as (e: unknown) => Promise<void>;
    await change({ target: { value: 'off' } });
    expect(fetch).toHaveBeenLastCalledWith('/v1/chat-app/omni/settings',
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ companion_id: 'off' }) }));
    expect(page).toMatchObject({ prefs: { companion_id: 'off' } });
  });

  it('defaults to balanced with Thinking off and PATCHes each rendered turn control independently', async () => {
    const fetch = vi.fn(async (url: string, init: RequestInit) =>
      Response.json(url.endsWith('settings') ? JSON.parse(String(init.body || '{}')) : { voices: [] }));
    vi.stubGlobal('fetch', fetch);
    const page = new Omni();
    await page.load();
    expect(page).toMatchObject({ prefs: { turn_pace: 'balanced', duplex_sensitivity: 'balanced', thinking_default: false } });
    for (const [label, key, value] of [
      ['Turn-end pace', 'turn_pace', 'fast'],
      ['Duplex turn sensitivity', 'duplex_sensitivity', 'patient'],
    ]) {
      const panels = page.render().values.find(v => (v as TemplateResult)?.strings?.some(s => s.includes('Call defaults'))) as TemplateResult;
      const field = panels.values.find(v => (v as TemplateResult)?.values?.includes(label)) as TemplateResult;
      expect(field.values).toContain(key);
      const change = field.values[field.strings.findIndex(s => s.endsWith('@change='))] as (e: unknown) => Promise<void>;
      await change({ target: { value } });
      expect(fetch).toHaveBeenLastCalledWith('/v1/chat-app/omni/settings',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ [key]: value }) }));
    }
    expect(page).toMatchObject({ prefs: { turn_pace: 'fast', duplex_sensitivity: 'patient', thinking_default: false } });
  });

  it.each(['OverconstrainedError', 'NotFoundError'])('tests the default mic after %s on a saved device', async name => {
    const stop = vi.fn();
    const stream = { getTracks: () => [{ stop }] };
    const getUserMedia = vi.fn().mockRejectedValueOnce(new DOMException('Unavailable', name)).mockResolvedValueOnce(stream);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    vi.stubGlobal('AudioContext', class {
      createAnalyser = () => ({ fftSize: 32, getFloatTimeDomainData: vi.fn() });
      createMediaStreamSource = () => ({ connect: vi.fn() });
      close = vi.fn();
    });
    vi.stubGlobal('requestAnimationFrame', vi.fn());
    const page = Object.assign(new Omni(), { querySelector: () => null, prefs: { preferred_mic_id: 'stale' } });
    const test = page as unknown as { testMic(): Promise<void> };
    await test.testMic();
    expect(getUserMedia.mock.calls).toEqual([[{ audio: { deviceId: { ideal: 'stale' } } }], [{ audio: true }]]);
    expect(stop).not.toHaveBeenCalled();
    await test.testMic();
    expect(stop).toHaveBeenCalledOnce();
  });

  it('loads settings, saves defaults, auditions and manages reference audio on the selected model', async () => {
    const custom = { id: 'voice_a', builtin: false, language: 'en' };
    const catalog = { model: 'node/omni', models: ['node/omni'], omni_models: ['node/omni'], voice: custom.id, voices: [custom] };
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url.includes('/preview')) return new Response('RIFF');
      return Response.json(url.endsWith('settings') ? JSON.parse(String(init.body || '{"input_mode":"vad"}')) : catalog);
    });
    const play = vi.fn(), pause = vi.fn();
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('Audio', class {
      constructor(public src: string) {}
      play = play;
      pause = pause;
    });
    vi.stubGlobal('confirm', () => true);
    const page = new Omni();
    Object.assign(page, { querySelector: () => null });
    await page.load();
    expect(page).toMatchObject({ prefs: { input_mode: 'vad' }, catalog });
    await page.save({ input_mode: 'ptt' });
    expect(page).toMatchObject({ prefs: { input_mode: 'ptt' } });
    expect(fetch.mock.calls[2][1].method).toBe('PATCH');
    await page.preview(custom);
    expect(play).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[3][0]).toBe('/v1/chat-app/omni/voices/preview?model=node%2Fomni');
    expect(JSON.parse(String(fetch.mock.calls[3][1].body))).toEqual({ voice: custom.id, language: 'en' });
    await page.create('Voice A', 'en', new File(['RIFF'], 'voice.wav'));
    expect(JSON.parse(String(fetch.mock.calls[4][1].body))).toEqual({
      name: 'Voice A', language: 'en', id: custom.id, reference_audio: 'UklGRg==',
    });
    await page.deleteVoice({ ...custom, builtin: true });
    await page.deleteVoice(custom);
    expect(fetch.mock.calls[6][0]).toBe('/v1/chat-app/omni/voices/voice_a?model=node%2Fomni');
    expect(fetch.mock.calls[6][1].method).toBe('DELETE');
    expect(pause).toHaveBeenCalledOnce();
  });
});
