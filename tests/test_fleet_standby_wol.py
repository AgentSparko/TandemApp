"""On-demand node standby policy, Wake-on-LAN magic packets, SQLite additive migration,
alert suppression/auto-resolution, and contract validation.
"""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import sys
import tempfile
from types import SimpleNamespace

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from proxy import app as proxy_app  # noqa: E402
from proxy import config as config_mod  # noqa: E402
from proxy import fleet as fleet_mod  # noqa: E402
from proxy import fleetstore, fleetwatch, nodesource  # noqa: E402
from proxy_util import Proxy, owner  # noqa: E402
import test_fleet as tf  # noqa: E402
from tools import contract_check  # noqa: E402

CONTRACT = os.path.join(ROOT, "contracts", "fleet-v1")


def _ok(obj: dict, name: str) -> dict:
    errs = contract_check.validate(obj, contract_check.load(name, CONTRACT), root=CONTRACT)
    assert not errs, (name, errs[:5])
    return obj


def test_sqlite_migration_adds_availability_policy_and_wol_mac():
    d = tempfile.mkdtemp(prefix="cfg-wol-")
    try:
        db_path = os.path.join(d, "config.sqlite3")
        # Seed a legacy schema without availability_policy or wol_mac columns.
        conn = sqlite3.connect(db_path)
        conn.executescript("""
            CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
            INSERT INTO meta(key, value) VALUES ('schema_version', '1');
            CREATE TABLE nodes (
              id TEXT PRIMARY KEY, alias TEXT NOT NULL, colour INTEGER NOT NULL,
              icon TEXT NOT NULL DEFAULT 'desk', tags TEXT NOT NULL DEFAULT '[]',
              class TEXT NOT NULL DEFAULT 'spark', hw TEXT, dmi TEXT, serial TEXT,
              transport TEXT NOT NULL DEFAULT 'lan', endpoint TEXT NOT NULL, address TEXT,
              trust TEXT NOT NULL DEFAULT '{}', owner TEXT, lease_end_ms INTEGER,
              cost_per_hour REAL, added_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
            );
            INSERT INTO nodes(id, alias, colour, endpoint, address, added_at, updated_at)
            VALUES ('n-legacy', 'Box-1', 1, '', '198.51.100.42', 1000, 1000);
        """)
        conn.commit()
        conn.close()

        cfg = config_mod.ConfigDB(db_path).open()
        try:
            row = cfg.node("n-legacy")
            assert row is not None
            assert row["availability_policy"] == "always_on"
            assert row["wol_mac"] is None
            updated = cfg.update_node("n-legacy", {
                "availability_policy": "on_demand",
                "wol_mac": "AA:BB:CC:DD:EE:FF",
            })
            assert updated["availability_policy"] == "on_demand"
            assert updated["wol_mac"] == "AA:BB:CC:DD:EE:FF"
        finally:
            cfg.close()
    finally:
        shutil.rmtree(d, ignore_errors=True)


def test_wol_magic_packet_and_broadcast_targets():
    pkt = fleet_mod.wol_packet("aa:bb:cc:dd:ee:ff")
    assert len(pkt) == 102
    assert pkt[:6] == b"\xff" * 6
    assert pkt[6:] == bytes.fromhex("aabbccddeeff") * 16

    sent = []

    class FakeSock:
        def __enter__(self): return self
        def __exit__(self, *a): pass
        def setsockopt(self, lvl, opt, val):
            self.bcast = val
        def sendto(self, data, addr):
            sent.append((data, addr))

    targets = fleet_mod.send_wol("AA:BB:CC:DD:EE:FF", node_ip="198.51.100.42",
                                 sock_factory=FakeSock)
    assert targets == ["255.255.255.255:9", "198.51.100.255:9"]
    assert len(sent) == 2
    assert all(p == pkt for p, _ in sent)
    assert [addr for _, addr in sent] == [("255.255.255.255", 9), ("198.51.100.255", 9)]

    with pytest.raises(ValueError):
        fleet_mod.wol_packet("not-a-mac")


