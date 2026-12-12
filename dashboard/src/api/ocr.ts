// Client for TandemApp's OCR gateway proxy, live configuration, and per-token/document analytics.

import { request } from './client';

export type OcrRange = '24h' | '7d' | '30d' | '90d' | 'all';

export interface OcrModelStatus {
  id: string;
  label: string;
  enabled?: boolean;
  loaded: boolean;
  loading: boolean;
  port: number | null;
  pid: number | null;
  inflight: number;
  requests: number;
  load_ms: number | null;
  idle_s: number | null;
  unload_in_s: number | null;
  need_gb: number;
  parallel: number;
  dpi?: number;
  max_edge?: number;
  default_max_tokens?: number;
  drafter?: string;
  modes: string[];
  aliases: string[];
  loads_total: number;
  unloads_total: number;
  docs_total?: number;
  pages_total?: number;
  prompt_tokens_total?: number;
  completion_tokens_total?: number;
  doc_bytes_total?: number;
  errors_total?: number;
  avg_ms_per_page?: number | null;
}

export interface OcrStatus {
  status: string;
  default_model: string;
  max_loaded: number;
  loaded_count: number;
  idle_timeout_s: number;
  mem_floor_gb: number;
  mem_available_gb: number | null;
  models: Record<string, OcrModelStatus>;
}

export interface OcrGatewayConfig {
  default_model: string;
  max_loaded: number;
  idle_timeout_s: number;
  mem_floor_gb: number;
  max_pages: number;
  max_doc_mb: number;
  request_timeout_s: number;
  allow_private_urls: boolean;
}

export interface OcrModelConfig {
  id: string;
  label: string;
  enabled: boolean;
  loaded: boolean;
  dpi: number;
  max_edge: number;
  parallel: number;
  max_len: number;
  default_max_tokens: number;
  drafter: 'none' | 'lookup' | 'mtp';
  reasoning_effort: string | null;
  default_prompt: string;
  strip_markdown_fence: boolean;
  modes: string[];
  aliases: string[];
  need_gb: number;
  mem_ceiling_gib: number;
  mem_peak_gib: number;
}

export interface OcrConfigResponse {
  config_path?: string;
  override_path?: string | null;
  gateway: OcrGatewayConfig;
  models: Record<string, OcrModelConfig>;
  restart_required?: string[];
  reloaded?: string[];
  evicted?: string[];
}

export interface OcrTokenRow {
  token_id: string | null;
  token_key: string;
  token_label: string;
  token_last4: string | null;
  user: string | null;
  client_id: string;
  requests: number;
  errors: number;
  documents: number;
  pages: number;
  doc_bytes: number;
  chars_out: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cold_starts: number;
  avg_ms_per_doc: number | null;
  avg_ms_per_page: number | null;
  last_seen_ms: number;
}

export interface OcrModelMetricRow {
  model: string;
  requests: number;
  errors: number;
  documents: number;
  pages: number;
  doc_bytes: number;
  chars_out: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cold_starts: number;
  avg_load_ms: number | null;
  avg_ms_per_doc: number | null;
  avg_ms_per_page: number | null;
  avg_pages_per_sec: number | null;
}

export interface OcrInputTypeRow {
  input_type: string;
  documents: number;
  pages: number;
  doc_bytes: number;
  avg_ms_per_doc: number | null;
}

export interface OcrTimelineBucket {
  ts_ms: number;
  requests: number;
  documents: number;
  pages: number;
  prompt_tokens: number;
  completion_tokens: number;
  errors: number;
}

export interface OcrRecentRow {
  ts_ms: number;
  request_id: string;
  backend: string;
  model: string;
  endpoint: string;
  input_type: string;
  mime_type: string | null;
  mode: string | null;
  status: number;
  error_type: string | null;
  token_id: string | null;
  token_label: string;
  token_last4: string | null;
  user: string | null;
  client_kind: string;
  pages: number | null;
  doc_bytes: number | null;
  chars_out: number | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  load_ms: number | null;
  elapsed_ms: number | null;
  pages_per_sec: number | null;
  cold_start: boolean;
}

export interface OcrMetrics {
  range: OcrRange;
  since_ms: number;
  now_ms: number;
  ledger_enabled: boolean;
  totals: {
    requests: number;
    ok_requests: number;
    error_requests: number;
    documents: number;
    pages: number;
    doc_bytes: number;
    chars_out: number;
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cold_starts: number;
    avg_ms_per_doc: number | null;
    avg_ms_per_page: number | null;
    avg_pages_per_sec: number | null;
    p50_ms: number | null;
    p95_ms: number | null;
  };
  by_token: OcrTokenRow[];
  by_model: OcrModelMetricRow[];
  by_input_type: OcrInputTypeRow[];
  timeline: OcrTimelineBucket[];
  recent: OcrRecentRow[];
}

export interface OcrRunResult {
  model: string;
  pages: { index: number; markdown: string; dimensions?: { dpi: number; width: number; height: number } }[];
  usage_info?: {
    pages_processed?: number;
    doc_size_bytes?: number;
    input_type?: string;
    chars_extracted?: number;
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    load_ms?: number;
    elapsed_ms?: number;
    pages_per_sec?: number;
    cold_start?: boolean;
  };
}

const J = { 'Content-Type': 'application/json' };

export const ocrApi = {
  status: () => request<OcrStatus>('/v1/ocr/status'),
  metrics: (opts: { range?: OcrRange; model?: string | null; token_id?: string | null; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (opts.range) q.set('range', opts.range);
    if (opts.model) q.set('model', opts.model);
    if (opts.token_id) q.set('token_id', opts.token_id);
    if (opts.limit) q.set('limit', String(opts.limit));
    const qs = q.toString();
    return request<OcrMetrics>(`/v1/ocr/metrics${qs ? '?' + qs : ''}`);
  },
  config: () => request<OcrConfigResponse>('/v1/ocr/config'),
  saveConfig: (patch: {
    gateway?: Partial<OcrGatewayConfig>;
    models?: Record<string, Partial<OcrModelConfig>>;
    reload_changed?: boolean;
  }) => request<OcrConfigResponse>('/v1/ocr/config', { method: 'PUT', headers: J, body: JSON.stringify(patch) }),
  load: (model: string) =>
    request<{ status: string; model: string; port: number; load_ms: number }>('/v1/ocr/load', {
      method: 'POST',
      headers: J,
      body: JSON.stringify({ model }),
    }),
  unload: (target: { model?: string; all?: boolean }) =>
    request<{ status: string; unloaded: string[] }>('/v1/ocr/unload', {
      method: 'POST',
      headers: J,
      body: JSON.stringify(target),
    }),
  runFile: (file: File, opts: { model: string; pages?: string; dpi?: number | null; prompt?: string }) => {
    const fd = new FormData();
    fd.append('file', file, file.name);
    fd.append('model', opts.model);
    if (opts.pages?.trim()) fd.append('pages', opts.pages.trim());
    if (opts.dpi && opts.dpi > 0) fd.append('dpi', String(opts.dpi));
    if (opts.prompt?.trim()) fd.append('prompt', opts.prompt);
    return request<OcrRunResult>('/v1/ocr', { method: 'POST', body: fd });
  },
};
