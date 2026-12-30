"""Speech utilities for live voice/video calls: incremental clause chunking for streaming TTS,
RIFF/WAVE encoding for `input_audio`, streaming WAV-to-PCM16 stripping, and spoken tool cues.

Standard library only; no external audio dependencies.
"""

from __future__ import annotations

import math
import re
import struct
import sys
import urllib.parse
from array import array
from typing import Iterable, Iterator

# Skip entire blocks for these tags (case-insensitive)
_SKIP_BLOCK_TAGS = ("think", "tool_call", "tandem_memory", "function")
_TAG_START_RE = re.compile(r"<(/?)([A-Za-z][A-Za-z0-9_:-]*)(?:\s[^>]*)?>")
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\(([^)\s]+)\)")
_URL_RE = re.compile(r"\b(?:https?://|www\.)[^\s<>()\"']+", re.I)
_DATA_URI_RE = re.compile(r"\bdata:[A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=]+", re.I)
_HEADING_RE = re.compile(r"(?m)^\s{0,3}#{1,6}\s+")
_LIST_MARKER_RE = re.compile(r"(?m)^\s*(?:[-*+]\s+|\d+[.)]\s+)")
_BLOCKQUOTE_RE = re.compile(r"(?m)^\s*>\s?")
_MD_EMPH_RE = re.compile(r"(\*\*|__|~~|`+)")
_ITALIC_STAR_RE = re.compile(r"(?<!\w)\*([^*\n]+)\*(?!\w)")
_ITALIC_UNDER_RE = re.compile(r"(?<!\w)_([^_\n]+)_(?!\w)")
_WS_RE = re.compile(r"[ \t\r\f\v]+")
_HAS_WORD_RE = re.compile(r"\w", re.UNICODE)

# Common abbreviations that should not trigger an early sentence split on `.`
_ABBREV = frozenset({
    "mr.", "mrs.", "ms.", "dr.", "prof.", "sr.", "jr.", "st.", "vs.", "etc.",
    "e.g.", "i.e.", "u.s.", "u.k.", "no.", "fig.", "vol.", "approx.",
})

MAX_WAV_HEADER_BYTES = 64 * 1024


def _url_to_spoken(match: re.Match) -> str:
    raw = match.group(0)
    # Preserve sentence-ending punctuation attached to the URL
    trail = ""
    while raw and raw[-1] in ".,;:!?)":
        trail = raw[-1] + trail
        raw = raw[:-1]
    if not raw:
        return trail
    url = raw if "://" in raw else "https://" + raw
    try:
        host = (urllib.parse.urlsplit(url).hostname or "").lower()
    except ValueError:
        return trail
    if not host:
        return trail
    if host.startswith("www."):
        host = host[4:]
    # Omit bare IP addresses so TTS does not read raw dotted quads
    if all(part.isdigit() for part in host.split(".")):
        return trail
    return host + trail


def clean_speakable_text(text: str) -> str:
    """Strip markdown formatting, raw URLs, and extra whitespace for natural TTS synthesis."""
    if not text:
        return ""
    s = _DATA_URI_RE.sub("", text)
    s = _MD_LINK_RE.sub(lambda m: m.group(1), s)
    s = _URL_RE.sub(_url_to_spoken, s)
    s = _HEADING_RE.sub("", s)
    s = _BLOCKQUOTE_RE.sub("", s)
    s = _LIST_MARKER_RE.sub("", s)
    s = _MD_EMPH_RE.sub("", s)
    s = _ITALIC_STAR_RE.sub(r"\1", s)
    s = _ITALIC_UNDER_RE.sub(r"\1", s)
    # Strip leftover stray markdown symbols like isolated asterisks or horizontal rules
    s = re.sub(r"(?m)^\s*[-*_]{3,}\s*$", " ", s)
    s = s.replace("\r\n", "\n").replace("\r", "\n")
    s = _WS_RE.sub(" ", s)
    s = re.sub(r"\n+", " ", s)
    s = re.sub(r"\s+([.,!?;:])", r"\1", s)
    return s.strip()


