"""Resolve a loaded deployment's optional features without granting placement by default."""

from __future__ import annotations

import math

FEATURES = ("vision", "speculation", "graphs")


def resolve(source, selection, required, now, generation=None):
    """Report one matching profile. A missing or ambiguous observation stays unknown."""
    unknown = dict(features={k: None for k in FEATURES}, generation=None, backend=None, pool=None)
    try:
        probes = source.engines()
        docs = [probe.capabilities() for probe in probes if hasattr(probe, "capabilities")]
    except (AttributeError, OSError, ValueError, RuntimeError):
        docs = []
    matches = [d for d in docs if isinstance(d, dict) and d.get("version") == "1.0"
               and d.get("profile") == selection["profile"]]
    if len(matches) != 1:
        return unknown, "deployment capabilities unknown"
    doc = matches[0]
    stamp, epoch = doc.get("sampled_at"), doc.get("generation")
    if (type(stamp) not in (int, float) or not math.isfinite(stamp) or abs(now - stamp) > 30
            or not isinstance(epoch, str) or not epoch or (generation is not None and epoch != generation)):
        return unknown, "stale deployment capabilities"
    if doc.get("ready") is not True:
        return unknown, "deployment unavailable"
    features = doc.get("features")
    if not isinstance(features, dict):
        return unknown, "deployment features unknown"
    flags = {k: features[k] if type(features.get(k)) is bool else None for k in FEATURES}
    hw = doc.get("hardware")
    hw = hw if isinstance(hw, dict) else {}
    result = dict(features=flags, generation=epoch,
                  backend=hw.get("backend") if isinstance(hw.get("backend"), str) else None,
                  pool=hw.get("pool") if isinstance(hw.get("pool"), str) else None)
    for k in required:
        if flags[k] is not True:
            return result, f"{k} " + ("unavailable" if flags[k] is False else "unknown")
    if required:
        limits = doc.get("limits")
        for field, sel in (("context", "window"), ("slots", "slots")):
            limit = limits.get(field) if isinstance(limits, dict) else None
            if type(limit) is not int or limit < selection[sel]:
                return result, f"insufficient or unknown {field} limit"
    return result, None
