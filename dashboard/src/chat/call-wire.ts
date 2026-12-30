// Binary + JSON wire codecs and types for live video + voice calls (protocol v2).
// Matches chatd/call_wire.py and chatd/calls.py byte-for-byte:
//   Client -> Server:
//     0x01 + uint32 seq (BE) + pcm16_16khz_mono_bytes (LE signed 16-bit)
//     0x02 + uint32 seq (BE) + uint16 width (BE) + uint16 height (BE) + jpeg_bytes
//   Server -> Client:
//     0x03 + uint32 epoch (BE) + uint32 sample_rate (BE) + pcm16_mono_bytes (LE signed 16-bit)

import type { AecMode } from './call-aec';
import type { CallMode, DuplexEvent } from './call-duplex';
import type { LocationMode, LocationResult } from './call-location';
import type { CompanionId } from './companion-types';

export const CALL_PROTOCOL_VERSION = 2;

export const BIN_MIC_AUDIO = 0x01 as const;
export const BIN_VIDEO_FRAME = 0x02 as const;
export const BIN_TTS_AUDIO = 0x03 as const;

export const MIC_SAMPLE_RATE = 16000;
export const TTS_SAMPLE_RATE = 24000;
export const MAX_AUDIO_FRAME_BYTES = 128 * 1024;
export const MAX_VIDEO_FRAME_BYTES = 512 * 1024;

const MIC_HDR_BYTES = 5; // 1 + 4
const VID_HDR_BYTES = 9; // 1 + 4 + 2 + 2
const TTS_HDR_BYTES = 9; // 1 + 4 + 4

// ---- REST & capabilities types ----------------------------------------------------------------

export type CallLiveState = 'listening' | 'thinking' | 'tool_running' | 'speaking' | 'error' | 'ended';
export type TurnPace = 'fast' | 'balanced' | 'patient';
export type DuplexSensitivity = 'responsive' | 'balanced' | 'patient';
export interface TurnSettings {
  turn_pace?: TurnPace;
  duplex_sensitivity?: DuplexSensitivity;
}

type CallConfig = { type: 'call.config' } & TurnSettings;

export interface CallCapabilities {
  enabled: boolean;
  protocol_version: number;
  omni_models: string[];
  default_model: string | null;
  tts_available: boolean;
  thinking_available: boolean;
  tools_available: boolean;
}

export interface CallModalities {
  input?: string[];
  output?: string[];
  vision?: boolean;
  audio_in?: boolean;
  audio_out?: boolean;
  tts?: boolean;
  thinking?: boolean;
  tools?: boolean;
}

export interface CallAvailableTool {
  name: string;
  description: string;
  risk?: string;
  source?: unknown;
}

export type Voice = { id: string; name?: string; language?: string; builtin?: boolean;
  has_spk_emb?: boolean; has_ref_audio?: boolean; has_prompt_mel?: boolean };
interface DelegationOptions {
  background_model?: string | null;
  delegation_enabled?: boolean;
  progress_mode?: 'quiet' | 'important' | 'conversational';
}
export interface CallStartOptions extends DelegationOptions, TurnSettings {
  preferred_mic_id?: string | null;
  preferred_speaker_id?: string | null;
  approximate?: boolean;
  location_mode?: LocationMode;
  call_mode?: CallMode;
  aec_mode?: AecMode;
  input_mode?: 'vad' | 'ptt';
  interruption_mode?: 'headphones' | 'speaker_safe';
  model?: string;
  mode?: 'video' | 'audio';
  voice?: string;
  companion_id?: CompanionId;
  thinking?: boolean;
  tools_enabled?: boolean;
  video_enabled?: boolean;
  speak_tool_cues?: boolean;
  replace?: boolean;
}

export interface CallTurnView {
  turn_id: string;
  call_id: string;
  epoch: number;
  user_message_id: string | null;
  assistant_message_id: string | null;
  started_at: string | null;
  ended_at: string | null;
  status: string;
  ttfa_ms: number | null;
  tts_rtf: number | null;
  tool_calls_count: number;
  interrupted: boolean;
  stats?: Record<string, unknown> | null;
}

export interface CallAvailability {
  state: 'standby' | 'waking' | 'loading' | 'ready' | 'busy' | 'unavailable' | 'failed';
  ready: boolean;
  retry_after_s: number | null;
  reason: string;
  node_id: string | null;
  can_wake: boolean;
}

