"""Multi-vendor GPU support tests (Phase 6A): JSON schema sync, DRM sysfs (`xe`, `amdgpu`,
`i915`), mixed NVIDIA+DRM hosts, `/proc/<pid>/fdinfo` client deduplication, Apple IOKit,
and runtime-parameterized preflight (`cuda`, `vulkan`, `metal`, `cpu`).
"""

from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from proxy import hostcollect as hc  # noqa: E402
from proxy import preflight  # noqa: E402
from tools import contract_check  # noqa: E402

HOSTS_SCHEMA = contract_check.load("system")["properties"]["hosts"]


class Clock:
    def __init__(self, t: float = 1_000_000.0):
        self.t = t

    def __call__(self) -> float:
        return self.t


def _write(path: str, text: str) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(text)


def _base_proc(d: str) -> None:
    _write(os.path.join(d, "proc", "meminfo"),
           "MemTotal:       65536000 kB\nMemAvailable:   40000000 kB\n"
           "SwapTotal:       8000000 kB\nSwapFree:        8000000 kB\n")
    _write(os.path.join(d, "proc", "stat"),
           "cpu  100 0 50 800 50 0 0 0 0 0\nbtime 1700000000\n")
    _write(os.path.join(d, "proc", "diskstats"), "")
    _write(os.path.join(d, "proc", "net", "dev"), "Inter-|\n face |\n")


def _make_xe_b70(d: str, card: str = "card0", *, energy_uj: int = 1_000_000_000,
                 idle_ms: int = 10_000, act_freq: int = 2800) -> str:
    dev = os.path.join(d, "sys", "class", "drm", card, "device")
    _write(os.path.join(dev, "uevent"),
           "DRIVER=xe\nPCI_ID=8086:E223\nPCI_SLOT_NAME=0000:0a:00.0\n")
    _write(os.path.join(dev, "vendor"), "0x8086\n")
    _write(os.path.join(dev, "device"), "0xe223\n")
    # Put a fake BAR2 resource2 file to prove hostcollect NEVER infers VRAM size from BAR2.
    _write(os.path.join(dev, "resource2"), "0x0000000000000000 0x00000007ffffffff\n")
    os.makedirs(os.path.join(dev, "drm", "renderD128"), exist_ok=True)
    _write(os.path.join(dev, "tile0", "gt0", "freq0", "act_freq"), f"{act_freq}\n")
    _write(os.path.join(dev, "tile0", "gt0", "gtidle", "idle_residency_ms"), f"{idle_ms}\n")
    hw = os.path.join(dev, "hwmon", "hwmon4")
    _write(os.path.join(hw, "name"), "xe\n")
    _write(os.path.join(hw, "power1_cap"), "312000000\n")
    _write(os.path.join(hw, "energy1_input"), f"{energy_uj}\n")
    _write(os.path.join(hw, "temp2_label"), "pkg\n")
    _write(os.path.join(hw, "temp2_input"), "41000\n")
    _write(os.path.join(hw, "temp3_label"), "vram\n")
    _write(os.path.join(hw, "temp3_input"), "52000\n")
    return dev


def _validate_host(sample: dict) -> None:
    host_entry = dict(
        sample, id="local", label="box", source="local", url=None,
        backends=[], state="ok", error=None,
    )
    errs = contract_check.validate([host_entry], HOSTS_SCHEMA)
    assert not errs, errs[:5]


def test_dashboard_system_schema_allows_new_sources_and_gpu_metadata():
    p1 = os.path.join(ROOT, "contracts", "dashboard-v1", "system.schema.json")
    with open(p1) as f1:
        s1 = json.load(f1)
    gpu_props = s1["properties"]["hosts"]["items"]["properties"]["gpus"]["items"]["properties"]
    assert set(gpu_props["source"]["enum"]) == {
        "nvml", "nvidia-smi", "dcgm", "drm-sysfs", "iokit", "hal",
    }
    for field in ("vendor", "vendor_id", "device_id", "pci_bus_id", "driver",
                  "memory_source", "memory_pool"):
        assert field in gpu_props, field
    host_props = s1["properties"]["hosts"]["items"]["properties"]
    assert set(host_props["gpu_source"]["enum"]) == {
        "nvml", "nvidia-smi", "dcgm", "drm-sysfs", "iokit", "hal", "mixed", None,
    }


def test_drm_xe_b70_deltas_wrap_guard_and_no_bar2_vram():
    d = tempfile.mkdtemp(prefix="hc-xe-")
    try:
        _base_proc(d)
        dev = _make_xe_b70(d, energy_uj=1_000_000_000, idle_ms=10_000, act_freq=2800)
        # Virtual BMC card that must be ignored.
        ast = os.path.join(d, "sys", "class", "drm", "card1", "device")
        _write(os.path.join(ast, "uevent"), "DRIVER=ast\nPCI_ID=1A03:2000\nPCI_SLOT_NAME=0000:05:00.0\n")
        _write(os.path.join(ast, "vendor"), "0x1a03\n")
        _write(os.path.join(ast, "device"), "0x2000\n")

        clk = Clock(1_000_000.0)
        c = hc.HostCollector(
            proc=os.path.join(d, "proc"), sys_root=os.path.join(d, "sys"),
            psutil_mod=None, nvml_mod=None, smi="/no-such-nvidia-smi",
            lsof=None, ss=None, clock=clk, fast_period=1.0,
        )
        s1 = c.sample(force=True)
        _validate_host(s1)
        assert s1["gpu_source"] == "drm-sysfs"
        assert len(s1["gpus"]) == 1
        g1 = s1["gpus"][0]
        assert g1["name"] == "Intel Arc Pro B70"
        assert g1["source"] == "drm-sysfs"
        assert g1["memory_unified"] is False
        assert g1["memory_total_bytes"] is None
        assert g1["memory_used_bytes"] is None
        assert g1["power_w"] is None
        assert g1["utilization"] is None
        assert g1["power_limit_w"] == 312.0
        assert g1["temperature_c"] == 41.0
        assert g1["sm_clock_mhz"] == 2800.0
        assert s1["memory"]["unified"] is False

        # Tick 2: +5s, +450 J -> 90.0 W; +1000 ms idle out of 5000 ms -> 0.8 activity.
        clk.t += 5.0
        _write(os.path.join(dev, "hwmon", "hwmon4", "energy1_input"), "1450000000\n")
        _write(os.path.join(dev, "tile0", "gt0", "gtidle", "idle_residency_ms"), "11000\n")
        s2 = c.sample(force=True)
        _validate_host(s2)
        g2 = s2["gpus"][0]
        assert g2["power_w"] == 90.0
        assert g2["utilization"] == 0.8

        # Tick 3: counter wrap / reset -> power_w and utilization must become None (never negative).
        clk.t += 5.0
        _write(os.path.join(dev, "hwmon", "hwmon4", "energy1_input"), "50000000\n")
        _write(os.path.join(dev, "tile0", "gt0", "gtidle", "idle_residency_ms"), "100\n")
        s3 = c.sample(force=True)
        g3 = s3["gpus"][0]
        assert g3["power_w"] is None
        assert g3["utilization"] is None

        # Tick 4: zero dt -> safe None.
        _write(os.path.join(dev, "hwmon", "hwmon4", "energy1_input"), "90000000\n")
        _write(os.path.join(dev, "tile0", "gt0", "gtidle", "idle_residency_ms"), "200\n")
        s4 = c.sample(force=True)
        assert s4["gpus"][0]["power_w"] is None
        assert s4["gpus"][0]["utilization"] is None
    finally:
        shutil.rmtree(d, ignore_errors=True)


