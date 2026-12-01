"""Export any COMPLETE local mission into backend/demo_seed/ within size limits."""

from __future__ import annotations

import argparse
import json
import shutil
import sqlite3
import subprocess
from pathlib import Path


def subsample_binary_ply(src: Path, dst: Path, max_bytes: int = 2_000_000) -> None:
    if src.stat().st_size <= max_bytes:
        shutil.copy2(src, dst)
        return

    ply_types = {
        "char": 1, "int8": 1, "uchar": 1, "uint8": 1,
        "short": 2, "int16": 2, "ushort": 2, "uint16": 2,
        "int": 4, "int32": 4, "uint": 4, "uint32": 4, "float": 4, "float32": 4,
        "double": 8, "float64": 8,
    }
    with src.open("rb") as f:
        header = []
        v_count = 0
        in_vertex = False
        stride_bytes = 0
        is_binary = False
        while True:
            line = f.readline()
            header.append(line)
            s = line.decode("ascii", errors="ignore").strip()
            if s.startswith("format binary"):
                is_binary = True
            elif s.startswith("element "):
                in_vertex = s.startswith("element vertex ")
                if in_vertex:
                    v_count = int(s.split()[-1])
            elif s.startswith("property ") and in_vertex:
                parts = s.split()
                if parts[1] != "list":
                    stride_bytes += ply_types.get(parts[1], 4)
            elif s == "end_header":
                break
        body = f.read()

    if not is_binary or stride_bytes == 0 or v_count == 0:
        shutil.copy2(src, dst)
        return

    step = max(2, int((src.stat().st_size / max_bytes) + 0.5))
    chunks = [body[i * stride_bytes:(i + 1) * stride_bytes] for i in range(0, v_count, step) if (i + 1) * stride_bytes <= len(body)]
    new_header = []
    for hl in header:
        s = hl.decode("ascii", errors="ignore").strip()
        if s.startswith("element vertex "):
            new_header.append(f"element vertex {len(chunks)}\n".encode("ascii"))
        elif s.startswith("element face "):
            new_header.append(b"element face 0\n")
        else:
            new_header.append(hl)
    with dst.open("wb") as out:
        for hl in new_header:
            out.write(hl)
        for c in chunks:
            out.write(c)


