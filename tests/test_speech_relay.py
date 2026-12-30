"""/v1/audio/speech binary streaming pass-through relay, /chat-engine/v1/audio/speech,
disconnect cancellation, default TTS backend routing, /v1/models omni metadata, and
modality-aware input_audio fallback routing.
"""

from __future__ import annotations

import http.client
import json
import os
import socket
import sys
import threading
import time
from types import SimpleNamespace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from ports import free_port  # noqa: E402
from proxy_util import Proxy  # noqa: E402


class FakeAudioServer:
    """Fake OpenAI-compatible engine serving /v1/models, /v1/audio/speech, and /v1/chat/completions."""

    def __init__(self, models: list[dict], *, speech_chunks: list[bytes] | None = None,
                 speech_ctype: str = "audio/wav", chunk_delay: float = 0.0,
                 speech_status: int = 200, speech_err_body: bytes | None = None,
                 speech_err_ctype: str = "application/json", chunked: bool = True, tag: str = "eng"):
        self.models = models
        self.speech_chunks = speech_chunks if speech_chunks is not None else [
            b"RIFF\x24\x00\x00\x00WAVEfmt ",
            b"\x10\x00\x00\x00\x01\x00\x01\x00\x80\x3e\x00\x00",
            b"data\x08\x00\x00\x00\x01\x02\x03\x04\x05\x06\x07\x08",
        ]
        self.speech_ctype = speech_ctype
        self.chunk_delay = chunk_delay
        self.speech_status = speech_status
        self.speech_err_body = speech_err_body
        self.speech_err_ctype = speech_err_ctype
        self.chunked = chunked
        self.tag = tag
        self.requests: list[dict] = []
        self.aborted = threading.Event()
        self.port = free_port()
        self._srv = None

    def __enter__(self):
        parent = self

        class H(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, fmt, *a):
                pass

            def registry(self, code, doc):
                body = json.dumps(doc).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_DELETE(self):
                self.registry(409, {"error": "builtin", "path": self.path})

            def do_GET(self):
                if self.path == "/v1/audio/voices":
                    return self.registry(200, {"voices": [{"id": parent.tag}]})
                if self.path.split("?")[0] == "/v1/models":
                    body = json.dumps({"object": "list", "data": parent.models}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def do_POST(self):
                n = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(n) if n else b"{}"
                doc = json.loads(raw.decode() or "{}")
                parent.requests.append({"path": self.path, "body": doc,
                                        "headers": dict(self.headers)})
                if self.path == "/v1/audio/voices":
                    return self.registry(201, doc)
                if self.path == "/v1/audio/speech":
                    if parent.speech_status != 200:
                        err = parent.speech_err_body if parent.speech_err_body is not None else (
                            json.dumps({"error": {"message": "bad voice",
                                                  "type": "invalid_request_error"}}).encode()
                        )
                        self.send_response(parent.speech_status)
                        self.send_header("Content-Type", parent.speech_err_ctype)
                        self.send_header("Content-Length", str(len(err)))
                        self.end_headers()
                        self.wfile.write(err)
                        return
                    self.send_response(200)
                    self.send_header("Content-Type", parent.speech_ctype)
                    if parent.speech_ctype.startswith("audio/pcm"):
                        self.send_header("X-Tandem-Voice", "en_default")
                        self.send_header("X-Tandem-Sample-Rate", "24000")
                        self.send_header("X-Tandem-Speech-Stream", "1")
                    if parent.chunked:
                        self.send_header("Transfer-Encoding", "chunked")
                        self.end_headers()
                        try:
                            for ch in parent.speech_chunks:
                                self.wfile.write(f"{len(ch):x}\r\n".encode() + ch + b"\r\n")
                                self.wfile.flush()
                                if parent.chunk_delay:
                                    time.sleep(parent.chunk_delay)
                            self.wfile.write(b"0\r\n\r\n")
                            self.wfile.flush()
                        except (BrokenPipeError, ConnectionResetError, OSError):
                            parent.aborted.set()
                            self.close_connection = True
                    else:
                        whole = b"".join(parent.speech_chunks)
                        self.send_header("Content-Length", str(len(whole)))
                        self.end_headers()
                        self.wfile.write(whole)
                        self.wfile.flush()
                    return
                if self.path == "/v1/chat/completions":
                    reply = json.dumps({
                        "id": f"chatcmpl-{parent.tag}",
                        "object": "chat.completion",
                        "created": int(time.time()),
                        "model": doc.get("model", "unknown"),
                        "choices": [{
                            "index": 0,
                            "message": {"role": "assistant", "content": f"from:{parent.tag}"},
                            "finish_reason": "stop",
                        }],
                        "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7},
                    }).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(reply)))
                    self.end_headers()
                    self.wfile.write(reply)
                    return
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()

        self._srv = ThreadingHTTPServer(("127.0.0.1", self.port), H)
        self._srv.daemon_threads = True
        threading.Thread(target=self._srv.serve_forever, daemon=True).start()
        return self

    def __exit__(self, *a):
        if self._srv is not None:
            self._srv.shutdown()
            self._srv.server_close()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}/v1"