def test_node_standby_view_patch_and_wake_route():
    root = tf.fake_root()
    try:
        with Proxy() as px:
            now = tf.T0
            local = nodesource.LocalNode(hosts=lambda: tf.host(), root=root, clock=lambda: now)
            fl = fleet_mod.Fleet(px.svc, local, clock=lambda: now,
                                 store=fleetstore.Store(os.path.join(px.dir, "fleet.sqlite3"),
                                                        clock=lambda: now).open())
            proxy_app.STATE["fleet"] = fl
            fl.ensure_local()

            # Register a remote workstation node (unreachable / offline)
            fl.cfg.add_node({
                "id": "n-workstation", "alias": "Workstation-B70", "hw": "Intel Arc Pro B70",
                "dmi": "Generic Workstation", "serial": "WS-001", "transport": "lan",
                "endpoint": "", "address": "198.51.100.42", "trust": {},
            })
            # Default: always_on -> status "off", expected_offline False
            st, node = fl.handle("GET", "/v1/fleet/nodes/n-workstation", {}, None, who="admin")
            assert st == 200
            _ok(node, "node")
            assert node["availability_policy"] == "always_on"
            assert node["wol_mac"] is None
            assert node["expected_offline"] is False
            assert node["status"] == "off"

            # Wake without wol_mac -> 409 no_wol_mac
            st, err = fl.handle("POST", "/v1/fleet/nodes/n-workstation/wake", {}, {}, who="admin")
            assert st == 409 and err["error"]["type"] == "no_wol_mac"

            # Invalid availability_policy or invalid MAC -> 400
            st, _ = fl.handle("PATCH", "/v1/fleet/nodes/n-workstation", {},
                              {"availability_policy": "sleepy"}, who="admin")
            assert st == 400
            st, _ = fl.handle("PATCH", "/v1/fleet/nodes/n-workstation", {},
                              {"wol_mac": "ZZ:BB:CC:DD:EE:FF"}, who="admin")
            assert st == 400

            # PATCH to on_demand + valid MAC (lowercased input normalized to uppercase)
            st, patched = fl.handle("PATCH", "/v1/fleet/nodes/n-workstation", {},
                                    {"availability_policy": "on_demand",
                                     "wol_mac": "de:ad:be:ef:00:01"}, who="admin")
            assert st == 200
            _ok(patched, "node")
            assert patched["availability_policy"] == "on_demand"
            assert patched["wol_mac"] == "DE:AD:BE:EF:00:01"
            assert patched["expected_offline"] is True
            assert patched["status"] == "standby"
            assert patched["status_text"] == "standby (on-demand host offline)"

            # GET /v1/fleet/nodes and /v1/fleet/topology validate with standby node + gpus summary
            st, nodes_doc = fl.handle("GET", "/v1/fleet/nodes", {}, None, who="admin")
            assert st == 200
            _ok(nodes_doc, "nodes")
            st, topo_doc = fl.handle("GET", "/v1/fleet/topology", {}, None, who="admin")
            assert st == 200
            _ok(topo_doc, "topology")

            # POST /v1/fleet/nodes/{id}/wake sends WoL magic packet and logs fleet event
            woken = []
            fl.wol_sender = lambda mac, node_ip=None: woken.append((mac, node_ip)) or ["255.255.255.255:9"]
            st, wake_res = fl.handle("POST", "/v1/fleet/nodes/n-workstation/wake", {}, {}, who="operator")
            assert st == 200
            assert wake_res == {"ok": True, "node": "n-workstation", "mac": "DE:AD:BE:EF:00:01"}
            assert woken == [("DE:AD:BE:EF:00:01", "198.51.100.42")]
            evs = fl.store.events(node="n-workstation")
            assert any("Wake-on-LAN" in e["text"] for e in evs)

            # Clear wol_mac via PATCH null
            st, cleared = fl.handle("PATCH", "/v1/fleet/nodes/n-workstation", {},
                                    {"wol_mac": None}, who="admin")
            assert st == 200 and cleared["wol_mac"] is None

            # Verify HTTP route POST /v1/fleet/nodes/{id}/wake and fleet_summary standby handling
            st, _ = fl.handle("PATCH", "/v1/fleet/nodes/n-workstation", {},
                              {"wol_mac": "AA:11:22:33:44:55"}, who="admin")
            assert st == 200
            st_http, wake_http = tf.send(px, "POST", "/v1/fleet/nodes/n-workstation/wake", {})
            assert st_http == 200 and wake_http["ok"] is True
            assert wake_http["mac"] == "AA:11:22:33:44:55"
            st_sum, summary = fl.handle("GET", "/v1/fleet/summary", {}, None, who="admin")
            assert st_sum == 200 and summary["primary_reason"] is None
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_fleetwatch_suppresses_and_autoresolves_alerts_for_on_demand_standby():
    d = tempfile.mkdtemp(prefix="watch-standby-")
    try:
        clock = [1000.0]
        store = fleetstore.Store(os.path.join(d, "fleet.sqlite3"), clock=lambda: clock[0]).open()
        watch = fleetwatch.Watch(store, clock=lambda: clock[0], log=lambda m: None)

        def reading(status, expected_offline, eng_state="down"):
            return {
                "nodes": [{
                    "id": "n-ws", "alias": "Workstation",
                    "status": status,
                    "status_text": "standby (on-demand host offline)" if expected_offline else "offline",
                    "expected_offline": expected_offline,
                    "temp": None, "throttle": None, "mem_avail": None, "disk": None,
                    "version": None, "engine_version": None, "lease_left": None, "lease_end": None,
                    "engines": [{"id": "eng-ws", "label": "WS Engine", "state": eng_state,
                                 "error": "unreachable", "restarts": 0, "job": None}],
                }],
                "host": {"may_sleep": False},
                "deployments": None,
            }

        # 1. On-demand node in standby: observe across > 120s -> ZERO alerts, ZERO err events!
        for step in (0, 15, 40, 80, 130):
            clock[0] = 1000.0 + step
            watch.observe(clock[0], reading("standby", True))
        assert watch.alerts() == []
        evs = store.events(node="n-ws")
        assert all(e.get("severity") != "err" for e in evs)

        # 2. Switch to always_on while offline -> node-down and engine-down MUST fire!
        clock[0] = 2000.0
        watch.observe(clock[0], reading("off", False))
        clock[0] = 2070.0
        watch.observe(clock[0], reading("off", False))
        firing_ids = {a["id"] for a in watch.alerts()}
        assert "node-down:n-ws" in firing_ids
        assert "engine-down:eng-ws" in firing_ids

        # 3. Switch back to on_demand (standby) -> both firing alerts auto-resolve immediately!
        clock[0] = 2080.0
        watch.observe(clock[0], reading("standby", True))
        assert watch.alerts() == []
        resolved = [e for e in store.events(node="n-ws") if e.get("severity") == "resolved"]
        assert len(resolved) >= 2
        assert all("standby" in (e.get("detail") or "") for e in resolved)
    finally:
        shutil.rmtree(d, ignore_errors=True)


