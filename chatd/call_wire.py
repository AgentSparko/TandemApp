"""WebSocket binary + JSON framing for live video + voice calls (protocol v2).

Built cleanly on top of `chatd.terminals.WsConn` & `ws_accept`. All multi-byte binary integers use
network big-endian (`!`) so browser `DataView` parses frames effortlessly:

  Client -> Server binary frames:
    0x01 + uint32 seq + pcm16_16khz_mono_bytes
         microphone PCM16 audio chunk (<= 128 KiB/frame; turn buffer capped at 60 s = 1.92 MiB)
    0x02 + uint32 seq + uint16 width + uint16 height + jpeg_bytes
         video/screen keyframe JPEG (<= 512 KiB/frame)

  Server -> Client binary frames:
    0x03 + uint32 epoch + uint32 sample_rate + pcm16_mono_bytes
         assistant TTS PCM16 audio chunk (~60 ms slices; stale epochs dropped on barge-in)
"""

from __future__ import annotations

import json
import select
import socket
import struct
from typing import Callable, Iterator

from chatd.terminals import WsConn, _ws_frame

PROTOCOL_VERSION = 2

BIN_MIC_AUDIO = 0x01
BIN_VIDEO_FRAME = 0x02
BIN_TTS_AUDIO = 0x03

MIC_SAMPLE_RATE = 16000
MAX_AUDIO_FRAME_BYTES = 128 * 1024                 # 128 KiB per client audio frame
MAX_TURN_AUDIO_BYTES = MIC_SAMPLE_RATE * 2 * 60    # 16 kHz * 2 B * 60 s = 1,920,000 B
MAX_VIDEO_FRAME_BYTES = 512 * 1024                 # 512 KiB per JPEG keyframe
TTS_CHUNK_MS = 60                                  # ~40-80 ms smooth playback slices

_MIC_HDR = struct.Struct("!BI")
_VID_HDR = struct.Struct("!BIHH")
_TTS_HDR = struct.Struct("!BII")


def encode_mic_audio(seq: int, pcm: bytes) -> bytes:
    if len(pcm) > MAX_AUDIO_FRAME_BYTES:
        raise ValueError(f"audio frame exceeds {MAX_AUDIO_FRAME_BYTES} bytes")
    return _MIC_HDR.pack(BIN_MIC_AUDIO, seq & 0xFFFFFFFF) + pcm


def encode_video_frame(seq: int, width: int, height: int, jpeg: bytes) -> bytes:
    if not jpeg:
        raise ValueError("video frame payload is empty")
    if len(jpeg) > MAX_VIDEO_FRAME_BYTES:
        raise ValueError(f"video frame exceeds {MAX_VIDEO_FRAME_BYTES} bytes")
    return _VID_HDR.pack(
        BIN_VIDEO_FRAME,
        seq & 0xFFFFFFFF,
        max(0, min(0xFFFF, int(width))),
        max(0, min(0xFFFF, int(height))),
    ) + jpeg


def encode_tts_audio(epoch: int, sample_rate: int, pcm: bytes) -> bytes:
    return _TTS_HDR.pack(BIN_TTS_AUDIO, epoch & 0xFFFFFFFF, sample_rate & 0xFFFFFFFF) + pcm


def decode_client_binary(data: bytes) -> tuple[int, dict]:
    """Decode one Client -> Server binary frame. Returns `(frame_type, payload_dict)`."""
    if not data:
        raise ValueError("empty binary frame")
    kind = data[0]
    if kind == BIN_MIC_AUDIO:
        if len(data) < _MIC_HDR.size:
            raise ValueError("truncated mic audio header")
        _, seq = _MIC_HDR.unpack_from(data, 0)
        pcm = data[_MIC_HDR.size:]
        if len(pcm) > MAX_AUDIO_FRAME_BYTES:
            raise ValueError(f"mic audio frame exceeds {MAX_AUDIO_FRAME_BYTES} bytes")
        if len(pcm) & 1:
            pcm = pcm[:-1]
        return kind, {"seq": seq, "pcm": pcm}

    if kind == BIN_VIDEO_FRAME:
        if len(data) < _VID_HDR.size:
            raise ValueError("truncated video frame header")
        _, seq, width, height = _VID_HDR.unpack_from(data, 0)
        jpeg = data[_VID_HDR.size:]
        if not jpeg:
            raise ValueError("empty video keyframe")
        if len(jpeg) > MAX_VIDEO_FRAME_BYTES:
            raise ValueError(f"video frame exceeds {MAX_VIDEO_FRAME_BYTES} bytes")
        return kind, {"seq": seq, "width": width, "height": height, "jpeg": jpeg}

    raise ValueError(f"unknown client binary frame type 0x{kind:02x}")


