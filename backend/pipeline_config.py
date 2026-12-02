"""Centralized, documented configuration for AeroMesh detection, tracking, and 3D box fitting.

Supports optional JSON/YAML overrides via AEROMESH_PIPELINE_CONFIG and environment variables.
All defaults are general-purpose and must never be hard-coded to specific videos or mission IDs.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any


def _env_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def _env_float(name: str, default: float) -> float:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        return float(raw)
    except ValueError:
        return default


def _env_int(name: str, default: int) -> int:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        return int(raw)
    except ValueError:
        return default


def load_pipeline_overrides() -> dict[str, Any]:
    cfg_path = os.getenv("AEROMESH_PIPELINE_CONFIG", "").strip()
    if not cfg_path:
        return {}
    p = Path(cfg_path)
    if not p.is_file():
        return {}
    try:
        text = p.read_text(encoding="utf-8")
        if p.suffix.lower() in (".yaml", ".yml"):
            import yaml  # optional; in requirements-dev / local
            return yaml.safe_load(text) or {}
        return json.loads(text) or {}
    except Exception:
        return {}


_OVERRIDES = load_pipeline_overrides()

# --- Detection Confidence & Box Sanity ---
CLASS_CONFIDENCE_THRESHOLDS: dict[str, float] = {
    "car": 0.36,
    "van": 0.38,
    "truck": 0.38,
    "bus": 0.40,
    "person": 0.42,
    "pedestrian": 0.42,
    "people": 0.42,
    "bicycle": 0.44,
    "motorcycle": 0.44,
    "motor": 0.44,
    "tricycle": 0.45,
    "awning-tricycle": 0.45,
    **_OVERRIDES.get("class_confidence_thresholds", {}),
}

DETECTION_MIN_BOX_PX: float = _env_float("DETECTION_MIN_BOX_PX", float(_OVERRIDES.get("min_box_px", 8.0)))
DETECTION_MIN_AREA_RATIO: float = _env_float("DETECTION_MIN_AREA_RATIO", float(_OVERRIDES.get("min_area_ratio", 0.00012)))
DETECTION_MAX_AREA_RATIO: float = _env_float("DETECTION_MAX_AREA_RATIO", float(_OVERRIDES.get("max_area_ratio", 0.35)))
DETECTION_MAX_ASPECT_RATIO: float = _env_float("DETECTION_MAX_ASPECT_RATIO", float(_OVERRIDES.get("max_aspect_ratio", 6.0)))

# --- Conservative Sky-Context Filter ---
# Disabled for classes that can legitimately appear against sky (ridge/ship/aircraft).
ENABLE_SKY_CONTEXT_FILTER: bool = _env_bool("ENABLE_SKY_CONTEXT_FILTER", bool(_OVERRIDES.get("enable_sky_context_filter", True)))
SKY_RING_THRESHOLD: float = _env_float("SKY_RING_THRESHOLD", float(_OVERRIDES.get("sky_ring_threshold", 0.70)))
SKY_FILTER_MAX_CONF: float = _env_float("SKY_FILTER_MAX_CONF", float(_OVERRIDES.get("sky_filter_max_conf", 0.75)))
SKY_FILTER_MAX_AREA_RATIO: float = _env_float("SKY_FILTER_MAX_AREA_RATIO", float(_OVERRIDES.get("sky_filter_max_area_ratio", 0.015)))
SKY_FILTER_EXEMPT_CLASSES: frozenset[str] = frozenset({
    "person", "pedestrian", "people", "airplane", "aircraft", "drone", "boat", "ship", "vessel",
})

# --- Tracking & Stitching ---
TRACK_MAX_MISSED_FRAMES: int = _env_int("TRACK_MAX_MISSED_FRAMES", int(_OVERRIDES.get("track_max_missed_frames", 6)))
TRACK_IOU_THRESHOLD: float = _env_float("TRACK_IOU_THRESHOLD", float(_OVERRIDES.get("track_iou_threshold", 0.25)))
TRACK_STITCH_MAX_GAP_S: float = _env_float("TRACK_STITCH_MAX_GAP_S", float(_OVERRIDES.get("stitch_max_gap_s", 3.5)))
TRACK_STITCH_MAX_DIST_PX: float = _env_float("TRACK_STITCH_MAX_DIST_PX", float(_OVERRIDES.get("stitch_max_dist_px", 250.0)))
TRACK_MIN_APPEARANCE_SIM: float = _env_float("TRACK_MIN_APPEARANCE_SIM", float(_OVERRIDES.get("min_appearance_sim", 0.35)))

# --- Phase 4: Adaptive Frame Selection ---
FRAME_MIN_MOTION_PX: float = _env_float("FRAME_MIN_MOTION_PX", float(_OVERRIDES.get("frame_min_motion_px", 2.0)))
FRAME_TARGET_MOTION_MIN: float = _env_float("FRAME_TARGET_MOTION_MIN", float(_OVERRIDES.get("frame_target_motion_min", 6.0)))
FRAME_TARGET_MOTION_MAX: float = _env_float("FRAME_TARGET_MOTION_MAX", float(_OVERRIDES.get("frame_target_motion_max", 45.0)))
FRAME_MAX_GAP_SECONDS: float = _env_float("FRAME_MAX_GAP_SECONDS", float(_OVERRIDES.get("frame_max_gap_seconds", 1.5)))

# --- SfM Registration & Honest Fallback ---
SFM_MIN_REGISTRATION_RATIO: float = _env_float("SFM_MIN_REGISTRATION_RATIO", float(_OVERRIDES.get("sfm_min_registration_ratio", 0.50)))
COLMAP_EXHAUSTIVE_MAX_FRAMES: int = _env_int("COLMAP_EXHAUSTIVE_MAX_FRAMES", int(_OVERRIDES.get("colmap_exhaustive_max_frames", 40)))

# --- Phase 3: Per-Class Plausible 3D Bounding Box Limits [min_w, max_w, min_h, max_h, min_l, max_l] (meters) ---
CLASS_3D_SIZE_LIMITS: dict[str, dict[str, tuple[float, float]]] = {
    "car": {"w": (1.4, 2.4), "h": (1.1, 2.2), "l": (3.0, 5.6)},
    "van": {"w": (1.6, 2.6), "h": (1.5, 2.9), "l": (3.5, 6.8)},
    "truck": {"w": (1.8, 3.2), "h": (1.8, 4.4), "l": (4.2, 14.0)},
    "bus": {"w": (2.0, 3.2), "h": (2.2, 4.4), "l": (6.0, 15.0)},
    "person": {"w": (0.3, 1.2), "h": (0.8, 2.3), "l": (0.3, 1.2)},
    "pedestrian": {"w": (0.3, 1.2), "h": (0.8, 2.3), "l": (0.3, 1.2)},
    "people": {"w": (0.3, 1.5), "h": (0.8, 2.3), "l": (0.3, 1.5)},
    "bicycle": {"w": (0.4, 1.2), "h": (0.7, 1.8), "l": (1.0, 2.4)},
    "motorcycle": {"w": (0.5, 1.4), "h": (0.8, 1.9), "l": (1.2, 2.8)},
    "motor": {"w": (0.5, 1.4), "h": (0.8, 1.9), "l": (1.2, 2.8)},
    "tricycle": {"w": (0.7, 1.8), "h": (0.9, 2.2), "l": (1.4, 3.5)},
    "awning-tricycle": {"w": (0.8, 2.0), "h": (1.1, 2.4), "l": (1.6, 3.8)},
    **_OVERRIDES.get("class_3d_size_limits", {}),
}