def test_drm_amdgpu_and_i915_and_fdinfo_client_dedup():
    d = tempfile.mkdtemp(prefix="hc-amd-")
    try:
        _base_proc(d)
        # AMD discrete GPU
        amd = os.path.join(d, "sys", "class", "drm", "card0", "device")
        _write(os.path.join(amd, "uevent"), "DRIVER=amdgpu\nPCI_ID=1002:744C\nPCI_SLOT_NAME=0000:03:00.0\n")
        _write(os.path.join(amd, "vendor"), "0x1002\n")
        _write(os.path.join(amd, "device"), "0x744c\n")
        _write(os.path.join(amd, "gpu_busy_percent"), "65\n")
        _write(os.path.join(amd, "mem_info_vram_total"), str(24 * 1024 ** 3) + "\n")
        _write(os.path.join(amd, "mem_info_vram_used"), str(6 * 1024 ** 3) + "\n")
        _write(os.path.join(amd, "pp_dpm_sclk"), "0: 500Mhz\n1: 2450Mhz *\n")
        _write(os.path.join(amd, "pp_dpm_mclk"), "0: 96Mhz\n1: 1249Mhz *\n")
        hw = os.path.join(amd, "hwmon", "hwmon1")
        _write(os.path.join(hw, "power1_average"), "215000000\n")
        _write(os.path.join(hw, "power1_cap"), "355000000\n")
        _write(os.path.join(hw, "temp1_label"), "edge\n")
        _write(os.path.join(hw, "temp1_input"), "63000\n")

        # Integrated i915 on root bus 0000:00:02.0 -> memory_unified True
        igpu = os.path.join(d, "sys", "class", "drm", "card1", "device")
        _write(os.path.join(igpu, "uevent"), "DRIVER=i915\nPCI_ID=8086:A780\nPCI_SLOT_NAME=0000:00:02.0\n")
        _write(os.path.join(igpu, "vendor"), "0x8086\n")
        _write(os.path.join(igpu, "device"), "0xa780\n")
        _write(os.path.join(d, "sys", "class", "drm", "card1", "gt_act_freq_mhz"), "1150\n")

        # Watched process 777 with duplicate FDs pointing to same drm-client-id=42 + second client 43
        pd = os.path.join(d, "proc", "777")
        _write(os.path.join(pd, "stat"),
               "777 (tengine_serve) S 1 0 0 0 0 0 0 0 0 0 100 50 0 0 0 0 0 0 1000 0 0\n")
        _write(os.path.join(pd, "status"), "Name:\ttengine_serve\nVmRSS:\t102400 kB\nThreads:\t8\n")
        _write(os.path.join(pd, "cmdline"), "tengine_serve\0")
        os.makedirs(os.path.join(pd, "fd"), exist_ok=True)
        _write(os.path.join(pd, "fdinfo", "5"),
               "drm-driver:\txe\ndrm-pdev:\t0000:0a:00.0\ndrm-client-id:\t42\n"
               "drm-resident-vram:\t512 MiB\ndrm-memory-vram:\t1024 MiB\n")
        _write(os.path.join(pd, "fdinfo", "6"),
               "drm-driver:\txe\ndrm-pdev:\t0000:0a:00.0\ndrm-client-id:\t42\n"
               "drm-resident-vram:\t512 MiB\n")
        _write(os.path.join(pd, "fdinfo", "7"),
               "drm-driver:\txe\ndrm-pdev:\t0000:0a:00.0\ndrm-client-id:\t43\n"
               "drm-memory-vram:\t128 MiB\n")

        clk = Clock(2_000_000.0)
        c = hc.HostCollector(
            proc=os.path.join(d, "proc"), sys_root=os.path.join(d, "sys"),
            psutil_mod=None, nvml_mod=None, smi="/no-such-nvidia-smi",
            lsof=None, ss=None, clock=clk, fast_period=1.0,
        )
        s = c.sample([{"backend": "eng", "pid": 777}], force=True)
        _validate_host(s)
        assert len(s["gpus"]) == 2
        g0, g1 = s["gpus"]
        assert g0["utilization"] == 0.65
        assert g0["memory_total_bytes"] == 24 * 1024 ** 3
        assert g0["memory_used_bytes"] == 6 * 1024 ** 3
        assert g0["memory_unified"] is False
        assert g0["power_w"] == 215.0 and g0["power_limit_w"] == 355.0
        assert g0["sm_clock_mhz"] == 2450.0 and g0["mem_clock_mhz"] == 1249.0
        assert g1["memory_unified"] is True and g1["sm_clock_mhz"] == 1150.0

        p0 = s["processes"][0]
        assert p0["gpu_memory"] == "measured"
        assert p0["gpu_memory_bytes"] == (512 + 128) * 1024 * 1024
        assert p0["total_gpu_memory_bytes"] == (512 + 128) * 1024 * 1024
    finally:
        shutil.rmtree(d, ignore_errors=True)