def _post_raw(port: int, path: str, body: dict, headers: dict | None = None):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        hdrs = {"Content-Type": "application/json", **(headers or {})}
        c.request("POST", path, body=json.dumps(body).encode(), headers=hdrs)
        r = c.getresponse()
        return r.status, dict(r.getheaders()), r.read()
    finally:
        c.close()


def _get_json(port: int, path: str):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        c.request("GET", path)
        r = c.getresponse()
        return r.status, json.loads(r.read().decode())
    finally:
        c.close()


def test_speech_binary_streaming_relay_and_chat_engine_route():
    omni_card = {
        "id": "omni-tts-7b",
        "object": "model",
        "input_modalities": ["text", "image", "audio"],
        "output_modalities": ["text", "audio"],
        "tandem": {
            "kind": "engine", "default_voice": "en_default", "voices": ["en_default"],
            "capabilities": {
                "speech_streaming": True, "speech_formats": ["wav", "pcm", "pcm_stream"],
                "vision": True, "audio_in": True, "audio_out": True, "tts": True,
                "thinking": False, "tools": True,
            },
        },
    }
    chunks = [b"RIFF\x24\x00\x00\x00WAVEfmt ", b"\x00\x01\x02\x03" * 256, b"END_AUDIO"]
    with FakeAudioServer([omni_card], speech_chunks=chunks, speech_ctype="audio/wav",
                         chunked=True, tag="omni") as upstream:
        with Proxy() as px:
            px.svc.cfg.create_backend({"id": "b70", "kind": "tandemllm", "label": "B70 Omni",
                                       "url": upstream.url})
            px.svc.health.check(px.svc.cfg.backend("b70"))

            # 1. /v1/models exposes input_modalities, output_modalities, and tandem.capabilities
            st, mdoc = _get_json(px.port, "/v1/models")
            assert st == 200
            m0 = next(m for m in mdoc["data"] if m["id"] == "omni-tts-7b")
            assert m0["input_modalities"] == ["text", "image", "audio"]
            assert m0["output_modalities"] == ["text", "audio"]
            assert m0["tandem"]["capabilities"]["speech_streaming"] is True
            assert m0["tandem"]["voices"] == ["en_default"]
            assert m0["tandem"]["default_voice"] == "en_default"
            assert m0["tandem"]["capabilities"]["tts"] is True
            assert m0["tandem"]["capabilities"]["audio_in"] is True
            assert m0["tandem"]["capabilities"]["audio_out"] is True

            # 2. Direct /v1/audio/speech with explicit model streams raw binary audio cleanly
            st, hdrs, data = _post_raw(px.port, "/v1/audio/speech", {
                "model": "omni-tts-7b", "input": "Hello world", "voice": "alloy",
                "response_format": "wav", "stream": True,
            })
            assert st == 200
            assert hdrs.get("Content-Type") == "audio/wav"
            assert hdrs.get("X-Tandem-Backend") == "b70"
            assert data == b"".join(chunks)
            # Upstream request must NEVER have stream_options injected
            sent = upstream.requests[-1]
            assert sent["path"] == "/v1/audio/speech"
            assert "stream_options" not in sent["body"]

            # 3. Missing model or default "tts-1" routes automatically to single TTS-capable backend
            for req_body in ({"input": "Auto default"}, {"model": "tts-1", "input": "Default alias"}):
                st2, hdrs2, data2 = _post_raw(px.port, "/v1/audio/speech", req_body)
                assert st2 == 200 and data2 == b"".join(chunks)
                assert hdrs2.get("X-Tandem-Backend") == "b70"
                assert upstream.requests[-1]["body"]["model"] == "omni-tts-7b"

            # 4. /chat-engine/v1/audio/speech enforces svc:chatd auth and streams cleanly with it
            st3_denied, _, _ = _post_raw(px.port, "/chat-engine/v1/audio/speech", {
                "model": "omni-tts-7b", "input": "No service token",
            })
            assert st3_denied == 403
            from proxy import app as proxy_app
            from proxy import tokens as tokens_mod
            acc = proxy_app.STATE["accounts"]
            chatd_key = acc.tokens.mint_service(
                tokens_mod.CHATD_SERVICE, tokens_mod.CHATD_SCOPES,
                memory_user=tokens_mod.CHATD_LABEL,
            )
            st3, hdrs3, data3 = _post_raw(
                px.port, "/chat-engine/v1/audio/speech",
                {"model": "omni-tts-7b", "input": "Via chat engine"},
                headers={"Authorization": f"Bearer {chatd_key}"},
            )
            assert st3 == 200 and data3 == b"".join(chunks)
            assert hdrs3.get("Content-Type") == "audio/wav"

            upstream.speech_ctype = "audio/pcm; rate=24000; channels=1; format=s16le"
            upstream.speech_chunks = [b"a", b"bcd"]
            for prefix in ("", "/chat-engine"):
                auth = {"Authorization": f"Bearer {chatd_key}"} if prefix else {}
                st, headers, audio = _post_raw(px.port, prefix + "/v1/audio/speech", {
                    "model": "omni-tts-7b", "input": "test", "voice": "en_default",
                    "stream": True, "response_format": "pcm"}, headers=auth)
                assert st == 200 and audio == b"abcd"
                assert headers["Content-Type"] == upstream.speech_ctype
                assert headers["X-Tandem-Voice"] == "en_default"
                assert headers["X-Tandem-Sample-Rate"] == "24000"
                assert headers["X-Tandem-Speech-Stream"] == "1"
                assert upstream.requests[-1]["body"]["stream"] is True
                assert "stream_options" not in upstream.requests[-1]["body"]


