"""Oriented 3D bounding box fitting aligned to ground plane and track heading."""

from __future__ import annotations

import math
from typing import Any, Sequence

import numpy as np

from .pipeline_config import CLASS_3D_SIZE_LIMITS


def fit_oriented_3d_box(
    points_3d: Sequence[Sequence[float]],
    class_name: str,
    *,
    trajectory_pts: Sequence[Sequence[float]] | None = None,
    min_points: int = 1,
) -> dict[str, Any]:
    """Fit a ground-plane-aligned 3D oriented bounding box from 3D points and optional trajectory."""
    cls_key = (class_name or "object").strip().lower()
    limits = CLASS_3D_SIZE_LIMITS.get(cls_key) or CLASS_3D_SIZE_LIMITS.get("car")

    pts = np.asarray(points_3d, dtype=np.float64) if points_3d is not None else np.zeros((0, 3))
    if pts.ndim != 2 or pts.shape[0] < min_points:
        default_dim = [
            round((limits["w"][0] + limits["w"][1]) * 0.5, 2),
            round((limits["h"][0] + limits["h"][1]) * 0.5, 2),
            round((limits["l"][0] + limits["l"][1]) * 0.5, 2),
        ]
        return {
            "center": [0.0, 0.0, 0.0],
            "dimensions": default_dim,
            "yaw_rad": 0.0,
            "size_status": "INSUFFICIENT_POINTS",
            "low_confidence": True,
        }

    center = np.median(pts, axis=0)

    # Estimate yaw heading around Y (vertical) axis
    yaw = 0.0
    traj = np.asarray(trajectory_pts, dtype=np.float64) if trajectory_pts is not None else pts
    if traj.ndim == 2 and len(traj) >= 2:
        disp = traj[-1] - traj[0]
        horiz = math.hypot(float(disp[0]), float(disp[2]))
        if horiz >= 1.0:
            yaw = math.atan2(float(disp[0]), float(disp[2]))
        elif len(pts) >= 4:
            xz = pts[:, [0, 2]] - np.mean(pts[:, [0, 2]], axis=0)
            cov = np.cov(xz.T)
            vals, vecs = np.linalg.eigh(cov)
            major = vecs[:, int(np.argmax(vals))]
            yaw = math.atan2(float(major[0]), float(major[1]))

    # Rotate points into object frame to measure width (X), height (Y), length (Z)
    c, s = math.cos(-yaw), math.sin(-yaw)
    rot_xz = np.array([[c, -s], [s, c]], dtype=np.float64)
    local_xz = (pts[:, [0, 2]] - center[[0, 2]]) @ rot_xz.T
    local_y = pts[:, 1] - center[1]

    if len(pts) >= 3:
        raw_w = float(np.ptp(local_xz[:, 0]))
        raw_h = float(np.ptp(local_y))
        raw_l = float(np.ptp(local_xz[:, 1]))
    else:
        raw_w = raw_h = raw_l = 0.0

    # Check against per-class plausible limits
    out_of_range = False
    if raw_w <= 0.05 or raw_l <= 0.05:
        w = (limits["w"][0] + limits["w"][1]) * 0.5
        h = (limits["h"][0] + limits["h"][1]) * 0.5
        l = (limits["l"][0] + limits["l"][1]) * 0.5
    else:
        out_of_range = not (
            limits["w"][0] <= raw_w <= limits["w"][1]
            and limits["h"][0] <= max(raw_h, limits["h"][0]) <= limits["h"][1]
            and limits["l"][0] <= raw_l <= limits["l"][1]
        )
        w = float(np.clip(raw_w, limits["w"][0], limits["w"][1]))
        h = float(np.clip(raw_h if raw_h > 0.1 else (limits["h"][0] + limits["h"][1]) * 0.5, limits["h"][0], limits["h"][1]))
        l = float(np.clip(raw_l, limits["l"][0], limits["l"][1]))

    return {
        "center": [round(float(v), 3) for v in center],
        "dimensions": [round(w, 3), round(h, 3), round(l, 3)],
        "yaw_rad": round(float(yaw), 4),
        "size_status": "OUT_OF_RANGE" if out_of_range else "VALID",
        "low_confidence": out_of_range,
    }
