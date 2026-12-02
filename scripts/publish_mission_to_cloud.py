"""Publish a locally-completed AeroMesh mission bundle to production API + S3/R2/B2."""

from __future__ import annotations

import argparse
import getpass
import json
import mimetypes
import os
import sys
import tempfile
import warnings
from pathlib import Path
from typing import Any

import httpx

_REPO_ROOT = str(Path(__file__).resolve().parent.parent)
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from scripts.export_demo_seed import export_mission


def _collect_staged_files(staged_dir: Path) -> list[dict[str, Any]]:
    files: list[dict[str, Any]] = []
    for path in sorted(staged_dir.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(staged_dir).as_posix()
        if rel in (
            "mission.json",
            "detections.json",
            "entry_exit.json",
            "semantic_scene.json",
            "reconstruction/reconstruction_metadata.json",
        ):
            continue
        ctype = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        if path.suffix.lower() == ".glb":
            ctype = "model/gltf-binary"
        files.append({"path": path, "rel_path": rel, "size_bytes": path.stat().st_size, "content_type": ctype})
    return files


def publish_mission(
    mission_id: str,
    api_url: str,
    token: str,
    data_dir: Path | None = None,
    client: httpx.Client | None = None,
) -> dict[str, Any]:
    api_base = api_url.rstrip("/")
    headers = {"Authorization": f"Bearer {token}"}

    with tempfile.TemporaryDirectory() as tmp:
        staged_root = Path(tmp)
        staged_dir = export_mission(
            mission_id,
            max_mb=25.0,
            total_max_mb=60.0,
            dest_root=staged_root,
            data_dir=data_dir,
            demo_mode=False,
        )
        metadata = json.loads((staged_dir / "mission.json").read_text(encoding="utf-8"))
        detections = json.loads((staged_dir / "detections.json").read_text(encoding="utf-8")) if (staged_dir / "detections.json").is_file() else {}
        entry_exit = json.loads((staged_dir / "entry_exit.json").read_text(encoding="utf-8")) if (staged_dir / "entry_exit.json").is_file() else None
        semantic_scene = json.loads((staged_dir / "semantic_scene.json").read_text(encoding="utf-8")) if (staged_dir / "semantic_scene.json").is_file() else None
        recon_meta_path = staged_dir / "reconstruction" / "reconstruction_metadata.json"
        recon_meta = json.loads(recon_meta_path.read_text(encoding="utf-8")) if recon_meta_path.is_file() else None

        staged_files = _collect_staged_files(staged_dir)
        own_client = client is None
        http = client or httpx.Client(timeout=120.0)
        try:
            # Ensure mission exists on target API under owner's account
            check_res = http.get(f"{api_base}/missions/{mission_id}", headers=headers)
            target_id = mission_id
            if check_res.status_code == 404:
                create_res = http.post(
                    f"{api_base}/missions",
                    params={
                        "name": metadata.get("name", f"Published {mission_id[:8]}"),
                        "mission_type": metadata.get("type", "single-pass"),
                        "location": metadata.get("location", "Not set"),
                    },
                    headers=headers,
                )
                create_res.raise_for_status()
                created = create_res.json()
                target_id = (created.get("mission") or created)["id"]

            uploaded_assets: dict[str, Any] = {}
            if staged_files:
                presign_res = http.post(
                    f"{api_base}/missions/{target_id}/publish/presign",
                    json={"files": [{"rel_path": f["rel_path"], "size_bytes": f["size_bytes"], "content_type": f["content_type"]} for f in staged_files]},
                    headers=headers,
                )
                presign_res.raise_for_status()
                presign_data = presign_res.json()
                uploads = presign_data.get("uploads") or {}
                for f in staged_files:
                    rel = f["rel_path"]
                    info = uploads.get(rel)
                    if info and info.get("upload_url"):
                        put_res = http.put(
                            info["upload_url"],
                            content=f["path"].read_bytes(),
                            headers={"Content-Type": f["content_type"]},
                        )
                        put_res.raise_for_status()
                        storage_key = info["storage_key"]
                        if rel.endswith(".glb"):
                            uploaded_assets["mesh_key"] = storage_key
                        elif rel.endswith("point_cloud.ply"):
                            uploaded_assets["point_cloud_key"] = storage_key
                        elif rel.endswith(".mp4"):
                            uploaded_assets["video_key"] = storage_key
                            uploaded_assets["video_size_bytes"] = f["size_bytes"]

            bundle_res = http.post(
                f"{api_base}/missions/{target_id}/publish/bundle",
                json={
                    "metadata": metadata,
                    "detections": detections,
                    "entry_exit": entry_exit,
                    "semantic_scene": semantic_scene,
                    "reconstruction_metadata": recon_meta,
                    "uploaded_assets": uploaded_assets,
                },
                headers=headers,
            )
            bundle_res.raise_for_status()
            return bundle_res.json()
        finally:
            if own_client:
                http.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Publish a locally-completed AeroMesh mission to production.")
    parser.add_argument("--mission-id", required=True)
    parser.add_argument("--api-url", default="https://sih-aeromesh.onrender.com/api/v1")
    parser.add_argument("--email", help="Account email (prompts securely for password via getpass unless AEROMESH_PUBLISH_PASSWORD is set)")
    parser.add_argument("--password", help="Deprecated: exposes password in shell history; omit to prompt with getpass")
    parser.add_argument("--token", help="Bearer access token (or set AEROMESH_PUBLISH_TOKEN)")
    parser.add_argument("--data-dir", type=Path)
    args = parser.parse_args()

    token = args.token or os.getenv("AEROMESH_PUBLISH_TOKEN", "").strip()
    if not token:
        if not args.email:
            raise SystemExit("Provide --token (or AEROMESH_PUBLISH_TOKEN) or --email (prompts via getpass)")
        password = args.password
        if password:
            msg = (
                "WARNING: Passing --password on the command line exposes credentials in shell history "
                "and process listings. Omit --password to prompt securely via getpass or set AEROMESH_PUBLISH_TOKEN."
            )
            warnings.warn(msg, UserWarning, stacklevel=1)
            print(msg, file=sys.stderr)
        else:
            password = os.getenv("AEROMESH_PUBLISH_PASSWORD", "") or getpass.getpass(f"Password for {args.email}: ")
        if not password:
            raise SystemExit("Password cannot be empty")
        with httpx.Client(timeout=30.0) as http:
            login_res = http.post(f"{args.api_url.rstrip('/')}/auth/login", json={"email": args.email, "password": password})
            login_res.raise_for_status()
            token = login_res.json()["access_token"]

    result = publish_mission(args.mission_id, args.api_url, token, data_dir=args.data_dir)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
