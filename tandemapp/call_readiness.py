"""Small shared contract for call admission. Discovery alone cannot grant readiness."""

import time


def availability(state, reason, node_id=None, *, can_wake=False):
    return {"state": state, "ready": state == "ready", "reason": reason,
            "retry_after_s": {"waking": 5, "loading": 5, "busy": 2}.get(state),
            "node_id": node_id, "can_wake": state == "standby" and can_wake}


def runtime(status, doc, node_id=None):
    """Classify a fresh capabilities result. Only explicit startup evidence means loading."""
    doc = doc if isinstance(doc, dict) else {}
    reasons = doc.get("reasons") or []
    if not isinstance(reasons, list):
        reasons = []
    error = doc.get("error")
    reasons = [*reasons, doc.get("reason"), doc.get("status"), doc.get("code")]
    if isinstance(error, dict):
        reasons.append(error.get("code"))
    if status == 429 or doc.get("busy") is True or "busy" in reasons or "model_busy" in reasons:
        return availability("busy", "model_busy", node_id)
    if status in (200, 503) and doc.get("ready") is not True:
        if any(r in ("loading", "starting", "weights_loading", "model_loading") for r in reasons):
            return availability("loading", "weights_loading", node_id)
        if "failed" in reasons or "startup_failed" in reasons:
            return availability("failed", "startup_failed", node_id)
    if status != 200 or doc.get("ready") is not True or doc.get("loaded") is False:
        return availability("unavailable", "engine_unavailable", node_id)
    if doc.get("version", "1.0") != "1.0":
        return availability("unavailable", "unsupported_capabilities", node_id)
    stamp = doc.get("sampled_at")
    if stamp is not None and (type(stamp) not in (int, float) or not abs(time.time() - stamp) <= 30):
        return availability("unavailable", "stale_capabilities", node_id)
    capacity = doc.get("capacity")
    if isinstance(capacity, dict) and capacity.get("idle_slots") == 0:
        return availability("busy", "model_busy", node_id)
    return availability("ready", "model_ready", node_id)
