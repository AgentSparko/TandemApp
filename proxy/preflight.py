"""Preflight (VIS-246, the Add Spark wizard's Check step): what a box is and whether TandemNode and
the engine can run there, one row per check, each `ok`, `warn` or `fail` with its value and, for
anything but ok, the fix in words.

    facts = parse(output of SCRIPT)               the box as the script printed it
    rows = checks(facts, fleet_version, now)      [{id, label, state, value, fix}]
    verdict(rows) -> {fails, warns, install}      install: needed | skip | refused, and why

ONE SCRIPT, TWO WAYS. SCRIPT is POSIX sh that reads only world-readable files and asks nothing
(never `sudo` with a password: `sudo -n true` only says whether one is needed). A paired node runs
it through its TandemNode agent (`GET /node/preflight`, proxy/nodeagent.py); a box with nothing
installed runs it in the SSH-once login the wizard makes with the user's password or key
(proxy/sshonce.py). Its lines are `TANDEM-PF key=value`; anything else is ignored.

THE CHECKS (concept §6 Check):

    os        DGX OS (or Ubuntu 24.04+ on aarch64)    another Linux warns; not Linux fails
    kernel    the running kernel                       shown
    driver    the NVIDIA driver                        missing fails
    cuda      the CUDA the driver offers               below 13.0 fails: the engine's torch is cu130
    disk      free space in the home directory         < 20 GiB fails, < 100 GiB warns (weights)
    memory    MemTotal                                 < 64 GiB warns
    tandemllm TandemNode on the box (its install       not installed: Install puts the fleet's;
              prefix's venv, else tandem-node on       the fleet's release: Install is skipped;
              PATH; an engine checkout's VERSION       another release fails: Install refuses it
              is not read)                             (a local label, +build, is the same release)
    cx7       ConnectX ports and their link state     none warns (LAN only, no Split)
    sudo      sudo for the Link step                   none warns; asked per action, never stored
    clock     NTP synchronised, and the box's clock    off or > 5 s from the controller's fails
    linger    user services after logout               off warns: the agent stops at logout
    python    Python 3.11+ with venv (Install)         missing fails, only where Install runs
"""

from __future__ import annotations

import re

from proxy import gpucatalog

MIN_CUDA = (13, 0)
MIN_VULKAN = (1, 3)
DISK_FAIL_GIB, DISK_WARN_GIB = 20, 100
MEM_WARN_GIB = 64
MEM_WARN_DISCRETE_GIB = 16
CLOCK_SKEW_S = 5.0
STATES = ("ok", "warn", "fail")
RUNTIMES = ("cuda", "vulkan", "rocm", "metal", "cpu")

PCI_GPU_NAMES = gpucatalog.PCI_NAMES