# Count a Han, Kana or Hangul character as half a spoken word. Keep runs
# such as "USB-C" and "3.14" intact even when they touch a CJK character.
_CJK = (r"\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U000323af"
        r"\u3041-\u3096\u30a1-\u30fa\u30fc\uff66-\uff9d\u31f0-\u31ff"
        r"\u1100-\u11ff\u3131-\u318e\uac00-\ud7a3")
_CJK_STRONG = "。！？"
_CJK_SOFT = "；：，、"
_CJK_PUNCT = _CJK_STRONG + _CJK_SOFT
_SPOKEN_RE = re.compile(rf"([{_CJK}])|[^\s{_CJK}{_CJK_PUNCT}]+")
_QUOTE_PAIRS = {"„": "“", "“": "”", "«": "»", '"': '"'}
_DANGLING_WORDS = frozenset("""
    a an the and or but of to in on at for with from by is are was were
    der die das den dem des ein eine einem einen einer eines und oder aber mit im am
    auf aus bei für von vom zu zum zur ist sind war wird dass als wie nicht sehr
    weißen weißem weißer schwarzen roten blauen grünen gelben
""".casefold().split())


def _spoken_parts(text: str) -> Iterator[tuple[int, int]]:
    """Yield raw end offsets and half-word counts, skipping standalone punctuation."""
    for match in _SPOKEN_RE.finditer(text):
        if match[1]:
            yield match.end(), 1
        elif _HAS_WORD_RE.search(match[0]):
            yield match.end(), 2


def _spoken_units(text: str) -> int:
    return (sum(weight for _, weight in _spoken_parts(text)) + 1) // 2


def _is_abbreviation_dot(text: str, dot_pos: int) -> bool:
    start = dot_pos - 1
    while start >= 0 and not text[start].isspace():
        start -= 1
    token = text[start + 1:dot_pos + 1].lower().lstrip("\"'([")
    if token in _ABBREV:
        return True
    # Single-letter initials like "A." or version/number prefixes like "v1."
    if len(token) == 2 and token[0].isalpha():
        return True
    return False


def _has_incomplete_tail(text: str) -> int:
    """Return index where an incomplete markdown link or URL begins at the tail of `text`,
    or len(text) when the entire buffer is stable enough to inspect."""
    n = len(text)
    # Trailing unfinished URL (no whitespace after http(s):// or www.)
    m = re.search(r"(?:https?://|www\.)\S*$", text, re.I)
    if m and (n - m.start()) < 256:
        return m.start()
    # Trailing unfinished markdown link `[label](url`
    lb = text.rfind("[")
    if lb >= 0 and (n - lb) < 256:
        tail = text[lb:]
        if "](" in tail and ")" not in tail.split("](", 1)[1]:
            return lb
        if "]" not in tail:
            return lb
    return n


