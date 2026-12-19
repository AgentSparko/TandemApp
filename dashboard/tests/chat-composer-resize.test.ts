import { describe, expect, it } from 'vitest';
import { QseChatComposer } from '../src/chat/composer';
import type { Attachment } from '../src/chat/types';

interface ComposerHarness {
  text: string;
  draft: string;
  files: Attachment[];
  phone: boolean;
  value: string;
  syncHeight(): void;
  send(): void;
  restore(text: string, files: Attachment[]): void;
  updated(changed: Map<string, unknown>): void;
}

function makeFakeTextarea(scrollHeightRef: { value: number }) {
  const style = { height: '', overflowY: '' };
  return {
    style,
    get scrollHeight() {
      return scrollHeightRef.value;
    },
    focus() {},
  } as unknown as HTMLTextAreaElement;
}

function makeComposer(ta: HTMLTextAreaElement, extra: Record<string, unknown> = {}): ComposerHarness {
  const el = Object.create(QseChatComposer.prototype) as object;
  const props: Record<string, unknown> = {
    text: '',
    draft: '',
    files: [],
    phone: false,
    edge: 'none',
    caps: null,
    prompts: [],
    slash: null,
    area: (): HTMLTextAreaElement => ta,
    querySelector: (): null => null,
    dispatchEvent: (): boolean => true,
    ...extra,
  };
  for (const [k, v] of Object.entries(props)) {
    Object.defineProperty(el, k, { value: v, writable: true, configurable: true });
  }
  return el as unknown as ComposerHarness;
}

describe('composer textarea auto-resize and collapse', () => {
  it('grows with long text, caps at 240px on desktop with scroll, and collapses back to empty resting height after send', () => {
    const sh = { value: 46 };
    const ta = makeFakeTextarea(sh);
    const el = makeComposer(ta);

    // Type a multi-line message (140px)
    sh.value = 140;
    el.text = 'line 1\nline 2\nline 3\nline 4';
    el.syncHeight();
    expect(ta.style.height).toBe('140px');
    expect(ta.style.overflowY).toBe('hidden');

    // Type a very long message exceeding 240px cap
    sh.value = 480;
    el.text = 'long '.repeat(200);
    el.syncHeight();
    expect(ta.style.height).toBe('240px');
    expect(ta.style.overflowY).toBe('auto');

    // Send clears text; Lit updated('text') invokes syncHeight -> inline height resets cleanly
    el.send();
    expect(el.value).toBe('');
    el.updated(new Map([['text', 'long ']]));
    expect(ta.style.height).toBe('');
    expect(ta.style.overflowY).toBe('hidden');
  });

  it('caps height at 160px on phone and re-syncs on programmatic restore or draft switch', () => {
    const sh = { value: 260 };
    const ta = makeFakeTextarea(sh);
    const el = makeComposer(ta, { phone: true });

    el.restore('a long restored message\n'.repeat(12), []);
    el.updated(new Map([['text', '']]));
    expect(ta.style.height).toBe('160px');
    expect(ta.style.overflowY).toBe('auto');

    // Switching to an empty text clears inline height immediately
    el.text = '';
    el.updated(new Map([['text', 'prev']]));
    expect(ta.style.height).toBe('');
    expect(ta.style.overflowY).toBe('hidden');
  });
});
