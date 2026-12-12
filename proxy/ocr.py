"""OCR gateway proxy, configuration relay, and per-token / per-document analytics.

Routes handled here:
  * `POST /v1/ocr`             — Mistral-style JSON or `multipart/form-data` PDF/image OCR;
                                 relayed byte-for-byte to the configured OCR backend and
                                 recorded in both `requests` and `ocr_events` + Prometheus.
  * `GET  /v1/ocr/status`      — Live worker pool state (loaded models, ports, idle countdowns,
                                 memory headroom, cumulative per-model counts).
  * `POST /v1/ocr/load`        — On-demand preload of an OCR model.
  * `POST /v1/ocr/unload`      — Unload one or all idle OCR models.
  * `GET  /v1/ocr/metrics`     — Per-token, per-model, per-input-type, timeline, and recent
                                 document analytics queried from `ledger.sqlite3::ocr_events`.
  * `GET  /v1/ocr/config`      — Read live gateway + per-model OCR configuration (`read`).
  * `PUT|PATCH /v1/ocr/config` — Validate, apply, persist, and audit live OCR configuration
                                 changes (`settings:write`), then refresh model discovery.

Client credentials (`Authorization`, `x-api-key`, `Cookie`, `X-Tandem-CSRF`) are never forwarded
upstream; only the backend's own configured API key (if any) is sent. Client disconnects are
polled every 0.25 s via `http1.Conn` so closing the connection cancels in-flight upstream OCR.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
import uuid
from urllib.parse import parse_qs, urlsplit

from proxy import deployments
from proxy import http1
from proxy import passthrough
from proxy import route as route_mod
from proxy.measure import RelayRecord
from tandemapp import ledger as ledger_mod

PREFIX = "/v1/ocr"
DRAIN_RETRY_S = 30
MAX_RESPONSE_BYTES = 128 * 1024 * 1024
PASS_RESP_HEADERS = ("content-type", "retry-after", "cache-control", "x-request-id")

_RECORDED_LOCK = threading.Lock()
_RECORDED_COMPOSE_IDS: list[str] = []
_RECORDED_COMPOSE_SET: set[str] = set()


def _claim_compose_record(job_id: str | None) -> bool:
    """Return True once per compose job id so polling `/result` never double-counts metrics."""
    if not job_id:
        return True
    with _RECORDED_LOCK:
        if job_id in _RECORDED_COMPOSE_SET:
            return False
        _RECORDED_COMPOSE_SET.add(job_id)
        _RECORDED_COMPOSE_IDS.append(job_id)
        if len(_RECORDED_COMPOSE_IDS) > 4096:
            old = _RECORDED_COMPOSE_IDS.pop(0)
            _RECORDED_COMPOSE_SET.discard(old)
        return True

_BOUNDARY_RE = re.compile(r'boundary=(?:"([^"]+)"|([^;\s]+))', re.IGNORECASE)
_NAME_RE = re.compile(r';\s*name=(?:"([^"]+)"|([^;\s]+))', re.IGNORECASE)
_FILENAME_RE = re.compile(r';\s*filename=', re.IGNORECASE)

RANGE_MS = {
    "24h": 24 * 3600 * 1000,
    "7d": 7 * 86400 * 1000,
    "30d": 30 * 86400 * 1000,
    "90d": 90 * 86400 * 1000,
    "all": None,
}
BUCKET_MS = {
    "24h": 3600 * 1000,
    "7d": 6 * 3600 * 1000,
    "30d": 86400 * 1000,
    "90d": 86400 * 1000,
    "all": 86400 * 1000,
}


def is_ocr(path: str) -> bool:
    return path == PREFIX or path.startswith(PREFIX + "/")


def _has_dotdot(path: str) -> bool:
    return ".." in path.split("/")


def _multipart_field(content_type: str, raw: bytes, field_name: str) -> str | None:
    """Extract a plain form field (non-file) from a `multipart/form-data` payload without
    mutating the raw bytes, so token model allowlists still apply to binary PDF/image uploads."""
    m = _BOUNDARY_RE.search(content_type or "")
    if not m:
        return None
    boundary = (m.group(1) or m.group(2) or "").encode("latin-1", "ignore")
    if not boundary:
        return None
    delim = b"--" + boundary
    for part in raw.split(delim)[1:]:
        if part.startswith(b"--"):
            break
        if part.startswith(b"\r\n"):
            part = part[2:]
        elif part.startswith(b"\n"):
            part = part[1:]
        sep = b"\r\n\r\n" if b"\r\n\r\n" in part else (b"\n\n" if b"\n\n" in part else None)
        if sep is None:
            continue
        head_b, _, val_b = part.partition(sep)
        head = head_b.decode("latin-1", "replace")
        for line in head.splitlines():
            if not line.lower().startswith("content-disposition:"):
                continue
            if _FILENAME_RE.search(line):
                break
            nm = _NAME_RE.search(line)
            if nm and (nm.group(1) or nm.group(2)) == field_name:
                if val_b.endswith(b"\r\n"):
                    val_b = val_b[:-2]
                elif val_b.endswith(b"\n"):
                    val_b = val_b[:-1]
                return val_b.decode("utf-8", "replace").strip() or None
    return None


def _dedicated_ocr_backend(backends: dict[str, dict]) -> dict | None:
    """Find the enabled OCR backend: exact id `ocr`, else first `ocr-*` / `ocr_*` backend."""
    if "ocr" in backends:
        return backends["ocr"]
    for bid in sorted(backends):
        low = bid.lower()
        if low.startswith("ocr-") or low.startswith("ocr_"):
            return backends[bid]
    return None


def _env_fallback_backend() -> dict | None:
    url = (os.environ.get("TANDEM_OCR_URL") or "").strip().rstrip("/")
    if not url:
        return None
    return {
        "id": "ocr",
        "kind": "generic",
        "url": url,
        "enabled": True,
        "max_inflight": None,
        "timeouts": {"connect": 5.0, "first_byte": 600.0, "idle": 120.0},
        "_ephemeral": True,
    }


def _check_token_backend(svc, bid: str) -> None:
    p = svc._token()
    if p is None or not getattr(p, "backends", ()):
        return
    if bid not in p.backends:
        raise deployments.Refused(
            403, "permission_denied", f"this token may not use the backend {bid!r}"
        )


def _select_backend(
    svc, path: str, body: dict | None, multipart_model: str | None
) -> tuple[dict, str | None, str | None]:
    """Return `(backend, upstream_model, asked_model)` for an OCR request.

    Enforces token `models` and `backends` restrictions. Never falls back to
    `TANDEM_DEFAULT_BACKEND`, which is typically a chat LLM engine rather than an OCR gateway.
    """
    p = svc._token()
    has_model_restrict = bool(p is not None and getattr(p, "models", ()))

    asked: str | None = None
    asked_models: list[str] = []
    if isinstance(body, dict):
        raw_model = body.get("model")
        if isinstance(raw_model, str) and raw_model.strip():
            asked = raw_model.strip()
        raw_models = body.get("models")
        if isinstance(raw_models, list):
            asked_models = [str(m).strip() for m in raw_models if str(m).strip()]
        elif isinstance(raw_models, str) and raw_models.strip():
            asked_models = [m.strip() for m in raw_models.split(",") if m.strip()]
        if path == "/v1/ocr/unload" and body.get("all") and has_model_restrict:
            raise deployments.Refused(
                403, "permission_denied", "this token may only unload its allowed models"
            )
    elif multipart_model:
        ms = multipart_model.strip()
        if ms.startswith("["):
            try:
                parsed_ml = json.loads(ms)
                if isinstance(parsed_ml, list):
                    asked_models = [str(m).strip() for m in parsed_ml if str(m).strip()]
            except ValueError:
                asked = ms
        elif "," in ms:
            asked_models = [m.strip() for m in ms.split(",") if m.strip()]
        else:
            asked = ms

    if asked_models:
        for m_id in asked_models:
            svc.check_model(m_id)
    elif asked:
        svc.check_model(asked)
    elif has_model_restrict and path in (PREFIX, "/v1/ocr/compose", "/v1/ocr/load", "/v1/ocr/unload"):
        raise deployments.Refused(
            403, "permission_denied", "this token requires an explicit allowed model"
        )

    snap = svc.table.snapshot()
    backends = snap["backends"]

    if asked and path in (PREFIX, "/v1/ocr/load", "/v1/ocr/unload"):
        try:
            route = svc.table.resolve(asked, default=False)
            route = svc.restrict(route)
            b = backends.get(route.backend)
            if b is not None:
                return b, route.model, asked
        except route_mod.NotFound as exc:
            if "served by" in exc.message:
                raise
            # Fall through to dedicated OCR backend so gateway aliases or disabled models
            # (for unload) and pre-discovery startup calls still reach the OCR gateway.

    b = _dedicated_ocr_backend(backends)
    if b is not None:
        _check_token_backend(svc, b["id"])
        return b, None, asked

    env_b = _env_fallback_backend()
    if env_b is not None:
        _check_token_backend(svc, env_b["id"])
        return env_b, None, asked

    raise route_mod.NotFound(
        asked or "", "no OCR backend is configured (enable an 'ocr' backend)"
    )


def _write_response(handler, status: int, resp_headers: list[tuple[str, str]],
                    data: bytes, bid: str) -> None:
    hdr_map = {k.lower(): (k, v) for k, v in resp_headers}
    ct = hdr_map["content-type"][1] if "content-type" in hdr_map else "application/json"
    try:
        handler.send_response(status)
        handler.send_header("Content-Type", ct)
        for lk in PASS_RESP_HEADERS:
            if lk == "content-type":
                continue
            if lk in hdr_map:
                handler.send_header(hdr_map[lk][0], hdr_map[lk][1])
        handler.send_header("X-Tandem-Backend", bid)
        handler.send_header("Content-Length", str(len(data)))
        handler.end_headers()
        handler.wfile.write(data)
    except (BrokenPipeError, ConnectionResetError, OSError):
        handler.close_connection = True


def _json_error(handler, status: int, message: str, etype: str, code: str | None = None,
                extra_headers: tuple = ()) -> None:
    err: dict = {"message": message, "type": etype}
    if code is not None:
        err["code"] = code
    handler._json(status, {"error": err}, extra_headers=extra_headers)


def _token_labels(svc) -> dict[str, dict]:
    """Map token_id -> {label, last4, owner_id, kind} from TandemApp's token store."""
    auth = getattr(svc, "auth", None)
    toks = getattr(auth, "tokens", None)
    if toks is None:
        return {}
    out: dict[str, dict] = {}
    try:
        for r in toks.rows():
            out[r["id"]] = {
                "label": r.get("label") or r["id"],
                "last4": r.get("last4"),
                "owner_id": r.get("owner_id"),
                "kind": r.get("kind"),
            }
    except Exception:                                              # noqa: BLE001
        pass
    return out


