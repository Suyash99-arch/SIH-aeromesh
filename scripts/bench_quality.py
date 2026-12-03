"""Benchmark AeroMesh reconstruction, detection, tracking, and trajectory quality across multiple clips."""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
import time
from pathlib import Path

_REPO_ROOT = str(Path(__file__).resolve().parent.parent)
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from backend.hardware import detect_compute_hardware
from scripts.local_worker import _default_pipeline_runner


DEFAULT_CLIPS = [
    "backend/demo_seed/5b42657c-2f5f-4b41-826b-0f7664e51954/proxy/video_proxy.mp4",
    "data/missions/15389cad-b913-4d4f-aa55-80bfd501ea29/original_clip_b.mp4",
    "data/missions/0f3f8329-0fdd-4e89-9998-55445a1c0c87/original_clip_a_4k_10s.mp4",
]


def benchmark_clip(clip_path: Path, hw: dict) -> dict:
    t0 = time.perf_counter()
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
        res = _default_pipeline_runner(
            mission_id=f"bench-{clip_path.stem}",
            video_path=clip_path,
            work_dir=Path(tmp),
            hw=hw,
            progress_cb=lambda *_a: None,
        )
        m = res["local_mission"]
        rec = m.get("reconstruction") or {}
        det = m.get("detection") or {}
        trk = m.get("tracking") or {}
        objs = m.get("objects") or {}
        traj = (m.get("semantic_scene") or {}).get("camera_trajectory") or rec.get("camera_trajectory") or {}
        tracks = m.get("tracks") or []
        flips = sum(1 for t in tracks if isinstance(t, dict) and len((t.get("class_votes") or {})) > 1)
        return {
            "clip": str(clip_path),
            "elapsed_s": round(time.perf_counter() - t0, 2),
            "stage_timings": res.get("stage_timings") or {},
            "frames_used": rec.get("total_images"),
            "registered_cameras": rec.get("registered_cameras"),
            "reproj_error_px": rec.get("mean_reprojection_error"),
            "mesh_faces": (rec.get("mesh") or {}).get("face_count") or rec.get("mesh_faces"),
            "quality_label": rec.get("quality_label"),
            "detections": det.get("total_detections"),
            "tracks": trk.get("unique_tracks") or len(tracks),
            "multi_class_tracks": flips,
            "moving": objs.get("moving"),
            "static": objs.get("static"),
            "trajectory_points": len(traj.get("points") or []),
            "trajectory_length": traj.get("length", 0.0),
        }


def main() -> None:
    parser = argparse.ArgumentParser(description="Benchmark quality metrics across 3+ aerial clips (uses scratch temp dirs).")
    parser.add_argument("--clips", nargs="*", default=DEFAULT_CLIPS)
    args = parser.parse_args()

    hw = detect_compute_hardware()
    results = []
    for raw in args.clips:
        p = Path(raw)
        if not p.is_file():
            print(f"SKIP missing clip: {p}", file=sys.stderr)
            continue
        row = benchmark_clip(p, hw)
        results.append(row)
        print(json.dumps(row, indent=2), flush=True)
    print(f"Completed {len(results)} benchmark(s).")


if __name__ == "__main__":
    main()
