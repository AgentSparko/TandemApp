"""A native realtime session owned by one call WS. Media stays binary end to end."""
from __future__ import annotations

import http.client
import json
import queue
import struct
import threading
from urllib.parse import urlencode

from chatd import tools
from chatd.call_wire import MAX_VIDEO_FRAME_BYTES
from chatd.k8s import WebSocket
from proxy.realtime import connect

# Native headers are little-endian, unlike the turn-based v2 headers.
_UNIT = struct.Struct("<BIIII")
_TTS = struct.Struct("<BII")
_SPEAK_THRESHOLDS = {"responsive": 0.45, "balanced": 0.60, "patient": 0.72}
_FALLBACK = "Full-duplex is unavailable on this backend. Continuing in turn-based mode."


def _json(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode()


def _text(value):
    return value.encode()[:8191].decode(errors="ignore")


def negotiate(call):
    if (call.preferences.get("call_mode") == "full_duplex"
            and not call.model_meta.get("realtime_duplex")):
        call.preferences.update(call_mode="turn_based", mode_notice=_FALLBACK)


def configure(call, settings=None):
    """Negotiate on attach and on live mode/model changes, before announcing readiness."""
    patch = settings or {}
    prefs = call.preferences
    if patch.get("aec_mode") in ("auto", "on", "off"):
        prefs["aec_mode"] = patch["aec_mode"]
    mode = patch.get("call_mode", prefs.get("call_mode", "turn_based"))
    if mode not in ("turn_based", "full_duplex"):
        mode = prefs.get("call_mode", "turn_based")
    old = call.duplex
    restart = settings is None or "model" in patch or (mode == "full_duplex") != bool(old)
    if restart:
        call.duplex = None
        if old:
            old.close()
        if old or mode == "full_duplex":
            call.cancel_turn(emit_listening=False)
            with call.lock:
                call._mic_buf.clear()
                call._video_ring.clear()
                call.state = "listening"
    try:
        if mode == "full_duplex":
            if not call.model_meta.get("realtime_duplex"):
                raise OSError("Not supported")
            if restart:
                call.duplex = DuplexBridge(call)
            if restart or patch.keys() & {"thinking", "tools", "voice", "duplex_sensitivity"}:
                call.duplex.update()
            prefs.pop("mode_notice", None)
        elif "call_mode" in patch:
            prefs.pop("mode_notice", None)
        prefs["call_mode"] = mode
    except (OSError, ValueError, http.client.HTTPException):
        failed, call.duplex = call.duplex, None
        if failed:
            failed.close()
        prefs.update(call_mode="turn_based", mode_notice=_FALLBACK)
    with call.lock:
        call.manager.memory.notify_activity(call)
    if call.ended:
        if call.duplex:
            call.duplex.close()
        return
    if not call.duplex:
        call._ensure_tts_worker()
    if settings is None:
        return  # serve_ws announces readiness and starts the receiver after the initial state.
    switched = restart and bool(old or mode == "full_duplex")
    call._announce_ready(restart_duplex=switched, epoch=call.epoch)
    if call.duplex and restart:
        call.duplex.start()


class DuplexBridge:
    def __init__(self, call):
        self.call = call
        engine = call.svc.engine
        path = engine.prefix + "/v1/realtime"
        if engine.prefix.endswith("/chat-engine"):
            path += "?" + urlencode({"model": call.model})
        # Reuse chatd's stdlib RFC 6455 client for masking, fragmentation and serialized writes.
        self.ws = WebSocket(connect(engine._conn(12), path, engine._headers()), "")
        self._upstream_epoch = None
        self._interrupt_seq = None
        self.seq = 0
        self.cancel = threading.Event()
        self.jobs = queue.Queue(maxsize=16)
        self.advertised = set()

    def start(self):
        for run in (self._read, self._tools):
            threading.Thread(target=run, daemon=True).start()

    def close(self):
        self.cancel.set()
        self.ws.close()

    def _active(self):
        return self.call.duplex is self and not self.call.ended and not self.ws.closed

    def _available(self, settings):
        c = self.call
        if not c.tools_enabled or c.model_meta.get("tools") is False:
            return []
        if hasattr(c, "_voice_tools"):
            return c._voice_tools(settings, c._model_info())
        return c.svc.tools_for(dict(settings, _call=True), c._model_info(), c.conversation_id)

    def update(self):
        from chatd.calls import _compact_call_schema, _voice_system_prompt
        c = self.call
        self._cancel_tools()
        settings = c.svc.settings_of(c.conversation_id)
        schemas, names = [], []
        size = 2
        for tool in self._available(settings):
            schema = _compact_call_schema(tool.openai())
            cost = len(_json(schema)) + 1
            if size + cost < 16384:
                schemas.append(schema)
                names.append(tool.name)
                size += cost
        self.advertised = set(names)
        prompt_text = getattr(c.svc, "prompt_text", None)
        prompt = prompt_text(settings["prompt_id"]) if prompt_text and settings.get("prompt_id") else None
        system = _voice_system_prompt(has_video=bool(c.model_meta.get("vision")), has_audio=True,
                                      tools_enabled=c.tools_enabled, tool_names=names, base_prompt=prompt)
        threshold = _SPEAK_THRESHOLDS[c.preferences.get("duplex_sensitivity", "balanced")]
        self.ws.send(1, _json(dict(type="session.update", voice=c._voice_info()["voice"],
                                   system_prompt=_text(system), tools=schemas, thinking=c.thinking,
                                   p_speak_threshold=threshold, max_unit_tokens=24)))

    def _send(self, opcode, data):
        try:
            self.ws.send(opcode, data)
        except OSError:
            self._fallback()

    def unit(self, data):
        c = self.call
        if len(data) >= _UNIT.size:
            tag, seq, flags, pcm, jpeg = _UNIT.unpack_from(data)
            if (tag == 17 and seq > self.seq and flags <= 7 and pcm == 32000
                    and jpeg <= MAX_VIDEO_FRAME_BYTES and bool(flags & 2) == bool(jpeg)
                    and len(data) == _UNIT.size + pcm + jpeg
                    and (not jpeg or (c.video_enabled and c.model_meta.get("vision")
                                      and jpeg >= 12 and data[32017:32019] == b"\xff\xd8"))):
                self.seq = seq
                self._send(2, data)
                return
        c._send_json({"type": "duplex.error", "message": "Invalid realtime media unit."})

    def _cancel_tools(self):
        with self.call.lock:
            self.cancel.set()
            self.cancel = threading.Event()
            for wait in self.call._pending_perms.values():
                wait["event"].set()

    def begin_interrupt(self):
        # Called under the call lock with the local epoch bump. Until the
        # listening acknowledgement, in-flight PCM still belongs to the old turn.
        self._interrupt_seq = self.seq

    def interrupt(self, reason):
        self._cancel_tools()
        self._send(1, _json(dict(type="duplex.interrupt",
                                 reason="barge_in" if reason == "barge_in" else "user_interrupt")))

    def control(self, obj):
        kind = obj.get("type")
        if kind == "duplex.interrupt":
            self.call.cancel_turn(origin=obj.get("reason"))
        elif kind == "duplex.reset":
            self._cancel_tools()
            self._send(1, _json({"type": kind}))
        elif kind == "duplex.text_inject" and isinstance(obj.get("text"), str) and obj["text"].strip():
            self._send(1, _json(dict(type=kind, text=_text(obj["text"]))))

    def _fallback(self):
        c = self.call
        with c.lock:
            if c.duplex is not self or c.ended:
                return
            c.duplex = None
            c.preferences.update(call_mode="turn_based", mode_notice=_FALLBACK)
        self.close()
        c.cancel_turn(emit_listening=False)
        configure(c, {})
        c._emit_state("listening", c.epoch)

    def _read(self):
        try:
            while self._active():
                frames = self.ws.read(0.1)
                if frames is None:
                    break
                for opcode, data in frames:
                    if not self._active() or opcode == 8:
                        return
                    if opcode == 9:
                        self.ws.send(10, data)
                    elif opcode == 2:
                        self.audio(data)
                    elif opcode == 1:
                        self.event(json.loads(data))
        except (OSError, ValueError, queue.Full):
            pass
        finally:
            self._fallback()

    def audio(self, data):
        if len(data) <= _TTS.size or (len(data) - _TTS.size) % 2:
            return
        kind, epoch, rate = _TTS.unpack_from(data)
        c = self.call
        if kind != 3 or rate != 24000:
            return
        with c.lock:
            if self._interrupt_seq is not None or epoch != self._upstream_epoch:
                return
            browser, local = c.ws, c.epoch
        if browser:
            if epoch != local:
                data = _TTS.pack(kind, local, rate) + memoryview(data)[_TTS.size:]
            browser.ws.send(2, data, lock_timeout=browser.WRITE_LOCK_TIMEOUT_S,
                            still_current=lambda: (self._active() and local == c.epoch
                                                   and epoch == self._upstream_epoch
                                                   and self._interrupt_seq is None))

    def event(self, event):
        if not isinstance(event, dict):
            return
        c = self.call
        kind = event.get("type")
        if kind == "session.ready":
            event = dict(event, type="duplex.state", state="listening")
        elif kind not in ("duplex.tool_call", "duplex.state", "duplex.text.delta", "duplex.unit_done",
                          "duplex.context_limit", "duplex.error"):
            return
        with c.lock:
            epoch = event.get("gen_epoch", self._upstream_epoch)
            if not self._active() or (epoch is not None and (type(epoch) is not int or epoch < 0)):
                return
            if kind == "session.ready":
                if self._upstream_epoch is not None:
                    c.epoch += 1  # Session reset or new voice.
                    self._interrupt_seq = None
                self._upstream_epoch = epoch
            elif epoch is not None:
                if self._upstream_epoch is not None and epoch < self._upstream_epoch:
                    return
                if kind in ("duplex.state", "duplex.unit_done"):
                    self._upstream_epoch = epoch
                    # Older engines may acknowledge consecutive interrupts with
                    # the same epoch. Never predict it from the local counter.
                    # A unit submitted after the interrupt also proves the
                    # engine has processed the ordered control frame.
                    seq = event.get("unit_seq")
                    if self._interrupt_seq is not None and (
                        (kind == "duplex.state" and event.get("state") in ("listening", "paused"))
                        or (type(seq) is int and seq > self._interrupt_seq)
                    ):
                        self._interrupt_seq = None
            if self._interrupt_seq is not None and kind == "duplex.tool_call":
                return
            if "gen_epoch" in event:
                event = dict(event, gen_epoch=c.epoch)
            cancel = self.cancel
            if event.get("state") in ("listening", "speaking", "tool_call", "paused"):
                c.state = event["state"]
        c._send_json(event)
        if kind == "duplex.tool_call":
            self.jobs.put_nowait((event, cancel))

    def _tools(self):
        # Serialize prompts since the call UI can show one permission at a time.
        while self._active():
            try:
                event, cancel = self.jobs.get(timeout=0.5)
            except queue.Empty:
                continue
            if cancel.is_set() or not self._active():
                continue
            try:
                self._tool(event, cancel)
            except Exception:
                self._fallback()
                return

    def _tool(self, event, cancel):
        from chatd.calls import _CALL_ID_RE, _TurnContext
        c = self.call
        name, cid = event.get("name"), event.get("call_id")
        if not isinstance(name, str) or not isinstance(cid, str) or not _CALL_ID_RE.fullmatch(cid):
            raise ValueError("Invalid tool request")
        args = event.get("arguments", {})
        raw = args if isinstance(args, str) else json.dumps(args)
        try:
            parsed = tools.parse_args(raw)
            label = tools.summary(name, parsed)
        except tools.ToolError:
            parsed, label = None, name
        tc = dict(id=cid, name=name, arguments=raw)
        settings = c.svc.settings_of(c.conversation_id)
        allowed = {t.name: t for t in self._available(settings) if t.name in self.advertised}
        turn = _TurnContext(epoch=c.epoch, commit_id=None, model=c.model, tts_model=c.tts_model,
                            voice=c.voice, tts_available=True, thinking=c.thinking,
                            tools_enabled=c.tools_enabled, text="", pcm=b"", frames=[], include_video=False)
        turn.cancel_event = cancel
        c._send_json(dict(type="tool.call", epoch=turn.epoch, call_id=cid, name=name,
                          arguments=raw, label=label))
        result, = c._execute_tool_calls(conv=c.svc.conv(c.conversation_id), turn=turn, step=1,
                                        parsed_calls=[(tc, parsed, label)], tools_by_name=allowed,
                                        settings=settings)
        if not cancel.is_set() and self._active():
            c._send_json(dict(type="tool.result", epoch=turn.epoch, call_id=cid, name=name,
                              status=result["status"], summary=result["summary"]))
            self._send(1, _json(dict(type="duplex.tool_result", call_id=cid, name=name,
                                     content=_text(result["model_content"]))))