def _percentile(values: list[float], pct: float) -> float | None:
    if not values:
        return None
    s = sorted(values)
    idx = min(len(s) - 1, max(0, int(round((pct / 100.0) * (len(s) - 1)))))
    return round(s[idx], 1)


def _metrics_query(handler, svc) -> None:
    """Serve `GET /v1/ocr/metrics` from `ledger.sqlite3::ocr_events`, scoped by role."""
    if not handler._allowed("dashboard"):
        return

    q = {k: v[-1] for k, v in parse_qs(urlsplit(handler.path).query).items()}
    rng = q.get("range", "30d")
    if rng not in RANGE_MS:
        return _json_error(
            handler, 400, f"invalid range {rng!r} (expected 24h, 7d, 30d, 90d, or all)",
            "invalid_request_error",
        )
    model_filter = (q.get("model") or "").strip() or None
    token_filter = (q.get("token_id") or "").strip() or None
    try:
        limit = max(1, min(200, int(q.get("limit", "50"))))
    except ValueError:
        limit = 50

    now_ms = int(time.time() * 1000)
    span = RANGE_MS[rng]
    since_ms = (now_ms - span) if span is not None else 0

    own, me = handler._reader() if hasattr(handler, "_reader") else (None, ())
    labels = _token_labels(svc)

    empty = {
        "range": rng,
        "since_ms": since_ms,
        "now_ms": now_ms,
        "ledger_enabled": svc.ledger is not None,
        "totals": {
            "requests": 0, "ok_requests": 0, "error_requests": 0,
            "documents": 0, "pages": 0, "doc_bytes": 0, "chars_out": 0,
            "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0,
            "cold_starts": 0, "avg_ms_per_doc": None, "avg_ms_per_page": None,
            "avg_pages_per_sec": None, "p50_ms": None, "p95_ms": None,
        },
        "by_token": [],
        "by_model": [],
        "by_input_type": [],
        "timeline": [],
        "recent": [],
    }
    if svc.ledger is None:
        return handler._json(200, empty, extra_headers=(("Cache-Control", "no-store"),))

    clauses = ["ts_ms >= ?"]
    args: list = [since_ms]
    if model_filter:
        clauses.append("model = ?")
        args.append(model_filter)
    if token_filter:
        if token_filter == "__session__":
            clauses.append("token_id IS NULL")
        else:
            clauses.append("token_id = ?")
            args.append(token_filter)
    if own is not None:
        sub_c = []
        if own:
            sub_c.append(f"token_id IN ({','.join('?' * len(own))})")
            args.extend(own)
        if me:
            sub_c.append(f"(token_id IS NULL AND user IN ({','.join('?' * len(me))}))")
            args.extend(me)
        if not sub_c:
            return handler._json(200, empty, extra_headers=(("Cache-Control", "no-store"),))
        clauses.append("(" + " OR ".join(sub_c) + ")")

    where = " AND ".join(clauses)
    try:
        conn = svc.ledger.reader()
        rows = conn.execute(
            f"SELECT ts_ms, request_id, backend, model, endpoint, input_type, mime_type, mode, "
            f"status, error_type, token_id, user, client_id, client_kind, pages, doc_bytes, "
            f"chars_out, prompt_tokens, completion_tokens, total_tokens, load_ms, elapsed_ms, "
            f"pages_per_sec, cold_start FROM ocr_events WHERE {where} ORDER BY ts_ms DESC",
            args,
        ).fetchall()
    except Exception as exc:                                       # noqa: BLE001
        return _json_error(handler, 500, f"could not read OCR ledger: {exc}", "server_error")

    tot_req = len(rows)
    ok_req = 0
    err_req = 0
    tot_docs = 0
    tot_pages = 0
    tot_bytes = 0
    tot_chars = 0
    tot_pt = 0
    tot_ct = 0
    tot_cold = 0
    tot_elapsed = 0.0
    doc_latencies: list[float] = []

    by_tok: dict[str, dict] = {}
    by_mod: dict[str, dict] = {}
    by_type: dict[str, dict] = {}
    buckets: dict[int, dict] = {}
    b_ms = BUCKET_MS[rng]
    recent: list[dict] = []

    for r in rows:
        (ts_ms, req_id, backend, model, endpoint, input_type, mime_type, mode,
         status, error_type, token_id, user, client_id, client_kind, pages, doc_bytes,
         chars_out, pt, ct, tt, load_ms, elapsed_ms, pps, cold_start) = r

        ok = (status == 200)
        if ok:
            ok_req += 1
            tot_docs += 1
        else:
            err_req += 1

        p_n = int(pages or 0) if ok else 0
        b_n = int(doc_bytes or 0) if ok else 0
        ch_n = int(chars_out or 0) if ok else 0
        pt_n = int(pt or 0)
        ct_n = int(ct or 0)
        tt_n = int(tt) if tt is not None else (pt_n + ct_n)
        cold_n = 1 if cold_start else 0
        el_f = float(elapsed_ms) if isinstance(elapsed_ms, (int, float)) else 0.0

        tot_pages += p_n
        tot_bytes += b_n
        tot_chars += ch_n
        tot_pt += pt_n
        tot_ct += ct_n
        tot_cold += cold_n
        if ok and elapsed_ms is not None:
            tot_elapsed += el_f
            doc_latencies.append(el_f)

        # Resolve token label + display name
        tok_meta = labels.get(token_id) if token_id else None
        tok_key = token_id or (f"user:{user}" if user else f"client:{client_id}")
        if tok_meta:
            tok_label = tok_meta["label"]
            tok_last4 = tok_meta.get("last4")
        elif token_id:
            tok_label = f"Token {token_id[:8]}"
            tok_last4 = None
        elif user:
            tok_label = f"Session ({user})"
            tok_last4 = None
        else:
            tok_label = client_kind or "Anonymous"
            tok_last4 = None

        t_agg = by_tok.get(tok_key)
        if t_agg is None:
            t_agg = {
                "token_id": token_id,
                "token_key": tok_key,
                "token_label": tok_label,
                "token_last4": tok_last4,
                "user": user,
                "client_id": client_id,
                "requests": 0, "errors": 0, "documents": 0, "pages": 0,
                "doc_bytes": 0, "chars_out": 0,
                "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0,
                "cold_starts": 0, "_elapsed_ms": 0.0, "last_seen_ms": ts_ms,
            }
            by_tok[tok_key] = t_agg
        t_agg["requests"] += 1
        t_agg["errors"] += 0 if ok else 1
        t_agg["documents"] += 1 if ok else 0
        t_agg["pages"] += p_n
        t_agg["doc_bytes"] += b_n
        t_agg["chars_out"] += ch_n
        t_agg["prompt_tokens"] += pt_n
        t_agg["completion_tokens"] += ct_n
        t_agg["total_tokens"] += tt_n
        t_agg["cold_starts"] += cold_n
        if ok and elapsed_ms is not None:
            t_agg["_elapsed_ms"] += el_f
        if ts_ms > t_agg["last_seen_ms"]:
            t_agg["last_seen_ms"] = ts_ms

        m_agg = by_mod.get(model)
        if m_agg is None:
            m_agg = {
                "model": model,
                "requests": 0, "errors": 0, "documents": 0, "pages": 0,
                "doc_bytes": 0, "chars_out": 0,
                "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0,
                "cold_starts": 0, "_load_ms_sum": 0.0, "_elapsed_ms": 0.0,
            }
            by_mod[model] = m_agg
        m_agg["requests"] += 1
        m_agg["errors"] += 0 if ok else 1
        m_agg["documents"] += 1 if ok else 0
        m_agg["pages"] += p_n
        m_agg["doc_bytes"] += b_n
        m_agg["chars_out"] += ch_n
        m_agg["prompt_tokens"] += pt_n
        m_agg["completion_tokens"] += ct_n
        m_agg["total_tokens"] += tt_n
        m_agg["cold_starts"] += cold_n
        if cold_n and isinstance(load_ms, (int, float)):
            m_agg["_load_ms_sum"] += float(load_ms)
        if ok and elapsed_ms is not None:
            m_agg["_elapsed_ms"] += el_f

        it_key = input_type or "unknown"
        it_agg = by_type.get(it_key)
        if it_agg is None:
            it_agg = {"input_type": it_key, "documents": 0, "pages": 0,
                      "doc_bytes": 0, "_elapsed_ms": 0.0}
            by_type[it_key] = it_agg
        if ok:
            it_agg["documents"] += 1
            it_agg["pages"] += p_n
            it_agg["doc_bytes"] += b_n
            if elapsed_ms is not None:
                it_agg["_elapsed_ms"] += el_f

        b_ts = (ts_ms // b_ms) * b_ms
        bk = buckets.get(b_ts)
        if bk is None:
            bk = {"ts_ms": b_ts, "requests": 0, "documents": 0, "pages": 0,
                  "prompt_tokens": 0, "completion_tokens": 0, "errors": 0}
            buckets[b_ts] = bk
        bk["requests"] += 1
        bk["documents"] += 1 if ok else 0
        bk["pages"] += p_n
        bk["prompt_tokens"] += pt_n
        bk["completion_tokens"] += ct_n
        bk["errors"] += 0 if ok else 1

        if len(recent) < limit:
            recent.append({
                "ts_ms": ts_ms,
                "request_id": req_id,
                "backend": backend,
                "model": model,
                "endpoint": endpoint,
                "input_type": input_type or "unknown",
                "mime_type": mime_type,
                "mode": mode,
                "status": status,
                "error_type": error_type,
                "token_id": token_id,
                "token_label": tok_label,
                "token_last4": tok_last4,
                "user": user,
                "client_kind": client_kind,
                "pages": pages,
                "doc_bytes": doc_bytes,
                "chars_out": chars_out,
                "prompt_tokens": pt,
                "completion_tokens": ct,
                "total_tokens": tt,
                "load_ms": round(load_ms, 1) if isinstance(load_ms, (int, float)) else None,
                "elapsed_ms": round(elapsed_ms, 1) if isinstance(elapsed_ms, (int, float)) else None,
                "pages_per_sec": round(pps, 3) if isinstance(pps, (int, float)) else None,
                "cold_start": bool(cold_start),
            })

    by_token_out = []
    for item in sorted(by_tok.values(), key=lambda x: (-x["pages"], -x["requests"])):
        el = item.pop("_elapsed_ms")
        item["avg_ms_per_doc"] = round(el / item["documents"], 1) if item["documents"] else None
        item["avg_ms_per_page"] = round(el / item["pages"], 1) if item["pages"] else None
        by_token_out.append(item)

    by_model_out = []
    for item in sorted(by_mod.values(), key=lambda x: (-x["pages"], -x["requests"])):
        el = item.pop("_elapsed_ms")
        ls = item.pop("_load_ms_sum")
        item["avg_load_ms"] = round(ls / item["cold_starts"], 1) if item["cold_starts"] else None
        item["avg_ms_per_doc"] = round(el / item["documents"], 1) if item["documents"] else None
        item["avg_ms_per_page"] = round(el / item["pages"], 1) if item["pages"] else None
        item["avg_pages_per_sec"] = round(item["pages"] / (el / 1e3), 3) if (item["pages"] and el > 0) else None
        by_model_out.append(item)

    by_type_out = []
    for item in sorted(by_type.values(), key=lambda x: (-x["documents"], x["input_type"])):
        el = item.pop("_elapsed_ms")
        item["avg_ms_per_doc"] = round(el / item["documents"], 1) if item["documents"] else None
        by_type_out.append(item)

    timeline = [buckets[k] for k in sorted(buckets)]

    out = {
        "range": rng,
        "since_ms": since_ms,
        "now_ms": now_ms,
        "ledger_enabled": True,
        "totals": {
            "requests": tot_req,
            "ok_requests": ok_req,
            "error_requests": err_req,
            "documents": tot_docs,
            "pages": tot_pages,
            "doc_bytes": tot_bytes,
            "chars_out": tot_chars,
            "prompt_tokens": tot_pt,
            "completion_tokens": tot_ct,
            "total_tokens": tot_pt + tot_ct,
            "cold_starts": tot_cold,
            "avg_ms_per_doc": round(tot_elapsed / tot_docs, 1) if tot_docs else None,
            "avg_ms_per_page": round(tot_elapsed / tot_pages, 1) if tot_pages else None,
            "avg_pages_per_sec": round(tot_pages / (tot_elapsed / 1e3), 3) if (tot_pages and tot_elapsed > 0) else None,
            "p50_ms": _percentile(doc_latencies, 50),
            "p95_ms": _percentile(doc_latencies, 95),
        },
        "by_token": by_token_out,
        "by_model": by_model_out,
        "by_input_type": by_type_out,
        "timeline": timeline,
        "recent": recent,
    }
    handler._json(200, out, extra_headers=(("Cache-Control", "no-store"),))


def _record_ocr_transaction(
    handler,
    svc,
    *,
    bid: str,
    backend_kind: str,
    asked_model: str | None,
    upstream_model: str | None,
    user: str | None,
    t_arrival: float,
    status: int,
    data: bytes,
    raw_bytes_len: int,
    is_multipart: bool,
    endpoint_name: str = "ocr",
    error_type: str | None = None,
) -> None:
    """Record one `POST /v1/ocr` or `/v1/ocr/compose` request into `requests`, `ocr_events`, and Prometheus."""
    elapsed_ms = (time.perf_counter() - t_arrival) * 1e3
    parsed: dict = {}
    if status == 200 and data:
        try:
            obj = json.loads(data)
            if isinstance(obj, dict):
                parsed = obj
        except ValueError:
            pass

    if endpoint_name == "compose" and status == 200:
        if not _claim_compose_record(parsed.get("id")):
            return

    rid = str(parsed.get("id") or ("ocr-" + uuid.uuid4().hex[:24]))
    usage_info = parsed.get("usage_info") if isinstance(parsed.get("usage_info"), dict) else {}
    models_used = parsed.get("models") if isinstance(parsed.get("models"), list) else None
    if models_used:
        model = "+".join(str(x) for x in models_used)
    else:
        model = str(parsed.get("model") or upstream_model or asked_model or "ocr")
    pt = usage_info.get("prompt_tokens")
    ct = usage_info.get("completion_tokens")
    pt_i = int(pt) if isinstance(pt, (int, float)) else None
    ct_i = int(ct) if isinstance(ct, (int, float)) else None
    tt_i = (pt_i or 0) + (ct_i or 0) if (pt_i is not None or ct_i is not None) else None
    pages = usage_info.get("pages_processed")
    pages_i = int(pages) if isinstance(pages, (int, float)) else (len(parsed.get("pages") or []) if status == 200 else 0)
    doc_bytes = usage_info.get("doc_size_bytes")
    doc_bytes_i = int(doc_bytes) if isinstance(doc_bytes, (int, float)) else (raw_bytes_len if raw_bytes_len else None)
    chars_out = usage_info.get("chars_extracted")
    chars_i = int(chars_out) if isinstance(chars_out, (int, float)) else None
    if chars_i is None and status == 200 and isinstance(parsed.get("pages"), list):
        chars_i = sum(len(str(p.get("markdown") or "")) for p in parsed["pages"] if isinstance(p, dict))
    load_ms = usage_info.get("load_ms")
    load_f = float(load_ms) if isinstance(load_ms, (int, float)) else None
    cold = bool(usage_info.get("cold_start") or (load_f is not None and load_f > 0.0))
    itype = str(usage_info.get("input_type") or ("pdf" if is_multipart else "image"))
    mime = usage_info.get("mime_type")
    gw_elapsed = usage_info.get("elapsed_ms")
    el_f = float(gw_elapsed) if isinstance(gw_elapsed, (int, float)) else elapsed_ms
    pps = usage_info.get("pages_per_sec")
    pps_f = float(pps) if isinstance(pps, (int, float)) else (
        round(pages_i / max(el_f / 1e3, 1e-6), 3) if (pages_i and el_f > 0) else None
    )

    rec = RelayRecord(rid, endpoint_name, False, t_arrival=t_arrival)
    rec.api = "openai"
    rec.model = model
    rec.model_served = model
    rec.public_model = asked_model or model
    rec.backend = bid
    rec.backend_kind = backend_kind
    rec.backend_model = model
    rec.user = user
    rec.status = status
    rec.upstream_status = status
    rec.finish_reason = "stop" if status == 200 else "error"
    rec.error_type = error_type or (None if status == 200 else f"http_{status}")
    svc._caller(rec, handler, None)
    if pt_i is not None or ct_i is not None:
        rec.set_usage({"prompt_tokens": pt_i, "completion_tokens": ct_i})
    rec.end()
    svc.account(rec)

    svc.account_ocr({
        "ts_ms": int(rec.ts * 1000),
        "request_id": rid,
        "backend": bid,
        "model": model,
        "endpoint": endpoint_name,
        "input_type": itype,
        "mime_type": str(mime) if mime else None,
        "mode": None,
        "status": status,
        "error_type": rec.error_type,
        "token_id": rec.token_id,
        "user": rec.user,
        "client_id": rec.client_id or "anon",
        "client_kind": rec.client_kind or "other",
        "pages": pages_i,
        "doc_bytes": doc_bytes_i,
        "chars_out": chars_i,
        "prompt_tokens": pt_i,
        "completion_tokens": ct_i,
        "total_tokens": tt_i,
        "load_ms": load_f,
        "elapsed_ms": round(el_f, 1),
        "pages_per_sec": pps_f,
        "cold_start": 1 if cold else 0,
    })


def handle(handler, svc, method: str, path: str, raw: bytes | None) -> None:
    """Authenticate and handle one `/v1/ocr` or `/v1/ocr/*` request."""
    if _has_dotdot(path):
        return _json_error(handler, 400, "invalid OCR path", "invalid_request_error", "invalid_path")

    # Local analytics endpoint served straight from ledger.sqlite3::ocr_events
    if method == "GET" and path == "/v1/ocr/metrics":
        return _metrics_query(handler, svc)

    # Config endpoints enforce read / settings:write permissions
    is_config = (path == "/v1/ocr/config")
    user: str | None = None
    if is_config:
        route_kind = "conductor_write" if method in ("PUT", "PATCH") else "dashboard"
        if not handler._allowed(route_kind):
            return
        p = svc.principal(handler)
        user = None if (p is None or getattr(p, "kind", None) == "local") else getattr(p, "name", None)
    else:
        ok, user = svc.authorize(handler)
        if not ok:
            return

    t_arrival = time.perf_counter()
    ct = (handler.headers.get("Content-Type") or "").strip()
    ct_base = ct.split(";", 1)[0].strip().lower()
    raw_bytes = raw or b""
    body_obj: dict | None = None
    multipart_model: str | None = None
    is_multipart = (method == "POST" and ct_base == "multipart/form-data")

    if method in ("POST", "PUT", "PATCH"):
        if is_multipart:
            multipart_model = (
                _multipart_field(ct, raw_bytes, "models")
                or _multipart_field(ct, raw_bytes, "model")
            )
        elif ct_base in ("", "application/json") or ct_base.endswith("+json"):
            if raw_bytes.strip():
                try:
                    parsed = json.loads(raw_bytes)
                except (ValueError, RecursionError) as exc:
                    return _json_error(handler, 400, f"bad json: {exc}", "invalid_request_error")
                if not isinstance(parsed, dict):
                    return _json_error(
                        handler, 400, "the body must be a JSON object", "invalid_request_error"
                    )
                body_obj = parsed
            else:
                body_obj = {}

    try:
        backend, upstream_model, asked_model = _select_backend(
            svc, path, body_obj, multipart_model
        )
    except deployments.Refused as exc:
        return handler._json(exc.status, exc.body(), extra_headers=exc.headers)
    except route_mod.NotFound as exc:
        code = "ocr_not_configured" if "no OCR backend" in exc.message else "model_not_found"
        return _json_error(
            handler, 404, exc.message,
            "not_found" if code == "ocr_not_configured" else "invalid_request_error",
            code,
        )

    bid = backend["id"]
    bkind = backend.get("kind") or "generic"
    ephemeral = bool(backend.get("_ephemeral"))
    is_ocr_doc = (method == "POST" and path == PREFIX)
    is_compose_sync = (method == "POST" and path == "/v1/ocr/compose")
    is_compose_result = (method == "GET" and path.startswith("/v1/ocr/compose/") and path.endswith("/result"))

    if not ephemeral:
        drained = svc.drain_of(bid) or svc.restart_drain_of(bid)
        if drained is not None:
            return _json_error(
                handler, 503,
                f"{drained} is drained for maintenance and takes no new requests",
                "server_busy", "node_draining",
                extra_headers=(("Retry-After", str(DRAIN_RETRY_S)),),
            )
        if not svc.relay.inflight.take(bid, backend.get("max_inflight")):
            return _json_error(
                handler, 503,
                f"backend '{bid}' has {backend['max_inflight']} requests in flight (max_inflight)",
                "server_busy", "max_inflight",
                extra_headers=(("Retry-After", "1"),),
            )

    # Rewrite JSON `model` field only when public_id differs from the backend's upstream id.
    send_bytes = raw_bytes
    if (
        method == "POST"
        and body_obj is not None
        and upstream_model
        and asked_model
        and upstream_model != asked_model
        and send_bytes
    ):
        try:
            send_bytes = passthrough.set_model(send_bytes, upstream_model)
        except ValueError:
            patched = dict(body_obj, model=upstream_model)
            send_bytes = json.dumps(patched, ensure_ascii=False).encode("utf-8")

    up_headers: list[tuple[str, str]] = []
    if method in ("POST", "PUT", "PATCH"):
        if ct:
            up_headers.append(("Content-Type", ct))
        elif send_bytes:
            up_headers.append(("Content-Type", "application/json"))
    for name in ("Accept", "X-Request-Id"):
        val = handler.headers.get(name)
        if val:
            up_headers.append((name, val))
    if not ephemeral:
        try:
            key = svc.cfg.key_for(bid)
        except Exception:                                          # noqa: BLE001
            key = None
        if key:
            up_headers.append(("Authorization", f"Bearer {key}"))

    pool = (
        http1.Pool(backend["url"], float(backend["timeouts"]["connect"]))
        if ephemeral
        else svc.relay.pool(backend)
    )
    query = handler.path.partition("?")[2]
    up_path = pool.path(path) if pool.prefix else path
    target = f"{up_path}?{query}" if query else up_path
    to = backend["timeouts"]
    first_byte_s = float(to.get("first_byte", 600.0))
    if is_compose_sync:
        first_byte_s = max(first_byte_s, 1800.0)
    idle_s = float(to.get("idle", 120.0))
    poll = getattr(handler, "_reader_gone", None)

    try:
        for attempt in range(2):
            conn = None
            try:
                conn = pool.get(fresh=(attempt > 0))
                body_out = send_bytes if method in ("POST", "PUT", "PATCH") else b""
                conn.send(method, target, up_headers, body_out)
                status, _reason, resp_headers = conn.read_head(first_byte_s, poll=poll)
                data = conn.read_all(idle_s, poll=poll, limit=MAX_RESPONSE_BYTES)
                pool.put(conn)
                conn = None

                if is_ocr_doc:
                    _record_ocr_transaction(
                        handler, svc,
                        bid=bid, backend_kind=bkind,
                        asked_model=asked_model, upstream_model=upstream_model,
                        user=user, t_arrival=t_arrival,
                        status=status, data=data,
                        raw_bytes_len=len(raw_bytes), is_multipart=is_multipart,
                        endpoint_name="ocr",
                    )
                elif (is_compose_sync and status != 202) or (is_compose_result and status == 200):
                    _record_ocr_transaction(
                        handler, svc,
                        bid=bid, backend_kind=bkind,
                        asked_model=asked_model, upstream_model=upstream_model,
                        user=user, t_arrival=t_arrival,
                        status=status, data=data,
                        raw_bytes_len=len(raw_bytes), is_multipart=is_multipart,
                        endpoint_name="compose",
                    )
                elif is_config and method in ("PUT", "PATCH") and status == 200:
                    try:
                        changed_fields = sorted(body_obj.keys()) if isinstance(body_obj, dict) else []
                        svc.cfg.log_audit(user or "owner", "update", "ocr_config", bid,
                                          fields=changed_fields)
                    except Exception:                              # noqa: BLE001
                        pass
                    if not ephemeral:
                        svc.health.kick(bid)

                return _write_response(handler, status, resp_headers, data, bid)
            except http1.Stale:
                if conn is not None:
                    conn.close()
                if attempt == 0:
                    continue
                if is_ocr_doc or is_compose_sync:
                    _record_ocr_transaction(
                        handler, svc,
                        bid=bid, backend_kind=bkind,
                        asked_model=asked_model, upstream_model=upstream_model,
                        user=user, t_arrival=t_arrival,
                        status=502, data=b"",
                        raw_bytes_len=len(raw_bytes), is_multipart=is_multipart,
                        endpoint_name=("compose" if is_compose_sync else "ocr"),
                        error_type="upstream_closed",
                    )
                return _json_error(
                    handler, 502, "OCR backend closed the connection", "upstream_error",
                    "upstream_error",
                )
            except http1.Aborted:
                if conn is not None:
                    conn.close()
                handler.close_connection = True
                if is_ocr_doc or is_compose_sync:
                    _record_ocr_transaction(
                        handler, svc,
                        bid=bid, backend_kind=bkind,
                        asked_model=asked_model, upstream_model=upstream_model,
                        user=user, t_arrival=t_arrival,
                        status=499, data=b"",
                        raw_bytes_len=len(raw_bytes), is_multipart=is_multipart,
                        endpoint_name=("compose" if is_compose_sync else "ocr"),
                        error_type="aborted",
                    )
                return
            except http1.Timeout as exc:
                if conn is not None:
                    conn.close()
                if is_ocr_doc or is_compose_sync:
                    _record_ocr_transaction(
                        handler, svc,
                        bid=bid, backend_kind=bkind,
                        asked_model=asked_model, upstream_model=upstream_model,
                        user=user, t_arrival=t_arrival,
                        status=504, data=b"",
                        raw_bytes_len=len(raw_bytes), is_multipart=is_multipart,
                        endpoint_name=("compose" if is_compose_sync else "ocr"),
                        error_type=f"timeout_{exc.which}",
                    )
                return _json_error(
                    handler, 504, f"OCR backend timed out ({exc.which})", "upstream_error",
                    f"timeout_{exc.which}",
                )
            except (http1.UpstreamError, http1.Closed) as exc:
                if conn is not None:
                    conn.close()
                if is_ocr_doc or is_compose_sync:
                    _record_ocr_transaction(
                        handler, svc,
                        bid=bid, backend_kind=bkind,
                        asked_model=asked_model, upstream_model=upstream_model,
                        user=user, t_arrival=t_arrival,
                        status=502, data=b"",
                        raw_bytes_len=len(raw_bytes), is_multipart=is_multipart,
                        endpoint_name=("compose" if is_compose_sync else "ocr"),
                        error_type="upstream_error",
                    )
                return _json_error(
                    handler, 502, f"OCR backend error: {exc}", "upstream_error",
                    "upstream_error",
                )
    finally:
        if ephemeral:
            pool.close()
        else:
            svc.relay.inflight.give(bid)
