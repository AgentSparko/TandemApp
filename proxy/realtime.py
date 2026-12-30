"""Realtime WebSocket upgrade and transparent, bidirectional frame relay."""

from __future__ import annotations

import base64
import hashlib
import http.client
import secrets
import socket
import threading
import time
from urllib.parse import parse_qs


def _accept(key):
    digest = hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii"))
    return base64.b64encode(digest.digest()).decode("ascii")


def _upgrade(headers):
    return (headers.get("Upgrade", "").lower() == "websocket" and
            "upgrade" in (v.strip().lower() for v in headers.get("Connection", "").split(",")))


def connect(conn, path, headers):
    """Upgrade a fresh HTTP(S) connection. Hand back the socket at the first frame."""
    key = base64.b64encode(secrets.token_bytes(16)).decode("ascii")
    try:
        conn.request("GET", path, headers={**headers, "Connection": "Upgrade",
                     "Upgrade": "websocket", "Sec-WebSocket-Key": key, "Sec-WebSocket-Version": "13"})
        sock = conn.sock
        # A buffered HTTPResponse can swallow the first event sent with the 101.
        with sock.makefile("rb", buffering=0) as response:
            if response.readline(4096).split()[:2] != [b"HTTP/1.1", b"101"]:
                raise OSError("Realtime upgrade refused")
            h = http.client.parse_headers(response)
            if (not _upgrade(h) or h.get("Sec-WebSocket-Accept") != _accept(key)
                    or "Sec-WebSocket-Extensions" in h or "Sec-WebSocket-Protocol" in h):
                raise OSError("Invalid realtime upgrade")
        sock.settimeout(None)
        conn.sock = None
        return sock
    finally:
        conn.close()


def _tunnel(handler, upstream):
    handler.connection.settimeout(None)

    def pump(read, write):
        try:
            while data := read(65536):
                write(data)
        except (OSError, ValueError):
            pass
        finally:
            for peer in (upstream, handler.connection):
                try:
                    peer.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

    # Preserve bytes already read into the request handler's HTTP buffer.
    sender = threading.Thread(target=pump, args=(handler.rfile.read1, upstream.sendall), daemon=True)
    sender.start()
    pump(upstream.recv, handler.connection.sendall)
    sender.join(1)


def handle(handler, state):
    from proxy import canary, chatengine, deployments, route

    svc = state["svc"]
    if not svc.authorize(handler)[0]:
        return
    handler.close_connection = True
    h = handler.headers
    key = h.get("Sec-WebSocket-Key", "")
    try:
        valid = len(base64.b64decode(key, validate=True)) == 16
    except ValueError:
        valid = False
    if not valid or not _upgrade(h) or h.get("Sec-WebSocket-Version") != "13":
        return handler._json(400, {"error": {"message": "Expected a WebSocket upgrade"}})

    q = parse_qs(handler.path.partition("?")[2])
    model, backend = (q.get(k, [""])[0] for k in ("model", "backend"))
    try:
        if backend and not model:
            model = next((m for b, m in svc.table.tts_candidates() if b == backend), "")
            if not model:
                raise OSError("No speech model")
            dest = svc.restrict(route.Route(backend, model, model))
        else:
            dest = svc.resolve({"model": model}, handler.headers, path="/v1/audio/speech")
        if state.get("draining") or not dest.routable or (backend and backend != dest.backend):
            raise OSError("No serving route")
        ready, features = svc._call_destination(dest, state.get("fleet"), time.monotonic() + 4)
        if (not ready["ready"] or features.get("audio_in") is not True
                or features.get("tts", features.get("audio_out")) is not True
                or features.get("realtime_duplex") is False):
            raise OSError("Realtime unavailable")
        target = svc.cfg.backend(dest.backend)
        if not target or not target["enabled"]:
            raise OSError("Backend disabled")
        path = "/v1/realtime"
        conn, path = chatengine._conn(canary.engine_url(target["url"], path), 8)
        upstream = connect(conn, path, chatengine._headers(svc, target))
    except (route.NotFound, deployments.Refused, OSError, ValueError, http.client.HTTPException) as exc:
        if isinstance(exc, deployments.Refused) and exc.status == 403:
            return handler._json(403, exc.body())
        return handler._json(503, {"error": {"message": "Realtime backend is not ready"}})

    with upstream:
        handler.send_response(101, "Switching Protocols")
        handler.send_header("Connection", "Upgrade")
        handler.send_header("Upgrade", "websocket")
        handler.send_header("Sec-WebSocket-Accept", _accept(key))
        handler.end_headers()
        handler.wfile.flush()
        _tunnel(handler, upstream)