SCRIPT = r"""set -u
pf() { printf 'TANDEM-PF %s=%s\n' "$1" "$(printf '%s' "$2" | tr '\n\r' '  ')"; }
pf now "$(date +%s)"
pf user "$(id -un)"
pf home "$HOME"
pf arch "$(uname -m)"
pf kernel "$(uname -r)"
sysname="$(uname -s)"
pf system "$sysname"
if [ -r /etc/os-release ]; then
  pf os "$(. /etc/os-release; printf '%s' "${PRETTY_NAME:-$NAME}")"
  pf os_id "$(. /etc/os-release; printf '%s %s' "${ID:-}" "${VERSION_ID:-}")"
elif [ "$sysname" = "Darwin" ] && command -v sw_vers >/dev/null 2>&1; then
  pf os "$(sw_vers -productName 2>/dev/null) $(sw_vers -productVersion 2>/dev/null)"
  pf os_id "macos $(sw_vers -productVersion 2>/dev/null)"
fi
[ -r /etc/dgx-release ] && pf dgx "$(sed -n 's/^DGX_PRETTY_NAME=//p' /etc/dgx-release | tr -d '"' | head -n 1)"
d=/sys/devices/virtual/dmi/id
pf dmi "$(cat $d/sys_vendor 2>/dev/null)|$(cat $d/product_name 2>/dev/null)|$(cat $d/product_family 2>/dev/null)"
[ -r /proc/driver/nvidia/version ] && pf driver "$(grep -o '[0-9]\{3\}\.[0-9][0-9.]*' /proc/driver/nvidia/version | head -n 1)"
if command -v nvidia-smi >/dev/null 2>&1; then
  pf gpu "$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | head -n 1)"
  pf cuda "$(nvidia-smi 2>/dev/null | sed -n 's/.*CUDA Version: *\([0-9.]*\).*/\1/p' | head -n 1)"
  pf driver_smi "$(nvidia-smi --query-gpu=driver_version --format=csv,noheader 2>/dev/null | head -n 1)"
fi
drm_n=0
for rn in /sys/class/drm/renderD*; do
  [ -e "$rn/device/vendor" ] || continue
  ven=$(cat "$rn/device/vendor" 2>/dev/null)
  devid=$(cat "$rn/device/device" 2>/dev/null)
  drv=$(sed -n 's/^DRIVER=//p' "$rn/device/uevent" 2>/dev/null | head -n 1)
  if [ -z "$drv" ] && [ -L "$rn/device/driver" ]; then
    drv=$(basename "$(readlink "$rn/device/driver" 2>/dev/null)")
  fi
  pci=$(sed -n 's/^PCI_SLOT_NAME=//p' "$rn/device/uevent" 2>/dev/null | head -n 1)
  rdev="/dev/dri/$(basename "$rn")"
  rw=no
  [ -r "$rdev" ] && [ -w "$rdev" ] && rw=yes
  pf "drm_${drm_n}_vendor" "$ven"
  pf "drm_${drm_n}_device" "$devid"
  pf "drm_${drm_n}_driver" "$drv"
  pf "drm_${drm_n}_pci" "$pci"
  pf "drm_${drm_n}_render" "$rdev"
  pf "drm_${drm_n}_render_rw" "$rw"
  drm_n=$((drm_n + 1))
done
pf drm_count "$drm_n"
vk_loader=no
if command -v ldconfig >/dev/null 2>&1 && ldconfig -p 2>/dev/null | grep -q 'libvulkan\.so\.1'; then
  vk_loader=yes
elif [ -r /usr/lib/x86_64-linux-gnu/libvulkan.so.1 ] || [ -r /usr/lib/aarch64-linux-gnu/libvulkan.so.1 ] || [ -r /usr/lib64/libvulkan.so.1 ]; then
  vk_loader=yes
fi
pf vulkan_loader "$vk_loader"
vk_icds=""
for icd in /usr/share/vulkan/icd.d/*.json /etc/vulkan/icd.d/*.json; do
  [ -r "$icd" ] || continue
  bn=$(basename "$icd")
  vk_icds="$vk_icds${vk_icds:+,}$bn"
done
pf vulkan_icd "$vk_icds"
if command -v vulkaninfo >/dev/null 2>&1; then
  vks=$(vulkaninfo --summary 2>/dev/null || true)
  vk_dev=$(printf '%s\n' "$vks" | awk -F= '/deviceName/ {v=$2; sub(/^ +/, "", v); if (tolower(v) !~ /llvmpipe/) {print v; exit}}')
  if [ -z "$vk_dev" ]; then
    vk_dev=$(printf '%s\n' "$vks" | awk -F= '/deviceName/ {v=$2; sub(/^ +/, "", v); print v; exit}')
  fi
  vk_api=$(printf '%s\n' "$vks" | awk -F= '/apiVersion/ {v=$2; sub(/^ +/, "", v); if (v ~ /[0-9]+\.[0-9]+/) {print v; exit}}')
  vk_drv=$(printf '%s\n' "$vks" | awk -F= '/driverInfo/ {v=$2; sub(/^ +/, "", v); print v; exit}')
  pf vulkan_device "$vk_dev"
  pf vulkan_api "$vk_api"
  pf vulkan_driver "$vk_drv"
fi
if [ -e /dev/kfd ]; then
  pf kfd yes
  kfd_rw=no
  [ -r /dev/kfd ] && [ -w /dev/kfd ] && kfd_rw=yes
  pf kfd_rw "$kfd_rw"
else
  pf kfd no
  pf kfd_rw no
fi
if command -v rocm-smi >/dev/null 2>&1; then
  pf rocm_smi yes
  rver=$(rocm-smi --showdriverversion 2>/dev/null | sed -n 's/.*Driver version: *//p' | head -n 1)
  [ -n "$rver" ] && pf rocm_version "$rver"
  rgpu=$(rocm-smi --showproductname 2>/dev/null | sed -n 's/.*Card series: *//p' | head -n 1)
  [ -n "$rgpu" ] && pf rocm_gpu "$rgpu"
else
  pf rocm_smi no
fi
if command -v rocminfo >/dev/null 2>&1; then
  pf rocminfo yes
  if [ -z "${rgpu:-}" ]; then
    rgpu=$(rocminfo 2>/dev/null | awk -F: '/Marketing Name:/ {v=$2; sub(/^ +/, "", v); if (v !~ /CPU/) {print v; exit}}')
    [ -n "$rgpu" ] && pf rocm_gpu "$rgpu"
  fi
else
  pf rocminfo no
fi
if [ "$sysname" = "Darwin" ]; then
  mbytes=$(sysctl -n hw.memsize 2>/dev/null)
  [ -n "$mbytes" ] && pf mem_kb "$((mbytes / 1024))"
  brand=$(sysctl -n machdep.cpu.brand_string 2>/dev/null)
  arm64=$(sysctl -n hw.optional.arm64 2>/dev/null)
  if [ "$arm64" = "1" ] || [ -n "$brand" ]; then
    pf metal yes
    pf metal_device "${brand:-Apple Silicon GPU}"
  else
    pf metal no
  fi
else
  pf mem_kb "$(sed -n 's/^MemTotal: *\([0-9]*\).*/\1/p' /proc/meminfo 2>/dev/null)"
fi
pf disk_kb "$(df -Pk "$HOME" 2>/dev/null | awk 'NR==2 {print $4}')"
pf disk_mount "$(df -Pk "$HOME" 2>/dev/null | awk 'NR==2 {print $6}')"
v=""
if [ -n "${TANDEM_PF_SELF:-}" ]; then v="$TANDEM_PF_SELF"
elif [ -n "${TANDEM_PF_PREFIX:-}" ] && [ -x "$TANDEM_PF_PREFIX/venv/bin/python" ]; then
  v=$("$TANDEM_PF_PREFIX/venv/bin/python" -c 'from proxy import _version; print(_version.release())' 2>/dev/null)
fi
if [ -z "$v" ] && command -v tandem-node >/dev/null 2>&1; then
  py=$(head -n 1 "$(command -v tandem-node)" | sed 's/^#!//')
  v=$("$py" -c 'from proxy import _version; print(_version.release())' 2>/dev/null)
fi
pf tandemllm "$v"
ports=""
for dev in /sys/class/infiniband/*; do
  [ -d "$dev" ] || continue
  n=$(ls "$dev/device/net" 2>/dev/null | head -n 1)
  st=$(cat "$dev/ports/1/state" 2>/dev/null | sed 's/^[0-9]*: *//')
  rate=$(cat "$dev/ports/1/rate" 2>/dev/null | sed 's/ .*//')
  ports="$ports${ports:+,}${n:-$(basename "$dev")}:${st:-?}:${rate:-?}"
done
pf cx7 "$ports"
if sudo -n true 2>/dev/null; then pf sudo nopasswd
elif id -nG 2>/dev/null | tr ' ' '\n' | grep -qx -e sudo -e wheel -e admin; then pf sudo password
else pf sudo none
fi
if command -v timedatectl >/dev/null 2>&1; then
  pf ntp "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)"
  pf ntp_on "$(timedatectl show -p NTP --value 2>/dev/null)"
fi
command -v loginctl >/dev/null 2>&1 && pf linger "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)"
if command -v python3 >/dev/null 2>&1; then
  pf python "$(python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null)"
  python3 -c 'import venv, ensurepip' 2>/dev/null && pf venv yes || pf venv no
fi
command -v systemctl >/dev/null 2>&1 && pf systemd yes || pf systemd no
"""