def test_sqlite_concurrent_open_migration_no_race():
    """Eight concurrent ConfigDB startups opening a legacy schema DB simultaneously must
    serialize DDL + ALTER TABLE inside BEGIN IMMEDIATE without duplicate-column errors."""
    import threading

    d = tempfile.mkdtemp(prefix="cfg-race-")
    try:
        db_path = os.path.join(d, "config.sqlite3")
        conn = sqlite3.connect(db_path)
        conn.executescript("""
            CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
            INSERT INTO meta(key, value) VALUES ('schema_version', '1');
            CREATE TABLE backends (
              id TEXT PRIMARY KEY, kind TEXT NOT NULL, label TEXT, url TEXT NOT NULL,
              enabled INTEGER NOT NULL DEFAULT 1, models_mode TEXT NOT NULL DEFAULT 'discover',
              models TEXT NOT NULL DEFAULT '[]', fallback TEXT NOT NULL DEFAULT '[]',
              max_inflight INTEGER NOT NULL DEFAULT 64, timeouts TEXT NOT NULL DEFAULT '{}',
              inject_usage INTEGER, harness TEXT NOT NULL DEFAULT '{}',
              created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT
            );
            CREATE TABLE models (
              backend_id TEXT NOT NULL, model_id TEXT NOT NULL,
              public_id TEXT, enabled INTEGER NOT NULL DEFAULT 1, present INTEGER NOT NULL DEFAULT 1,
              source TEXT NOT NULL, discovered_at INTEGER, context_length INTEGER,
              price_input REAL, price_cached_input REAL, price_cache_write REAL, price_output REAL,
              currency TEXT, price_updated_at INTEGER, fallback TEXT,
              PRIMARY KEY (backend_id, model_id)
            );
            CREATE TABLE audit (
              id INTEGER PRIMARY KEY, ts_ms INTEGER NOT NULL, who TEXT, action TEXT NOT NULL,
              object TEXT NOT NULL, object_id TEXT, fields TEXT
            );
            CREATE TABLE nodes (
              id TEXT PRIMARY KEY, alias TEXT NOT NULL, colour INTEGER NOT NULL,
              icon TEXT NOT NULL DEFAULT 'desk', tags TEXT NOT NULL DEFAULT '[]',
              class TEXT NOT NULL DEFAULT 'spark', hw TEXT, dmi TEXT, serial TEXT,
              transport TEXT NOT NULL DEFAULT 'lan', endpoint TEXT NOT NULL, address TEXT,
              trust TEXT NOT NULL DEFAULT '{}', owner TEXT, lease_end_ms INTEGER,
              cost_per_hour REAL, added_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
            );
        """)
        conn.commit()
        conn.close()

        n_threads = 8
        barrier = threading.Barrier(n_threads)
        errors: list[Exception] = []
        opened: list[config_mod.ConfigDB] = []
        lock = threading.Lock()

        def worker():
            try:
                barrier.wait(timeout=5.0)
                cfg = config_mod.ConfigDB(db_path).open()
                with lock:
                    opened.append(cfg)
            except Exception as exc:                                 # noqa: BLE001
                with lock:
                    errors.append(exc)

        threads = [threading.Thread(target=worker) for _ in range(n_threads)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=15.0)
        try:
            assert errors == [], f"concurrent ConfigDB.open failed: {errors!r}"
            assert len(opened) == n_threads
            # Verify every ADDED column exists after concurrent migration
            c = opened[0]._conn
            for table, col, _ in config_mod.ADDED:
                cols = {r[1] for r in c.execute(f"PRAGMA table_info({table})")}
                assert col in cols, (table, col)
        finally:
            for cfg in opened:
                cfg.close()
    finally:
        shutil.rmtree(d, ignore_errors=True)