def test_mixed_nvml_and_drm_host_and_gpu_block_source():
    class FakeNVML:
        NVML_TEMPERATURE_GPU, NVML_CLOCK_SM, NVML_CLOCK_MEM = 0, 1, 2
        def nvmlInit(self): pass
        def nvmlDeviceGetCount(self): return 1
        def nvmlDeviceGetHandleByIndex(self, i): return i
        def nvmlDeviceGetName(self, h): return "NVIDIA RTX 4090"
        def nvmlDeviceGetUUID(self, h): return "GPU-NV-0"
        def nvmlDeviceGetUtilizationRates(self, h): return type("U", (), {"gpu": 40})()
        def nvmlDeviceGetMemoryInfo(self, h):
            return type("M", (), {"used": 4 * 2 ** 30, "total": 24 * 2 ** 30})()
        def nvmlDeviceGetPowerUsage(self, h): return 150_000
        def nvmlDeviceGetEnforcedPowerLimit(self, h): return 450_000
        def nvmlDeviceGetTemperature(self, h, w): return 55
        def nvmlDeviceGetClockInfo(self, h, w): return 2500 if w == 1 else 10500
        def nvmlDeviceGetComputeRunningProcesses(self, h): return []
        def nvmlDeviceGetGraphicsRunningProcesses(self, h): return []

    d = tempfile.mkdtemp(prefix="hc-mix-")
    try:
        _base_proc(d)
        _make_xe_b70(d, card="card0")
        # Duplicate NVIDIA DRM card must be skipped when NVML already reported NVIDIA.
        nv_drm = os.path.join(d, "sys", "class", "drm", "card1", "device")
        _write(os.path.join(nv_drm, "uevent"), "DRIVER=nvidia\nPCI_ID=10DE:2684\nPCI_SLOT_NAME=0000:01:00.0\n")
        _write(os.path.join(nv_drm, "vendor"), "0x10de\n")
        _write(os.path.join(nv_drm, "device"), "0x2684\n")

        c = hc.HostCollector(
            proc=os.path.join(d, "proc"), sys_root=os.path.join(d, "sys"),
            psutil_mod=None, nvml_mod=FakeNVML(), smi="/no-such-nvidia-smi",
            lsof=None, ss=None, clock=Clock(), fast_period=1.0,
        )
        s = c.sample(force=True)
        _validate_host(s)
        assert s["gpu_source"] == "mixed"
        assert [g["source"] for g in s["gpus"]] == ["nvml", "drm-sysfs"]
        assert [g["index"] for g in s["gpus"]] == [0, 1]
        assert c.gpu_block()["source"] == "nvml"
    finally:
        shutil.rmtree(d, ignore_errors=True)


def test_preflight_vulkan_metal_cpu_and_cuda_compat():
    now = 1_798_580_000.0
    b70_facts = {
        "now": str(int(now)),
        "user": "bench",
        "home": "/home/bench",
        "arch": "x86_64",
        "kernel": "7.0.0-44-generic",
        "system": "Linux",
        "os": "Ubuntu 24.04.4 LTS",
        "os_id": "ubuntu 24.04",
        "drm_count": "1",
        "drm_0_vendor": "0x8086",
        "drm_0_device": "0xe223",
        "drm_0_driver": "xe",
        "drm_0_pci": "0000:0a:00.0",
        "drm_0_render": "/dev/dri/renderD128",
        "drm_0_render_rw": "yes",
        "vulkan_loader": "yes",
        "vulkan_icd": "intel_icd.x86_64.json",
        "vulkan_device": "Intel(R) Graphics (BMG G31)",
        "vulkan_api": "1.4.318",
        "vulkan_driver": "Mesa 25.2.8",
        "mem_kb": str(64 * 1024 * 1024),
        "disk_kb": str(500 * 1024 * 1024),
        "disk_mount": "/",
        "tandemllm": "",
        "cx7": "",
        "sudo": "nopasswd",
        "ntp": "yes",
        "linger": "yes",
        "python": "3.12",
        "venv": "yes",
        "systemd": "yes",
    }
    rows_vk = preflight.checks(b70_facts, "0.15.0", now, runtime="vulkan")
    by_id = {r["id"]: r for r in rows_vk}
    assert [r for r in rows_vk if r["state"] == "fail"] == []
    assert by_id["os"]["state"] == "ok"
    assert by_id["drm"]["state"] == "ok" and "Intel Arc Pro B70" in by_id["drm"]["value"]
    assert by_id["vulkan"]["state"] == "ok" and "1.4.318" in by_id["vulkan"]["value"]
    assert "BMG G31" in by_id["accelerator"]["value"]

    # Render node permission failure
    bad_rw = dict(b70_facts, drm_0_render_rw="no")
    r_drm = next(r for r in preflight.checks(bad_rw, "0.15.0", now, runtime="vulkan") if r["id"] == "drm")
    assert r_drm["state"] == "fail" and "usermod" in r_drm["fix"]

    # Software-only llvmpipe rejected on vulkan runtime
    bad_vk = dict(b70_facts, vulkan_device="llvmpipe (LLVM 19.1.1, 256 bits)")
    r_vk = next(r for r in preflight.checks(bad_vk, "0.15.0", now, runtime="vulkan") if r["id"] == "vulkan")
    assert r_vk["state"] == "fail"

    # macOS Metal runtime compatibility separated from Linux/systemd installability
    mac_facts = {
        "now": str(int(now)),
        "user": "dev",
        "home": "/Users/dev",
        "arch": "arm64",
        "kernel": "25.0.0",
        "system": "Darwin",
        "os": "macOS 15.4",
        "os_id": "macos 15.4",
        "metal": "yes",
        "metal_device": "Apple M3 Ultra",
        "mem_kb": str(192 * 1024 * 1024),
        "disk_kb": str(500 * 1024 * 1024),
        "disk_mount": "/",
        "sudo": "password",
        "python": "3.12",
        "venv": "yes",
        "systemd": "no",
    }
    rows_mac = preflight.checks(mac_facts, "0.15.0", now, install=False, runtime="metal")
    mac_by_id = {r["id"]: r for r in rows_mac}
    assert [r for r in rows_mac if r["state"] == "fail"] == []
    assert mac_by_id["os"]["state"] == "ok" and mac_by_id["metal"]["state"] == "ok"
    rows_mac_inst = preflight.checks(mac_facts, "0.15.0", now, install=True, runtime="metal")
    assert {r["id"] for r in rows_mac_inst if r["state"] == "fail"} == {"systemd"}

    # CPU runtime passes without GPU
    rows_cpu = preflight.checks(dict(b70_facts, drm_count="0", vulkan_loader="no", vulkan_device=""),
                                "0.15.0", now, runtime="cpu")
    assert [r for r in rows_cpu if r["state"] == "fail"] == []

    # Invalid runtime raises ValueError
    with pytest.raises(ValueError):
        preflight.checks(b70_facts, "0.15.0", now, runtime="opencl")


