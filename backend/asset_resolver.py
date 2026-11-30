"""Unified, manifest-aware asset resolver for mission media and 3D artifacts."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional


VIDEO_MIME_TYPES: Dict[str, str] = {
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".avi": "video/x-msvideo",
    ".mkv": "video/x-matroska",
}


def video_content_type(path: Optional[Path]) -> str:
    if not path:
        return "video/mp4"
    return VIDEO_MIME_TYPES.get(path.suffix.lower(), "application/octet-stream")


def _default_dirs(data_dir: Optional[Path] = None, missions_dir: Optional[Path] = None) -> tuple[Path, Path]:
    base = Path(__file__).resolve().parent.parent
    d_dir = Path(data_dir) if data_dir is not None else Path(os.getenv("AEROMESH_DATA_DIR", str(base / "data"))).resolve()
    m_dir = Path(missions_dir) if missions_dir is not None else (d_dir / "missions")
    return d_dir, m_dir


def _mission_roots(mission_id: str, data_dir: Path, missions_dir: Path) -> List[Path]:
    return [
        missions_dir / mission_id,
        data_dir / "objects" / "missions" / mission_id,
    ]


def _reconstruction_metadata(mission_id: str, data_dir: Path, missions_dir: Path) -> Optional[Dict[str, Any]]:
    for root in _mission_roots(mission_id, data_dir, missions_dir):
        meta_json = root / "reconstruction" / "reconstruction_metadata.json"
        if meta_json.is_file():
            try:
                return json.loads(meta_json.read_text(encoding="utf-8"))
            except Exception:
                return None
    return None


def _reconstruction_allowed(meta: Optional[Dict[str, Any]]) -> bool:
    if not meta:
        return True
    tier_used = int(meta.get("tier_used") or 0)
    if tier_used in (3, 4):
        return True
    if int(meta.get("registered_cameras", 0)) < 3 or meta.get("success") is False or meta.get("status") == "FAILED":
        return False
    return True


def _first_existing(candidates: Iterable[Path]) -> Optional[Path]:
    for cand in candidates:
        try:
            if cand.is_file() and cand.stat().st_size > 0:
                return cand
        except OSError:
            continue
    return None


def resolve_mesh_path(
    mission_id: str,
    data_dir: Optional[Path] = None,
    missions_dir: Optional[Path] = None,
    mission_data: Optional[Dict[str, Any]] = None,
) -> Optional[Path]:
    d_dir, m_dir = _default_dirs(data_dir, missions_dir)
    meta = _reconstruction_metadata(mission_id, d_dir, m_dir)
    if not _reconstruction_allowed(meta):
        return None

    manifest_candidates: List[Path] = []
    for source in (meta or {}, (mission_data or {}).get("reconstruction") or {}):
        for key in ("glb_path", "mesh_path", "dense_mesh_path", "output_mesh_path"):
            raw = source.get(key)
            if raw:
                manifest_candidates.append(Path(raw))

    found = _first_existing(manifest_candidates)
    if found:
        return found

    recon_dirs = []
    for root in _mission_roots(mission_id, d_dir, m_dir):
        recon_dirs.extend([root, root / "reconstruction"])

    ordered_names = [
        "dense_mesh.glb",
        "model/dense_mesh.glb",
        "mesh.glb",
        "model/mesh.glb",
        "model.glb",
        "dense_mesh.ply",
        "model/dense_mesh.ply",
        "mesh.ply",
        "surface_mesh.ply",
        "model/mesh.ply",
        "dense/mesh_poisson.ply",
        "mesh_poisson.ply",
        "model/mesh.obj",
        "mesh.obj",
    ]
    for rdir in recon_dirs:
        found = _first_existing(rdir / rel for rel in ordered_names)
        if found:
            return found

    # Fallback glob under reconstruction directories for any *.glb / *.gltf / *.obj
    for rdir in recon_dirs:
        if rdir.is_dir():
            for ext in ("*.glb", "*.gltf", "*.obj"):
                matches = sorted(p for p in rdir.rglob(ext) if p.is_file() and p.stat().st_size > 0)
                if matches:
                    return matches[0]
    return None


def resolve_pointcloud_path(
    mission_id: str,
    pointcloud_type: Optional[str] = None,
    download: bool = False,
    data_dir: Optional[Path] = None,
    missions_dir: Optional[Path] = None,
    mission_data: Optional[Dict[str, Any]] = None,
) -> Optional[Path]:
    d_dir, m_dir = _default_dirs(data_dir, missions_dir)
    recon_dirs = []
    for root in _mission_roots(mission_id, d_dir, m_dir):
        recon_dirs.extend([root, root / "reconstruction"])

    if pointcloud_type == "dense":
        for rdir in recon_dirs:
            if not download:
                found = _first_existing([
                    rdir / "dense_point_cloud_preview.ply",
                    rdir / "model" / "dense_point_cloud_preview.ply",
                ])
                if found:
                    return found
            found = _first_existing([
                rdir / "dense_point_cloud.ply",
                rdir / "model" / "dense_point_cloud.ply",
            ])
            if found:
                return found

    meta = _reconstruction_metadata(mission_id, d_dir, m_dir)
    if not _reconstruction_allowed(meta):
        return None

    manifest_candidates: List[Path] = []
    for source in (meta or {}, (mission_data or {}).get("reconstruction") or {}):
        for key in ("dense_point_cloud_preview_path", "dense_point_cloud_path", "point_cloud_path", "output_path"):
            raw = source.get(key)
            if raw:
                manifest_candidates.append(Path(raw))
    found = _first_existing(manifest_candidates)
    if found:
        return found

    ordered_names = [
        "dense_point_cloud_preview.ply",
        "model/dense_point_cloud_preview.ply",
        "dense_point_cloud.ply",
        "model/dense_point_cloud.ply",
        "point_cloud.ply",
        "model/point_cloud.ply",
        "sparse_points.ply",
        "point-cloud.ply",
        "pinhole_model/model_0.ply",
        "dense/sparse_with_normals.ply",
    ]
    for rdir in recon_dirs:
        found = _first_existing(rdir / rel for rel in ordered_names)
        if found:
            return found

    for rdir in recon_dirs:
        if rdir.is_dir():
            matches = sorted(p for p in rdir.rglob("*.ply") if p.is_file() and p.stat().st_size > 0)
            if matches:
                return matches[0]
    return None


def resolve_video_path(
    mission_id: str,
    prefer_proxy: bool = False,
    data_dir: Optional[Path] = None,
    missions_dir: Optional[Path] = None,
    mission_data: Optional[Dict[str, Any]] = None,
) -> Optional[Path]:
    d_dir, m_dir = _default_dirs(data_dir, missions_dir)
    roots = _mission_roots(mission_id, d_dir, m_dir)

    candidates: List[Path] = []
    if prefer_proxy:
        for root in roots:
            candidates.extend([root / "proxy" / "video_proxy.mp4", root / "normalized_video.mp4"])

    v_meta = (mission_data or {}).get("video") or {}
    if v_meta.get("filename"):
        for root in roots:
            candidates.extend([root / "original" / v_meta["filename"], root / v_meta["filename"]])
    if (mission_data or {}).get("video_path"):
        candidates.append(Path((mission_data or {})["video_path"]))

    for root in roots:
        for ext in (".mp4", ".mov", ".webm", ".avi", ".mkv"):
            candidates.append(root / f"video{ext}")
            candidates.append(root / "original" / f"video{ext}")

    found = _first_existing(candidates)
    if found:
        return found

    for root in roots:
        for subdir in (root, root / "original", root / "proxy"):
            if subdir.is_dir():
                for ext in ("*.mp4", "*.mov", "*.webm", "*.avi", "*.mkv"):
                    matches = sorted(
                        p for p in subdir.glob(ext)
                        if p.is_file() and not p.name.startswith(".tmp_") and p.stat().st_size > 0
                    )
                    if matches:
                        return matches[0]
    return None