def same_release(a: str | None, b: str | None) -> bool:
    """One TandemLLM release: `0.15.1-test` (VERSION) and `0.15.1.dev0` (an installed wheel's
    metadata) are one, and a local label (`0.15.0+flashnext-3.05`, a recipe's build of the
    release) is no other release."""
    if not a or not b:
        return False
    from proxy import _version

    def norm(v: str) -> str:
        v = v.strip().split("+", 1)[0]
        try:
            return _version.pep440(v)
        except ValueError:
            return v                         # PEP 440 already (an installed wheel's)
    return norm(a) == norm(b)


def parse(text: str) -> dict:
    """The script's `TANDEM-PF key=value` lines as a dict (the first value of a key wins)."""
    out: dict = {}
    for line in (text or "").splitlines():
        if not line.startswith("TANDEM-PF "):
            continue
        k, sep, v = line[len("TANDEM-PF "):].partition("=")
        if sep and k and k not in out:
            out[k.strip()] = v.strip()
    return out


def _ver(text: str | None) -> tuple[int, ...] | None:
    m = re.match(r"^\s*(\d+)\.(\d+)", text or "")
    return (int(m.group(1)), int(m.group(2))) if m else None


def _gib(kb: str | None) -> float | None:
    try:
        return int(kb) / (1024 * 1024)
    except (TypeError, ValueError):
        return None