def test_gpucatalog_rocm_auto_runtime_and_non_ubuntu_linux():
    from proxy import gpucatalog

    b70 = gpucatalog.lookup_pci("0x8086", "0xe223")
    assert b70 and b70["name"] == "Intel Arc Pro B70" and b70["vendor"] == "Intel"
    assert b70["runtime"] == "vulkan" and b70["unified"] is False
    assert gpucatalog.lookup_pci("8086", "E211")["name"] == "Intel Arc Pro B60"
    assert gpucatalog.lookup_pci("0x8086", "0x56a0")["name"] == "Intel Arc A770"
    assert gpucatalog.lookup_pci("0x1002", "0x744c")["runtime"] == "rocm"
    assert gpucatalog.lookup_pci("0x1002", "0x74a0")["unified"] is True  # MI300A
    assert gpucatalog.lookup_apple("Apple M3 Ultra")["runtime"] == "metal"
    assert gpucatalog.is_unified(vendor_id="0x10de", name="NVIDIA GB10") is True
    assert gpucatalog.is_unified(vendor_id="0x8086", device_id="0xe223") is False

    now = 1_798_580_000.0
    # ROCm host on Fedora x86_64 (non-Ubuntu Linux)
    rocm_facts = {
        "now": str(int(now)), "user": "dev", "home": "/home/dev",
        "arch": "x86_64", "kernel": "6.12.0", "system": "Linux",
        "os": "Fedora Linux 41", "os_id": "fedora 41",
        "drm_count": "1", "drm_0_vendor": "0x1002", "drm_0_device": "0x744c",
        "drm_0_driver": "amdgpu", "drm_0_pci": "0000:03:00.0",
        "drm_0_render": "/dev/dri/renderD128", "drm_0_render_rw": "yes",
        "kfd": "yes", "kfd_rw": "yes", "rocm_smi": "yes",
        "rocm_version": "6.10.5", "rocm_gpu": "AMD Radeon RX 7900 XTX",
        "mem_kb": str(64 * 1024 * 1024), "disk_kb": str(500 * 1024 * 1024),
        "disk_mount": "/", "tandemllm": "", "cx7": "", "sudo": "nopasswd",
        "ntp": "yes", "linger": "yes", "python": "3.12", "venv": "yes", "systemd": "yes",
    }
    assert preflight.detect_runtime(rocm_facts) == "rocm"
    rows = preflight.checks(rocm_facts, "0.15.0", now, runtime="auto")
    by_id = {r["id"]: r for r in rows}
    assert [r for r in rows if r["state"] == "fail"] == []
    assert by_id["os"]["state"] == "ok"
    assert by_id["kfd"]["state"] == "ok"
    assert by_id["rocm"]["state"] == "ok"

    # detect_runtime precedence: cuda -> rocm -> vulkan -> metal -> cpu
    assert preflight.detect_runtime({"driver_smi": "580.95", "gpu": "NVIDIA GB10"}) == "cuda"
    assert preflight.detect_runtime({
        "drm_count": "1", "drm_0_vendor": "0x8086", "drm_0_device": "0xe223",
        "drm_0_driver": "xe", "drm_0_render": "/dev/dri/renderD128", "drm_0_render_rw": "yes",
        "vulkan_loader": "yes", "vulkan_icd": "intel_icd.x86_64.json",
    }) == "vulkan"
    assert preflight.detect_runtime({"system": "Darwin", "metal": "yes"}) == "metal"
    assert preflight.detect_runtime({"system": "Linux", "drm_count": "0"}) == "cpu"


