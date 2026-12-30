"""Omni capability resolution (`audio_in`, `audio_out`, `tts`) and canonical profile matching."""

from __future__ import annotations

import json
from pathlib import Path
import sys
import time
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from proxy import capabilities, nodesource, placement  # noqa: E402
from tools import contract_check  # noqa: E402


def _source(*docs):
    probes = []
    for i, doc in enumerate(docs):
        def _mk(d):
            def fetch(url, key, timeout):
                assert url.endswith("/v1/capabilities")
                return (404, b"") if d is None else (200, json.dumps(d).encode())
            return fetch
        probes.append(nodesource.EngineProbe(
            {"id": f"eng-{i}", "kind": "tandemllm", "url": f"http://127.0.0.1:{8100 + i}/v1"},
            fetch=_mk(doc),
        ))
    return SimpleNamespace(engines=lambda: probes, status=lambda: ("up", "up"), version=lambda: "1.0")


def test_omni_features_and_canonical_profile_matching():
    assert set(capabilities.FEATURES) == {
        "vision", "speculation", "graphs", "audio_in", "audio_out", "tts",
    }
    now = time.time()
    doc = {
        "version": "1.0",
        "ready": True,
        "profile": "Qwen2.5_Omni_7B-Q4",
        "model": "qwen2.5-omni-7b",
        "generation": "gen-omni-1",
        "sampled_at": now,
        "features": {
            "vision": True, "speculation": False, "graphs": True,
            "audio_in": True, "audio_out": True, "tts": True,
        },
        "hardware": {"backend": "vulkan", "pool": "device"},
        "limits": {"context": 32768, "slots": 4},
    }
    # 1. Exact profile match
    res, err = capabilities.resolve(
        _source(doc),
        {"profile": "Qwen2.5_Omni_7B-Q4", "model": "qwen2.5-omni-7b", "window": 8192, "slots": 2},
        ["vision", "audio_in", "audio_out", "tts"],
        now,
        generation="gen-omni-1",
    )
    assert err is None
    assert res["backend"] == "vulkan" and res["pool"] == "device"
    assert res["features"]["audio_in"] is True
    assert res["features"]["audio_out"] is True
    assert res["features"]["tts"] is True

    # 2. Canonical normalized slug match on profile (case + punctuation normalization)
    res2, err2 = capabilities.resolve(
        _source(doc),
        {"profile": "qwen2-5-omni-7b-q4", "window": 8192, "slots": 1},
        ["audio_in", "tts"],
        now,
    )
    assert err2 is None and res2["features"]["tts"] is True

    # 3. Canonical match against selection["model"]
    res3, err3 = capabilities.resolve(
        _source(doc),
        {"profile": "default", "model": "Qwen2.5 Omni 7B", "window": 8192, "slots": 1},
        ["audio_out"],
        now,
    )
    assert err3 is None and res3["features"]["audio_out"] is True

    # 4. Strict freshness (>30s), generation mismatch, ready=False, and ambiguity still rejected
    _, err_stale = capabilities.resolve(
        _source(dict(doc, sampled_at=now - 31)),
        {"profile": "Qwen2.5_Omni_7B-Q4", "window": 4096, "slots": 1},
        ["tts"], now,
    )
    assert err_stale == "stale deployment capabilities"

    _, err_gen = capabilities.resolve(
        _source(doc),
        {"profile": "Qwen2.5_Omni_7B-Q4", "window": 4096, "slots": 1},
        ["tts"], now, generation="other-gen",
    )
    assert err_gen == "stale deployment capabilities"

    _, err_unready = capabilities.resolve(
        _source(dict(doc, ready=False)),
        {"profile": "Qwen2.5_Omni_7B-Q4", "window": 4096, "slots": 1},
        ["tts"], now,
    )
    assert err_unready == "deployment unavailable"

    # Ambiguous: two probes matching same canonical slug
    _, err_ambig = capabilities.resolve(
        _source(doc, dict(doc, generation="gen-omni-2")),
        {"profile": "qwen2-5-omni-7b-q4", "window": 4096, "slots": 1},
        ["tts"], now,
    )
    assert err_ambig == "deployment capabilities unknown"


