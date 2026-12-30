"""One-shot device context. Only coarse place names enter the bounded shared cache."""
from __future__ import annotations

import json
import math
import re
import threading
import time
from urllib.parse import urlencode

from chatd import egress

DISABLED = {"available": False, "reason": "Location sharing is disabled. Enable it in Omni & Voice settings or the call menu."}
REDACTED = "[Location shared: city-level]"
PRIVATE = {"X-Tandem-Memory": "read", "X-Tandem-Private-Location": "1"}
_cache = {}
_lock = threading.Lock()
_last = -10.0
_busy = threading.Lock()


def fix(value, approximate=False):
    """Validate untrusted fixes and discard precision before holding them in memory."""
    if not isinstance(value, dict):
        return None
    approximate = approximate or value.get("approximate") is True
    result = {"approximate": approximate}
    for key, limit in (("lat", 90), ("lon", 180)):
        n = value.get(key)
        if type(n) not in (int, float) or not -limit <= n <= limit:
            return None
        result[key] = round(float(n), 2 if approximate else 3)
    accuracy = value.get("accuracy_m")
    if type(accuracy) in (float, int) and 0 <= accuracy < 1e7:
        result["accuracy_m"] = max(1000 if approximate else 0, round(accuracy))
    zone = value.get("timezone")
    if isinstance(zone, str) and re.fullmatch(r"[a-zA-Z0-9_+/-]{1,60}", zone):
        result["timezone"] = zone
    return result


def _lookup(lat, lon):
    query = urlencode(dict(format="jsonv2", zoom=14, lat=lat, lon=lon))
    status, _, data = egress.request(
        "https://nominatim.openstreetmap.org/reverse?" + query,
        hosts={"nominatim.openstreetmap.org"}, timeout=2.5, max_bytes=65536, redirects=0,
        headers={"User-Agent": "TandemApp/1.0 (opt-in device location)"})
    if status != 200:
        return {}
    a = json.loads(data)["address"]
    fields = {"city": ("city", "town", "village", "municipality"),
              "district": ("city_district", "borough", "county"),
              "neighbourhood": ("neighbourhood", "suburb", "quarter"), "country": ("country",)}
    result = {}
    for key, choices in fields.items():
        name = next((a[k] for k in choices if isinstance(a.get(k), str)), "")
        result[key] = " ".join(name.split())[:64].replace("[", "").replace("]", "")
    result["label"] = ", ".join(dict.fromkeys(result[k] for k in (
        "neighbourhood", "district", "city", "country") if result[k]))
    return result


def reverse(point):
    """One outstanding request at most, with a wall-clock guard covering DNS too."""
    global _last
    lat = round(point["lat"] * 200) / 200
    step = .005 / max(.1, math.cos(math.radians(lat)))
    cell = (lat, round(round(point["lon"] / step) * step, 3))
    now = time.monotonic()
    with _lock:
        expiry, hit = _cache.get(cell, (0, None))
        if expiry > now:
            return hit
        if now - _last < 1 or not _busy.acquire(blocking=False):
            return {}
        _last = now
    result = {}

    def fetch():
        try:
            place = _lookup(*cell)
        except Exception:  # Offline, malformed or denied. Never log the request URL.
            return
        finally:
            _busy.release()
        with _lock:
            if len(_cache) >= 256:
                _cache.pop(next(iter(_cache)))
            _cache[cell] = (time.monotonic() + 900, place)
            result.update(place)

    worker = threading.Thread(target=fetch, daemon=True)
    worker.start()
    worker.join(2.5)
    return dict(result)


def describe(point):
    return {"available": True, "timezone": time.tzname[0], **point, **reverse(point)}


def attach(body, point):
    """Copy only the current user message. Never edit stored history or the system prefix."""
    messages = list(body["messages"])
    for i in reversed(range(len(messages))):
        msg = messages[i]
        if msg["role"] != "user":
            continue
        label = point.get("label") or point["timezone"]
        suffix = f"[Location: {label} (~{point['lat']:.3f}, {point['lon']:.3f})]"
        content = msg["content"]
        content = (content + "\n" + suffix if isinstance(content, str)
                   else [*content, {"type": "text", "text": suffix}])
        messages[i] = dict(msg, content=content)
        break
    return dict(body, messages=messages)


def coordinates(point):
    """Match the precision shown to the model, including omitted trailing zeros."""
    return {str(abs(point[k])) for k in ("lat", "lon")}


def redact(value, numbers):
    """Remove echoed coordinates without destroying unrelated decimals in answers."""
    if not numbers:
        return value
    if isinstance(value, str):
        pattern = "|".join(re.escape(n) for n in numbers)
        return re.sub(r"(?<![\d.])-?(?:" + pattern + r")0*(?!\d)", "[redacted]", value)
    if isinstance(value, list):
        return [redact(x, numbers) for x in value]
    if isinstance(value, dict):
        return {k: redact(v, numbers) for k, v in value.items()}
    if type(value) is float and str(abs(value)) in numbers:
        return "[redacted]"
    return value
