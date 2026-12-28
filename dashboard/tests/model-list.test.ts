// <qse-model-list> (src/ui/model-list.ts): compact preview, "Show all" toggle, bounded scroll
// container, inline filter for large catalogs, and click-propagation isolation inside cards/rows.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { QseModelList, type ModelListItem } from '../src/ui/model-list';

function text(v: unknown): string {
  if (Array.isArray(v)) return v.map(text).join('');
  if (v && typeof v === 'object' && 'strings' in v && 'values' in v) {
    const t = v as { strings: readonly string[]; values: unknown[] };
    return t.strings.map((s, i) => s + (i < t.values.length ? text(t.values[i]) : '')).join('');
  }
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
}

function make(items: ModelListItem[], props: { limit?: number; compact?: boolean; empty?: string; maxHeight?: number; expanded?: boolean; q?: string } = {}) {
  const el = Object.create(QseModelList.prototype) as unknown as {
    render(): unknown;
    toggle(e: Event): void;
    expanded: boolean;
    q: string;
  };
  Object.defineProperties(el, {
    requestUpdate: { value: () => {} },
    items: { value: items, writable: true },
    limit: { value: props.limit ?? 3, writable: true },
    compact: { value: props.compact ?? false, writable: true },
    empty: { value: props.empty ?? 'serves nothing', writable: true },
    maxHeight: { value: props.maxHeight ?? 180, writable: true },
    expanded: { value: props.expanded ?? false, writable: true },
    q: { value: props.q ?? '', writable: true },
  });
  return el;
}

const seventy = (n = 72): ModelListItem[] =>
  Array.from({ length: n }, (_, i) => ({
    name: i === 0 ? 'TandemLLM' : `models/gemini-${i}`,
    type: 'single',
    active: i === 0,
  }));

describe('<qse-model-list>', () => {
  it('renders empty message when no items exist', () => {
    const out = text(make([]).render());
    expect(out).toContain('serves nothing');
    expect(out).not.toContain('Show all');
  });

  it('renders all items without a toggle when count is within limit', () => {
    const items: ModelListItem[] = [
      { name: 'deepseek-flash', type: 'single' },
      { name: 'deepseek-v4-pro', type: 'single' },
    ];
    const out = text(make(items, { limit: 3 }).render());
    expect(out).toContain('deepseek-flash');
    expect(out).toContain('deepseek-v4-pro');
    expect(out).not.toContain('Show all');
    expect(out).not.toContain('ml-scroll');
  });

  it('caps large provider catalogs to limit and shows a Show all (N) toggle with +more count', () => {
    const out = text(make(seventy(72), { limit: 3 }).render());
    expect(out).toContain('TandemLLM');
    expect(out).toContain('models/gemini-1');
    expect(out).toContain('models/gemini-2');
    expect(out).not.toContain('models/gemini-3');
    expect(out).toContain('Show all (72)');
    expect(out).toContain('+69 more');
    expect(out).not.toContain('ml-search');
  });

  it('shows bounded scroll container, Show less, and inline filter when expanded on 10+ items', () => {
    const out = text(make(seventy(72), { limit: 3, expanded: true, maxHeight: 200 }).render());
    expect(out).toContain('ml-scroll');
    expect(out).toContain('max-height:200px');
    expect(out).toContain('Filter 72 models');
    expect(out).toContain('models/gemini-71');
    expect(out).toContain('Show less');
  });

  it('filters expanded items case-insensitively and reports empty matches', () => {
    const matched = text(make(seventy(72), { expanded: true, q: 'GEMINI-42' }).render());
    expect(matched).toContain('models/gemini-42');
    expect(matched).not.toContain('models/gemini-41');
    expect(matched).toContain('1/72');

    const none = text(make(seventy(72), { expanded: true, q: 'does-not-exist' }).render());
    expect(none).toContain('No models match');
  });

  it('toggle stops propagation, prevents default, flips expanded, and clears filter on collapse', () => {
    const el = make(seventy(20), { expanded: true, q: 'gemini' });
    let prevented = false;
    let stopped = false;
    const ev = {
      preventDefault: () => {
        prevented = true;
      },
      stopPropagation: () => {
        stopped = true;
      },
    } as unknown as Event;
    (el as unknown as { toggle(e: Event): void }).toggle(ev);
    expect(prevented).toBe(true);
    expect(stopped).toBe(true);
    expect(el.expanded).toBe(false);
    expect(el.q).toBe('');
  });

  it('styles bounded touch scrolling and mobile touch targets in CSS', () => {
    const shellCss = readFileSync(new URL('../src/styles/shell.css', import.meta.url), 'utf8');
    expect(shellCss).toContain('.ml-scroll');
    expect(shellCss).toContain('overflow-y: auto');
    expect(shellCss).toContain('-webkit-overflow-scrolling: touch');
    expect(shellCss).toContain(".shell[data-w='phone'] .ml-toggle");
  });
});
