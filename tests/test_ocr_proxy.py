"""End-to-end tests for TandemApp OCR proxy routes, SQLite ocr_events ledger, Prometheus metrics,
per-token analytics (`GET /v1/ocr/metrics`), and live configuration (`GET/PUT /v1/ocr/config`).

    python tests/test_ocr_proxy.py
"""

from __future__ import annotations

import functools
import http.server
import json
import os
import socketserver
import sys
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import test_auth_tokens as tt  # noqa: E402
from proxy import app as proxy_app  # noqa: E402
from proxy import authz, tokens as tokens_mod  # noqa: E402
from proxy_util import Proxy as _Proxy, run  # noqa: E402

Proxy = functools.partial(_Proxy, local=False)
ON = tt.ON
j, make, sign_in, bearer, new_token = tt.j, tt.make, tt.sign_in, tt.bearer, tt.new_token


class _FakeOcrUpstream:
    """Minimal mock OCR gateway recording incoming requests, headers, and raw bodies."""

    def __init__(self):
        self.seen: list[dict] = []
        self.cfg: dict = {
            "gateway": {
                "default_model": "lightonocr-3-1b",
                "max_loaded": 2,
                "idle_timeout_s": 3600.0,
                "mem_floor_gb": 12.0,
                "max_pages": 64,
                "max_doc_mb": 64,
                "request_timeout_s": 600.0,
                "allow_private_urls": False,
            },
            "models": {
                "lightonocr-3-1b": {"id": "lightonocr-3-1b", "enabled": True, "dpi": 200, "max_edge": 1540},
                "lightonocr-3-4b": {"id": "lightonocr-3-4b", "enabled": True, "dpi": 200, "max_edge": 1540},
            },
        }
        outer = self

        class _H(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def _send(self, code: int, obj: dict):
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _read(self) -> bytes:
                n = int(self.headers.get("Content-Length") or "0")
                return self.rfile.read(n) if n > 0 else b""

            def do_GET(self):
                outer.seen.append({
                    "method": "GET", "path": self.path,
                    "headers": {k.lower(): v for k, v in self.headers.items()},
                    "body": b"",
                })
                if self.path == "/v1/models":
                    return self._send(200, {
                        "object": "list",
                        "data": [
                            {"id": "lightonocr-3-1b", "object": "model", "name": "LightOnOCR-3 1B",
                             "context_length": 16384, "max_output_tokens": 4096,
                             "input_modalities": ["text", "image"]},
                            {"id": "lightonocr-3-4b", "object": "model", "name": "LightOnOCR-3 4B",
                             "context_length": 16384, "max_output_tokens": 4096,
                             "input_modalities": ["text", "image"]},
                        ],
                    })
                if self.path.startswith("/v1/ocr/status"):
                    return self._send(200, {
                        "status": "ok", "max_loaded": outer.cfg["gateway"]["max_loaded"],
                        "loaded_count": 1, "idle_timeout_s": outer.cfg["gateway"]["idle_timeout_s"],
                        "mem_floor_gb": 12.0, "mem_available_gb": 48.5,
                        "models": {"lightonocr-3-1b": {"id": "lightonocr-3-1b", "loaded": True}},
                    })
                if self.path == "/v1/ocr/config":
                    return self._send(200, outer.cfg)
                if self.path == "/v1/ocr/profiles":
                    return self._send(200, {"profiles": [{"id": "familienablage", "version": "1.0.0"}]})
                if self.path == "/v1/ocr/compose/job-1":
                    return self._send(200, {"id": "job-1", "status": "completed", "stage": "COMPLETED"})
                if self.path == "/v1/ocr/compose/job-1/result":
                    return self._send(200, {
                        "id": "job-1",
                        "object": "ocr.composition",
                        "status": "completed",
                        "models": ["lightonocr-3-1b", "lightonocr-3-4b"],
                        "markdown": "---\ntitle: Async\n---\n\n## Volltext\n\n### Seite 1\n\nOK\n",
                        "usage_info": {
                            "pages_processed": 2,
                            "doc_size_bytes": 1234,
                            "input_type": "pdf",
                            "mime_type": "application/pdf",
                            "chars_extracted": 55,
                            "prompt_tokens": 900,
                            "completion_tokens": 210,
                            "total_tokens": 1110,
                            "load_ms": 0.0,
                            "cold_start": False,
                            "elapsed_ms": 1800.0,
                            "pages_per_sec": 1.111,
                        },
                    })
                return self._send(404, {"error": {"message": "not found"}})

            def do_DELETE(self):
                outer.seen.append({
                    "method": "DELETE", "path": self.path,
                    "headers": {k.lower(): v for k, v in self.headers.items()},
                    "body": b"",
                })
                if self.path.startswith("/v1/ocr/compose/"):
                    return self._send(200, {"id": self.path.rsplit("/", 1)[-1], "status": "cancelled"})
                return self._send(404, {"error": {"message": "not found"}})

            def do_POST(self):
                body = self._read()
                hdrs = {k.lower(): v for k, v in self.headers.items()}
                outer.seen.append({"method": "POST", "path": self.path, "headers": hdrs, "body": body})
                if self.path == "/v1/ocr":
                    ct = hdrs.get("content-type", "")
                    is_mp = ct.startswith("multipart/form-data")
                    model = "lightonocr-3-1b"
                    if not is_mp and body:
                        doc = json.loads(body)
                        model = doc.get("model") or model
                    pages = 2 if is_mp else 1
                    return self._send(200, {
                        "model": model,
                        "pages": [{"index": i, "markdown": f"# Page {i + 1} OK"} for i in range(pages)],
                        "usage_info": {
                            "pages_processed": pages,
                            "doc_size_bytes": len(body),
                            "input_type": "pdf" if is_mp else "image",
                            "mime_type": "application/pdf" if is_mp else "image/png",
                            "chars_extracted": 20 * pages,
                            "prompt_tokens": 400 * pages,
                            "completion_tokens": 80 * pages,
                            "total_tokens": 480 * pages,
                            "load_ms": 1250.0 if pages == 2 else 0.0,
                            "cold_start": pages == 2,
                            "elapsed_ms": 950.0,
                            "pages_per_sec": round(pages / 0.95, 3),
                        },
                    })
                if self.path == "/v1/chat/completions":
                    doc = json.loads(body or b"{}")
                    return self._send(200, {
                        "id": "chatcmpl-ocr-1",
                        "object": "chat.completion",
                        "model": doc.get("model", "lightonocr-3-1b"),
                        "choices": [{"index": 0, "finish_reason": "stop",
                                     "message": {"role": "assistant", "content": "Extracted line"}}],
                        "usage": {"prompt_tokens": 320, "completion_tokens": 45, "total_tokens": 365},
                    })
                if self.path == "/v1/ocr/load":
                    doc = json.loads(body or b"{}")
                    return self._send(200, {"status": "loaded", "model": doc.get("model", "lightonocr-3-1b"), "port": 8111, "load_ms": 0.0})
                if self.path == "/v1/ocr/unload":
                    return self._send(200, {"status": "ok", "unloaded": ["lightonocr-3-1b"]})
                if self.path.startswith("/v1/ocr/compose"):
                    if "async=true" in self.path:
                        return self._send(202, {
                            "id": "job-1",
                            "status": "queued",
                            "status_url": "/v1/ocr/compose/job-1",
                            "result_url": "/v1/ocr/compose/job-1/result",
                        })
                    return self._send(200, {
                        "id": "sync-1",
                        "object": "ocr.composition",
                        "status": "completed",
                        "models": ["lightonocr-3-1b"],
                        "markdown": "---\ntitle: Sync\n---\n\n## Volltext\n\n### Seite 1\n\nOK\n",
                        "usage_info": {
                            "pages_processed": 1,
                            "doc_size_bytes": len(body),
                            "input_type": "pdf",
                            "mime_type": "application/pdf",
                            "chars_extracted": 52,
                            "prompt_tokens": 500,
                            "completion_tokens": 110,
                            "total_tokens": 610,
                            "load_ms": 0.0,
                            "cold_start": False,
                            "elapsed_ms": 1100.0,
                            "pages_per_sec": 0.909,
                        },
                    })
                return self._send(404, {"error": {"message": "not found"}})

            def do_PUT(self):
                body = self._read()
                hdrs = {k.lower(): v for k, v in self.headers.items()}
                outer.seen.append({"method": "PUT", "path": self.path, "headers": hdrs, "body": body})
                if self.path == "/v1/ocr/config":
                    patch = json.loads(body or b"{}")
                    if isinstance(patch.get("gateway"), dict):
                        outer.cfg["gateway"].update(patch["gateway"])
                    if isinstance(patch.get("models"), dict):
                        for k, v in patch["models"].items():
                            outer.cfg["models"].setdefault(k, {}).update(v)
                    return self._send(200, {**outer.cfg, "restart_required": [], "reloaded": [], "evicted": []})
                return self._send(404, {"error": {"message": "not found"}})

            do_PATCH = do_PUT

        class _Srv(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True

        self._srv = _Srv(("127.0.0.1", 0), _H)
        self.port = self._srv.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}/v1"
        self._th = threading.Thread(target=self._srv.serve_forever, daemon=True)

    def __enter__(self):
        self._th.start()
        return self

    def __exit__(self, *exc):
        self._srv.shutdown()
        self._srv.server_close()


def _raw_req(px, method: str, path: str, body: bytes, headers: dict):
    import http.client
    c = http.client.HTTPConnection("127.0.0.1", px.port, timeout=15)
    try:
        c.request(method, path, body=body, headers=headers)
        r = c.getresponse()
        return r.status, dict(r.getheaders()), r.read()
    finally:
        c.close()


def _put_json(px, path: str, obj: dict, headers: dict):
    h = {"Content-Type": "application/json", **headers}
    return _raw_req(px, "PUT", path, json.dumps(obj).encode("utf-8"), h)


def test_authz_and_scopes():
    assert authz.permission_for("GET", "/v1/ocr/status") == "inference"
    assert authz.permission_for("GET", "/v1/ocr/profiles") == "inference"
    assert authz.permission_for("POST", "/v1/ocr") == "inference"
    assert authz.permission_for("POST", "/v1/ocr/compose") == "inference"
    assert authz.permission_for("GET", "/v1/ocr/compose/abc") == "inference"
    assert authz.permission_for("GET", "/v1/ocr/compose/abc/result") == "inference"
    assert authz.permission_for("DELETE", "/v1/ocr/compose/abc") == "inference"
    assert authz.permission_for("POST", "/v1/ocr/load") == "inference"
    assert authz.permission_for("POST", "/v1/ocr/unload") == "inference"
    assert authz.permission_for("GET", "/v1/ocr/metrics") == "read"
    assert authz.permission_for("GET", "/v1/ocr/config") == "read"
    assert authz.permission_for("PUT", "/v1/ocr/config") == "settings:write"
    assert authz.permission_for("PATCH", "/v1/ocr/config") == "settings:write"
    assert authz.section_for("/v1/ocr/metrics") == "ocr"
    assert authz.section_for("/v1/ocr/config") == "ocr"
    assert authz.section_for("/v1/ocr") is None

    assert tokens_mod.scope_for("POST", "/v1/ocr") == ("inference:openai",)
    assert tokens_mod.scope_for("POST", "/v1/ocr/compose") == ("inference:openai",)
    assert tokens_mod.scope_for("DELETE", "/v1/ocr/compose/abc") == ("inference:openai",)
    assert tokens_mod.scope_for("GET", "/v1/ocr/profiles") == ("inference:openai",)
    assert tokens_mod.scope_for("GET", "/v1/ocr/status") == ("inference:openai",)
    assert tokens_mod.scope_for("GET", "/v1/ocr/metrics") == ("usage:read", "fleet:read")
    assert tokens_mod.scope_for("GET", "/v1/ocr/config") == ("settings:read",)
    assert tokens_mod.scope_for("PUT", "/v1/ocr/config") == ("settings:write",)
    return "authz permissions, sections, and token scopes match OCR routes"


def test_ocr_proxy_metrics_and_config_end_to_end():
    with _FakeOcrUpstream() as up:
        env = {
            **ON,
            "TANDEM_BACKENDS": "ocr",
            "TANDEM_BACKEND_OCR_KIND": "generic",
            "TANDEM_BACKEND_OCR_URL": up.url,
            "TANDEM_BACKEND_OCR_LABEL": "OCR Gateway",
        }
        with Proxy(env=env) as px:
            px.sync()
            # Force immediate health/model discovery
            b = px.svc.cfg.backend("ocr")
            px.svc.health.check(b)

            make("own", "owner")
            make("ops", "operator")
            make("view", "viewer")
            own = sign_in(px, "own")
            ops = sign_in(px, "ops")
            view = sign_in(px, "view")

            # Unauthenticated calls -> 401
            assert px.get("/v1/ocr/status")[0] == 401
            assert px.get("/v1/ocr/metrics")[0] == 401
            assert px.get("/v1/ocr/config")[0] == 401
            assert px.post("/v1/ocr", {"model": "lightonocr-3-1b"})[0] == 401

            # Create two distinct API tokens (owner token + operator restricted token)
            tok_all, tok_all_row = new_token(px, own, label="scanner-bot", scopes=["inference:openai", "usage:read"])
            tok_one, _ = new_token(px, ops, label="ops-1b-only", scopes=["inference:openai"],
                                   models=["lightonocr-3-1b"])

            # 1) /v1/models lists discovered OCR models with vision capability
            st, models_doc = j(px.get("/v1/models", bearer(tok_all)))
            assert st == 200, models_doc
            ids = {m["id"]: m for m in models_doc["data"]}
            assert "lightonocr-3-1b" in ids and "lightonocr-3-4b" in ids
            assert ids["lightonocr-3-1b"]["tandem"]["capabilities"]["vision"] is True

            # 2) POST /v1/ocr JSON with tok_all
            st, h, out = px.post("/v1/ocr", {
                "model": "lightonocr-3-4b",
                "document": {"type": "image_url", "image_url": "data:image/png;base64,iVBORw0KGgo="},
            }, bearer(tok_all))
            assert st == 200, (st, out)
            assert h.get("X-Tandem-Backend") == "ocr"
            # Verify client bearer token was NOT leaked upstream
            last_req = up.seen[-1]
            assert "authorization" not in last_req["headers"]

            # 3) POST /v1/ocr multipart/form-data binary PDF upload with tok_one
            boundary = "----TandemOcrTestBoundary"
            pdf_bytes = b"%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF\n"
            mp_body = (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="model"\r\n\r\n'
                f"lightonocr-3-1b\r\n"
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="file"; filename="doc.pdf"\r\n'
                f"Content-Type: application/pdf\r\n\r\n"
            ).encode("utf-8") + pdf_bytes + f"\r\n--{boundary}--\r\n".encode("utf-8")
            st, h, out = _raw_req(px, "POST", "/v1/ocr", mp_body, {
                "Authorization": f"Bearer {tok_one}",
                "Content-Type": f"multipart/form-data; boundary={boundary}",
            })
            assert st == 200, (st, out)
            assert up.seen[-1]["body"] == mp_body
            assert f"boundary={boundary}" in up.seen[-1]["headers"]["content-type"]

            # 4) Token model allowlist enforced on JSON, multipart, and unload-all
            assert px.post("/v1/ocr", {"model": "lightonocr-3-4b"}, bearer(tok_one))[0] == 403
            mp_bad = mp_body.replace(b"lightonocr-3-1b", b"lightonocr-3-4b")
            assert _raw_req(px, "POST", "/v1/ocr", mp_bad, {
                "Authorization": f"Bearer {tok_one}",
                "Content-Type": f"multipart/form-data; boundary={boundary}",
            })[0] == 403
            assert px.post("/v1/ocr/unload", {"all": True}, bearer(tok_one))[0] == 403

            # 5) OpenAI /v1/chat/completions to OCR model also records in ocr_events
            st, chat_out = j(px.post("/v1/chat/completions", {
                "model": "lightonocr-3-1b",
                "messages": [{"role": "user", "content": "OCR this"}],
            }, bearer(tok_all)))
            assert st == 200, chat_out

            # Flush ledger writer so SQLite queries observe every row
            px.svc.ledger.flush()

            # 6) GET /v1/ocr/metrics as owner: sees all 3 OCR events across 2 tokens & 2 models
            st, m_own = j(px.get("/v1/ocr/metrics?range=24h", own))
            assert st == 200, m_own
            assert m_own["totals"]["documents"] == 3, m_own["totals"]
            assert m_own["totals"]["pages"] == 4, m_own["totals"]       # 1 (json) + 2 (pdf) + 1 (chat)
            assert m_own["totals"]["cold_starts"] == 1
            tok_labels = {t["token_label"]: t for t in m_own["by_token"]}
            assert "scanner-bot" in tok_labels and "ops-1b-only" in tok_labels
            assert tok_labels["scanner-bot"]["documents"] == 2
            assert tok_labels["ops-1b-only"]["pages"] == 2
            models_agg = {m["model"]: m for m in m_own["by_model"]}
            assert models_agg["lightonocr-3-1b"]["pages"] == 3
            assert models_agg["lightonocr-3-4b"]["pages"] == 1
            assert len(m_own["recent"]) == 3

            # Role scoping: ops sees ONLY ops-1b-only, viewer sees 0
            st, m_ops = j(px.get("/v1/ocr/metrics?range=24h", ops))
            assert st == 200 and m_ops["totals"]["documents"] == 1, m_ops
            assert [t["token_label"] for t in m_ops["by_token"]] == ["ops-1b-only"]
            st, m_view = j(px.get("/v1/ocr/metrics?range=24h", view))
            assert st == 200 and m_view["totals"]["documents"] == 0, m_view

            # 7) Prometheus /metrics includes OCR families
            st, _, prom = px.get("/metrics", own)
            assert st == 200
            prom_s = prom.decode("utf-8", "replace")
            assert "qse_ocr_requests_total" in prom_s
            assert "qse_ocr_pages_total" in prom_s
            assert "qse_ocr_tokens_total" in prom_s

            # 8) GET / PUT /v1/ocr/config role enforcement
            assert px.get("/v1/ocr/config", view)[0] == 200
            assert _put_json(px, "/v1/ocr/config", {"gateway": {"max_loaded": 3}}, view)[0] == 403
            st, cfg_out = j(_put_json(px, "/v1/ocr/config", {
                "gateway": {"max_loaded": 3, "idle_timeout_s": 1800},
                "models": {"lightonocr-3-1b": {"dpi": 240}},
            }, ops))
            assert st == 200, cfg_out
            assert cfg_out["gateway"]["max_loaded"] == 3
            assert cfg_out["models"]["lightonocr-3-1b"]["dpi"] == 240

            # 9) Multi-model compose routes: profiles, sync, async + deduplicated result metrics, DELETE, allowlists
            assert px.get("/v1/ocr/profiles", bearer(tok_all))[0] == 200
            # Restricted token allowed only lightonocr-3-1b -> rejected on multi-model JSON, multipart, & omitted models
            assert px.post("/v1/ocr/compose", {"models": ["lightonocr-3-1b", "lightonocr-3-4b"]}, bearer(tok_one))[0] == 403
            assert px.post("/v1/ocr/compose", {}, bearer(tok_one))[0] == 403
            mp_comp_bad = mp_body.replace(b'name="model"\r\n\r\nlightonocr-3-1b', b'name="models"\r\n\r\n["lightonocr-3-1b","lightonocr-3-4b"]')
            assert _raw_req(px, "POST", "/v1/ocr/compose", mp_comp_bad, {
                "Authorization": f"Bearer {tok_one}",
                "Content-Type": f"multipart/form-data; boundary={boundary}",
            })[0] == 403
            # Sync compose with allowed model succeeds and records 1 event
            st, sync_c = j(px.post("/v1/ocr/compose", {"models": ["lightonocr-3-1b"]}, bearer(tok_one)))
            assert st == 200 and sync_c["id"] == "sync-1", (st, sync_c)
            # Async submit returns 202 (not recorded as a completed document); polling /result twice records ONCE
            st, as_c = j(px.post("/v1/ocr/compose?async=true", {"models": ["lightonocr-3-1b", "lightonocr-3-4b"]}, bearer(tok_all)))
            assert st == 202 and as_c["id"] == "job-1", (st, as_c)
            assert px.get("/v1/ocr/compose/job-1", bearer(tok_all))[0] == 200
            assert px.get("/v1/ocr/compose/job-1/result", bearer(tok_all))[0] == 200
            assert px.get("/v1/ocr/compose/job-1/result", bearer(tok_all))[0] == 200
            st_del, _, del_raw = _raw_req(px, "DELETE", "/v1/ocr/compose/job-1", b"", bearer(tok_all))
            assert st_del == 200 and json.loads(del_raw)["status"] == "cancelled"
            px.svc.ledger.flush()
            st, m_after = j(px.get("/v1/ocr/metrics?range=24h", own))
            assert st == 200
            # Prior 3 events + 1 sync compose + 1 deduplicated async compose = 5 total documents
            assert m_after["totals"]["documents"] == 5, m_after["totals"]

            # 10) Path traversal rejected
            assert px.get("/v1/ocr/../health", own)[0] in (400, 403, 404)
    return "proxy, multipart, token limits, ocr_events ledger, Prometheus, and config RBAC verified"


def test_ocr_not_configured():
    with Proxy(env=ON) as px:
        px.sync()
        make("own", "owner")
        own = sign_in(px, "own")
        st, out = j(px.get("/v1/ocr/status", own))
        assert st == 404 and out["error"]["code"] == "ocr_not_configured", (st, out)
    return "404 ocr_not_configured when no OCR backend is registered"


if __name__ == "__main__":
    run(globals())