class ClauseChunker:
    """Incrementally consumes streamed assistant `content` deltas and emits clean spoken clauses.

    - Prefer natural breaks from 3 words initially, then from 10 words.
    - At 10/22 words, allow extra room for a dangling word or an open quotation.
    - Suppresses fenced code blocks (```...``` / ~~~...~~~), XML/tool/thinking blocks
      (`<think>...</think>`, `<tool_call>...</tool_call>`, etc.), raw HTML/XML tags, markdown
      formatting markers, and raw URLs (replaced with clean hostnames).
    """

    FIRST_MIN_WORDS = 3
    FIRST_HARD_WORDS = 10
    NEXT_MIN_WORDS = 10
    NEXT_COMMA_WORDS = 16
    NEXT_HARD_WORDS = 22
    COLON_MIN_WORDS = 8
    LOOKAHEAD_WORDS = 4
    MAX_QUOTE_WORDS = 24

    def __init__(self) -> None:
        self.reset()

    def reset(self) -> None:
        self.first_emitted = False
        self._in_fence: str | None = None      # "```" or "~~~" when inside a code fence
        self._fence_lang_skip = False
        self._skip_tag: str | None = None      # tag name when inside <think>/<tool_call>/...
        self._filter_carry = ""                # trailing partial fence/tag across deltas
        self._buf = ""                         # filtered text awaiting clause splitting
        self._continued_quote: str | None = None  # only after splitting an overlong quote

    def feed(self, delta: str) -> list[str]:
        if not delta:
            return []
        filtered = self._filter_stream(delta, final=False)
        if filtered:
            self._buf += filtered
        return self._drain(final=False)

    def flush(self) -> list[str]:
        filtered = self._filter_stream("", final=True)
        if filtered:
            self._buf += filtered
        out = self._drain(final=True)
        self._buf = ""
        return out

    # ------------------------------------------------------------------ structural filter
    def _filter_stream(self, delta: str, *, final: bool) -> str:
        s = self._filter_carry + delta
        self._filter_carry = ""
        out: list[str] = []
        i = 0
        n = len(s)
        while i < n:
            if self._in_fence is not None:
                marker = self._in_fence
                if self._fence_lang_skip:
                    nl = s.find("\n", i)
                    if nl < 0:
                        return "".join(out)
                    self._fence_lang_skip = False
                    i = nl + 1
                    continue
                pos = s.find(marker, i)
                if pos >= 0:
                    self._in_fence = None
                    i = pos + len(marker)
                    # Consume trailing fence characters on the closing line (e.g. ````)
                    while i < n and s[i] == marker[0]:
                        i += 1
                    out.append("\n")
                    continue
                # Keep up to 2 trailing marker chars in case closing fence splits across chunks
                if not final:
                    keep = 0
                    for k in (2, 1):
                        if n - i >= k and s[n - k:] == marker[:k]:
                            keep = k
                            break
                    if keep:
                        self._filter_carry = s[n - keep:]
                return "".join(out)

            if self._skip_tag is not None:
                close_pat = f"</{self._skip_tag}>"
                low = s[i:].lower()
                pos = low.find(close_pat)
                if pos >= 0:
                    self._skip_tag = None
                    i += pos + len(close_pat)
                    out.append(" ")
                    continue
                if not final:
                    # Keep enough tail to catch a split closing tag
                    tail_len = min(len(close_pat) - 1, n - i)
                    if tail_len > 0:
                        self._filter_carry = s[n - tail_len:]
                return "".join(out)

            ch = s[i]
            # Check for code fence start: ``` or ~~~
            if ch in ("`", "~"):
                if s[i:i + 3] in ("```", "~~~"):
                    self._in_fence = s[i:i + 3]
                    self._fence_lang_skip = True
                    i += 3
                    while i < n and s[i] == ch:
                        i += 1
                    out.append("\n")
                    continue
                if not final and i >= n - 2 and s[i:] in ("`", "``", "~", "~~"):
                    self._filter_carry = s[i:]
                    break

            # Check for XML / HTML / tool tags
            if ch == "<":
                gt = s.find(">", i + 1)
                if gt < 0:
                    rem = s[i:]
                    # Hold incomplete tag if it looks like `<tag...` and is short
                    if not final and len(rem) < 128 and (
                        len(rem) == 1 or rem[1] == "/" or rem[1].isalpha()
                    ):
                        self._filter_carry = rem
                        break
                    out.append(ch)
                    i += 1
                    continue
                candidate = s[i:gt + 1]
                m = _TAG_START_RE.fullmatch(candidate)
                if m:
                    is_close = bool(m.group(1))
                    tag_name = m.group(2).lower()
                    if not is_close and tag_name in _SKIP_BLOCK_TAGS:
                        self._skip_tag = tag_name
                    else:
                        out.append(" ")
                    i = gt + 1
                    continue
                out.append(ch)
                i += 1
                continue

            out.append(ch)
            i += 1

        return "".join(out)

    # ------------------------------------------------------------------ clause boundary logic
    def _drain(self, *, final: bool) -> list[str]:
        clauses: list[str] = []
        while self._buf:
            if final:
                chunk = self._split_next(len(self._buf), final=True)
                if chunk is None:
                    break
                clauses.append(chunk)
                continue

            stable_end = _has_incomplete_tail(self._buf)
            if stable_end == 0:
                break
            chunk = self._split_next(stable_end, final=False)
            if chunk is None:
                break
            clauses.append(chunk)
        return clauses

    def _quote_spans(self, view: str) -> dict[int, int]:
        """Map opening offsets to closing offsets (len(view) if still open)."""
        spans = {}
        start, closer = -1, self._continued_quote
        for i, ch in enumerate(view):
            if closer is not None:
                if ch == closer:
                    spans[start] = i
                    closer = None
            elif ch in _QUOTE_PAIRS:
                start, closer = i, _QUOTE_PAIRS[ch]
        if closer is not None:
            spans[start] = len(view)
        return spans

    def _split_next(self, limit: int, *, final: bool) -> str | None:
        view = self._buf[:limit]
        min_w = self.FIRST_MIN_WORDS if not self.first_emitted else self.NEXT_MIN_WORDS
        hard_w = self.FIRST_HARD_WORDS if not self.first_emitted else self.NEXT_HARD_WORDS

        quotes = self._quote_spans(view)
        cut_pos = soft = nearby = None
        soft_units = 0
        for end, kind in self._breaks(view, quotes, final=final):
            units = _spoken_units(clean_speakable_text(view[:end]))
            if units < min_w or (kind == ":" and units < self.COLON_MIN_WORDS):
                continue
            if units > hard_w:
                nearby = end
                break
            if kind == "quote":
                continue  # Only break at a bare closing quote under word-limit pressure.
            if self.first_emitted and kind in (",", ":"):
                if soft_units < self.NEXT_COMMA_WORDS:
                    soft, soft_units = end, units
                continue
            cut_pos = end
            break
        if cut_pos is None:
            if soft is not None and _spoken_units(clean_speakable_text(view)) >= self.NEXT_COMMA_WORDS:
                cut_pos = soft
            else:
                cut_pos = self._hard_boundary(view, hard_w, quotes, nearby, final=final)
            if cut_pos is None:
                if not final:
                    return None
                cut_pos = limit

        for start, close in quotes.items():
            if start < cut_pos <= close and cut_pos < len(view):
                if start >= 0:
                    self._continued_quote = _QUOTE_PAIRS[view[start]]
                break
        else:
            self._continued_quote = None
        cleaned = clean_speakable_text(view[:cut_pos])
        self._buf = self._buf[cut_pos:].lstrip()
        if cleaned and _HAS_WORD_RE.search(cleaned):
            self.first_emitted = True
            return cleaned
        return None

    def _hard_boundary(self, view: str, words: int, quotes: dict[int, int],
                       nearby: int | None, *, final: bool) -> int | None:
        # Track raw offsets in half-word units so mixed CJK/Latin runs stay intact.
        limit = 2 * words
        lookahead = limit + 2 * self.LOOKAHEAD_WORDS
        total = 0
        ends, extra = [], []
        for end, weight in _spoken_parts(view):
            total += weight
            if total <= limit:
                ends.append(end)
            elif total <= lookahead:
                extra.append(end)
            if total >= lookahead:
                break
        if total < limit:
            return None

        cut = ends[-1]
        for start, close in quotes.items():
            if start < cut <= close and _spoken_units(view[start + 1:close]) <= self.MAX_QUOTE_WORDS:
                if close == len(view):
                    return None
                cut = close + 1
                break
        while cut < len(view) and view[cut] in _CJK_PUNCT + ".!?;:,」』”’":
            cut += 1
        # Leave room for a partial word or punctuation arriving in the next delta.
        if cut == len(view) and cut != nearby and not final:
            return None

        def dangling(pos: int) -> bool:
            return view[:pos].rsplit(None, 1)[-1].casefold() in _DANGLING_WORDS

        if not dangling(cut):
            return cut
        if nearby is not None and _spoken_units(view[:nearby]) <= words + self.LOOKAHEAD_WORDS:
            return nearby
        if not final and (total < lookahead or end == len(view)):
            return None
        if not extra:
            return cut
        # Back up at most three words. If all three also dangle, use the first
        # safe word already buffered in the lookahead.
        for pos in [*reversed(ends[-4:-1]), *extra]:
            if dangling(pos) or any(start < pos <= close for start, close in quotes.items()):
                continue
            if _spoken_units(view[:pos]) >= 5:
                return pos
        return cut

    def _breaks(self, view: str, quotes: dict[int, int], *, final: bool) -> Iterator[tuple[int, str]]:
        """Yield sentence, soft and closing-quote boundaries in reading order."""
        n = len(view)
        first = not self.first_emitted
        close = quotes.get(-1, -1)
        for idx, ch in enumerate(view):
            if idx < close:
                continue
            if idx == close:
                # The next delta can still attach punctuation outside the quote.
                if idx + 1 == n and not final:
                    continue
                if idx + 1 < n and not view[idx + 1].isspace():
                    continue
                if idx and view[idx - 1] in ".!?;" + _CJK_STRONG:
                    yield idx + 1, "sentence"
                else:
                    yield idx + 1, "quote"
                continue
            if idx in quotes:
                close = quotes[idx]
                continue
            if ch in _CJK_PUNCT:
                end = idx + 1
                while end < n and view[end] in _CJK_PUNCT + "」』”’":
                    end += 1
                yield end, "sentence" if ch in _CJK_STRONG else ","
                continue
            if ch == "\n":
                yield idx + 1, "sentence"
                continue
            if ch in ",:":
                if idx + 1 < n and view[idx + 1].isspace():
                    yield idx + 1, ch
                continue
            if ch not in ".!?;":
                continue
            end = idx + 1
            if end < n and view[end] in "'])}":
                end += 1
            if end < n and not view[end].isspace():
                continue
            if ch == "." and _is_abbreviation_dot(view, idx):
                continue
            if end == n and not final:
                # Speak the first sentence immediately, except for a possible decimal.
                if not first or ch == ";" or (ch == "." and idx and view[idx - 1].isdigit()):
                    continue
            yield end, "sentence"


