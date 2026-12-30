"""Hardware GPU catalog for multi-vendor telemetry, preflight, and onboarding.

Provides PCI vendor/device lookup (Intel Arc Battlemage/Alchemist, NVIDIA Blackwell/Hopper/Ada/
Ampere, AMD RDNA3/RDNA4/CDNA, and Apple Silicon), vendor naming, default runtime recommendation
(`cuda`, `vulkan`, `rocm`, `metal`, `cpu`), and discrete-vs-unified memory pool classification.
"""

from __future__ import annotations

VENDORS: dict[str, str] = {
    "0x8086": "Intel",
    "0x10de": "NVIDIA",
    "0x1002": "AMD",
    "0x106b": "Apple",
}

# (vendor_id, device_id) -> {"name", "vendor", "family", "runtime", "unified"}
PCI_DEVICES: dict[tuple[str, str], dict] = {
    # Intel Arc Battlemage (Xe2) & Arc Pro
    ("0x8086", "0xe223"): {"name": "Intel Arc Pro B70", "vendor": "Intel",
                           "family": "Battlemage", "runtime": "vulkan", "unified": False},
    ("0x8086", "0xe211"): {"name": "Intel Arc Pro B60", "vendor": "Intel",
                           "family": "Battlemage", "runtime": "vulkan", "unified": False},
    ("0x8086", "0xe212"): {"name": "Intel Arc Pro B50", "vendor": "Intel",
                           "family": "Battlemage", "runtime": "vulkan", "unified": False},
    ("0x8086", "0xe20b"): {"name": "Intel Arc B580", "vendor": "Intel",
                           "family": "Battlemage", "runtime": "vulkan", "unified": False},
    ("0x8086", "0xe20c"): {"name": "Intel Arc B570", "vendor": "Intel",
                           "family": "Battlemage", "runtime": "vulkan", "unified": False},
    # Intel Arc Alchemist (Xe-HPG)
    ("0x8086", "0x56a0"): {"name": "Intel Arc A770", "vendor": "Intel",
                           "family": "Alchemist", "runtime": "vulkan", "unified": False},
    ("0x8086", "0x56a1"): {"name": "Intel Arc A750", "vendor": "Intel",
                           "family": "Alchemist", "runtime": "vulkan", "unified": False},
    ("0x8086", "0x56a5"): {"name": "Intel Arc A580", "vendor": "Intel",
                           "family": "Alchemist", "runtime": "vulkan", "unified": False},
    ("0x8086", "0x56a6"): {"name": "Intel Arc A380", "vendor": "Intel",
                           "family": "Alchemist", "runtime": "vulkan", "unified": False},
    ("0x8086", "0x56b1"): {"name": "Intel Arc Pro A60", "vendor": "Intel",
                           "family": "Alchemist", "runtime": "vulkan", "unified": False},
    ("0x8086", "0x56b0"): {"name": "Intel Arc Pro A40", "vendor": "Intel",
                           "family": "Alchemist", "runtime": "vulkan", "unified": False},
    # NVIDIA Blackwell / Hopper / Ada / Ampere
    ("0x10de", "0x2b85"): {"name": "NVIDIA GeForce RTX 5090", "vendor": "NVIDIA",
                           "family": "Blackwell", "runtime": "cuda", "unified": False},
    ("0x10de", "0x2c02"): {"name": "NVIDIA GeForce RTX 5080", "vendor": "NVIDIA",
                           "family": "Blackwell", "runtime": "cuda", "unified": False},
    ("0x10de", "0x2c05"): {"name": "NVIDIA GeForce RTX 5070 Ti", "vendor": "NVIDIA",
                           "family": "Blackwell", "runtime": "cuda", "unified": False},
    ("0x10de", "0x2bb1"): {"name": "NVIDIA RTX PRO 6000 Blackwell", "vendor": "NVIDIA",
                           "family": "Blackwell", "runtime": "cuda", "unified": False},
    ("0x10de", "0x2901"): {"name": "NVIDIA B200", "vendor": "NVIDIA",
                           "family": "Blackwell", "runtime": "cuda", "unified": False},
    ("0x10de", "0x2335"): {"name": "NVIDIA H200", "vendor": "NVIDIA",
                           "family": "Hopper", "runtime": "cuda", "unified": False},
    ("0x10de", "0x2330"): {"name": "NVIDIA H100", "vendor": "NVIDIA",
                           "family": "Hopper", "runtime": "cuda", "unified": False},
    ("0x10de", "0x26b9"): {"name": "NVIDIA L40S", "vendor": "NVIDIA",
                           "family": "Ada", "runtime": "cuda", "unified": False},
    ("0x10de", "0x27b8"): {"name": "NVIDIA L4", "vendor": "NVIDIA",
                           "family": "Ada", "runtime": "cuda", "unified": False},
    ("0x10de", "0x2684"): {"name": "NVIDIA GeForce RTX 4090", "vendor": "NVIDIA",
                           "family": "Ada", "runtime": "cuda", "unified": False},
    ("0x10de", "0x2704"): {"name": "NVIDIA GeForce RTX 4080", "vendor": "NVIDIA",
                           "family": "Ada", "runtime": "cuda", "unified": False},
    ("0x10de", "0x2782"): {"name": "NVIDIA GeForce RTX 4070 Ti", "vendor": "NVIDIA",
                           "family": "Ada", "runtime": "cuda", "unified": False},
    ("0x10de", "0x20b5"): {"name": "NVIDIA A100 80GB", "vendor": "NVIDIA",
                           "family": "Ampere", "runtime": "cuda", "unified": False},
    ("0x10de", "0x2203"): {"name": "NVIDIA GeForce RTX 3090 Ti", "vendor": "NVIDIA",
                           "family": "Ampere", "runtime": "cuda", "unified": False},
    ("0x10de", "0x2204"): {"name": "NVIDIA GeForce RTX 3090", "vendor": "NVIDIA",
                           "family": "Ampere", "runtime": "cuda", "unified": False},
    # AMD RDNA4
    ("0x1002", "0x7550"): {"name": "AMD Radeon RX 9070 XT", "vendor": "AMD",
                           "family": "RDNA4", "runtime": "rocm", "unified": False},
    ("0x1002", "0x7551"): {"name": "AMD Radeon RX 9070", "vendor": "AMD",
                           "family": "RDNA4", "runtime": "rocm", "unified": False},
    # AMD RDNA3
    ("0x1002", "0x744c"): {"name": "AMD Radeon RX 7900 XTX", "vendor": "AMD",
                           "family": "RDNA3", "runtime": "rocm", "unified": False},
    ("0x1002", "0x7448"): {"name": "AMD Radeon PRO W7900", "vendor": "AMD",
                           "family": "RDNA3", "runtime": "rocm", "unified": False},
    ("0x1002", "0x747e"): {"name": "AMD Radeon RX 7800 XT", "vendor": "AMD",
                           "family": "RDNA3", "runtime": "rocm", "unified": False},
    ("0x1002", "0x7470"): {"name": "AMD Radeon RX 7700 XT", "vendor": "AMD",
                           "family": "RDNA3", "runtime": "rocm", "unified": False},
    ("0x1002", "0x7480"): {"name": "AMD Radeon RX 7600", "vendor": "AMD",
                           "family": "RDNA3", "runtime": "rocm", "unified": False},
    # AMD CDNA
    ("0x1002", "0x74a5"): {"name": "AMD Instinct MI325X", "vendor": "AMD",
                           "family": "CDNA3", "runtime": "rocm", "unified": False},
    ("0x1002", "0x74a1"): {"name": "AMD Instinct MI300X", "vendor": "AMD",
                           "family": "CDNA3", "runtime": "rocm", "unified": False},
    ("0x1002", "0x74a0"): {"name": "AMD Instinct MI300A", "vendor": "AMD",
                           "family": "CDNA3", "runtime": "rocm", "unified": True},
    ("0x1002", "0x7408"): {"name": "AMD Instinct MI250X", "vendor": "AMD",
                           "family": "CDNA2", "runtime": "rocm", "unified": False},
    ("0x1002", "0x740f"): {"name": "AMD Instinct MI210", "vendor": "AMD",
                           "family": "CDNA2", "runtime": "rocm", "unified": False},
}

