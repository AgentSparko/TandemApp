// <qse-model-list>: compact preview + "Show all" toggle + bounded scrollable list for provider
// model rosters (cards, sidebars, strips, tables). Keeps long provider catalogs (e.g. 70+ cloud
// models) from blowing up card heights on desktop or phone, while staying searchable and touch-scrollable.

import { html, nothing, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { DeploymentType } from '../api/fleet';
import { LightElement } from './base';

export interface ModelListItem {
  name: string;
  type?: DeploymentType;
  where?: string;
  active?: boolean;
}

const TYPE_WORD: Record<DeploymentType, string> = { single: 'Single', replicas: 'Replicas', split: 'Split', role: 'Role' };

@customElement('qse-model-list')
export class QseModelList extends LightElement {
  @property({ attribute: false }) items: ModelListItem[] = [];
  @property({ type: Number }) limit = 3;
  @property({ type: Boolean }) compact = false;
  @property({ type: String }) empty = 'serves nothing';
  @property({ type: Number, attribute: 'max-height' }) maxHeight = 180;
  @state() private expanded = false;
  @state() private q = '';

  private stop(e: Event): void {
    e.stopPropagation();
  }

  private toggle(e: Event): void {
    e.preventDefault();
    e.stopPropagation();
    this.expanded = !this.expanded;
    if (!this.expanded) this.q = '';
  }

  private renderItem(it: ModelListItem): TemplateResult {
    return html`<div class="ml-item ${it.active ? 'is-active' : ''}" title=${it.name}>
      ${it.type ? html`<span class="tag dep-type is-${it.type}">${TYPE_WORD[it.type]}</span>` : nothing}
      <span class="ml-name">${it.name}</span>
      ${it.where ? html`<span class="faint dep-where">${it.where}</span>` : nothing}
    </div>`;
  }

  render() {
    const all = this.items;
    if (!all.length) return html`<span class="muted">${this.empty}</span>`;
    const overflow = all.length > this.limit;
    if (!overflow) {
      return html`<div class="ml ${this.compact ? 'is-compact' : ''}">${all.map((it) => this.renderItem(it))}</div>`;
    }
    const needle = this.expanded && all.length >= 10 ? this.q.trim().toLowerCase() : '';
    const shown = this.expanded ? (needle ? all.filter((it) => it.name.toLowerCase().includes(needle)) : all) : all.slice(0, this.limit);
    const hidden = all.length - this.limit;
    return html`<div class="ml ${this.compact ? 'is-compact' : ''} ${this.expanded ? 'is-open' : ''}" @click=${this.stop}>
      ${this.expanded && all.length >= 10
        ? html`<input
            type="search"
            class="ml-search"
            placeholder=${`Filter ${all.length} models`}
            aria-label="Filter models"
            .value=${this.q}
            @click=${this.stop}
            @input=${(e: Event) => {
              e.stopPropagation();
              this.q = (e.target as HTMLInputElement).value;
            }}
          />`
        : nothing}
      <div class="ml-list ${this.expanded ? 'ml-scroll' : ''}" style=${this.expanded ? `max-height:${this.maxHeight}px` : nothing}>
        ${shown.length ? shown.map((it) => this.renderItem(it)) : html`<div class="xs muted ml-empty">No models match “${this.q}”</div>`}
      </div>
      <div class="ml-foot">
        <button type="button" class="ml-toggle" data-model-toggle aria-expanded=${this.expanded} @click=${this.toggle}>
          ${this.expanded ? 'Show less' : `Show all (${all.length})`}
        </button>
        ${this.expanded && needle ? html`<span class="xs faint num">${shown.length}/${all.length}</span>` : !this.expanded ? html`<span class="xs faint num">+${hidden} more</span>` : nothing}
      </div>
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'qse-model-list': QseModelList;
  }
}