def test_speech_client_disconnect_cancels_upstream_and_error_passthrough():
    omni_card = {
        "id": "slow-tts",
        "object": "model",
        "output_modalities": ["audio"],
        "tandem": {"kind": "engine", "capabilities": {"tts": True, "audio_out": True}},
    }
    slow_chunks = [b"P" * 4096 for _ in range(40)]
    with FakeAudioServer([omni_card], speech_chunks=slow_chunks, speech_ctype="audio/pcm",
                         chunk_delay=0.05, chunked=True, tag="slow") as upstream:
        with Proxy() as px:
            px.svc.cfg.create_backend({"id": "tts", "kind": "tandemllm", "label": "TTS",
                                       "url": upstream.url})
            px.svc.health.check(px.svc.cfg.backend("tts"))

            # Connect raw socket, read initial headers + first audio bytes, then disconnect abruptly.
            s = socket.create_connection(("127.0.0.1", px.port), timeout=5)
            payload = json.dumps({"model": "slow-tts", "input": "Long speech"}).encode()
            req = (
                f"POST /v1/audio/speech HTTP/1.1\r\n"
                f"Host: 127.0.0.1:{px.port}\r\n"
                f"Content-Type: application/json\r\n"
                f"Content-Length: {len(payload)}\r\n\r\n"
            ).encode() + payload
            s.sendall(req)
            first = s.recv(4096)
            assert b"200" in first and b"audio/pcm" in first
            s.close()

            # Upstream detects closed socket well before all 40 chunks (2.0s) finish.
            assert upstream.aborted.wait(timeout=1.5), "upstream socket was not closed on disconnect"

            # Non-200 error status from upstream relays JSON error cleanly.
            upstream.speech_status = 400
            st, hdrs, err_bytes = _post_raw(px.port, "/v1/audio/speech", {
                "model": "slow-tts", "input": "bad",
            })
            assert st == 400
            assert json.loads(err_bytes.decode())["error"]["message"] == "bad voice"