def test_hal_vram_fusion_nvml_gating_and_discrete_memory():
    from proxy import nodemetrics, nodesource

    gib = 1024 ** 3

    class StrictNVML:
        """NVML stub with only 1 GPU (index 0); calling index >= 1 raises immediately."""
        NVML_TEMPERATURE_GPU, NVML_CLOCK_SM, NVML_CLOCK_MEM = 0, 1, 2
        def __init__(self):
            self.called = []
        def nvmlInit(self): pass
        def nvmlDeviceGetCount(self): return 1
        def nvmlDeviceGetHandleByIndex(self, i):
            self.called.append(i)
            if i != 0:
                raise RuntimeError(f"NVML handle queried for non-NVML index {i}")
            return i
        def nvmlDeviceGetCurrentClocksEventReasons(self, h): return 0
        def nvmlDeviceGetEncoderUtilization(self, h): return (0, 0)
        def nvmlDeviceGetDecoderUtilization(self, h): return (0, 0)

    nvml = StrictNVML()

    class StubCollector:
        def _nvml_handle(self): return nvml

    # Case A: Discrete Intel Arc Pro B70 on xe (memory_total_bytes is None in sysfs) + HAL /v1/dashboard/system
    host_b70 = {
        "memory": {"total_bytes": 64 * gib, "available_bytes": 48 * gib, "used_bytes": 16 * gib,
                   "swap_total_bytes": 0, "swap_used_bytes": 0, "unified": False},
        "cpu": {"count": 16, "utilization": 0.1, "load": [0.5, 0.4, 0.3], "temperature_c": 45.0},
        "gpus": [{
            "index": 0, "name": "Intel Arc Pro B70", "uuid": "drm-0000:0a:00.0",
            "vendor": "Intel", "vendor_id": "0x8086", "device_id": "0xe223",
            "pci_bus_id": "0000:0a:00.0", "driver": "xe", "source": "drm-sysfs",
            "utilization": 0.5, "memory_used_bytes": None, "memory_total_bytes": None,
            "memory_unified": False, "memory_source": None, "memory_pool": "device",
            "power_w": 85.0, "power_limit_w": 312.0, "temperature_c": 44.0,
            "sm_clock_mhz": 2600.0, "mem_clock_mhz": None,
        }],
        "disks": [], "fs": [], "net": [],
    }
    sys_doc = {
        "memory": {
            "unified_total_bytes": None,
            "gpu_allocated_bytes": 18 * gib,
            "split": {
                "mem_total": 32 * gib,
                "in_use": 20 * gib,
                "allocated": 18 * gib,
                "mem_available": 12 * gib,
                "parts": {"weights": 15 * gib, "kv_pool": 3 * gib, "resident_prefix": 1 * gib},
            },
        },
        "gpu": {"name": "Intel Arc Pro B70"},
    }
    models_doc = {
        "data": [{
            "id": "omni-model",
            "input_modalities": ["text", "image", "audio"],
            "output_modalities": ["text", "audio"],
            "tandem": {
                "kind": "engine", "label": "Omni", "context_length": 32768,
                "capabilities": {"vision": True, "audio_in": True, "audio_out": True,
                                 "tts": True, "thinking": True, "tools": True},
            },
        }]
    }

    def fetch_b70(url, key, timeout):
        if url.endswith("/v1/dashboard/system"):
            return 200, json.dumps(sys_doc).encode()
        if url.endswith("/v1/models"):
            return 200, json.dumps(models_doc).encode()
        return 404, b""

    d = tempfile.mkdtemp(prefix="hal-b70-")
    try:
        _write(os.path.join(d, "etc", "os-release"), 'PRETTY_NAME="Ubuntu 24.04.4 LTS"\n')
        _write(os.path.join(d, "proc", "meminfo"), "MemTotal: 67108864 kB\nCached: 2097152 kB\n")
        local = nodesource.LocalNode(hosts=lambda: host_b70, fetch=fetch_b70, root=d,
                                     run=lambda argv: None)
        local.sync([{"id": "eng", "kind": "tandemllm", "url": "http://127.0.0.1:8124/v1"}])

        # LocalNode.usable() returns 32 GiB discrete VRAM (NOT 64 GiB host RAM!)
        assert local.usable() == 32.0
        # LocalNode.memory() computes ceiling/usable/other from discrete VRAM, not host RAM
        mem = local.memory(1000.0)
        assert mem["usable"] == 32.0 and mem["ceiling"] == 32.0
        assert mem["vram_total"] == 32.0 and mem["vram_used"] == 20.0 and mem["vram_available"] == 12.0
        assert mem["weights"] == 15.0 and mem["kv"] == 3.0 and mem["cache"] == 1.0 and mem["other"] == 1.0
        # Inventory reports xe driver and cuda: None
        inv = local.inventory()
        assert inv["cuda"] is None and inv["driver"] and "xe" in inv["driver"]
        # EngineProbe.cards() preserves modalities and omni capabilities
        cards = local.engines()[0].cards(1000.0)
        assert cards[0]["input_modalities"] == ["text", "image", "audio"]
        assert cards[0]["output_modalities"] == ["text", "audio"]
        assert cards[0]["capabilities"]["tts"] is True and cards[0]["capabilities"]["audio_in"] is True

        # nodemetrics.Reader fuses HAL VRAM onto the DRM GPU and NEVER calls NVML for it!
        reader = nodemetrics.Reader(local, StubCollector(), root=d)
        sample = reader.sample(1001.0)
        assert nvml.called == []  # NVML NEVER called for drm-sysfs GPU!
        g0 = sample["gpus"][0]
        assert g0["vendor"] == "Intel" and g0["driver"] == "xe" and g0["source"] == "drm-sysfs"
        assert g0["memory_source"] == "hal"
        assert g0["vram_total_gib"] == 32.0 and g0["vram_used_gib"] == 20.0 and g0["vram_free_gib"] == 12.0
        assert sample["memory"]["vram_total"] == 32.0
        assert sample["memory"]["vram_used"] == 20.0
        assert sample["memory"]["vram_available"] == 12.0
        # Validate against contracts/fleet-v1/sample.schema.json!
        fleet_root = os.path.join(ROOT, "contracts", "fleet-v1")
        wrapped = {"contract_version": "1.0", "node": "n-test", "via": "agent",
                   "t": 1001.0, "age_s": 0.0,
                   "sample": {k: v for k, v in sample.items() if k != "t"}, "note": None}
        errs = contract_check.validate(wrapped, contract_check.load("sample", fleet_root), root=fleet_root)
        assert not errs, errs

        # Case B: Mixed NVML (index 0, 24 GiB) + DRM (index 1, 32 GiB via HAL) -> 56 GiB total!
        host_mix = dict(host_b70, gpus=[
            {"index": 0, "name": "NVIDIA RTX 4090", "uuid": "GPU-0", "vendor": "NVIDIA",
             "driver": "nvidia", "source": "nvml", "utilization": 0.3,
             "memory_used_bytes": 4 * gib, "memory_total_bytes": 24 * gib, "memory_unified": False,
             "memory_source": "nvml", "power_w": 120.0, "power_limit_w": 450.0,
             "temperature_c": 50.0, "sm_clock_mhz": 2500.0, "mem_clock_mhz": 10500.0},
            dict(host_b70["gpus"][0], index=1),
        ])
        local_mix = nodesource.LocalNode(hosts=lambda: host_mix, fetch=fetch_b70, root=d,
                                         run=lambda argv: None)
        local_mix.sync([{"id": "eng", "kind": "tandemllm", "url": "http://127.0.0.1:8124/v1"}])
        # Bug C fix: mixed NVML 24 GiB + HAL Intel 32 GiB aggregates to 56 GiB (NOT 24 GiB!)
        assert local_mix.usable() == 56.0
        mix_mem = local_mix.memory(1002.0)
        assert mix_mem["usable"] == 56.0
        assert mix_mem["vram_total"] == 56.0
        assert mix_mem["vram_used"] == 24.0       # 4 GiB NVML + 20 GiB HAL
        assert mix_mem["vram_available"] == 32.0  # 20 GiB NVML + 12 GiB HAL
        assert mix_mem["host_total"] == 64.0 and mix_mem["host_used"] == 16.0
        assert mix_mem["unified"] is False
        reader_mix = nodemetrics.Reader(local_mix, StubCollector(), root=d)
        smix = reader_mix.sample(1002.0)
        assert nvml.called == [0]  # ONLY index 0 queried in NVML; DRM index 1 skipped!
        assert smix["gpus"][0]["vram_total_gib"] == 24.0 and smix["gpus"][0]["memory_source"] == "nvml"
        assert smix["gpus"][1]["vram_total_gib"] == 32.0 and smix["gpus"][1]["memory_source"] == "hal"
        assert smix["memory"]["vram_total"] == 56.0
        assert smix["memory"]["vram_used"] == 24.0
        assert smix["memory"]["vram_available"] == 32.0

        # Case C (Bug A fix): /v1/capabilities capacity.device_free_bytes (12 GiB free -> 20 GiB used)
        def fetch_caps_device_free(url, key, timeout):
            if url.endswith("/v1/capabilities"):
                return 200, json.dumps({
                    "version": "1.0", "ready": True, "profile": "q4", "generation": "g1",
                    "sampled_at": 1003.0, "features": {"vision": False},
                    "hardware": {"backend": "vulkan", "pool": "device",
                                 "device": "Intel(R) Graphics (BMG G31)",
                                 "total_bytes": 32 * gib},
                    "capacity": {"device_free_bytes": 12 * gib},
                }).encode()
            return 404, b""
        local_cap = nodesource.LocalNode(hosts=lambda: host_b70, fetch=fetch_caps_device_free, root=d,
                                         run=lambda argv: None)
        local_cap.sync([{"id": "eng", "kind": "tandemllm", "url": "http://127.0.0.1:8124/v1"}])
        assert local_cap.usable() == 32.0
        cap_mem = local_cap.memory(1003.0)
        assert cap_mem["vram_total"] == 32.0
        assert cap_mem["vram_available"] == 12.0  # NOT 32.0!
        assert cap_mem["vram_used"] == 20.0

        # Bug A edge case: legitimate capacity.device_free_bytes == 0 must be preserved (NOT falsy!)
        def fetch_caps_zero_free(url, key, timeout):
            if url.endswith("/v1/capabilities"):
                return 200, json.dumps({
                    "version": "1.0", "ready": True, "profile": "q4", "generation": "g1",
                    "sampled_at": 1004.0, "features": {},
                    "hardware": {"backend": "vulkan", "pool": "device", "total_bytes": 32 * gib},
                    "capacity": {"device_free_bytes": 0},
                }).encode()
            return 404, b""
        local_zero = nodesource.LocalNode(hosts=lambda: host_b70, fetch=fetch_caps_zero_free, root=d,
                                          run=lambda argv: None)
        local_zero.sync([{"id": "eng", "kind": "tandemllm", "url": "http://127.0.0.1:8124/v1"}])
        zero_mem = local_zero.memory(1004.0)
        assert zero_mem["vram_total"] == 32.0
        assert zero_mem["vram_available"] == 0.0
        assert zero_mem["vram_used"] == 32.0

        # Bug A edge case: unknown free/used bytes stays None (NEVER invents free = total!)
        def fetch_caps_unknown_free(url, key, timeout):
            if url.endswith("/v1/capabilities"):
                return 200, json.dumps({
                    "version": "1.0", "ready": True, "profile": "q4", "generation": "g1",
                    "sampled_at": 1005.0, "features": {},
                    "hardware": {"backend": "vulkan", "pool": "device", "total_bytes": 32 * gib},
                }).encode()
            return 404, b""
        local_unk = nodesource.LocalNode(hosts=lambda: host_b70, fetch=fetch_caps_unknown_free, root=d,
                                         run=lambda argv: None)
        local_unk.sync([{"id": "eng", "kind": "tandemllm", "url": "http://127.0.0.1:8124/v1"}])
        unk_mem = local_unk.memory(1005.0)
        assert unk_mem["vram_total"] == 32.0
        assert "vram_used" not in unk_mem
        assert "vram_available" not in unk_mem
        s_unk = nodemetrics.Reader(local_unk, StubCollector(), root=d).sample(1005.0)
        assert s_unk["gpus"][0]["vram_total_gib"] == 32.0
        assert "vram_free_gib" not in s_unk["gpus"][0]
        assert "vram_used_gib" not in s_unk["gpus"][0]

        # Case D (Bug B fix): HAL identity matching never attaches Intel HAL VRAM to NVIDIA/AMD GPUs
        nv_unmatched = {"index": 0, "name": "NVIDIA RTX 4090", "vendor": "NVIDIA",
                        "driver": "nvidia", "pci_bus_id": "0000:01:00.0",
                        "memory_unified": False, "memory_total_bytes": None}
        amd_unmatched = {"index": 0, "name": "AMD Radeon PRO W7900", "vendor": "AMD",
                         "driver": "amdgpu", "pci_bus_id": "0000:03:00.0",
                         "memory_unified": False, "memory_total_bytes": None}
        intel_unmatched = {"index": 1, "name": "Intel Arc Pro B70", "vendor": "Intel",
                           "driver": "xe", "pci_bus_id": "0000:0a:00.0",
                           "memory_unified": False, "memory_total_bytes": None}
        intel_hal = {"total_bytes": 32 * gib, "used_bytes": 10 * gib, "available_bytes": 22 * gib,
                     "device": "Intel(R) Graphics (BMG G31)", "pci_bus_id": None}
        # Intel HAL must NOT attach onto an NVIDIA or AMD GPU
        assert nodemetrics.Reader._pick_hal_gpu([nv_unmatched], intel_hal) is None
        assert nodemetrics.Reader._pick_hal_gpu([amd_unmatched], intel_hal) is None
        # With both AMD (idx 0) and Intel (idx 1) unmatched, Intel HAL matches Intel (idx 1)
        assert nodemetrics.Reader._pick_hal_gpu([amd_unmatched, intel_unmatched], intel_hal) == 1
        # Explicit PCI bus ID match (even without leading 0000:) and mismatch rejection
        assert nodemetrics.Reader._pick_hal_gpu(
            [amd_unmatched, intel_unmatched],
            dict(intel_hal, device=None, pci_bus_id="0a:00.0"),
        ) == 1
        assert nodemetrics.Reader._pick_hal_gpu(
            [intel_unmatched],
            dict(intel_hal, pci_bus_id="0000:99:00.0"),
        ) is None
    finally:
        shutil.rmtree(d, ignore_errors=True)


