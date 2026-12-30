"""Bounded, ephemeral ASR input and extractive, source-linked spoken memory."""

from __future__ import annotations

import base64
import collections
import json
import re
import threading
import time
from dataclasses import dataclass

from chatd import engine
from chatd.call_speech import analyze_pcm16, is_silent_pcm16, normalize_quiet_pcm16, pcm16_to_wav
from chatd.ids import now_ms, ulid
from chatd.store import dumps


MAX_PENDING_TURNS = 24
MAX_PENDING_PCM_BYTES = 8 * 1024 * 1024


def _words(text):
    return re.findall(r"[^\W_]+", text.casefold())


def _text(parts):
    return " ".join(" ".join(p["text"] for p in json.loads(parts)
                             if p.get("type") == "text").split())


@dataclass(eq=False)
class _Transcription:
    call: object
    turn_id: str
    model: str
    pcm: bytes
    end_ms: int


class CallMemory:
    def __init__(self, svc, idle_delay_s=4.0):
        self.svc = svc
        self.idle_delay_s = idle_delay_s
        self._wake = threading.Condition()
        self._busy = set()
        self._idle_since = time.monotonic()
        self._sock = None
        self._preempted = False
        self.pending = collections.deque()
        self.thread = None
        # Additive index of existing messages. Safe for databases already on call schema v9.
        svc.store.run("""CREATE TABLE IF NOT EXISTS call_memory_events (
            id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, call_id TEXT NOT NULL
            REFERENCES call_sessions(id) ON DELETE CASCADE, summary TEXT NOT NULL,
            keywords TEXT NOT NULL, speech_start_ms INTEGER NOT NULL, speech_end_ms INTEGER NOT NULL,
            source_message_ids_json TEXT NOT NULL, created_ms INTEGER NOT NULL)""")
        svc.store.run("CREATE INDEX IF NOT EXISTS memory_by_chat ON call_memory_events "
                      "(conversation_id, speech_end_ms DESC)")

    def enqueue(self, call, turn):
        # Never retain an entire turn (frames, streams, etc.) in the ASR queue.
        if not 160 * 32 <= len(turn.pcm) <= MAX_PENDING_PCM_BYTES:
            return
        with self._wake:
            if self.svc.stopping.is_set():
                return
            total = sum(len(job.pcm) for job in self.pending) + len(turn.pcm)
            while len(self.pending) >= MAX_PENDING_TURNS or total > MAX_PENDING_PCM_BYTES:
                total -= len(self.pending.popleft().pcm)
            end_ms = turn.started_ms - int((turn.started_mono - turn.commit_received) * 1000)
            self.pending.append(_Transcription(call, turn.id, turn.model, turn.pcm, end_ms))
            if not call.ended:
                self._idle_since = time.monotonic()
            self._wake.notify()
            if not self.thread:
                self.thread = threading.Thread(target=self._drain, daemon=True, name="call-asr")
                self.thread.start()

    def _interrupt(self):
        self._preempted = True
        if self._sock is not None:
            engine.shut(None, self._sock)
            self._sock = None

    def notify_activity(self, call, *, committing=False):
        # Called with the session lock. Never take that lock from the worker.
        # All calls share the engine, including a new call after a hangup.
        with self._wake:
            if not call.ended and (committing or call._active_turn or call._mic_buf or call.duplex):
                self._busy.add(call.id)
                self._interrupt()
            else:
                self._busy.discard(call.id)
                self._idle_since = time.monotonic()
            self._wake.notify()

    def shutdown(self):
        with self._wake:
            self._interrupt()
            self._wake.notify()

    def _on_connect(self, sock):
        with self._wake:
            if self._preempted or self.svc.stopping.is_set():
                return False
            self._sock = sock
            return True

    def _drain(self):
        while True:
            with self._wake:
                if not self.pending or self.svc.stopping.is_set():
                    self.pending.clear()
                    self.thread = None
                    return
                # Leave the job in the bounded queue until the HTTP attempt
                # finishes. A preempted job retains its place and audio.
                job = next((item for item in self.pending if item.call.ended), self.pending[0])
                if self._busy or (not job.call.ended and (job.call._active_turn or job.call._mic_buf)):
                    self._wake.wait()
                    continue
                delay = self._idle_since + self.idle_delay_s - time.monotonic()
                if not job.call.ended and delay > 0:
                    self._wake.wait(delay)
                    continue
                self._preempted = False
            try:
                response = self._transcribe(job.call, job.model, job.pcm)
            except Exception as exc:
                response = None
                self.svc.log(f"[call-asr] unavailable ({type(exc).__name__})")
            with self._wake:
                self._sock = None
                if self._preempted:
                    continue
                # Enqueue may have evicted this job during the HTTP request.
                if job in self.pending:
                    self.pending.remove(job)
            if response and not self.svc.stopping.is_set():
                try:
                    self._save(job, response)
                except Exception as exc:
                    self.svc.log(f"[call-asr] unavailable ({type(exc).__name__})")
            del job, response

    def _transcribe(self, call, model, pcm):
        stats = analyze_pcm16(pcm)
        if is_silent_pcm16(stats):
            return None
        pcm = normalize_quiet_pcm16(pcm, stats=stats)
        audio = base64.b64encode(pcm16_to_wav(pcm, sample_rate=16000, channels=1)).decode("ascii")
        content = [{"type": "text", "text": "Transcribe only clear human speech verbatim in the exact "
                    "language spoken. Do not answer, translate, or guess. If the audio is only silence, "
                    "room noise, breathing, or unintelligible, return an empty string."},
                   {"type": "input_audio", "input_audio": {"format": "wav", "data": audio}}]
        status, response = self.svc.engine.post_json("/v1/chat/completions", {
            "model": model, "messages": [{"role": "user", "content": content}],
            "stream": False, "temperature": 0, "max_tokens": 512,
            "chat_template_kwargs": {"enable_thinking": False}},
            headers={"X-QSE-Client": "chat-app", "X-Tandem": "raw", "X-Tandem-Memory": "off",
                     "x-session-id": f"call-asr-{call.id}"}, timeout=8, on_connect=self._on_connect)
        if status != 200 or not isinstance(response, dict):
            return None
        if stats["rms"] < 0.012 and stats["voiced_ms"] < 600:
            choice = (response.get("choices") or [{}])[0]
            text = (choice.get("message") or {}).get("content")
            if isinstance(text, str):
                phrase = " ".join(_words(text))
                if (len(phrase) <= 1 or phrase in {"thank you", "thanks for watching", "de la travail", "mbc"}
                        or phrase.startswith("sous titres") or "amara org" in phrase):
                    return None
        return response

    def _save(self, job, response):
        call, end_ms = job.call, job.end_ms
        choice = (response.get("choices") or [{}])[0]
        text = (choice.get("message") or {}).get("content")
        if choice.get("finish_reason") == "length" or not isinstance(text, str) or not text.strip():
            return
        text = text.strip()
        start = end_ms - len(job.pcm) // 32
        cid = call.conversation_id
        with self.svc.store.tx() as db:
            row = db.execute("""SELECT t.user_message_id, t.assistant_message_id, u.parts
                FROM call_turns t JOIN messages u ON u.id=t.user_message_id
                JOIN conversations c ON c.id=t.conversation_id
                WHERE t.id=? AND t.call_id=? AND c.id=? AND c.deleted IS NULL
                AND t.status='completed'""", (job.turn_id, call.id, cid)).fetchone()
            if not row or _text(row["parts"]) not in ("[Voice turn]", "[Video + Voice turn]"):
                return
            part = {"type": "text", "text": text, "speech_ts": start, "transcribed_at": now_ms()}
            mid = row["user_message_id"]
            db.execute("UPDATE messages SET parts=? WHERE id=?", (dumps([part]), mid))
            self._compress(db, cid, call.id, start, end_ms, [mid, row["assistant_message_id"]])
        call._send_json({"type": "turn.transcript", "user_message_id": mid, "text": text,
                         "speech_ts": start, "transcribed_at": part["transcribed_at"]})
        conv = self.svc.conv(cid)
        with conv.lock:
            messages = self.svc._messages(cid)
            if mid in messages:
                self.svc.emit(conv, {"type": "message.updated", "message":
                              self.svc._wire_message(messages[mid], self.svc._children(messages))})

    @staticmethod
    def _compress(db, cid, call_id, start, end, ids):
        # Incremental three-turn windows. Each finalized pair is searchable immediately,
        # including a short last window if the call closes while ASR is in flight.
        last = db.execute("SELECT * FROM call_memory_events WHERE conversation_id=? AND call_id=? "
                          "ORDER BY speech_end_ms DESC LIMIT 1", (cid, call_id)).fetchone()
        event_id = ulid()
        if last:
            previous = json.loads(last["source_message_ids_json"])
            if len(previous) < 6 and last["speech_end_ms"] <= end:
                event_id, start, ids = last["id"], last["speech_start_ms"], previous + ids
        snippets, tokens = [], collections.Counter()
        for mid in ids:
            row = db.execute("SELECT role, parts FROM messages WHERE id=? AND conversation_id=?",
                             (mid, cid)).fetchone()
            if row:
                text = _text(row["parts"])
                if text:
                    snippets.append(f"{row['role']}: {text[:120]}")
                    tokens.update(_words(text))
        keywords = " ".join(word for word, _ in tokens.most_common(160))
        db.execute("INSERT OR REPLACE INTO call_memory_events VALUES (?,?,?,?,?,?,?,?,?)",
                   (event_id, cid, call_id, " · ".join(snippets), keywords, start, end, dumps(ids),
                    now_ms()))

    def retrieve(self, cid, query, limit=3):
        terms = set(_words(query))
        if not terms:
            return []
        rows = self.svc.store.all("SELECT * FROM call_memory_events WHERE conversation_id=? "
                                  "ORDER BY speech_end_ms DESC", (cid,))
        ranked = []
        for i, row in enumerate(rows):
            hits = terms.intersection(row["keywords"].split() + _words(row["summary"]))
            if hits:
                ranked.append((len(hits) + 1 / (2 + i), row))
        results = []
        for _, row in sorted(ranked, key=lambda x: -x[0])[:max(1, min(8, limit))]:
            sources = []
            for mid in json.loads(row["source_message_ids_json"]):
                source = self.svc.store.one("SELECT role, parts FROM messages WHERE id=? "
                                            "AND conversation_id=?", (mid, cid))
                if source:
                    sources.append(dict(message_id=mid, role=source["role"],
                                        excerpt=_text(source["parts"])[:240]))
            if sources:
                results.append({**{k: row[k] for k in ("id", "call_id", "summary",
                                "speech_start_ms", "speech_end_ms")}, "sources": sources})
        return results