export interface CallWaiting {
  status: 'waiting';
  model: string;
  availability: CallAvailability;
}

export interface CallSessionView extends DelegationOptions, TurnSettings {
  preferred_mic_id?: string | null;
  preferred_speaker_id?: string | null;
  approximate?: boolean;
  location_mode?: LocationMode;
  call_mode?: CallMode;
  aec_mode?: AecMode;
  input_mode?: 'vad' | 'ptt';
  interruption_mode?: 'headphones' | 'speaker_safe';
  voices?: (string | Voice)[];
  speech_streaming?: boolean | null;
  availability?: CallAvailability;
  call_id: string;
  conversation_id: string;
  ws_path: string;
  model: string;
  node?: string | null;
  status: string;
  state: CallLiveState;
  epoch: number;
  mode: 'video' | 'audio';
  voice: string | null;
  companion_id?: CompanionId;
  thinking: boolean;
  tools_enabled: boolean;
  video_enabled: boolean;
  speak_tool_cues: boolean;
  tts_available: boolean;
  audio_in: boolean;
  modalities?: CallModalities | null;
  available_tools?: CallAvailableTool[];
  protocol_version: number;
  started_at: string;
  ended_at: string | null;
  stats?: Record<string, unknown> | null;
  turns?: CallTurnView[];
}

export interface CallCancelView {
  call_id: string;
  epoch: number;
  state: string;
}

// ---- WebSocket JSON messages ------------------------------------------------------------------

export interface CallTask {
  task_id: string;
  title: string;
  model: string;
  status: string;
  step: number;
  elapsed_s: number;
  summary: string;
  finished: boolean;
  permission?: { id: string; summary: string } | null;
  artifact?: string;
  diff?: string;
}

export type CallClientMsg =
  | CallConfig
  | { type: 'task.cancel'; task_id: string }
  | { type: 'call.playback'; active: boolean }
  | ({ type: 'location.reply'; id?: string } & LocationResult)
  | { type: 'input.commit'; commit_id?: string; interrupt?: boolean; text?: string; include_video?: boolean; thinking?: boolean; tools?: boolean }
  | { type: 'turn.cancel'; origin?: 'barge_in' | 'new_turn' }
  | {
      type: 'call.settings';
      call_mode?: CallMode;
      aec_mode?: AecMode;
      location_mode?: LocationMode;
      thinking?: boolean;
      tools?: boolean;
      voice?: string | null;
      model?: string;
      video_enabled?: boolean;
      clear_video?: boolean;
      speak_tool_cues?: boolean;
    }
  | { type: 'duplex.interrupt'; reason: 'barge_in' | 'user_interrupt' }
  | { type: 'duplex.text_inject'; text: string }
  | { type: 'duplex.reset' }
  | { type: 'media.clear'; audio?: boolean; video?: boolean }
  | { type: 'permission.reply'; id: string; decision: 'allow' | 'deny' }
  | { type: 'ping'; t?: number };

export interface CallToolSummary {
  call_id: string;
  name: string;
  status: string;
  summary: string;
}

export interface CallServerTelemetry {
  tools_resolved_ms?: number | null;
  engine_request_started_ms?: number | null;
  first_reasoning_token_ms?: number | null;
  first_content_token_ms?: number | null;
  first_clause_ready_ms?: number | null;
  tts_enqueued_ms?: number | null;
  first_pcm_received_ms?: number | null;
  first_pcm_sent_ms?: number | null;
  first_tts_synth_ms?: number | null;
  turn_total_ms?: number | null;
  prompt_tokens?: number | null;
  cached_tokens?: number | null;
  completion_tokens?: number | null;
  reasoning_tokens?: number | null;
  timings?: Record<string, number>;
  step_timings?: Record<string, Record<string, number>>;
  tool_schema_count?: number;
  tool_schema_bytes?: number;
  current_images?: number;
  prior_images?: number;
  audio_bytes?: number;
  first_clause_words?: number;
  first_clause_chars?: number;
  clauses_synthesized?: number;
  cancel_origin?: string | null;
}