def export_mission(
    mission_id: str,
    max_mb: float = 25.0,
    total_max_mb: float = 60.0,
    dest_root: Path | None = None,
    data_dir: Path | None = None,
    demo_mode: bool = True,
) -> Path:
    repo_root = Path(__file__).resolve().parent.parent
    data_dir = data_dir or (repo_root / "data")
    src_m = data_dir / "missions" / mission_id
    if not src_m.is_dir():
        raise FileNotFoundError(f"Mission directory not found: {src_m}")

    seed_root = dest_root or (repo_root / "backend" / "demo_seed")
    dst_m = seed_root / mission_id
    dst_m.mkdir(parents=True, exist_ok=True)

    # 1. Mission record
    payload = None
    db_path = data_dir / "aeromesh.db"
    if db_path.is_file():
        conn = sqlite3.connect(str(db_path))
        conn.row_factory = sqlite3.Row
        row = conn.execute("SELECT payload FROM missions WHERE id=?", (mission_id,)).fetchone()
        conn.close()
        if row and row["payload"]:
            payload = json.loads(row["payload"])
    if payload is None:
        json_file = data_dir / "missions" / f"{mission_id}.json"
        if not json_file.is_file():
            json_file = src_m / "mission.json"
        payload = json.loads(json_file.read_text(encoding="utf-8"))

    payload["id"] = mission_id
    if demo_mode:
        payload["created_by"] = "demo_public"
        payload["owner_id"] = None
        payload["organization_name"] = None
        payload["is_guest"] = False
        payload["is_demo"] = True
    (dst_m / "mission.json").write_text(json.dumps(payload), encoding="utf-8")

    # 2. Metadata JSONs
    for jf in ("detections.json", "semantic_scene.json", "entry_exit.json"):
        if (src_m / jf).is_file():
            shutil.copy2(src_m / jf, dst_m / jf)
    rm = src_m / "reconstruction" / "reconstruction_metadata.json"
    if rm.is_file():
        (dst_m / "reconstruction").mkdir(parents=True, exist_ok=True)
        shutil.copy2(rm, dst_m / "reconstruction" / "reconstruction_metadata.json")

    # 3. 720p H.264 +faststart video preserving aspect ratio & odd sizes
    (dst_m / "proxy").mkdir(parents=True, exist_ok=True)
    proxy_dst = dst_m / "proxy" / "video_proxy.mp4"
    vid_src = next((p for p in [src_m / "proxy" / "video_proxy.mp4", src_m / "video.mp4"] if p.is_file()), None)
    if vid_src is None:
        for ext in ("*.mp4", "*.mov", "*.webm", "*.avi", "*.mkv"):
            found = sorted((src_m).glob(ext))
            if found:
                vid_src = found[0]
                break
    if vid_src is not None:
        if vid_src.name == "video_proxy.mp4" and vid_src.stat().st_size <= 5 * 1024 * 1024:
            shutil.copy2(vid_src, proxy_dst)
        else:
            vf = "scale=if(gt(iw\\,ih)\\,-2\\,720):if(gt(iw\\,ih)\\,720\\,-2),pad=ceil(iw/2)*2:ceil(ih/2)*2"
            subprocess.run(
                ["ffmpeg", "-y", "-i", str(vid_src), "-vf", vf, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "28", "-preset", "veryfast", "-movflags", "+faststart", "-an", str(proxy_dst)],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )

    # 4. Mesh and point cloud
    model_dst = dst_m / "reconstruction" / "model"
    model_dst.mkdir(parents=True, exist_ok=True)
    for pc_cand in [src_m / "reconstruction" / "model" / "point_cloud.ply", src_m / "reconstruction" / "point_cloud.ply"]:
        if pc_cand.is_file():
            shutil.copy2(pc_cand, model_dst / "point_cloud.ply")
            break
    for dense_cand in [
        src_m / "reconstruction" / "model" / "dense_point_cloud_preview.ply",
        src_m / "reconstruction" / "model" / "dense_point_cloud.ply",
        src_m / "reconstruction" / "dense_point_cloud.ply",
    ]:
        if dense_cand.is_file():
            subsample_binary_ply(dense_cand, model_dst / "dense_point_cloud_preview.ply", 2_000_000)
            break

    max_bytes = int(max_mb * 1024 * 1024)
    for mesh_cand in [
        src_m / "reconstruction" / "model" / "dense_mesh.glb",
        src_m / "reconstruction" / "model" / "mesh.glb",
        src_m / "reconstruction" / "dense_mesh.glb",
        src_m / "reconstruction" / "mesh.glb",
    ]:
        if mesh_cand.is_file() and mesh_cand.stat().st_size <= min(max_bytes, 10 * 1024 * 1024):
            shutil.copy2(mesh_cand, model_dst / mesh_cand.name)
            break

    # 5. Up to 4 keyframes
    df_src = src_m / "damage_frames"
    if df_src.is_dir():
        imgs = sorted(df_src.glob("*.jpg"))
        if imgs:
            (dst_m / "damage_frames").mkdir(parents=True, exist_ok=True)
            step = max(1, len(imgs) // 4)
            for p in imgs[::step][:4]:
                shutil.copy2(p, dst_m / "damage_frames" / p.name)

    # 6. Enforce size limits
    for f in dst_m.rglob("*"):
        if f.is_file() and f.stat().st_size > max_bytes:
            raise RuntimeError(f"Seed file {f} exceeds --max-mb={max_mb}: {f.stat().st_size / (1024*1024):.2f} MB")
    total_mb = sum(f.stat().st_size for f in seed_root.rglob("*") if f.is_file()) / (1024 * 1024)
    if total_mb > total_max_mb:
        raise RuntimeError(f"Total demo_seed size {total_mb:.2f} MB exceeds {total_max_mb} MB limit")
    return dst_m


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Export a complete mission to backend/demo_seed/")
    parser.add_argument("--mission-id", required=True)
    parser.add_argument("--max-mb", type=float, default=25.0)
    parser.add_argument("--total-max-mb", type=float, default=60.0)
    args = parser.parse_args()
    out_dir = export_mission(args.mission_id, max_mb=args.max_mb, total_max_mb=args.total_max_mb)
    print(f"Exported demo seed to {out_dir}")
