import { afterEach, expect, it, vi } from 'vitest';
import type { TemplateResult } from 'lit';
import { TandemCallStage } from '../src/chat/call-stage';
import { CallSessionController } from '../src/chat/call-session';
import type { CallServerMsg, CallTask } from '../src/chat/call-wire';
import { RemoteChatBackend } from '../src/chat/remote';
import { Omni } from '../src/views/omni';

afterEach(() => { vi.unstubAllGlobals(); });

const running: CallTask = {
  task_id: 'a', title: 'Build', model: 'worker', status: 'running', step: 2,
  elapsed_s: 22, summary: 'Checking files', finished: false,
};

function setup() {
  const backend = new RemoteChatBackend();
  const controller = new CallSessionController({ backend });
  const send = vi.fn();
  const close = vi.fn();
  Object.assign(controller, { ws: { send, close, readyState: 1 } });
  const receive = (msg: CallServerMsg) => controller['handleServerMessage'](msg);
  const stage = new TandemCallStage();
  Object.assign(stage, { controller });
  return { receive, controller, stage, send, close, backend };
}

function contents(t: unknown): unknown[] {
  if (Array.isArray(t)) return t.flatMap(contents);
  if (t && typeof t === 'object' && 'strings' in t) {
    const template = t as TemplateResult;
    return [...template.strings, ...template.values.flatMap(contents)];
  }
  return [t];
}

it('keeps task state separate from turn epochs, cancels just one card and expands the final diff', () => {
  const { controller, stage, receive, send } = setup();
  const queued = { ...running, task_id: 'b', status: 'queued' };
  receive({ type: 'call.tasks', tasks: [running, queued] });
  receive({ type: 'task.update', task: { ...running, step: 3 } });
  receive({ type: 'state', state: 'listening', epoch: 5 });
  expect(controller.snapshot.tasks.map(t => t.step)).toEqual([3, 2]);
  const card = contents(stage['renderTask'](running));
  expect(card.map(String).join(' ')).toContain('Cancel');
  (card.find(v => typeof v === 'function') as () => void)();
  expect(send.mock.calls.map(([v]) => JSON.parse(v))).toEqual([{ type: 'task.cancel', task_id: 'a' }]);
  const task = { ...running, finished: true, status: 'done', artifact: 'Build passed', diff: '+verified' };
  receive({ type: 'task.done', task });
  receive({ type: 'task.update', task: running });
  expect(controller.snapshot.tasks).toEqual([task, queued]);
  const done = contents(stage['renderTask'](task)).map(String).join('');
  expect(done).toContain('<details');
  expect(done).toContain('Expand report and diff');
  expect(done).toContain('Build passed');
  expect(done).toContain('+verified');
  expect(done).not.toContain('Cancel');
});

it('answers worker approvals and applies a late transcript by message ID', () => {
  const { stage, controller, send, receive } = setup();
  const card = contents(stage['renderTask']({ ...running, permission: { id: 'p', summary: 'Write file' } }));
  const actions = card.filter(v => typeof v === 'function') as (() => void)[];
  actions[1]();
  expect(JSON.parse(send.mock.calls[0][0])).toEqual({ type: 'permission.reply', id: 'p', decision: 'allow' });
  controller.snapshot.transcript.push({ id: 'm', role: 'user', text: '[Voice turn]', epoch: 1, at: 1 });
  receive({ type: 'turn.transcript', user_message_id: 'm', text: 'Spoken text', speech_ts: 12, transcribed_at: 20 });
  expect(controller.snapshot.transcript[0]).toMatchObject({ text: 'Spoken text', at: 12 });
});

it('detaches workers via DELETE before closing the socket', async () => {
  const { controller, close } = setup();
  Object.assign(controller.snapshot, { conversationId: 'c', callId: 's' });
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
    expect(close).not.toHaveBeenCalled();
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetch);
  await controller.end(true);
  expect(fetch.mock.calls[0][1]).toMatchObject({ method: 'DELETE', body: '{"keep_tasks":true}' });
  expect(close).toHaveBeenCalledOnce();
});

it('persists delegation, fleet selection and progress mode across Omni reloads', async () => {
  let prefs = { delegation_enabled: false, progress_mode: 'important', background_model: null };
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (init?.method === 'PATCH') prefs = { ...prefs, ...JSON.parse(String(init.body)) };
    return Response.json(url.endsWith('settings') ? prefs : { models: ['voice', 'worker'], omni_models: ['voice'], voices: [] });
  });
  vi.stubGlobal('fetch', fetch);
  const page = new Omni();
  await page.load();
  expect(contents(page.render()).map(String).join('')).toContain('Talk While It Works');
  await page.save({ delegation_enabled: true, background_model: 'worker', progress_mode: 'quiet' });
  const refreshed = new Omni();
  await refreshed.load();
  expect(refreshed).toMatchObject({ prefs: { background_model: 'worker', delegation_enabled: true, progress_mode: 'quiet' } });
  await refreshed.save({ progress_mode: 'conversational' });
  expect(prefs.progress_mode).toBe('conversational');
});

it('stacks a single approval badge and offers keep or stop only while work is pending', () => {
  const { controller, stage, receive } = setup();
  const waiting = { ...running, task_id: 'p', permission: { id: 'perm', summary: 'Check edits' } };
  receive({ type: 'call.tasks', tasks: [running, waiting] });
  const render = () => {
    Object.assign(stage, { snap: controller.snapshot });
    return contents(stage.render()).filter(v => typeof v === 'string').join('');
  };
  const markup = render();
  expect(markup.match(/cs-task-pill/g)).toHaveLength(1);
  expect(markup.indexOf('cs-task-pill')).toBeGreaterThan(markup.indexOf('cs-stage-overlays'));
  expect(markup).toContain('Approval needed');
  expect(markup).toContain('Keep tasks');
  expect(markup).toContain('Stop tasks');
  receive({ type: 'call.tasks', tasks: [{ ...running, finished: true, status: 'done' }] });
  expect(render()).not.toContain('cs-task-pill');
  expect(render()).not.toContain('Keep tasks');
});