export type CallServerMsg =
  | CallConfig
  | { type: 'turn.ignored'; reason: 'silence'; commit_id?: string; epoch?: number }
  | { type: 'call.tasks'; tasks: CallTask[] }
  | { type: 'task.update' | 'task.done'; task: CallTask }
  | { type: 'turn.transcript'; user_message_id: string; text: string; speech_ts: number; transcribed_at: number }
  | { type: 'location.request'; id: string; mode: LocationMode }
  | (TurnSettings & {
      type: 'session.ready';
      call_mode?: CallMode;
      aec_mode?: AecMode;
      restart_duplex?: boolean;
      epoch?: number;
      mode_notice?: string;
      voice?: string | null;
      companion_id?: CompanionId;
      voices?: (string | Voice)[];
      speech_streaming?: boolean | null;
      location_mode?: LocationMode;
      call_id: string;
      conversation_id: string;
      model: string;
      node?: string | null;
      modalities?: CallModalities | null;
      thinking: boolean;
      tools_enabled: boolean;
      video_enabled: boolean;
      speak_tool_cues: boolean;
      tts_available: boolean;
      available_tools?: CallAvailableTool[];
      protocol_version: number;
    })
  | DuplexEvent
  | { type: 'state'; state: CallLiveState; epoch: number; detail?: string }
  | { type: 'turn.start'; commit_id?: string; turn_id: string; epoch: number; user_message_id: string; has_audio: boolean; frames_attached: number }
  | { type: 'thinking.delta'; epoch: number; text: string }
  | { type: 'tool.call'; epoch: number; call_id: string; name: string; label: string; arguments: string }
  | { type: 'permission.request'; epoch: number; id: string; name: string; summary: string; risk?: string }
  | { type: 'tool.result'; epoch: number; call_id: string; name: string; status: string; summary: string }
  | { type: 'assistant.delta'; epoch: number; text: string }
  | { type: 'tts.start'; epoch: number; sample_rate: number }
  | { type: 'tts.end'; epoch: number; ttfa_ms: number | null; rtf: number | null }
  | {
      type: 'turn.done';
      telemetry?: CallServerTelemetry;
      ttft_ms?: number | null;
      commit_id?: string;
      status?: 'completed' | 'interrupted' | 'error' | 'partial';
      turn_id: string;
      epoch: number;
      assistant_message_id: string | null;
      text: string;
      reasoning: string;
      tool_calls: CallToolSummary[];
      interrupted: boolean;
      ttfa_ms: number | null;
      tts_rtf: number | null;
      tts_error?: string | null;
    }
  | { type: 'turn.error'; commit_id?: string; turn_id?: string; epoch: number; code: string; message: string; availability?: CallAvailability; model?: string }
  | { type: 'pong'; t?: number };

// ---- Binary frame types & codecs --------------------------------------------------------------

export interface ServerTtsFrame {
  type: typeof BIN_TTS_AUDIO;
  epoch: number;
  sampleRate: number;
  pcm: Uint8Array;
}

export type ServerBinaryFrame = ServerTtsFrame;

export type ClientBinaryFrame =
  | { type: typeof BIN_MIC_AUDIO; seq: number; pcm: Uint8Array }
  | { type: typeof BIN_VIDEO_FRAME; seq: number; width: number; height: number; jpeg: Uint8Array };

/** Encode signed 16-bit PCM samples as little-endian bytes independent of host endianness. */
export function int16ToLeBytes(samples: Int16Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i], true);
  return out;
}

/** Client -> Server 0x01 mic PCM16 frame (big-endian header, little-endian 16 kHz mono PCM16). */
export function encodeMicAudio(seq: number, pcm: Uint8Array | Int16Array): Uint8Array {
  const payload = pcm instanceof Int16Array ? int16ToLeBytes(pcm) : pcm;
  if (payload.byteLength > MAX_AUDIO_FRAME_BYTES) {
    throw new RangeError(`audio frame exceeds ${MAX_AUDIO_FRAME_BYTES} bytes`);
  }
  const out = new Uint8Array(MIC_HDR_BYTES + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, BIN_MIC_AUDIO);
  view.setUint32(1, seq >>> 0, false);
  out.set(payload, MIC_HDR_BYTES);
  return out;
}