PCI_NAMES: dict[tuple[str, str], str] = {k: v["name"] for k, v in PCI_DEVICES.items()}

_DRIVER_VENDORS: dict[str, str] = {
    "nvidia": "NVIDIA",
    "nouveau": "NVIDIA",
    "xe": "Intel",
    "i915": "Intel",
    "amdgpu": "AMD",
    "radeon": "AMD",
    "metal": "Apple",
    "iokit": "Apple",
}


def norm_hex(value: str | None) -> str:
    """Normalize a PCI vendor/device id to lowercase `0x....` or empty string."""
    s = (value or "").strip().lower()
    if not s:
        return ""
    if s.startswith("0x"):
        s = s[2:]
    s = s.strip()
    return f"0x{s}" if s else ""


def lookup_pci(vendor_id: str | None, device_id: str | None) -> dict | None:
    """Return catalog metadata for `(vendor_id, device_id)`, or None if unknown."""
    ven, dev = norm_hex(vendor_id), norm_hex(device_id)
    if not ven or not dev:
        return None
    spec = PCI_DEVICES.get((ven, dev))
    if spec is None:
        return None
    return dict(spec, vendor_id=ven, device_id=dev)


def lookup_apple(brand: str | None) -> dict | None:
    """Classify an Apple Silicon chip brand string (e.g. `Apple M3 Ultra`)."""
    text = (brand or "").strip()
    if not text:
        return None
    low = text.lower()
    if "apple" in low or low.startswith(("m1", "m2", "m3", "m4", "m5")):
        name = text if text.lower().endswith("gpu") else f"{text} GPU"
        return {"name": name, "vendor": "Apple", "family": "Apple Silicon",
                "runtime": "metal", "unified": True}
    return None