def test_modality_aware_input_audio_fallback_preserves_explicit_text_calls():
    text_card = {
        "id": "text-27b",
        "object": "model",
        "input_modalities": ["text", "image"],
        "output_modalities": ["text"],
        "tandem": {"kind": "engine", "capabilities": {"vision": True, "audio_in": False}},
    }
    omni_card = {
        "id": "omni-7b",
        "object": "model",
        "input_modalities": ["text", "image", "audio"],
        "output_modalities": ["text", "audio"],
        "tandem": {"kind": "engine", "capabilities": {"vision": True, "audio_in": True,
                                                      "audio_out": True, "tts": True}},
    }
    with FakeAudioServer([text_card], tag="text-eng") as text_srv, \
            FakeAudioServer([omni_card], tag="omni-eng") as omni_srv:
        with Proxy() as px:
            px.svc.cfg.create_backend({"id": "spark", "kind": "tandemllm", "label": "Spark",
                                       "url": text_srv.url})
            px.svc.cfg.create_backend({"id": "b70", "kind": "tandemllm", "label": "B70",
                                       "url": omni_srv.url})
            px.svc.health.check(px.svc.cfg.backend("spark"))
            px.svc.health.check(px.svc.cfg.backend("b70"))

            # 1. Explicit text chat call to text-27b MUST stay on spark (NEVER hijacked!)
            st, hdrs, raw = _post_raw(px.port, "/v1/chat/completions", {
                "model": "text-27b",
                "messages": [{"role": "user", "content": "Write a haiku."}],
            })
            assert st == 200 and hdrs.get("X-Tandem-Backend") == "spark"
            assert json.loads(raw.decode())["choices"][0]["message"]["content"] == "from:text-eng"

            # 2. Request carrying input_audio to text-27b (which lacks audio_in) falls back to b70
            st2, hdrs2, raw2 = _post_raw(px.port, "/v1/chat/completions", {
                "model": "text-27b",
                "messages": [{
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "Transcribe this clip."},
                        {"type": "input_audio",
                         "input_audio": {"data": "UklGRg==", "format": "wav"}},
                    ],
                }],
            })
            assert st2 == 200 and hdrs2.get("X-Tandem-Backend") == "b70"
            assert json.loads(raw2.decode())["choices"][0]["message"]["content"] == "from:omni-eng"


def test_speech_placeholders_never_fall_back_to_text_only_default_backend():
    """Placeholder speech models ("default", "tts-1", "tts-1-hd", or omitted model) MUST route
    exclusively to the TTS-capable backend even when default_backend is configured as text-only,
    and explicit text-only models are refused cleanly."""
    text_card = {
        "id": "text-27b",
        "object": "model",
        "input_modalities": ["text"],
        "output_modalities": ["text"],
        "tandem": {"kind": "engine", "capabilities": {"tts": False, "audio_out": False, "tools": True}},
    }
    omni_card = {
        "id": "omni-tts-7b",
        "object": "model",
        "input_modalities": ["text", "audio"],
        "output_modalities": ["text", "audio"],
        "tandem": {"kind": "engine", "capabilities": {"tts": True, "audio_out": True}},
    }
    chunks = [b"RIFF\x10\x00\x00\x00WAVE", b"data\x04\x00\x00\x00\xaa\xbb\xcc\xdd"]
    with FakeAudioServer([text_card], speech_status=500, tag="text-default") as text_srv, \
            FakeAudioServer([omni_card], speech_chunks=chunks, speech_ctype="audio/wav",
                            tag="tts-eng") as tts_srv:
        with Proxy() as px:
            px.svc.cfg.create_backend({"id": "spark", "kind": "tandemllm", "label": "Spark Text",
                                       "url": text_srv.url})
            px.svc.cfg.create_backend({"id": "b70", "kind": "tandemllm", "label": "B70 TTS",
                                       "url": tts_srv.url})
            px.svc.cfg.default_backend = "spark"  # Generic text-only default_backend!
            px.svc.health.check(px.svc.cfg.backend("spark"))
            px.svc.health.check(px.svc.cfg.backend("b70"))

            # 1. All placeholder forms route strictly to b70, NEVER to text-only default "spark"
            for body in (
                {"model": "default", "input": "hello"},
                {"model": "tts-1", "input": "hello"},
                {"model": "tts-1-hd", "input": "hello"},
                {"input": "hello"},
                {"model": "", "input": "hello"},
            ):
                st, hdrs, data = _post_raw(px.port, "/v1/audio/speech", body)
                assert st == 200, (body, st, data)
                assert hdrs.get("X-Tandem-Backend") == "b70", (body, hdrs)
                assert data == b"".join(chunks)
                assert tts_srv.requests[-1]["body"]["model"] == "omni-tts-7b"
            assert text_srv.requests == []

            # 2. Explicit text-only model is refused cleanly (never sent to spark)
            st_txt, _, err_txt = _post_raw(px.port, "/v1/audio/speech", {
                "model": "text-27b", "input": "hello",
            })
            assert st_txt == 404
            assert "does not support speech/TTS" in json.loads(err_txt.decode())["error"]["message"]
            assert text_srv.requests == []

            # 3. Non-200 error preserves exact upstream HTTP status and Content-Type (e.g. text/plain)
            tts_srv.speech_status = 422
            tts_srv.speech_err_ctype = "text/plain; charset=utf-8"
            tts_srv.speech_err_body = b"unsupported sample_rate"
            st_err, hdrs_err, body_err = _post_raw(px.port, "/v1/audio/speech", {
                "model": "tts-1", "input": "hello",
            })
            assert st_err == 422
            assert hdrs_err.get("Content-Type") == "text/plain; charset=utf-8"
            assert body_err == b"unsupported sample_rate"

            # 4. With only text-only default_backend enabled, placeholders return 404 (never fall back)
            px.svc.cfg.update_backend("b70", {"enabled": False})
            for body in ({"model": "tts-1", "input": "hi"}, {"model": "default", "input": "hi"},
                         {"input": "hi"}):
                st_none, _, _ = _post_raw(px.port, "/v1/audio/speech", body)
                assert st_none == 404
            assert text_srv.requests == []