def test_nodeinstall_non_cuda_attach_engine_writes_unmanaged_engines_json():
    import subprocess
    import sys
    from proxy import nodeengines, nodeinstall

    d = tempfile.mkdtemp(prefix="inst-attach-")
    calls = []
    try:
        # Prepare a real prefix/venv/bin/python and state_dir so the remote Python merge runs for real.
        prefix = os.path.join(d, "prefix")
        state_dir = os.path.join(d, "state")
        os.makedirs(os.path.join(prefix, "venv", "bin"), exist_ok=True)
        os.symlink(sys.executable, os.path.join(prefix, "venv", "bin", "python"))

        # Pre-populate engines.json with an existing managed engine whose management fields MUST survive.
        os.makedirs(state_dir, mode=0o700, exist_ok=True)
        existing_managed = {
            "id": "primary",
            "kind": "tandemllm",
            "port": 8000,
            "start": ["bash", "/opt/tandem/bin/tandem", "start"],
            "stop": ["bash", "/opt/tandem/bin/tandem", "stop"],
            "restart": ["bash", "/opt/tandem/bin/tandem", "restart"],
            "cwd": "/opt/tandem",
            "env": {"CUDA_VISIBLE_DEVICES": "0"},
            "local_env": "/opt/tandem/run/local.env",
            "start_timeout_s": 1800,
        }
        eng_path = os.path.join(state_dir, "engines.json")
        orig_text = json.dumps({"engines": [existing_managed]}, indent=2) + "\n"
        with open(eng_path, "w", encoding="utf-8") as f:
            f.write(orig_text)

        now = 1_798_580_000.0
        vk_stdout = "\n".join(f"TANDEM-PF {k}={v}" for k, v in {
            "now": str(int(now)), "user": "dev", "home": d, "arch": "x86_64",
            "kernel": "7.0.0", "system": "Linux", "os": "Ubuntu 24.04.4 LTS",
            "os_id": "ubuntu 24.04", "drm_count": "1",
            "drm_0_vendor": "0x8086", "drm_0_device": "0xe223", "drm_0_driver": "xe",
            "drm_0_pci": "0000:0a:00.0", "drm_0_render": "/dev/dri/renderD128",
            "drm_0_render_rw": "yes", "vulkan_loader": "yes",
            "vulkan_icd": "intel_icd.x86_64.json", "vulkan_device": "Intel(R) Graphics (BMG G31)",
            "vulkan_api": "1.4.318", "vulkan_driver": "Mesa 25.2.8",
            "mem_kb": str(64 * 1024 * 1024), "disk_kb": str(500 * 1024 * 1024),
            "disk_mount": "/", "tandemllm": "", "cx7": "", "sudo": "nopasswd",
            "ntp": "yes", "linger": "yes", "python": "3.12", "venv": "yes", "systemd": "yes",
        }.items()) + "\n"

        class RealExecSSH:
            def host_key(self, host, port, jumps=None):
                return {"type": "ssh-ed25519", "fingerprint": "SHA256:test", "known": "same", "stored": "SHA256:test"}, "AAAA"
            def run(self, host, port, user, command, stdin=b"", **kw):
                calls.append((command, stdin))
                if "TANDEM-PF" in command:
                    return 0, vk_stdout, ""
                p = subprocess.run(["sh", "-c", command], input=stdin,
                                   capture_output=True, env=dict(os.environ, HOME=d))
                return p.returncode, p.stdout.decode("utf-8", "replace"), p.stderr.decode("utf-8", "replace")

        class FakeTrust:
            ssh = RealExecSSH()

        pkg = nodeinstall.Package(d, version="0.15.0", env={})

        def make_job(**opts):
            base_opts = {"prefix": prefix, "state_dir": state_dir, "runtime": "auto",
                         "engine_mode": "attach_engine", "engine_port": 8124,
                         "engine_kind": "tandemllm", "engine_id": "b70-engine"}
            base_opts.update(opts)
            return nodeinstall.Install(
                FakeTrust(),
                {"host": "198.51.100.10", "port": 22, "user": "dev", "host_key": "SHA256:test"},
                {},
                package=pkg, version="0.15.0", options=base_opts, clock=lambda: now,
            )

        job = make_job()
        # _check resolves runtime="auto" -> "vulkan" without failing CUDA checks!
        check_detail = job._check()
        assert job.runtime == "vulkan" and "vulkan" in check_detail

        # 1. _engine merges unmanaged b70-engine while preserving existing managed entry + backup!
        eng_detail = job._engine()
        assert "8124" in eng_detail and "unmanaged" in eng_detail
        eng_cmd, eng_stdin = calls[-1]
        assert "install.sh" not in eng_cmd
        assert json.loads(eng_stdin.decode()) == {"id": "b70-engine", "kind": "tandemllm", "port": 8124}
        merged = json.loads(open(eng_path, encoding="utf-8").read())
        assert len(merged["engines"]) == 2
        assert merged["engines"][0] == existing_managed  # EVERY management field preserved verbatim!
        assert merged["engines"][1] == {"id": "b70-engine", "kind": "tandemllm", "port": 8124}
        assert "start" not in merged["engines"][1]
        # Backup saved before atomic swap!
        assert open(eng_path + ".bak", encoding="utf-8").read() == orig_text
        # Lock file created for flock
        assert os.path.exists(eng_path + ".lock")
        # Engines.load loads both entries cleanly
        loaded = nodeengines.Engines.load(state_dir)
        assert [(e.id, e.port, e.managed) for e in loaded.list] == [
            ("primary", 8000, True), ("b70-engine", 8124, False),
        ]

        # 2. Idempotent repeat with identical unmanaged (id, kind, port) succeeds as no-op
        job_repeat = make_job()
        assert "8124" in job_repeat._engine()
        assert len(json.loads(open(eng_path, encoding="utf-8").read())["engines"]) == 2

        # 3. Conflicting id against managed entry is rejected cleanly (engines.json untouched!)
        with pytest.raises(nodeinstall.InstallError, match="conflict"):
            make_job(engine_id="primary", engine_port=8125)._engine()
        # Conflicting id against unmanaged entry with different port is rejected
        with pytest.raises(nodeinstall.InstallError, match="conflict"):
            make_job(engine_id="b70-engine", engine_port=8126)._engine()
        # Conflicting port against another engine id is rejected
        with pytest.raises(nodeinstall.InstallError, match="conflict"):
            make_job(engine_id="other-eng", engine_port=8000)._engine()
        # Unsafe engine_id values rejected before SSH
        for bad_id in ("../escape", "bad/id", "has space", "a" * 65):
            with pytest.raises(nodeinstall.InstallError, match="invalid engine_id"):
                make_job(engine_id=bad_id, engine_port=8127)._engine()
        assert json.loads(open(eng_path, encoding="utf-8").read()) == merged

        # 4. P2: managed_script with non-CUDA runtime (vulkan/rocm) fails with actionable message
        for bad_rt in ("vulkan", "rocm"):
            with pytest.raises(nodeinstall.InstallError) as exc_info:
                make_job(runtime=bad_rt, engine_mode="managed_script", engine=True)._engine()
            assert exc_info.value.kind == "unsupported_runtime"
            assert "attach_engine" in exc_info.value.message and "skip" in exc_info.value.message

        # 5. Direct helper nodeengines.merge_unmanaged_engine matches exact semantics
        action, _ = nodeengines.merge_unmanaged_engine(state_dir, "vllm-ext", "vllm", 8200)
        assert action == "added"
        action2, _ = nodeengines.merge_unmanaged_engine(state_dir, "vllm-ext", "vllm", 8200)
        assert action2 == "noop"
        with pytest.raises(ValueError, match="conflict"):
            nodeengines.merge_unmanaged_engine(state_dir, "primary", "tandemllm", 8000)

        # Validate add-run and add-session schemas accept the new runtime & engine_mode fields
        fleet_root = os.path.join(ROOT, "contracts", "fleet-v1")
        run_body = {
            "runtime": "auto",
            "engine_mode": "attach_engine",
            "options": {"t1": {"runtime": "vulkan", "engine_mode": "attach_engine",
                               "engine_port": 8124, "engine_kind": "tandemllm",
                               "engine_id": "b70-engine"}},
        }
        assert not contract_check.validate(
            run_body, contract_check.load("add-run", fleet_root), root=fleet_root
        )
    finally:
        shutil.rmtree(d, ignore_errors=True)


