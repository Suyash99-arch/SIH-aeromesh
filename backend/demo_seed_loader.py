"""Idempotent startup loader for pre-baked demo missions in ephemeral environments."""

from __future__ import annotations

import json
import logging
import os
import shutil
from pathlib import Path
from typing import List

from backend.database import check_database, get_configured_engine, session_scope
from backend.repository import MissionRepository

logger = logging.getLogger(__name__)

DEMO_SEED_DIR = Path(__file__).resolve().parent / "demo_seed"


def is_demo_seed_enabled() -> bool:
    return os.getenv("DEMO_SEED", "").strip().lower() in ("1", "true", "yes", "on")


def seed_demo_missions_if_enabled(missions_dir: Path, objects_dir: Path | None = None) -> List[str]:
    """Copy bundled demo mission assets and upsert mission records when DEMO_SEED=true."""
    if not is_demo_seed_enabled():
        return []
    if not DEMO_SEED_DIR.is_dir():
        logger.warning("DEMO_SEED=true but %s does not exist", DEMO_SEED_DIR)
        return []

    seeded_ids: List[str] = []
    engine = get_configured_engine()
    db_ready = engine is not None and check_database(engine)

    for mission_seed in sorted(DEMO_SEED_DIR.iterdir()):
        if not mission_seed.is_dir():
            continue
        manifest_path = mission_seed / "mission.json"
        if not manifest_path.is_file():
            continue
        mission_id = mission_seed.name
        try:
            payload = json.loads(manifest_path.read_text(encoding="utf-8"))
            payload["id"] = mission_id
            payload["created_by"] = "demo_public"
            payload["owner_id"] = None
            payload["organization_name"] = None
            payload["is_guest"] = False
            payload["is_demo"] = True
            payload["status"] = "complete"

            target_dir = missions_dir / mission_id
            target_dir.mkdir(parents=True, exist_ok=True)
            for src_file in mission_seed.rglob("*"):
                if not src_file.is_file() or src_file.name == "mission.json":
                    continue
                rel = src_file.relative_to(mission_seed)
                dst_file = target_dir / rel
                if not dst_file.exists():
                    dst_file.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(src_file, dst_file)

            # Ensure a primary video path exists when only proxy was bundled
            proxy_mp4 = target_dir / "proxy" / "video_proxy.mp4"
            root_mp4 = target_dir / "video.mp4"
            if proxy_mp4.is_file() and not root_mp4.exists():
                shutil.copy2(proxy_mp4, root_mp4)

            mission_json_dst = target_dir / "mission.json"
            if not mission_json_dst.exists():
                mission_json_dst.write_text(json.dumps(payload), encoding="utf-8")

            if db_ready:
                with session_scope(engine) as session:
                    repo = MissionRepository(session)
                    if repo.get(mission_id) is None:
                        repo.create(payload)
            else:
                (missions_dir / f"{mission_id}.json").write_text(
                    json.dumps(payload), encoding="utf-8"
                )
            seeded_ids.append(mission_id)
        except Exception as exc:
            logger.exception("Failed to seed demo mission %s: %s", mission_id, exc)

    if seeded_ids:
        logger.info("Seeded %d demo mission(s): %s", len(seeded_ids), ", ".join(seeded_ids))
    return seeded_ids


def restore_demo_missions(missions_dir: Path, objects_dir: Path | None = None) -> List[str]:
    """Idempotently restore all bundled demo missions to COMPLETE via MissionRepository."""
    if not DEMO_SEED_DIR.is_dir():
        return []
    restored_ids: List[str] = []
    engine = get_configured_engine()
    db_ready = engine is not None and check_database(engine)
    for mission_seed in sorted(DEMO_SEED_DIR.iterdir()):
        if not mission_seed.is_dir():
            continue
        manifest_path = mission_seed / "mission.json"
        if not manifest_path.is_file():
            continue
        mission_id = mission_seed.name
        payload = json.loads(manifest_path.read_text(encoding="utf-8"))
        payload["id"] = mission_id
        payload["created_by"] = "demo_public"
        payload["owner_id"] = None
        payload["organization_name"] = None
        payload["is_guest"] = False
        payload["is_demo"] = True
        payload["status"] = "complete"
        payload["error"] = None
        payload["failed_stage"] = None
        payload["error_summary"] = None
        payload["failure_reason"] = None
        payload["worker"] = None
        payload["worker_lease"] = None
        payload["lease_token"] = None
        payload["lease_expires_at"] = None
        payload["processing_job_id"] = None
        payload["current_stage"] = None
        payload["job_message"] = None
        payload.setdefault("processing", None)
        if not isinstance(payload.get("processing"), dict):
            payload["processing"] = None
        payload["pipeline"] = {
            "state": "COMPLETED",
            "failed_stage": None,
            "error_summary": None,
        }

        target_dir = missions_dir / mission_id
        target_dir.mkdir(parents=True, exist_ok=True)
        for src_file in mission_seed.rglob("*"):
            if not src_file.is_file() or src_file.name == "mission.json":
                continue
            rel = src_file.relative_to(mission_seed)
            dst_file = target_dir / rel
            if not dst_file.exists():
                dst_file.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src_file, dst_file)
        proxy_mp4 = target_dir / "proxy" / "video_proxy.mp4"
        root_mp4 = target_dir / "video.mp4"
        if proxy_mp4.is_file() and not root_mp4.exists():
            shutil.copy2(proxy_mp4, root_mp4)
        (target_dir / "mission.json").write_text(json.dumps(payload), encoding="utf-8")

        if db_ready:
            from .models import WorkerLease
            with session_scope(engine) as session:
                session.query(WorkerLease).filter(WorkerLease.mission_id == mission_id).delete()
                repo = MissionRepository(session)
                if repo.get(mission_id) is None:
                    repo.create(payload)
                else:
                    repo.update(mission_id, payload)
        else:
            (missions_dir / f"{mission_id}.json").write_text(json.dumps(payload), encoding="utf-8")
        restored_ids.append(mission_id)
    return restored_ids