def test_stream_binary_shuts_down_raw_sock_on_client_write_error():
    """Relay._stream_binary holds a direct reference to raw_sock and immediately calls
    shutdown(SHUT_RDWR) + close() when the client socket breaks."""
    from types import SimpleNamespace
    from proxy import relay as relay_mod
    from proxy.measure import RelayRecord

    events: list[str] = []

    class SpySock:
        def shutdown(self, how):
            events.append(f"shutdown:{how}")
        def close(self):
            events.append("sock_close")

    class FakeConn:
        def __init__(self):
            self.sock = SpySock()
            self.length = None
            self.chunked = True
        def body(self, idle, poll):
            yield b"chunk-1"
            yield b"chunk-2"
        def close(self):
            events.append("conn_close")

    class BrokenWriter:
        def write(self, data):
            raise BrokenPipeError("client disconnected")
        def flush(self):
            pass

    class FakeHandler:
        connection = None
        close_connection = False
        _px_written = False
        wfile = BrokenWriter()
        def send_response(self, status): pass
        def send_header(self, k, v): pass
        def end_headers(self): pass

    class FakePool:
        def put(self, c):
            events.append("pool_put")

    r = relay_mod.Relay(SimpleNamespace())
    rec = RelayRecord("px-test", "speech", False)
    r._stream_binary(
        FakeHandler(), FakeConn(), FakePool(), 200,
        [("Content-Type", "audio/pcm")],
        SimpleNamespace(passes=lambda k: False),
        {"id": "tts", "timeouts": {"idle": 5.0}},
        rec,
        lambda: False,
    )
    assert rec.finish_reason == "abandoned"
    assert f"shutdown:{socket.SHUT_RDWR}" in events
    assert "sock_close" in events
    assert "conn_close" in events
    assert "pool_put" not in events