def test_hal_gpu_matching_rejects_contradictory_vendor_even_on_pci_collision():
    """Vendor contradiction is checked FIRST: even when PCI bus ID strings collide, a HAL
    device naming/implying one vendor (`nvidia`, `intel`, `amd`, `apple`) MUST NEVER match a
    host GPU of a different vendor."""
    from proxy import nodemetrics, nodesource

    gib = 1024 ** 3
    nv_gpu = {
        "index": 0, "name": "NVIDIA GeForce RTX 4090", "vendor": "NVIDIA",
        "driver": "nvidia", "pci_bus_id": "0000:0a:00.0",
        "memory_unified": False, "memory_total_bytes": None,
    }
    amd_gpu = {
        "index": 0, "name": "AMD Radeon PRO W7900", "vendor": "AMD",
        "driver": "amdgpu", "pci_bus_id": "0000:0a:00.0",
        "memory_unified": False, "memory_total_bytes": None,
    }
    apple_gpu = {
        "index": 0, "name": "Apple M3 Ultra", "vendor": "Apple",
        "driver": "metal", "pci_bus_id": "0000:0a:00.0",
        "memory_unified": False, "memory_total_bytes": None,
    }
    intel_gpu = {
        "index": 0, "name": "Intel Arc Pro B70", "vendor": "Intel",
        "driver": "xe", "pci_bus_id": "0000:0a:00.0",
        "memory_unified": False, "memory_total_bytes": None,
    }

    intel_hal_same_pci = {
        "total_bytes": 32 * gib, "used_bytes": 12 * gib, "available_bytes": 20 * gib,
        "device": "Intel(R) Graphics (BMG G31)", "pci_bus_id": "0000:0a:00.0",
    }
    intel_hal_short_pci = dict(intel_hal_same_pci, pci_bus_id="0a:00.0")
    nv_hal_same_pci = {
        "total_bytes": 24 * gib, "used_bytes": 4 * gib, "available_bytes": 20 * gib,
        "device": "NVIDIA GeForce RTX 4090", "pci_bus_id": "0000:0a:00.0",
    }

    # Contradictory vendors NEVER match even on exact or normalized PCI slot collision
    for wrong_host in (nv_gpu, amd_gpu, apple_gpu):
        assert nodesource.match_hal_gpu([wrong_host], intel_hal_same_pci) is None
        assert nodesource.match_hal_gpu([wrong_host], intel_hal_short_pci) is None
        assert nodemetrics.Reader._pick_hal_gpu([wrong_host], intel_hal_same_pci) is None
        fused = nodesource.fuse_gpus([wrong_host], [intel_hal_same_pci])
        assert fused[0]["memory_total_bytes"] is None
        assert fused[0].get("memory_source") != "hal"

    assert nodesource.match_hal_gpu([intel_gpu], nv_hal_same_pci) is None
    assert nodemetrics.Reader._pick_hal_gpu([intel_gpu], nv_hal_same_pci) is None

    # Colliding PCI slot owned by an NVIDIA GPU must NOT spill over onto an unrelated Intel GPU
    intel_no_pci = {
        "index": 1, "name": "Intel Arc Pro B70", "vendor": "Intel",
        "driver": "xe", "pci_bus_id": None,
        "memory_unified": False, "memory_total_bytes": None,
    }
    assert nodesource.match_hal_gpu([nv_gpu, intel_no_pci], intel_hal_same_pci) is None

    # Matching vendor + matching PCI (full or short form) succeeds cleanly
    assert nodesource.match_hal_gpu([intel_gpu], intel_hal_same_pci) == 0
    assert nodesource.match_hal_gpu([intel_gpu], intel_hal_short_pci) == 0
    assert nodemetrics.Reader._pick_hal_gpu([intel_gpu], intel_hal_same_pci) == 0