def row(cid: str, label: str, state: str, value: str, fix: str = "") -> dict:
    return {"id": cid, "label": label, "state": state, "value": value, "fix": fix or None}


def _drm_devices(f: dict) -> list[dict]:
    try:
        n = int(f.get("drm_count") or 0)
    except ValueError:
        n = 0
    devs = []
    for i in range(max(0, min(n, 32))):
        ven = gpucatalog.norm_hex(f.get(f"drm_{i}_vendor"))
        dev = gpucatalog.norm_hex(f.get(f"drm_{i}_device"))
        drv = (f.get(f"drm_{i}_driver") or "").strip().lower()
        pci = f.get(f"drm_{i}_pci") or ""
        render = f.get(f"drm_{i}_render") or ""
        rw = (f.get(f"drm_{i}_render_rw") or "").lower() == "yes"
        if not (ven or dev or drv or render):
            continue
        spec = gpucatalog.lookup_pci(ven, dev)
        name = spec["name"] if spec is not None else None
        devs.append({"vendor": ven, "device": dev, "driver": drv, "pci": pci,
                     "render": render, "rw": rw, "name": name})
    return devs


def detect_runtime(facts: dict) -> str:
    """Choose the best supported runtime (`cuda`, `rocm`, `vulkan`, `metal`, `cpu`) from
    preflight facts."""
    f = facts or {}
    if f.get("driver_smi") or f.get("driver") or f.get("gpu"):
        return "cuda"
    drms = _drm_devices(f)
    has_kfd = (f.get("kfd") or "").lower() == "yes"
    has_amd_drm = any(d["vendor"] == "0x1002" or d["driver"] == "amdgpu" for d in drms)
    if has_kfd and has_amd_drm:
        return "rocm"
    vk_loader = (f.get("vulkan_loader") or "").lower() == "yes"
    vk_icd = bool((f.get("vulkan_icd") or "").strip())
    vk_dev = (f.get("vulkan_device") or "").strip()
    vk_hw = bool(vk_dev) and "llvmpipe" not in vk_dev.lower()
    if drms and (vk_loader or vk_icd or vk_hw):
        return "vulkan"
    if (f.get("system") or "") == "Darwin" and (f.get("metal") or "").lower() == "yes":
        return "metal"
    return "cpu"


def _accelerator_label(f: dict, drv: str | None, drms: list[dict]) -> str:
    if f.get("gpu"):
        return f["gpu"]
    if drv:
        return "NVIDIA GPU"
    if f.get("rocm_gpu"):
        return f["rocm_gpu"]
    if f.get("vulkan_device") and "llvmpipe" not in f["vulkan_device"].lower():
        return f["vulkan_device"]
    if drms:
        d0 = drms[0]
        if d0["name"]:
            return f"{d0['name']} ({d0['driver'] or d0['vendor'] + ':' + d0['device']})"
        return f"{d0['driver'] or 'DRM GPU'} ({d0['vendor']}:{d0['device']})"
    if (f.get("system") or "") == "Darwin" and f.get("metal") == "yes":
        return f.get("metal_device") or "Apple Silicon Metal GPU"
    return "No GPU accelerator reported"