def vendor_name(vendor_id: str | None = None, *, name: str | None = None,
                driver: str | None = None) -> str | None:
    """Human-readable GPU vendor name from PCI vendor ID, kernel driver, or product name."""
    ven = norm_hex(vendor_id)
    if ven in VENDORS:
        return VENDORS[ven]
    drv = (driver or "").strip().lower()
    if drv in _DRIVER_VENDORS:
        return _DRIVER_VENDORS[drv]
    low = (name or "").strip().lower()
    if "nvidia" in low or "geforce" in low or "quadro" in low or "gb10" in low:
        return "NVIDIA"
    if "intel" in low or "arc " in low:
        return "Intel"
    if "amd" in low or "radeon" in low or "instinct" in low:
        return "AMD"
    if "apple" in low:
        return "Apple"
    return None


def device_name(vendor_id: str | None, device_id: str | None, *,
                product_name: str | None = None, driver: str | None = None) -> str:
    """Best display name for a PCI/DRM GPU: catalog entry, sysfs `product_name`, or vendor+id."""
    spec = lookup_pci(vendor_id, device_id)
    if spec is not None:
        return spec["name"]
    pname = (product_name or "").strip()
    if pname:
        return pname
    ven, dev = norm_hex(vendor_id), norm_hex(device_id)
    vname = vendor_name(ven, driver=driver)
    vlabel = f"{vname} GPU" if vname else f"{driver or 'DRM'} GPU"
    if ven and dev:
        return f"{vlabel} ({ven.removeprefix('0x')}:{dev.removeprefix('0x')})"
    return vlabel


def is_unified(*, vendor_id: str | None = None, device_id: str | None = None,
               name: str | None = None, driver: str | None = None,
               pci_bus_id: str | None = None, vram_total_bytes: int | None = None) -> bool:
    """Classify whether a GPU shares unified system memory (`True`) or has discrete VRAM (`False`)."""
    spec = lookup_pci(vendor_id, device_id)
    if spec is not None and spec.get("unified") is not None:
        return bool(spec["unified"])
    low_name = (name or "").strip().lower()
    if "gb10" in low_name or "mi300a" in low_name or "apple" in low_name:
        return True
    if vram_total_bytes is not None and vram_total_bytes > 0:
        return False
    drv = (driver or "").strip().lower()
    pci = (pci_bus_id or "").strip().lower()
    if drv in ("metal", "iokit"):
        return True
    if drv in ("xe", "i915") and pci.endswith(":00:02.0"):
        return True
    if drv == "amdgpu" and vram_total_bytes == 0:
        return True
    return False


def default_runtime(*, vendor_id: str | None = None, device_id: str | None = None,
                    driver: str | None = None, name: str | None = None,
                    system: str | None = None, has_kfd: bool = False) -> str:
    """Recommended inference runtime (`cuda`, `rocm`, `vulkan`, `metal`, `cpu`) for a device."""
    spec = lookup_pci(vendor_id, device_id)
    if spec is not None:
        rt = spec["runtime"]
        if rt == "rocm" and not has_kfd and (driver or "").lower() == "amdgpu":
            return "vulkan"
        return rt
    ven = norm_hex(vendor_id)
    drv = (driver or "").strip().lower()
    if ven == "0x10de" or drv in ("nvidia", "nvml", "nvidia-smi"):
        return "cuda"
    if ven == "0x1002" or drv == "amdgpu":
        return "rocm" if has_kfd else "vulkan"
    if ven == "0x8086" or drv in ("xe", "i915"):
        return "vulkan"
    if (system or "").lower() == "darwin" or drv in ("metal", "iokit") or lookup_apple(name):
        return "metal"
    return "cpu"