def test_mixed_gpu_aggregation_independent_of_non_tandem_engine_ordering():
    """Placing non-Tandem engines (`vllm`, `sglang`, `generic`) before a `tandemllm` Intel B70
    engine on a mixed NVIDIA (24 GiB) + Intel B70 (32 GiB HAL) host MUST NOT shift `system_docs`
    indices: `usable()`, `memory()['usable']`, `memory()['vram_total']`, and `nodemetrics.Reader`
    ALL report 56.0 GiB regardless of engine order."""
    from proxy import nodemetrics, nodesource

    gib = 1024 ** 3
    host_mix = {
        "memory": {"total_bytes": 64 * gib, "available_bytes": 48 * gib, "used_bytes": 16 * gib,
                   "swap_total_bytes": 0, "swap_used_bytes": 0, "unified": False},
        "cpu": {"count": 16, "utilization": 0.1, "load": [0.5, 0.4, 0.3], "temperature_c": 45.0},
        "gpus": [
            {"index": 0, "name": "NVIDIA RTX 4090", "uuid": "GPU-0", "vendor": "NVIDIA",
             "vendor_id": "0x10de", "pci_bus_id": "0000:01:00.0",
             "driver": "nvidia", "source": "nvml", "utilization": 0.3,
             "memory_used_bytes": 4 * gib, "memory_total_bytes": 24 * gib,
             "memory_unified": False, "memory_source": "nvml",
             "power_w": 120.0, "power_limit_w": 450.0, "temperature_c": 50.0,
             "sm_clock_mhz": 2500.0, "mem_clock_mhz": 10500.0},
            {"index": 1, "name": "Intel Arc Pro B70", "uuid": "drm-0000:0a:00.0",
             "vendor": "Intel", "vendor_id": "0x8086", "device_id": "0xe223",
             "pci_bus_id": "0000:0a:00.0", "driver": "xe", "source": "drm-sysfs",
             "utilization": 0.5, "memory_used_bytes": None, "memory_total_bytes": None,
             "memory_unified": False, "memory_source": None, "memory_pool": "device",
             "power_w": 85.0, "power_limit_w": 312.0, "temperature_c": 44.0,
             "sm_clock_mhz": 2600.0, "mem_clock_mhz": None},
        ],
        "disks": [], "fs": [], "net": [],
    }
    sys_doc = {
        "memory": {
            "unified_total_bytes": None,
            "gpu_allocated_bytes": 18 * gib,
            "split": {
                "mem_total": 32 * gib,
                "in_use": 20 * gib,
                "allocated": 18 * gib,
                "mem_available": 12 * gib,
                "parts": {"weights": 15 * gib, "kv_pool": 3 * gib, "resident_prefix": 1 * gib},
            },
        },
        "gpu": {"name": "Intel Arc Pro B70", "vendor": "Intel", "pci_bus_id": "0000:0a:00.0"},
    }

    def fetch(url, key, timeout):
        if ":8124" in url and url.endswith("/v1/dashboard/system"):
            return 200, json.dumps(sys_doc).encode()
        return 404, b""

    d = tempfile.mkdtemp(prefix="mix-order-")
    try:
        _write(os.path.join(d, "proc", "meminfo"), "MemTotal: 67108864 kB\nCached: 2097152 kB\n")
        vllm_b = {"id": "vllm-nv", "kind": "vllm", "url": "http://127.0.0.1:8000/v1"}
        sglang_b = {"id": "sglang-nv", "kind": "sglang", "url": "http://127.0.0.1:8001/v1"}
        b70_b = {"id": "tandem-b70", "kind": "tandemllm", "url": "http://127.0.0.1:8124/v1"}

        for order in (
            [vllm_b, b70_b],
            [b70_b, vllm_b],
            [vllm_b, sglang_b, b70_b],
        ):
            local = nodesource.LocalNode(hosts=lambda: host_mix, fetch=fetch, root=d,
                                         run=lambda argv: None)
            local.sync(order)
            assert local.usable() == 56.0, order
            mem = local.memory(2000.0)
            assert mem is not None
            assert mem["usable"] == 56.0, (order, mem)
            assert mem["vram_total"] == 56.0, (order, mem)
            assert mem["vram_used"] == 24.0, (order, mem)
            assert mem["vram_available"] == 32.0, (order, mem)

            sample = nodemetrics.Reader(local, None, root=d).sample(2000.0)
            assert sample["memory"]["vram_total"] == 56.0
            assert sample["memory"]["vram_used"] == 24.0
            assert sample["memory"]["vram_available"] == 32.0
    finally:
        shutil.rmtree(d, ignore_errors=True)