/** Client -> Server 0x02 video/screen JPEG keyframe (big-endian header). */
export function encodeVideoFrame(seq: number, width: number, height: number, jpeg: Uint8Array): Uint8Array {
  if (!jpeg.byteLength) throw new RangeError('video frame payload is empty');
  if (jpeg.byteLength > MAX_VIDEO_FRAME_BYTES) {
    throw new RangeError(`video frame exceeds ${MAX_VIDEO_FRAME_BYTES} bytes`);
  }
  const out = new Uint8Array(VID_HDR_BYTES + jpeg.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, BIN_VIDEO_FRAME);
  view.setUint32(1, seq >>> 0, false);
  view.setUint16(5, Math.max(0, Math.min(0xffff, Math.round(width))), false);
  view.setUint16(7, Math.max(0, Math.min(0xffff, Math.round(height))), false);
  out.set(jpeg, VID_HDR_BYTES);
  return out;
}

/** Server -> Client 0x03 TTS audio frame encoder (used in mock mode and unit tests). */
export function encodeTtsAudio(epoch: number, sampleRate: number, pcm: Uint8Array | Int16Array): Uint8Array {
  const payload = pcm instanceof Int16Array ? int16ToLeBytes(pcm) : pcm;
  const out = new Uint8Array(TTS_HDR_BYTES + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, BIN_TTS_AUDIO);
  view.setUint32(1, epoch >>> 0, false);
  view.setUint32(5, sampleRate >>> 0, false);
  out.set(payload, TTS_HDR_BYTES);
  return out;
}

/** Decode a Server -> Client binary frame (`0x03 + uint32 epoch + uint32 sample_rate + pcm16`). */
export function decodeServerBinary(data: ArrayBuffer | Uint8Array): ServerBinaryFrame {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength === 0) throw new RangeError('empty binary frame');
  const kind = bytes[0];
  if (kind !== BIN_TTS_AUDIO) {
    throw new RangeError(`unknown server binary frame type 0x${kind.toString(16).padStart(2, '0')}`);
  }
  if (bytes.byteLength < TTS_HDR_BYTES) throw new RangeError('truncated tts audio header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Native realtime sends the same payload with a little-endian 24 kHz header.
  const native = view.getUint32(5, true) === TTS_SAMPLE_RATE;
  const epoch = view.getUint32(1, native);
  const sampleRate = view.getUint32(5, native);
  const usable = (bytes.byteLength - TTS_HDR_BYTES) & ~1;
  return {
    type: BIN_TTS_AUDIO,
    epoch,
    sampleRate,
    pcm: bytes.subarray(TTS_HDR_BYTES, TTS_HDR_BYTES + usable),
  };
}

/** Decode a Client -> Server binary frame (used in mock mode and wire round-trip tests). */
export function decodeClientBinary(data: ArrayBuffer | Uint8Array): ClientBinaryFrame {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength === 0) throw new RangeError('empty binary frame');
  const kind = bytes[0];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (kind === BIN_MIC_AUDIO) {
    if (bytes.byteLength < MIC_HDR_BYTES) throw new RangeError('truncated mic audio header');
    const seq = view.getUint32(1, false);
    const usable = (bytes.byteLength - MIC_HDR_BYTES) & ~1;
    if (usable > MAX_AUDIO_FRAME_BYTES) throw new RangeError(`mic audio frame exceeds ${MAX_AUDIO_FRAME_BYTES} bytes`);
    return { type: BIN_MIC_AUDIO, seq, pcm: bytes.subarray(MIC_HDR_BYTES, MIC_HDR_BYTES + usable) };
  }
  if (kind === BIN_VIDEO_FRAME) {
    if (bytes.byteLength < VID_HDR_BYTES) throw new RangeError('truncated video frame header');
    const seq = view.getUint32(1, false);
    const width = view.getUint16(5, false);
    const height = view.getUint16(7, false);
    const jpeg = bytes.subarray(VID_HDR_BYTES);
    if (!jpeg.byteLength) throw new RangeError('empty video keyframe');
    if (jpeg.byteLength > MAX_VIDEO_FRAME_BYTES) throw new RangeError(`video frame exceeds ${MAX_VIDEO_FRAME_BYTES} bytes`);
    return { type: BIN_VIDEO_FRAME, seq, width, height, jpeg };
  }
  throw new RangeError(`unknown client binary frame type 0x${kind.toString(16).padStart(2, '0')}`);
}

export function parseServerJson(raw: string): CallServerMsg | null {
  try {
    const obj = JSON.parse(raw) as unknown;
    if (!obj || typeof obj !== 'object' || typeof (obj as { type?: unknown }).type !== 'string') return null;
    return obj as CallServerMsg;
  } catch {
    return null;
  }
}
