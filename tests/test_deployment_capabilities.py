"""Placement uses each engine's current profile and preserves legacy planning."""

import json
from pathlib import Path
import sys
import time
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from proxy import capabilities, nodesource, placement
from tools import contract_check
from scriptmode import run


def snapshot(vision=True):
    return dict(version="1.0", ready=True, profile="bf16", generation="a", sampled_at=time.time(),
                features=dict(vision=vision), hardware=dict(backend="cpu", pool="host"),
                limits=dict(context=8192, slots=2))


def source(doc):
    def fetch(url, key, timeout):
        assert url.endswith("/v1/capabilities")
        return (404, b"") if doc is None else (200, json.dumps(doc).encode())
    probe = nodesource.EngineProbe(dict(id="local", kind="tandemllm", url="http://localhost:8000/v1"),
                                   fetch=fetch)
    return SimpleNamespace(engines=lambda: [probe], status=lambda: ("ok", None), version=lambda: "1")


def test_plan_and_refresh():
    profile = snapshot()
    nodes = [(dict(id=k, alias=k, transport="local", drain=False), source(d))
             for k, d in (("a", profile), ("b", snapshot(False)), ("old", None))]
    fleet = SimpleNamespace(ensure_local=lambda: None, sources=lambda: nodes, deployments=lambda: [])
    planner = placement.Planner(fleet)
    body = dict(model="tiny", pack="bf16", ctx=4096, requires=["vision"])
    est = dict(total_gb=1, budget_gb=10, available_gb=8, floor_gb=1, parts=[], fits=True)
    with patch.object(planner, "_estimate", return_value=(est, None, "engine")), \
            patch.object(planner, "_split", return_value={}):
        a, b, old = planner.plan(body, time.time())["nodes"]
        root = str(Path(__file__).resolve().parents[1] / "contracts/fleet-v1")
        schema = contract_check.load("placement", root)["properties"]["nodes"]["items"]
        for node in (a, b, old):
            assert not contract_check.validate(node, schema, root=root)
        assert not contract_check.validate(body, contract_check.load("placement-request", root), root=root)
        assert a["fits"] and a["capabilities"]["features"]["vision"]
        assert not b["fits"] and b["reason"] == "vision unavailable"
        assert not old["fits"] and old["capabilities"]["features"]["vision"] is None
        profile["generation"] = "b"
        stale = planner.plan(dict(body, generations={"a": "a"}), time.time())["nodes"][0]
        assert not stale["fits"] and "stale" in stale["reason"]
        assert all(n["fits"] for n in planner.plan(dict(body, requires=[]), time.time())["nodes"])


def test_missing_or_expired_limits():
    sel = dict(profile="bf16", slots=1, window=8192)
    for doc in (dict(snapshot(), sampled_at=0), dict(snapshot(), version="2"),
                dict(snapshot(), limits={}), dict(snapshot(), ready=False), dict(snapshot(), profile="old")):
        assert capabilities.resolve(source(doc), sel, ["vision"], time.time())[1]


if __name__ == "__main__":
    run(globals())