def test_speech_placeholders_skip_wildcard_text_only_routing_rule():
    """When a wildcard `"*"` routing rule points to a known text-only backend alongside a
    speech/TTS-capable backend, `/v1/audio/speech` placeholder models (`"default"`, `"tts-1"`,
    `"tts-1-hd"`, `""`, and omitted) MUST skip the text-only wildcard rule and route cleanly to
    the speech-capable backend."""
    text_card = {
        "id": "text-27b",
        "object": "model",
        "input_modalities": ["text"],
        "output_modalities": ["text"],
        "tandem": {"kind": "engine", "capabilities": {"tts": False, "audio_out": False, "tools": True}},
    }
    omni_card = {
        "id": "omni-tts-7b",
        "object": "model",
        "input_modalities": ["text", "audio"],
        "output_modalities": ["text", "audio"],
        "tandem": {"kind": "engine", "capabilities": {"tts": True, "audio_out": True}},
    }
    generic_card = {
        "id": "llama-3-8b",
        "object": "model",
    }
    chunks = [b"RIFF\x10\x00\x00\x00WAVE", b"data\x04\x00\x00\x00\x11\x22\x33\x44"]
    with FakeAudioServer([text_card], speech_status=500, tag="text-wild") as text_srv, \
            FakeAudioServer([omni_card], speech_chunks=chunks, speech_ctype="audio/wav",
                            tag="tts-eng") as tts_srv, \
            FakeAudioServer([generic_card], speech_status=500, tag="vllm-wild") as vllm_srv:
        with Proxy() as px:
            px.svc.cfg.create_backend({"id": "spark", "kind": "tandemllm", "label": "Spark Text",
                                       "url": text_srv.url})
            px.svc.cfg.create_backend({"id": "b70", "kind": "tandemllm", "label": "B70 TTS",
                                       "url": tts_srv.url})
            px.svc.health.check(px.svc.cfg.backend("spark"))
            px.svc.health.check(px.svc.cfg.backend("b70"))

            # Wildcard catch-all rule pointing to known text-only backend "spark"
            px.svc.cfg.set_rules([{"pattern": "*", "backend": "spark"}])

            # Non-speech chat traffic still honours the wildcard rule as usual
            st_chat, hdrs_chat, raw_chat = _post_raw(px.port, "/v1/chat/completions", {
                "model": "arbitrary-text-model",
                "messages": [{"role": "user", "content": "hi"}],
            })
            assert st_chat == 200 and hdrs_chat.get("X-Tandem-Backend") == "spark"
            assert json.loads(raw_chat.decode())["choices"][0]["message"]["content"] == "from:text-wild"

            # All speech placeholder models skip "*" -> spark and route cleanly to b70
            for body in (
                {"model": "default", "input": "hello"},
                {"model": "tts-1", "input": "hello"},
                {"model": "tts-1-hd", "input": "hello"},
                {"model": "", "input": "hello"},
                {"input": "hello"},
            ):
                st, hdrs, data = _post_raw(px.port, "/v1/audio/speech", body)
                assert st == 200, (body, st, data)
                assert hdrs.get("X-Tandem-Backend") == "b70", (body, hdrs)
                assert data == b"".join(chunks)
                assert tts_srv.requests[-1]["body"]["model"] == "omni-tts-7b"

            # Explicit speech model also skips "*" -> spark and routes to b70; explicit text model 404s
            st_exp, hdrs_exp, data_exp = _post_raw(px.port, "/v1/audio/speech", {
                "model": "omni-tts-7b", "input": "explicit",
            })
            assert st_exp == 200 and hdrs_exp.get("X-Tandem-Backend") == "b70"
            assert data_exp == b"".join(chunks)

            st_txt, _, err_txt = _post_raw(px.port, "/v1/audio/speech", {
                "model": "text-27b", "input": "nope",
            })
            assert st_txt == 404
            assert "does not support speech/TTS" in json.loads(err_txt.decode())["error"]["message"]
            assert [r for r in text_srv.requests if r["path"] == "/v1/audio/speech"] == []

            # Wildcard rule pointing to an unknown-capability vLLM backend alongside b70 is also skipped
            px.svc.cfg.create_backend({"id": "vllm", "kind": "vllm", "label": "vLLM Text",
                                       "url": vllm_srv.url})
            px.svc.health.check(px.svc.cfg.backend("vllm"))
            px.svc.cfg.set_rules([{"pattern": "*", "backend": "vllm"}])
            for body in (
                {"model": "default", "input": "hello"},
                {"model": "tts-1", "input": "hello"},
                {"model": "tts-1-hd", "input": "hello"},
                {"model": "", "input": "hello"},
            ):
                st, hdrs, data = _post_raw(px.port, "/v1/audio/speech", body)
                assert st == 200 and hdrs.get("X-Tandem-Backend") == "b70"
                assert data == b"".join(chunks)
            assert [r for r in vllm_srv.requests if r["path"] == "/v1/audio/speech"] == []

            # If the speech-capable backend is disabled, "*" -> spark still never receives speech
            px.svc.cfg.set_rules([{"pattern": "*", "backend": "spark"}])
            px.svc.cfg.update_backend("b70", {"enabled": False})
            for body in (
                {"model": "default", "input": "hello"},
                {"model": "tts-1", "input": "hello"},
                {"model": "tts-1-hd", "input": "hello"},
                {"model": "", "input": "hello"},
            ):
                st_none, _, _ = _post_raw(px.port, "/v1/audio/speech", body)
                assert st_none == 404
            assert [r for r in text_srv.requests if r["path"] == "/v1/audio/speech"] == []