def decode_server_binary(data: bytes) -> tuple[int, dict]:
    """Decode one Server -> Client binary frame (primarily for verification and tests)."""
    if not data:
        raise ValueError("empty binary frame")
    kind = data[0]
    if kind == BIN_TTS_AUDIO:
        if len(data) < _TTS_HDR.size:
            raise ValueError("truncated tts audio header")
        _, epoch, sample_rate = _TTS_HDR.unpack_from(data, 0)
        return kind, {"epoch": epoch, "sample_rate": sample_rate, "pcm": data[_TTS_HDR.size:]}
    raise ValueError(f"unknown server binary frame type 0x{kind:02x}")


def slice_pcm16_chunks(pcm: bytes, sample_rate: int, chunk_ms: int = TTS_CHUNK_MS) -> Iterator[bytes]:
    """Slice mono PCM16 bytes into smooth ~40-80 ms chunks aligned to 2-byte sample boundaries."""
    if not pcm:
        return
    sr = max(8000, int(sample_rate))
    ms = max(20, min(100, int(chunk_ms)))
    # Bytes per slice, rounded down to an even 2-byte PCM16 boundary
    step = max(2, ((sr * 2 * ms) // 1000) & ~1)
    usable = len(pcm) & ~1
    for off in range(0, usable, step):
        yield pcm[off:min(off + step, usable)]


class CallWs:
    """Thread-safe JSON + binary WebSocket adapter over `chatd.terminals.WsConn`."""

    WRITE_LOCK_TIMEOUT_S = 2.0
    CLOSE_LOCK_TIMEOUT_S = 0.5
    WRITE_TIMEOUT_S = 5.0

    def __init__(self, ws: WsConn, sock=None, *, audio_current: Callable[[int], bool] | None = None):
        self._audio_current = audio_current
        self.ws = ws
        self._sock = sock if sock is not None else getattr(ws, "sock", None)
        if getattr(ws, "sock", None) is None and self._sock is not None:
            ws.sock = self._sock
        if getattr(ws, "write_timeout", None) is None:
            ws.write_timeout = self.WRITE_TIMEOUT_S

    @property
    def closed(self) -> bool:
        return self.ws.closed

    def send_json(self, obj: dict) -> bool:
        if self.ws.closed:
            return False
        raw = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.ws.send(0x1, raw, lock_timeout=self.WRITE_LOCK_TIMEOUT_S)
        return not self.ws.closed

    def send_tts_audio(self, epoch: int, sample_rate: int, pcm: bytes) -> bool:
        if self.ws.closed or not pcm:
            return False
        def current() -> bool:
            return self._audio_current is None or self._audio_current(epoch)

        self.ws.send(0x2, encode_tts_audio(epoch, sample_rate, pcm),
                     lock_timeout=self.WRITE_LOCK_TIMEOUT_S, still_current=current)
        return not self.ws.closed and current()

    def _shutdown_sock(self) -> None:
        sock = self._sock or getattr(self.ws, "sock", None)
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                for how in (socket.SHUT_WR, socket.SHUT_RD):
                    try:
                        sock.shutdown(how)
                    except OSError:
                        pass

    def recv(self) -> tuple[int, bytes] | None:
        msg = self.ws.recv()
        if msg is None:
            self.ws.closed = True
            self._shutdown_sock()
        return msg

    def close(self, code: int = 1000, *, final_json: dict | None = None) -> None:
        sock = self._sock or getattr(self.ws, "sock", None)
        acquired = self.ws.lock.acquire(timeout=self.CLOSE_LOCK_TIMEOUT_S)
        if not acquired:
            # Stalled peer holding send lock: force-close the underlying socket without blocking.
            self.ws.closed = True
            self._shutdown_sock()
            return
        try:
            if not self.ws.closed:
                writable = True
                if sock is not None:
                    try:
                        fd = sock.fileno()
                        if isinstance(fd, int) and fd >= 0:
                            _, w, _ = select.select([], [sock], [], self.CLOSE_LOCK_TIMEOUT_S)
                            writable = bool(w)
                    except (AttributeError, OSError, ValueError):
                        writable = True
                if writable:
                    try:
                        if final_json is not None:
                            payload = json.dumps(
                                final_json, ensure_ascii=False, separators=(",", ":")
                            ).encode("utf-8")
                            self.ws.w.write(_ws_frame(0x1, payload))
                        self.ws.w.write(_ws_frame(0x8, struct.pack("!H", code)))
                        self.ws.w.flush()
                    except Exception:                               # noqa: BLE001
                        pass
                self.ws.closed = True
        finally:
            self.ws.lock.release()
        self._shutdown_sock()