def test_placement_validates_omni_requires_against_fleet_schemas():
    now = time.time()
    omni_doc = {
        "version": "1.0", "ready": True, "profile": "omni-q4", "generation": "g1",
        "sampled_at": now,
        "features": {"vision": True, "speculation": False, "graphs": True,
                     "audio_in": True, "audio_out": True, "tts": True},
        "hardware": {"backend": "vulkan", "pool": "device"},
        "limits": {"context": 32768, "slots": 4},
    }
    text_only_doc = {
        "version": "1.0", "ready": True, "profile": "omni-q4", "generation": "g2",
        "sampled_at": now,
        "features": {"vision": False, "speculation": True, "graphs": True,
                     "audio_in": False, "audio_out": False, "tts": False},
        "hardware": {"backend": "cuda", "pool": "unified"},
        "limits": {"context": 32768, "slots": 4},
    }
    nodes = [
        ({"id": "n-omni", "alias": "OmniNode", "transport": "lan", "drain": False}, _source(omni_doc)),
        ({"id": "n-text", "alias": "TextNode", "transport": "lan", "drain": False}, _source(text_only_doc)),
    ]
    fleet = SimpleNamespace(ensure_local=lambda: None, sources=lambda: nodes, deployments=lambda: [])
    planner = placement.Planner(fleet)
    body = {"model": "omni-7b", "pack": "omni-q4", "ctx": 8192,
            "requires": ["audio_in", "audio_out", "tts"]}
    est = {"total_gb": 10, "budget_gb": 30, "available_gb": 24, "floor_gb": 2, "parts": [], "fits": True}
    with patch.object(planner, "_estimate", return_value=(est, None, "engine")), \
            patch.object(planner, "_split", return_value={}):
        plan = planner.plan(body, now)

    fleet_root = str(ROOT / "contracts/fleet-v1")
    req_errs = contract_check.validate(body, contract_check.load("placement-request", fleet_root),
                                       root=fleet_root)
    assert not req_errs, req_errs
    node_schema = contract_check.load("placement", fleet_root)["properties"]["nodes"]["items"]
    for n in plan["nodes"]:
        errs = contract_check.validate(n, node_schema, root=fleet_root)
        assert not errs, errs

    n_omni, n_text = plan["nodes"]
    assert n_omni["fits"] is True and n_omni["capabilities"]["features"]["tts"] is True
    assert n_text["fits"] is False and n_text["reason"] == "audio_in unavailable"


def test_capabilities_device_free_bytes_fusion_and_zero_preservation():
    """HAL VRAM reading from /v1/capabilities honours capacity.device_free_bytes (including 0)
    without ever inventing free = total."""
    gib = 1024 ** 3
    now = time.time()
    host = {
        "memory": {"total_bytes": 64 * gib, "available_bytes": 40 * gib, "used_bytes": 24 * gib,
                   "swap_total_bytes": 0, "swap_used_bytes": 0, "unified": False},
        "cpu": {"count": 8, "utilization": 0.1, "load": [0.1, 0.1, 0.1]},
        "gpus": [{"index": 0, "name": "Intel Arc Pro B70", "vendor": "Intel", "driver": "xe",
                  "source": "drm-sysfs", "pci_bus_id": "0000:0a:00.0",
                  "memory_unified": False, "memory_total_bytes": None, "memory_used_bytes": None}],
        "disks": [], "fs": [], "net": [],
    }
    for free_bytes, exp_free_gib, exp_used_gib in ((12 * gib, 12.0, 20.0), (0, 0.0, 32.0)):
        def _fetch(url, key, timeout, fb=free_bytes):
            if url.endswith("/v1/capabilities"):
                return 200, json.dumps({
                    "version": "1.0", "ready": True, "profile": "omni-q4", "generation": "g1",
                    "sampled_at": now,
                    "features": {"vision": True, "audio_in": True, "audio_out": True, "tts": True},
                    "hardware": {"backend": "vulkan", "pool": "device",
                                 "device": "Intel(R) Graphics (BMG G31)",
                                 "total_bytes": 32 * gib},
                    "capacity": {"device_free_bytes": fb},
                }).encode()
            return 404, b""
        local = nodesource.LocalNode(hosts=lambda: host, fetch=_fetch, run=lambda argv: None)
        local.sync([{"id": "omni", "kind": "tandemllm", "url": "http://127.0.0.1:8124/v1"}])
        mem = local.memory(now)
        assert mem["vram_total"] == 32.0
        assert mem["vram_available"] == exp_free_gib
        assert mem["vram_used"] == exp_used_gib
