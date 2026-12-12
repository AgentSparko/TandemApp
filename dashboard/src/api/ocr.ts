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

export interface OcrProfilesResponse {
  versions: Record<string, string>;
  composer: {
    model: string;
    vision: boolean;
    effort_levels: string[];
    max_images: number;
    context_length: number;
  };
  limits: {
    max_ocr_models: number;
    max_parallel_documents: number;
    max_parallel_pages_per_model: number;
    max_reocr_attempts: number;
    default_dpi: number;
    verification_dpi: number;
    maximum_dpi: number;
  };
  profiles: {
    id: string;
    version: string;
    default_ocr_models: string[];
    default_composer_model: string;
    default_composer_input?: string;
    default_reasoning_effort: string;
    default_verify?: boolean;
    default_targeted_reocr?: boolean;
    categories: string[];
    document_types: string[];
  }[];
}

export interface ComposeProgress {
  pages_total: number;
  pages_extracted: number;
  pages_verified: number;
  pages_composed: number;
  models_total: number;
  models_completed: number;
  discrepancies_detected: number;
  discrepancies_resolved: number;
}

export interface ComposeJobStatus {
  id: string;
  status: string;
  stage: string;
  progress: ComposeProgress;
  status_url: string;
  result_url: string;
  elapsed_ms?: number;
  error?: { code: string; message: string; model?: string; stage?: string; retryable?: boolean };
}

export interface ComposeDiscrepancy {
  id: string;
  page_index: number;
  type: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  location: Record<string, unknown>;
  candidates: { model: string; value: unknown }[];
  reason?: string;
  reocr_results?: { region_id: string; model: string; dpi: number; text: string; elapsed_ms: number }[];
  resolution: { status: string; selected_value: unknown; method: string | null };
}

export interface ComposeModelUsage {
  model: string;
  role?: string;
  load_ms?: number;
  queue_ms?: number;
  elapsed_ms: number;
  page_ms?: number[];
  prompt_tokens: number;
  completion_tokens: number;
  requested_concurrency?: number;
  effective_concurrency?: number;
  pages_processed: number;
  status: string;
  composer_input?: string;
  vision_used?: boolean;
  images_sent?: number;
  passes?: number;
  reasoning_effort?: string;
  error?: string;
}

export interface ComposeResult {
  id: string;
  object: string;
  status: string;
  versions?: Record<string, string>;
  filename: string;
  output_filename: string;
  models: string[];
  composer_model: string;
  composer_input?: string;
  composer_input_requested?: string;
  reasoning_effort: string;
  document: {
    title: string;
    date: string | null;
    date_source: string | null;
    language: string;
    category: string;
    subcategory: string | null;
    document_type: string;
    issuer: string | null;
    recipient: string | null;
    person: string | null;
    pages: number;
    processed_pages: number[];
    partial_document: boolean;
  };
  markdown: string;
  summary: string;
  frontmatter: Record<string, unknown>;
  quality: {
    review_required: boolean;
    review_reasons: string[];
    discrepancies_total: number;
    discrepancies_resolved: number;
    discrepancies_unresolved: number;
    critical_unresolved: number;
    reocr_regions: number;
    pages_verified: number;
    vision_verified?: boolean;
    composer_images_sent?: number;
  };
  discrepancies: ComposeDiscrepancy[];
  warnings: string[];
  pages?: { index: number; page_number: number; markdown: string; language: string; facts: string[]; review_reasons: string[] }[];
  sources?: { model: string; status: string; pages: { index: number; markdown: string }[] }[];
  usage_info: {
    pages_processed: number;
    doc_size_bytes: number;
    render_ms: number;
    queue_ms: number;
    ocr_ms: number;
    comparison_ms: number;
    reocr_ms: number;
    composer_ms: number;
    validation_ms: number;
    elapsed_ms: number;
    execution_mode: string;
    composer_input?: string;
    composer_images_sent?: number;
    composer_passes?: number;
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    model_usage: ComposeModelUsage[];
  };
}

export interface ComposeFormInput {
  file: File;
  models: string[];
  composer_model: string;
  composer_input: string;
  reasoning_effort: string;
  temperature: number;
  pages?: string;
  language: string;
  profile: string;
  metadata_hints?: Record<string, string>;
  verify: boolean;
  targeted_reocr: boolean;
  detect_handwriting: boolean;
  detect_corrections: boolean;
  detect_checkboxes: boolean;
  preserve_tables: boolean;
  generate_summary: boolean;
  generate_frontmatter: boolean;
  return_sources: boolean;
  return_discrepancies: boolean;
  return_page_markdown: boolean;
  allow_partial_results: boolean;
  existing_markdown?: string;
  merge_strategy?: string;
}

const J = { 'Content-Type': 'application/json' };

export const ocrApi = {
  status: () => request<OcrStatus>('/v1/ocr/status'),
  profiles: () => request<OcrProfilesResponse>('/v1/ocr/profiles'),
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
  composeSubmit: (inp: ComposeFormInput) => {
    const fd = new FormData();
    fd.append('file', inp.file, inp.file.name);
    fd.append('filename', inp.file.name);
    fd.append('models', inp.models.join(','));
    fd.append('composer_model', inp.composer_model);
    fd.append('composer_input', inp.composer_input);
    fd.append('reasoning_effort', inp.reasoning_effort);
    fd.append('temperature', String(inp.temperature));
    fd.append('language', inp.language);
    fd.append('profile', inp.profile);
    if (inp.pages?.trim()) fd.append('pages', inp.pages.trim());
    if (inp.metadata_hints && Object.keys(inp.metadata_hints).length) {
      fd.append('metadata_hints', JSON.stringify(inp.metadata_hints));
    }
    fd.append('verify', String(inp.verify));
    fd.append('targeted_reocr', String(inp.targeted_reocr));
    fd.append('detect_handwriting', String(inp.detect_handwriting));
    fd.append('detect_corrections', String(inp.detect_corrections));
    fd.append('detect_checkboxes', String(inp.detect_checkboxes));
    fd.append('preserve_tables', String(inp.preserve_tables));
    fd.append('generate_summary', String(inp.generate_summary));
    fd.append('generate_frontmatter', String(inp.generate_frontmatter));
    fd.append('return_sources', String(inp.return_sources));
    fd.append('return_discrepancies', String(inp.return_discrepancies));
    fd.append('return_page_markdown', String(inp.return_page_markdown));
    fd.append('allow_partial_results', String(inp.allow_partial_results));
    if (inp.existing_markdown?.trim()) {
      fd.append('existing_markdown', inp.existing_markdown);
      fd.append('merge_strategy', inp.merge_strategy || 'preserve_user_content');
    }
    return request<ComposeJobStatus>('/v1/ocr/compose?async=true', { method: 'POST', body: fd });
  },
  composeStatus: (jobId: string) => request<ComposeJobStatus>(`/v1/ocr/compose/${encodeURIComponent(jobId)}`),
  composeResult: (jobId: string) => request<ComposeResult>(`/v1/ocr/compose/${encodeURIComponent(jobId)}/result`),
  composeCancel: (jobId: string) =>
    request<{ id: string; status: string }>(`/v1/ocr/compose/${encodeURIComponent(jobId)}`, { method: 'DELETE' }),
};