def test_wol_directed_broadcast_from_local_netmask_and_proc_route():
    """send_wol derives directed broadcast from local interface prefix/netmask (or Linux
    /proc/net/route) before falling back to /24."""
    import ipaddress
    import socket
    import struct

    sent = []

    class FakeSock:
        def __enter__(self): return self
        def __exit__(self, *a): pass
        def setsockopt(self, lvl, opt, val): pass
        def sendto(self, data, addr):
            sent.append(addr)

    # 1. /16 local subnet -> 10.20.255.255 (NOT /24 10.20.30.255!)
    ifaddrs_16 = {
        "eth0": [SimpleNamespace(family=socket.AF_INET, address="10.20.1.5", netmask="255.255.0.0")],
    }
    sent.clear()
    targets = fleet_mod.send_wol("AA:BB:CC:DD:EE:FF", node_ip="10.20.30.42",
                                 sock_factory=FakeSock, ifaddrs=ifaddrs_16, proc_route="")
    assert targets == ["255.255.255.255:9", "10.20.255.255:9"]
    assert sent == [("255.255.255.255", 9), ("10.20.255.255", 9)]

    # 2. /23 local subnet -> 192.168.1.255
    ifaddrs_23 = {
        "en0": [SimpleNamespace(family=socket.AF_INET, address="192.168.0.10", netmask="255.255.254.0")],
    }
    sent.clear()
    targets2 = fleet_mod.send_wol("AA:BB:CC:DD:EE:FF", node_ip="192.168.0.99",
                                  sock_factory=FakeSock, ifaddrs=ifaddrs_23, proc_route="")
    assert targets2 == ["255.255.255.255:9", "192.168.1.255:9"]

    # 3. Linux /proc/net/route fallback when ifaddrs is empty
    d = tempfile.mkdtemp(prefix="wol-route-")
    try:
        dest_hex = f"{struct.unpack('=I', ipaddress.IPv4Address('172.16.0.0').packed)[0]:08X}"
        mask_hex = f"{struct.unpack('=I', ipaddress.IPv4Address('255.255.240.0').packed)[0]:08X}"
        route_path = os.path.join(d, "route")
        with open(route_path, "w", encoding="utf-8") as f:
            f.write("Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n")
            f.write(f"eth0\t{dest_hex}\t00000000\t0001\t0\t0\t0\t{mask_hex}\t0\t0\t0\n")
        sent.clear()
        targets3 = fleet_mod.send_wol("AA:BB:CC:DD:EE:FF", node_ip="172.16.5.12",
                                      sock_factory=FakeSock, ifaddrs={}, proc_route=route_path)
        assert targets3 == ["255.255.255.255:9", "172.16.15.255:9"]
    finally:
        shutil.rmtree(d, ignore_errors=True)


def test_node_gpu_summary_schema_is_explicitly_typed():
    """contracts/fleet-v1/node.schema.json and nodes.schema.json enforce typed GPU summaries."""
    node_schema = contract_check.load("node", CONTRACT)
    nodes_schema = contract_check.load("nodes", CONTRACT)
    gpu_item = node_schema["properties"]["gpus"]["items"]
    assert gpu_item["additionalProperties"] is False
    for k in ("index", "name", "vendor", "driver", "source", "pci_bus_id",
              "vram_total_gib", "vram_used_gib", "vram_free_gib",
              "memory_unified", "memory_source", "util", "temp_c", "power_w"):
        assert k in gpu_item["properties"]
    assert nodes_schema["properties"]["nodes"]["items"]["properties"]["gpus"]["items"] == gpu_item
    assert not contract_check.validate({
        "index": 0, "name": "Intel Arc Pro B70", "vendor": "Intel", "driver": "xe",
        "source": "drm-sysfs", "pci_bus_id": "0000:0a:00.0",
        "vram_total_gib": 32.0, "vram_used_gib": 14.0, "vram_free_gib": 18.0,
        "memory_unified": False, "memory_source": "hal",
        "util": 55.0, "temp_c": 52.0, "power_w": 90.0,
    }, gpu_item, root=CONTRACT)
    assert contract_check.validate({"index": 0, "unknown_garbage": True}, gpu_item, root=CONTRACT)
