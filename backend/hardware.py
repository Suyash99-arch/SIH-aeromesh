"""Automatic hardware selection for local AeroMesh workers (CUDA torch + optional pycolmap CUDA + CPU/RAM caps)."""

from __future__ import annotations

import os
from typing import Any


def _detect_total_ram_mb() -> int:
    try:
        import psutil  # type: ignore
        return int(psutil.virtual_memory().total / (1024 * 1024))
    except Exception:
        pass
    try:
        if os.name == "nt":
            import ctypes
            class MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("sullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]
            stat = MEMORYSTATUSEX()
            stat.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat))
            return int(stat.ullTotalPhys / (1024 * 1024))
    except Exception:
        pass
    return 8192


def detect_compute_hardware(
    *,
    torch_mod: Any = None,
    pycolmap_mod: Any = None,
    cpu_count: int | None = None,
    ram_mb: int | None = None,
) -> dict[str, Any]:
    """Detect torch CUDA, pycolmap CUDA (pycolmap.has_cuda), CPU cores, and RAM; compute safe thread/feature caps."""
    if torch_mod is None:
        try:
            import torch as _torch  # type: ignore
            torch_mod = _torch
        except ImportError:
            torch_mod = None

    if pycolmap_mod is None:
        try:
            import pycolmap as _pycolmap  # type: ignore
            pycolmap_mod = _pycolmap
        except ImportError:
            pycolmap_mod = None

    torch_cuda = False
    gpu_name = None
    try:
        if torch_mod is not None and bool(torch_mod.cuda.is_available()):
            torch_cuda = True
            try:
                gpu_name = str(torch_mod.cuda.get_device_name(0))
            except Exception:
                gpu_name = "CUDA GPU"
    except Exception:
        torch_cuda = False

    pycolmap_cuda = False
    try:
        if pycolmap_mod is not None and bool(getattr(pycolmap_mod, "has_cuda", False)):
            pycolmap_cuda = True
    except Exception:
        pycolmap_cuda = False

    cores = max(1, int(cpu_count or os.cpu_count() or 4))
    total_ram = max(512, int(ram_mb or _detect_total_ram_mb()))

    # Safe thread cap: leave 1-2 cores for OS/UI, cap at 8
    safe_threads = max(1, min(cores - 1 if cores > 2 else 1, 8))
    if total_ram < 4096:
        safe_threads = min(safe_threads, 2)

    yolo_device = "cuda" if torch_cuda else "cpu"
    depth_device = "cuda" if torch_cuda else "cpu"
    sfm_device = "cuda" if pycolmap_cuda else "cpu"
    summary = f"YOLO/Depth={yolo_device}" + (f" ({gpu_name})" if gpu_name else "") + f", SfM={sfm_device}, threads={safe_threads}"

    return {
        "yolo_device": yolo_device,
        "depth_device": depth_device,
        "sfm_device": sfm_device,
        "torch_cuda": torch_cuda,
        "pycolmap_cuda": pycolmap_cuda,
        "gpu_name": gpu_name,
        "cpu_count": cores,
        "total_ram_mb": total_ram,
        "safe_threads": safe_threads,
        "summary": summary,
    }


def get_pycolmap_device(pycolmap_mod: Any) -> Any:
    """Return pycolmap.Device.cuda only if pycolmap.has_cuda is True; otherwise pycolmap.Device.cpu."""
    try:
        if getattr(pycolmap_mod, "has_cuda", False) and hasattr(pycolmap_mod.Device, "cuda"):
            return pycolmap_mod.Device.cuda
    except Exception:
        pass
    return pycolmap_mod.Device.cpu