# ---------------------------------------------------------------------- WAV / PCM16 helpers
def _pcm_samples(pcm: bytes) -> array:
    samples = array("h", pcm[:len(pcm) // 2 * 2])
    if sys.byteorder != "little":
        samples.byteswap()
    return samples


def analyze_pcm16(pcm: bytes, sample_rate: int = 16000) -> dict:
    """Measure mono little-endian PCM, counting only the actual length of a tail frame."""
    if sample_rate <= 0:
        raise ValueError("sample_rate must be positive")
    samples = _pcm_samples(pcm)
    frame_size = max(1, sample_rate // 50)
    energy = peak = voiced = 0
    for offset in range(0, len(samples), frame_size):
        frame = samples[offset:offset + frame_size]
        peak = max(peak, max(frame), -min(frame))
        power = sum(s * s for s in frame)
        energy += power
        if power >= len(frame) * (0.0045 * 32768) ** 2:
            voiced += len(frame)
    return {"rms": math.sqrt(energy / max(1, len(samples))) / 32768,
            "peak": peak / 32768, "duration_ms": len(samples) * 1000 // sample_rate,
            "voiced_ms": voiced * 1000 // sample_rate}


def is_silent_pcm16(stats: dict) -> bool:
    return ((stats["voiced_ms"] < 200 and stats["peak"] < 0.025)
            or (stats["rms"] < 0.0025 and stats["peak"] < 0.02))


def normalize_quiet_pcm16(pcm: bytes, *, target_peak: float = 0.45, max_gain: float = 10.0,
                          stats: dict | None = None) -> bytes:
    """Use one gain for the whole clip to preserve dynamics. Reuse pre-gate levels if supplied."""
    if stats is None:
        stats = analyze_pcm16(pcm)
    peak = stats["peak"]
    if stats["voiced_ms"] < 160 or stats["rms"] < 0.0025 or not 0.012 <= peak < 0.25:
        return pcm
    gain = min(max_gain, target_peak / peak)
    if gain <= 1:
        return pcm
    samples = _pcm_samples(pcm)
    boosted = array("h", (max(-32768, min(32767, round(s * gain))) for s in samples))
    if sys.byteorder != "little":
        boosted.byteswap()
    return boosted.tobytes()


def pcm16_to_wav(pcm_bytes: bytes, sample_rate: int = 16000, channels: int = 1) -> bytes:
    """Wrap raw 16-bit signed little-endian PCM bytes in a standard 44-byte RIFF/WAVE header."""
    if sample_rate <= 0:
        raise ValueError("sample_rate must be positive")
    if channels not in (1, 2):
        raise ValueError("channels must be 1 or 2")
    frame_bytes = channels * 2
    usable = len(pcm_bytes) - (len(pcm_bytes) % frame_bytes)
    pcm = pcm_bytes[:usable]
    byte_rate = sample_rate * frame_bytes
    data_size = len(pcm)
    riff_size = 36 + data_size
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        riff_size,
        b"WAVE",
        b"fmt ",
        16,
        1,  # PCM
        channels,
        sample_rate,
        byte_rate,
        frame_bytes,
        16,
        b"data",
        data_size,
    )
    return header + pcm


def _parse_wav_header_ext(buf: bytes) -> tuple[int, int, int, int, int] | None:
    """Parse a RIFF/WAVE header and return `(sample_rate, channels, bits_per_sample, data_offset,
    data_size)` once the `data` chunk header is present, or `None` when more bytes are needed.
    Raises `ValueError` if `buf` is not a valid PCM WAV stream."""
    n = len(buf)
    if n < 12:
        if n >= 4 and buf[:4] != b"RIFF":
            raise ValueError("not a RIFF stream")
        return None
    if buf[:4] != b"RIFF" or buf[8:12] != b"WAVE":
        raise ValueError("not a RIFF/WAVE header")

    pos = 12
    sample_rate = 0
    channels = 0
    bits_per_sample = 0
    saw_fmt = False

    while True:
        if pos + 8 > n:
            return None
        chunk_id = buf[pos:pos + 4]
        chunk_size = struct.unpack_from("<I", buf, pos + 4)[0]
        pos += 8

        if chunk_id == b"data":
            if not saw_fmt:
                raise ValueError("WAV data chunk before fmt chunk")
            return sample_rate, channels, bits_per_sample, pos, chunk_size

        if chunk_size > MAX_WAV_HEADER_BYTES:
            raise ValueError(f"WAV metadata chunk {chunk_id!r} exceeds header cap")
        padded = chunk_size + (chunk_size & 1)
        if pos + padded > n:
            return None

        if chunk_id == b"fmt ":
            if chunk_size < 16:
                raise ValueError("WAV fmt chunk shorter than 16 bytes")
            audio_fmt, ch, sr, _br, _ba, bps = struct.unpack_from("<HHIIHH", buf, pos)
            if audio_fmt not in (1, 0xFFFE):
                raise ValueError(f"unsupported WAV audio format {audio_fmt}")
            if sr <= 0 or ch not in (1, 2) or bps != 16:
                raise ValueError(f"unsupported WAV PCM format sr={sr} ch={ch} bps={bps}")
            sample_rate, channels, bits_per_sample = sr, ch, bps
            saw_fmt = True

        pos += padded


def parse_wav_header(buf: bytes) -> tuple[int, int, int, int] | None:
    """Parse a RIFF/WAVE header of arbitrary chunk layout (standard 44-byte, extended `fmt `,
    `LIST`/`INFO`/`fact`/`JUNK` chunks before `data`, and streaming `0xFFFFFFFF` sizes).

    Returns `(sample_rate, channels, bits_per_sample, data_offset)` once the `data` chunk header
    is present in `buf`, or `None` when more bytes are needed. Raises `ValueError` if `buf` is
    not a valid PCM WAV stream.
    """
    hdr = _parse_wav_header_ext(buf)
    return hdr[:4] if hdr is not None else None


def _downmix_stereo_pcm16(pcm: bytes) -> bytes:
    """Average interleaved 2-channel signed 16-bit PCM down to 1-channel mono."""
    count = len(pcm) // 4
    if count == 0:
        return b""
    samples = struct.unpack_from(f"<{count * 2}h", pcm)
    mono = [(samples[i] + samples[i + 1]) >> 1 for i in range(0, count * 2, 2)]
    return struct.pack(f"<{count}h", *mono)


def raw_pcm16_chunks(chunks: Iterable[bytes], sample_rate: int) -> Iterator[tuple[int, bytes]]:
    """Trust explicit audio/pcm framing, even when the samples spell RIFF."""
    carry = b""
    for chunk in chunks:
        data = carry + chunk
        end = len(data) & ~1
        carry = data[end:]
        if end:
            yield sample_rate, data[:end]
    if carry:
        raise ValueError("truncated PCM16 sample")


def wav_stream_to_pcm16(
    chunks: Iterable[bytes],
    *,
    default_sample_rate: int = 24000,
    allow_raw_pcm: bool = False,
) -> Iterator[tuple[int, bytes]]:
    """Incrementally strip RIFF/WAVE headers from streamed `/v1/audio/speech` responses and yield
    `(sample_rate, pcm16_mono_bytes)` frames strictly aligned to even 2-byte PCM16 boundaries.

    Honors bounded WAV `data` chunk sizes (`data_size != 0xFFFFFFFF`, including 0-byte `data`
    chunks) so trailing metadata chunks (`LIST`/`INFO`/`JUNK`) are never emitted as audio.
    Non-WAV payloads are rejected with `ValueError` unless `allow_raw_pcm=True` (explicit
    `audio/pcm` or `audio/l16`).
    """
    header_buf = bytearray()
    parsed = False
    raw_mode = False
    sample_rate = default_sample_rate
    channels = 1
    remaining_data: int | None = None
    carry = b""

    def _emit_pcm(data: bytes) -> bytes:
        nonlocal carry
        if carry:
            data = carry + data
            carry = b""
        frame_bytes = channels * 2
        rem = len(data) % frame_bytes
        if rem:
            carry = data[-rem:]
            data = data[:-rem]
        if not data:
            return b""
        if channels == 2:
            return _downmix_stereo_pcm16(data)
        return data

    def _slice_data(payload: bytes) -> bytes:
        nonlocal remaining_data
        if remaining_data is None:
            return payload
        if remaining_data <= 0:
            return b""
        if len(payload) > remaining_data:
            payload = payload[:remaining_data]
        remaining_data -= len(payload)
        return payload

    for chunk in chunks:
        if not chunk:
            continue
        if not parsed:
            header_buf += chunk
            if len(header_buf) >= 4 and header_buf[:4] != b"RIFF":
                if not allow_raw_pcm:
                    raise ValueError("TTS response is not a valid RIFF/WAVE audio stream")
                parsed = True
                raw_mode = True
                out = _emit_pcm(bytes(header_buf))
                header_buf.clear()
                if out:
                    yield sample_rate, out
                continue
            try:
                hdr = _parse_wav_header_ext(bytes(header_buf))
            except ValueError:
                if not allow_raw_pcm:
                    raise
                parsed = True
                raw_mode = True
                out = _emit_pcm(bytes(header_buf))
                header_buf.clear()
                if out:
                    yield sample_rate, out
                continue
            if hdr is None:
                if len(header_buf) > MAX_WAV_HEADER_BYTES:
                    raise ValueError("WAV header exceeded 64 KiB without data chunk")
                continue
            sample_rate, channels, _bps, data_offset, data_size = hdr
            remaining_data = data_size if data_size != 0xFFFFFFFF else None
            parsed = True
            pcm_tail = _slice_data(bytes(header_buf[data_offset:]))
            header_buf.clear()
            out = _emit_pcm(pcm_tail)
            if out:
                yield sample_rate, out
            if remaining_data is not None and remaining_data <= 0:
                return
            continue

        if remaining_data is not None and remaining_data <= 0:
            return
        payload = _slice_data(chunk)
        if payload:
            out = _emit_pcm(payload)
            if out:
                yield sample_rate, out
        if remaining_data is not None and remaining_data <= 0:
            return

    if not parsed and not raw_mode and header_buf:
        if allow_raw_pcm and not header_buf.startswith(b"RIFF"):
            out = _emit_pcm(bytes(header_buf))
            if out:
                yield sample_rate, out
        else:
            raise ValueError("incomplete or non-WAV TTS audio stream")


# ---------------------------------------------------------------------- spoken tool cues
def spoken_tool_cue(tool_name: str, args: dict | None = None) -> str:
    """Concise, natural spoken continuity cue played while a tool runs in parallel."""
    name = (tool_name or "").strip().lower()
    if name == "web_search":
        return "Let me look that up."
    if name == "web_fetch":
        return "Let me check that page."
    if name in ("read_file", "grep", "glob"):
        return "Let me check the files."
    if name in ("write_file", "edit_file"):
        return "Let me update that file."
    if name in ("bash", "render_page"):
        return "Let me run a quick check."
    if name in ("library_search", "library_read"):
        return "Let me check my notes."
    if name == "inspect_image":
        return "Let me take a closer look."
    if name == "todo_write":
        return "Let me update the list."
    if name.startswith("mcp__") or name.startswith("owui__"):
        return "Let me check that for you."
    return "One moment while I check that."