def test_pcm_relay_first_chunk_and_disconnect_during_upstream_silence():
    """No listener or timer-driven fake chunks. Only a disconnect can wake the relay."""
    from proxy import http1
    from proxy.relay import Relay, client_gone

    backend, upstream = socket.socketpair()
    downstream, client = socket.socketpair()
    backend.settimeout(1)
    client.settimeout(2)
    rec = SimpleNamespace(t_first_frame=None, t_first_out=None)
    conn = http1.Conn(upstream, None)
    conn.downstream = downstream

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass

        def do_POST(self):
            poll = lambda: client_gone(self)
            status, _, headers = conn.read_head(2, poll)
            Relay(None)._stream_binary(self, conn, None, status, headers,
                                       SimpleNamespace(passes=lambda _: False),
                                       {"timeouts": {"idle": 5}, "id": "tts"}, rec, poll)

    thread = threading.Thread(target=Handler, args=(downstream, ("localhost", 0), None), daemon=True)
    thread.start()
    try:
        client.sendall(b"POST /v1/audio/speech HTTP/1.1\r\nContent-Length: 0\r\n\r\n")
        backend.sendall(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n"
                        b"Content-Type: audio/pcm; rate=24000; channels=1; format=s16le\r\n"
                        b"X-Tandem-Speech-Stream: 1\r\nX-Tandem-Sample-Rate: 24000\r\n"
                        b"X-Tandem-Voice: en_default\r\n\r\n3\r\nabc\r\n")
        resp = http.client.HTTPResponse(client)
        resp.begin()
        assert resp.chunked and resp.getheader("X-Tandem-Speech-Stream") == "1"
        assert resp.getheader("X-Tandem-Voice") == "en_default"
        assert resp.getheader("X-Tandem-Sample-Rate") == "24000"
        assert resp.read1(3) == b"abc"
        resp.close()
        client.close()
        assert backend.recv(1) == b""
        thread.join(timeout=1)
        assert not thread.is_alive() and rec.finish_reason == "abandoned"
    finally:
        for sock in (client, downstream, upstream, backend):
            sock.close()


def test_voice_registry_routes_preserve_status_body_and_permissions():
    from proxy import app, tokens
    import test_auth_tokens as auth

    voice = {"id": "test_voice", "language": "en", "reference_audio": "UklGRg=="}
    with FakeAudioServer([{"id": "omni", "output_modalities": ["audio"]}]) as upstream, \
            Proxy(env=auth.ON) as px:
        px.svc.cfg.create_backend({"id": "speech", "kind": "tandemllm", "label": "Speech",
                                   "url": upstream.url})
        px.sync()
        auth.make("own", "owner")
        owner = auth.sign_in(px, "own")
        read, _ = auth.new_token(px, owner, label="listen", scopes=["inference:openai"])
        write, _ = auth.new_token(px, owner, label="create", scopes=["settings:write"])
        key = app.STATE["accounts"].tokens.mint_service(
            tokens.CHATD_SERVICE, tokens.CHATD_SCOPES, memory_user=tokens.CHATD_LABEL)
        path = "/v1/audio/voices"
        assert px.get(path, auth.bearer(read))[0] == 200
        assert px.post(path, voice, auth.bearer(read))[0] == 403
        assert px.request("DELETE", path + "/id", headers=auth.bearer(read))[0] == 403
        assert px.post(path, voice, auth.bearer(write))[0] == 201
        assert px.get(path + "?backend=missing", owner)[0] == 404
        for prefix, headers in (("", owner), ("/chat-engine", auth.bearer(key))):
            status, _, data = px.get(prefix + path + "?model=omni", headers)
            assert status == 200 and json.loads(data)["voices"] == [{"id": "eng"}]
            status, _, data = px.post(prefix + path + "?backend=speech", voice, headers)
            assert status == 201 and json.loads(data) == voice
            status, _, data = px.request("DELETE", prefix + path + "/preset?model=omni", headers=headers)
            assert status == 409 and json.loads(data) == {"error": "builtin", "path": path + "/preset"}
            assert px.request("DELETE", prefix + path + "/a/b", headers=headers)[0] == 400
        assert all("Authorization" not in request["headers"] for request in upstream.requests)