def checks(f: dict, fleet_version: str, now: float, *, install: bool = True,
           engine_ref: str | None = None, runtime: str = "cuda") -> list[dict]:
    """One row per check. `install`: the box would get TandemNode over SSH here (a bare box),
    so Python and the user's services are checked too. `engine_ref`: the engine release Install
    puts beside TandemNode (proxy/nodeinstall.py Package.engine_ref), named in the version row's
    fix. `runtime`: target engine runtime (`auto`, `cuda`, `vulkan`, `rocm`, `metal`, or `cpu`)."""
    rt = (runtime or "cuda").strip().lower()
    if rt == "auto":
        rt = detect_runtime(f)
    if rt not in RUNTIMES:
        raise ValueError(f"unsupported runtime {runtime!r}; expected one of {RUNTIMES} or 'auto'")
    out = []
    sysname = f.get("system") or "Linux"
    linux = sysname == "Linux"
    darwin = sysname == "Darwin"
    os_name = f.get("dgx") or f.get("os") or sysname or "unknown"
    os_id = (f.get("os_id") or "").split()
    ubuntu = len(os_id) == 2 and os_id[0] == "ubuntu" and (_ver(os_id[1]) or (0,)) >= (24, 4)
    arch = f.get("arch") or "?"
    if rt == "metal":
        if darwin:
            out.append(row("os", "OS", "ok", f"{os_name} · {arch}"))
        else:
            out.append(row("os", "OS", "fail", f"{os_name} · {arch}",
                           "The Metal runtime requires macOS on Apple Silicon"))
    elif rt == "cpu" and darwin and not install:
        out.append(row("os", "OS", "ok", f"{os_name} · {arch}"))
    elif not linux:
        out.append(row("os", "OS", "fail", f"{os_name} · {arch}",
                       "TandemNode runs on Linux (x86_64 or aarch64)"))
    elif rt in ("vulkan", "rocm", "cpu") and arch in ("aarch64", "x86_64"):
        out.append(row("os", "OS", "ok", f"{os_name} · {arch}"))
    elif f.get("dgx") or (ubuntu and arch in ("aarch64", "x86_64")):
        out.append(row("os", "OS", "ok", f"{os_name} · {arch}"))
    else:
        out.append(row("os", "OS", "warn", f"{os_name} · {arch}",
                       "Verify this Linux distribution and architecture against the selected runtime."))
    out.append(row("kernel", "Kernel", "ok" if f.get("kernel") else "warn",
                   f.get("kernel") or "not read", "" if f.get("kernel") else
                   "uname -r said nothing"))
    drv = f.get("driver_smi") or f.get("driver")
    drms = _drm_devices(f)
    # Discovery is independent of the accelerator requirements of the install package.
    accelerator = _accelerator_label(f, drv, drms)
    out.append(row("accelerator", "Detected hardware", "ok", accelerator))
    if rt == "cuda":
        if drv:
            out.append(row("driver", "NVIDIA driver", "ok", drv + (f" · {f['gpu']}" if f.get("gpu")
                                                                   else "")))
        else:
            out.append(row("driver", "NVIDIA driver", "fail", "none loaded", "Install the NVIDIA "
                           "driver (DGX OS ships it; on another Ubuntu: sudo ubuntu-drivers install), "
                           "then reboot"))
        cuda = _ver(f.get("cuda"))
        if cuda is None:
            out.append(row("cuda", "CUDA", "fail" if not drv else "warn", "not reported",
                           "nvidia-smi names the CUDA version the driver offers; with no driver "
                           "there is none" if not drv else "nvidia-smi did not say its CUDA "
                           "version; the engine needs 13.0"))
        elif cuda < MIN_CUDA:
            out.append(row("cuda", "CUDA", "fail", f.get("cuda"), "The engine's torch is built for "
                           "CUDA 13.0: update the NVIDIA driver to one that offers 13.0 or later"))
        else:
            out.append(row("cuda", "CUDA", "ok", f.get("cuda")))
    elif rt == "vulkan":
        rw_drms = [d for d in drms if d["rw"]]
        if rw_drms:
            d0 = rw_drms[0]
            label = d0["name"] or f"{d0['vendor']}:{d0['device']}"
            out.append(row("drm", "DRM render node", "ok",
                           f"{d0['render']} · {d0['driver'] or 'drm'} · {label}"))
        elif drms:
            d0 = drms[0]
            out.append(row("drm", "DRM render node", "fail",
                           f"{d0['render']} not read/write ({d0['driver'] or 'drm'})",
                           f"Grant render-node access: sudo usermod -aG render,video "
                           f"{f.get('user') or '$USER'}, then re-login"))
        else:
            out.append(row("drm", "DRM render node", "fail", "none found",
                           "No /dev/dri/renderD* compute GPU node found; verify kernel DRM driver "
                           "(xe, amdgpu, i915) is loaded"))
        vk_loader = (f.get("vulkan_loader") or "").lower() == "yes"
        vk_icd = (f.get("vulkan_icd") or "").strip()
        vk_api = _ver(f.get("vulkan_api"))
        vk_dev = (f.get("vulkan_device") or "").strip()
        if not vk_loader and not vk_dev:
            out.append(row("vulkan", "Vulkan", "fail", "loader not found",
                           "Install Vulkan loader and ICD drivers: sudo apt install "
                           "libvulkan1 mesa-vulkan-drivers vulkan-tools"))
        elif not vk_icd and not vk_dev:
            out.append(row("vulkan", "Vulkan", "fail", "no Vulkan ICD installed",
                           "Install a Vulkan ICD driver (e.g. sudo apt install mesa-vulkan-drivers)"))
        elif vk_api is not None and vk_api < MIN_VULKAN:
            out.append(row("vulkan", "Vulkan", "fail", f"{f.get('vulkan_api')} · {vk_dev or vk_icd}",
                           "TEngine Vulkan requires Vulkan 1.3 or newer: update mesa-vulkan-drivers"))
        elif vk_dev and "llvmpipe" in vk_dev.lower():
            out.append(row("vulkan", "Vulkan", "fail", f"{vk_dev} (software renderer)",
                           "Only CPU software Vulkan (llvmpipe) is visible; install the hardware "
                           "Vulkan ICD and ensure render-node permissions"))
        elif vk_api is not None:
            desc = f"{f.get('vulkan_api')}" + (f" · {vk_dev}" if vk_dev else "") + \
                (f" · {f['vulkan_driver']}" if f.get("vulkan_driver") else "")
            out.append(row("vulkan", "Vulkan", "ok", desc))
        else:
            out.append(row("vulkan", "Vulkan", "warn", f"loader + {vk_icd} (vulkaninfo not installed)",
                           "Install vulkan-tools to verify Vulkan 1.3+ device enumeration"))
    elif rt == "rocm":
        amd_drms = [d for d in drms if d["vendor"] == "0x1002" or d["driver"] == "amdgpu"]
        rw_amd = [d for d in amd_drms if d["rw"]]
        if rw_amd:
            d0 = rw_amd[0]
            label = d0["name"] or f"{d0['vendor']}:{d0['device']}"
            out.append(row("drm", "DRM render node", "ok",
                           f"{d0['render']} · {d0['driver'] or 'amdgpu'} · {label}"))
        elif amd_drms:
            d0 = amd_drms[0]
            out.append(row("drm", "DRM render node", "fail",
                           f"{d0['render']} not read/write ({d0['driver'] or 'amdgpu'})",
                           f"Grant render-node access: sudo usermod -aG render,video "
                           f"{f.get('user') or '$USER'}, then re-login"))
        else:
            out.append(row("drm", "DRM render node", "fail", "no AMD DRM device found",
                           "Verify the amdgpu kernel driver is loaded and /dev/dri/renderD* exists"))
        kfd = (f.get("kfd") or "").lower() == "yes"
        kfd_rw = (f.get("kfd_rw") or "").lower() == "yes"
        if kfd and kfd_rw:
            out.append(row("kfd", "ROCm KFD", "ok", "/dev/kfd read/write"))
        elif kfd:
            out.append(row("kfd", "ROCm KFD", "fail", "/dev/kfd not read/write",
                           f"Grant KFD access: sudo usermod -aG render,video "
                           f"{f.get('user') or '$USER'}, then re-login"))
        else:
            out.append(row("kfd", "ROCm KFD", "fail", "/dev/kfd not found",
                           "Install ROCm kernel driver support so /dev/kfd is exposed"))
        has_rocm_tool = (f.get("rocm_smi") or "").lower() == "yes" or (
            f.get("rocminfo") or "").lower() == "yes"
        if has_rocm_tool or f.get("rocm_version"):
            parts = [p for p in (f.get("rocm_version"), f.get("rocm_gpu")) if p]
            out.append(row("rocm", "ROCm", "ok", " · ".join(parts) if parts else "rocm-smi/rocminfo present"))
        else:
            out.append(row("rocm", "ROCm", "warn", "rocm-smi/rocminfo not found",
                           "Install ROCm user-space utilities (rocm-smi, rocminfo) to inspect AMD GPUs"))
    elif rt == "metal":
        if darwin and (f.get("metal") or "").lower() == "yes":
            out.append(row("metal", "Metal", "ok", f.get("metal_device") or "Apple Metal available"))
        else:
            out.append(row("metal", "Metal", "fail", "unavailable",
                           "Metal requires macOS with an Apple Silicon or Metal-capable GPU"))
    disk = _gib(f.get("disk_kb"))
    where = f.get("disk_mount") or f.get("home") or "~"
    if disk is None:
        out.append(row("disk", "Disk free", "warn", "not read", f"df {where} said nothing"))
    elif disk < DISK_FAIL_GIB:
        out.append(row("disk", "Disk free", "fail", f"{disk:.0f} GiB on {where}",
                       f"TandemNode and the engine's environment need {DISK_FAIL_GIB} GiB: free "
                       f"space on {where}"))
    elif disk < DISK_WARN_GIB:
        out.append(row("disk", "Disk free", "warn", f"{disk:.0f} GiB on {where}",
                       f"Enough for TandemNode and the engine; a model's weights need "
                       f"{DISK_WARN_GIB} GiB or more: free space before Serve a model"))
    else:
        out.append(row("disk", "Disk free", "ok", f"{_size(disk)} on {where}"))
    mem = _gib(f.get("mem_kb"))
    mem_warn_gib = MEM_WARN_GIB if rt == "cuda" else MEM_WARN_DISCRETE_GIB
    if mem is None:
        out.append(row("memory", "Memory", "warn", "not read", "/proc/meminfo said nothing"))
    else:
        warn_msg = ("Less than a GB10's 128 GB: only small models fit here" if rt == "cuda"
                    else f"Less than {mem_warn_gib} GiB host RAM: model loading may be constrained")
        out.append(row("memory", "Memory", "ok" if mem >= mem_warn_gib else "warn",
                       f"{mem:.1f} GiB", "" if mem >= mem_warn_gib else warn_msg))
    have = (f.get("tandemllm") or "").strip()            # TandemNode's release there (SCRIPT)
    if not have:
        out.append(row("tandemllm", "TandemNode", "ok", f"not installed · Install puts "
                       f"{fleet_version}"))
    elif same_release(have, fleet_version):
        out.append(row("tandemllm", "TandemNode", "ok", f"{have} · the fleet's version"))
    else:
        eng = (f" and the engine's runtime with install.sh --ref {engine_ref}" if engine_ref
               else "")
        out.append(row("tandemllm", "TandemNode", "fail", f"{have} · the fleet runs "
                       f"{fleet_version}", f"Every node runs the fleet's version: update "
                       f"TandemNode on this box to {fleet_version} (or remove it: Install puts "
                       f"TandemNode {fleet_version}{eng}), then check again. Install refuses "
                       f"{have}"))
    cx = [p.split(":") for p in (f.get("cx7") or "").split(",") if p]
    if not cx:
        out.append(row("cx7", "ConnectX-7", "warn", "no ConnectX port", "LAN only: no fabric "
                       "link, so no Split across this box; Single and Replicas work"))
    else:
        words = []
        for p in cx:
            name, st, rate = (p + ["?", "?"])[:3]
            up = st.upper().startswith("ACTIVE")
            words.append(f"{name} {'up ' + rate + 'G' if up and rate != '?' else 'up' if up else 'no link'}")
        out.append(row("cx7", "ConnectX-7", "ok", f"{len(cx)} port{'s' if len(cx) > 1 else ''} · "
                       + ", ".join(words)))
    sudo = f.get("sudo")
    if sudo in ("nopasswd", "password"):
        out.append(row("sudo", "sudo", "ok", "available · asked per action in the Link step, "
                       "never stored"))
    else:
        out.append(row("sudo", "sudo", "warn", "not available to this user",
                       "Only the Link step needs it (link addresses, MTU): add the user to the "
                       "sudo group, or set the link up by hand"))
    skew = None
    try:
        skew = float(f["now"]) - now
    except (KeyError, TypeError, ValueError):
        pass
    synced = f.get("ntp")
    if skew is not None and abs(skew) > CLOCK_SKEW_S:
        out.append(row("clock", "Clock", "fail", f"{abs(skew):.0f} s {'ahead' if skew > 0 else 'behind'}"
                       f"{' · NTP off' if f.get('ntp_on') == 'no' else ''}",
                       "Run sudo timedatectl set-ntp true on the node. Certificates and metrics "
                       "need a correct clock"))
    elif synced == "no":
        out.append(row("clock", "Clock", "fail", "not synchronised" +
                       (" · NTP off" if f.get("ntp_on") == "no" else ""),
                       "Run sudo timedatectl set-ntp true on the node. Certificates and metrics "
                       "need a correct clock"))
    else:
        out.append(row("clock", "Clock", "ok", "synchronised" if synced == "yes" else
                       "within 5 s of the controller"))
    if install:
        lg = f.get("linger")
        if lg == "no":
            out.append(row("linger", "Services after logout", "warn", "off for " +
                           (f.get("user") or "this user"), f"The agent is a user service and stops "
                           f"when the last session ends: run sudo loginctl enable-linger "
                           f"{f.get('user') or '$USER'} on the node"))
        else:
            out.append(row("linger", "Services after logout", "ok", "kept (linger on)" if lg ==
                           "yes" else "not reported"))
        py = _ver(f.get("python"))
        if py is None or py < (3, 11) or f.get("venv") != "yes":
            out.append(row("python", "Python", "fail", (f.get("python") or "none") +
                           ("" if f.get("venv") == "yes" else " · no venv"),
                           "Install needs Python 3.11 or later with venv: sudo apt install "
                           "python3-venv (DGX OS has Python 3.12)"))
        else:
            out.append(row("python", "Python", "ok", f"{f.get('python')} with venv"))
        if f.get("systemd") != "yes":
            out.append(row("systemd", "systemd", "fail", "not found", "The agent runs as a "
                           "systemd user unit; this box has no systemctl"))
    return out


def _size(gib: float) -> str:
    return f"{gib / 1024:.1f} TiB" if gib >= 1024 else f"{gib:.0f} GiB"


def verdict(rows: list[dict], installed: bool) -> dict:
    """{fails, warns, install: needed|skip|refused, why}. `installed`: TandemNode answers there
    (a paired node): Install is skipped when its TandemLLM is the fleet's."""
    fails = [r for r in rows if r["state"] == "fail"]
    tv = next((r for r in rows if r["id"] == "tandemllm"), None)
    if tv is not None and tv["state"] == "fail":
        install, why = "refused", tv["value"]
    elif installed:
        install, why = "skip", "TandemNode answers there and runs the fleet's version"
    else:
        install, why = "needed", "nothing installed"
    return {"fails": len(fails), "warns": sum(1 for r in rows if r["state"] == "warn"),
            "install": install, "why": why}
