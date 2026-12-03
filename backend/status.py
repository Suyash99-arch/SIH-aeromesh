"""
Canonical Mission and Pipeline Status Engine for Hexa Spark.

Strictly separates:
- NOT_RUN: Video uploaded/staged, but processing pipeline has not been initiated.
- QUEUED: Job submitted to background worker queue, waiting to execute.
- PROCESSING: Currently executing pipeline stages.
- FAILED(stage, reason): Explicit failure at a specific pipeline stage with plain-English explanation.
- PARTIAL: Some stages completed (e.g., 2D detection & tracking succeeded, but 3D SfM could not register sufficient cameras or sparse-only).
- COMPLETE: All requested stages executed successfully with verified 3D camera poses.
"""

from __future__ import annotations

from enum import Enum
from typing import Any, Dict, Optional, Tuple

from backend.pipeline_config import SFM_MIN_REGISTRATION_RATIO


class MissionStatus(str, Enum):
    NOT_RUN = "NOT_RUN"
    UPLOAD_FAILED = "UPLOAD_FAILED"
    QUEUED = "QUEUED"
    PROCESSING = "PROCESSING"
    FAILED = "FAILED"
    INTERRUPTED = "INTERRUPTED"
    PARTIAL = "PARTIAL"
    COMPLETE = "COMPLETE"


# Canonical DB status values shared across upload completion, worker claim, and status resolution.
CLAIMABLE_AWAITING_STATUSES = ("video_uploaded", "uploaded", "queued")
CLAIMABLE_MISSION_STATUSES = ("video_uploaded", "uploaded", "queued", "processing")


class PipelineStage(str, Enum):
    INGEST = "INGEST"
    PREFLIGHT = "PREFLIGHT"
    EXTRACT_FRAMES = "EXTRACT_FRAMES"
    DETECT_TRACK = "DETECT_TRACK"
    RECONSTRUCTION = "RECONSTRUCTION"
    SURFACE_MESH = "SURFACE_MESH"
    SPATIAL_FUSION = "SPATIAL_FUSION"
    REPORTING = "REPORTING"


def resolve_mission_status(
    mission_data: Dict[str, Any],
    job_data: Optional[Dict[str, Any]] = None,
    reconstruction_data: Optional[Dict[str, Any]] = None,
) -> Tuple[MissionStatus, Optional[str], Optional[str], Dict[str, Any]]:
    """
    Determines honest overall mission status and stage details.
    
    Returns:
        (status, failed_stage, failure_reason, stage_breakdown)
    """
    stage_breakdown = {
        "ingest": "COMPLETED" if mission_data.get("video") or mission_data.get("video_path") else "NOT_RUN",
        "preflight": "NOT_RUN",
        "detection": "NOT_RUN",
        "tracking": "NOT_RUN",
        "reconstruction": "NOT_RUN",
        "mesh": "NOT_RUN",
        "spatial_fusion": "NOT_RUN",
    }

    # 1. Check Job State if active
    if job_data:
        job_status = (job_data.get("status") or "").upper()
        job_stage = (job_data.get("stage") or "").upper()
        
        # Check if job is stale (no heartbeat for > 300s or already finished data exists)
        is_stale = False
        last_hb_str = (job_data.get("details") or {}).get("last_heartbeat") or job_data.get("last_heartbeat") or job_data.get("created_at")
        if last_hb_str:
            try:
                from datetime import datetime, timezone
                last_hb = datetime.fromisoformat(str(last_hb_str).replace("Z", "+00:00"))
                if (datetime.now(timezone.utc) - last_hb).total_seconds() > 300:
                    is_stale = True
            except Exception:
                pass

        if not is_stale:
            if job_status == "QUEUED":
                return MissionStatus.QUEUED, None, None, stage_breakdown
            if job_status in ("PROCESSING", "RUNNING", "EXTRACTING_FRAMES", "DETECTING_OBJECTS", "TRACKING", "RECONSTRUCTING", "GENERATING_MESH", "FUSING_3D"):
                return MissionStatus.PROCESSING, None, None, stage_breakdown
        if job_status == "INTERRUPTED":
            err_msg = job_data.get("error_message") or "Processing was interrupted by a server restart. Please retry."
            return MissionStatus.INTERRUPTED, "pipeline", err_msg, stage_breakdown
        if job_status == "FAILED" or job_stage == "FAILED":
            failed_stage = job_data.get("failed_stage") or job_stage or "PIPELINE"
            err_msg = job_data.get("error_message") or job_data.get("message") or "Unknown processing error"
            return MissionStatus.FAILED, failed_stage, err_msg, stage_breakdown

    raw_status = (mission_data.get("status") or "").lower()
    processing = mission_data.get("processing") or {}

    # Check if currently processing, queued, or interrupted
    if raw_status in ("processing", "running"):
        return MissionStatus.PROCESSING, None, None, stage_breakdown
    if raw_status == "queued":
        return MissionStatus.QUEUED, None, None, stage_breakdown
    if raw_status == "upload_failed":
        err_msg = mission_data.get("error") or mission_data.get("upload_error") or "Video upload failed or was aborted"
        stage_breakdown["ingest"] = "FAILED"
        return MissionStatus.UPLOAD_FAILED, "video", err_msg, stage_breakdown
    if raw_status in ("failed", "reconstruction_failed"):
        err_msg = mission_data.get("error") or mission_data.get("error_message") or "Processing failed"
        f_stage = mission_data.get("failed_stage") or "pipeline"
        return MissionStatus.FAILED, f_stage, err_msg, stage_breakdown
    if raw_status in ("interrupted",):
        err_msg = mission_data.get("error") or mission_data.get("error_message") or "Processing was interrupted by a server restart. Please retry."
        return MissionStatus.INTERRUPTED, "pipeline", err_msg, stage_breakdown

    # 2. Check if processing has ever run
    has_detections = bool(mission_data.get("detections")) or bool(mission_data.get("findings"))
    has_tracks = bool(mission_data.get("tracks"))
    has_recon = bool(reconstruction_data) or bool(mission_data.get("reconstruction")) or bool(mission_data.get("sparse_point_count"))

    if raw_status in ("video_uploaded", "uploaded", "created", "draft") and not (has_detections or has_tracks or has_recon):
        return MissionStatus.NOT_RUN, None, "Processing pipeline has not been initiated for this video", stage_breakdown

    # Update stage breakdown from data
    if has_detections:
        stage_breakdown["detection"] = "COMPLETED"
    if has_tracks:
        stage_breakdown["tracking"] = "COMPLETED"

    recon = reconstruction_data or mission_data.get("reconstruction") or {}
    total_imgs = int(recon.get("total_images") or mission_data.get("total_images") or 0)
    reg_cams = int(recon.get("registered_cameras") or mission_data.get("registered_cameras") or 0)
    points = int(recon.get("sparse_point_count") or recon.get("point_count") or mission_data.get("sparse_point_count") or 0)
    mesh_faces = int((recon.get("mesh") or {}).get("face_count", 0) or recon.get("mesh_faces", 0))
    tier_used = int(recon.get("tier_used") or 0)
    engine_name = str(recon.get("engine") or "")
    is_approximate = bool(recon.get("is_approximate")) or tier_used in (3, 4) or engine_name in (
        "tier4_geometric_proxy",
        "depth_anything_monocular",
        "pycolmap_sparse_only",
    )

    if total_imgs == 0:
        stage_breakdown["reconstruction"] = "NOT_RUN"
    elif reg_cams == 0:
        stage_breakdown["reconstruction"] = "FAILED"
    elif is_approximate or reg_cams < total_imgs * SFM_MIN_REGISTRATION_RATIO:
        stage_breakdown["reconstruction"] = "PARTIAL"
    else:
        stage_breakdown["reconstruction"] = "COMPLETED"

    if mesh_faces > 0:
        stage_breakdown["mesh"] = "COMPLETED"
    elif stage_breakdown["reconstruction"] in ("COMPLETED", "PARTIAL"):
        stage_breakdown["mesh"] = "UNAVAILABLE"

    has_fusion = bool(mission_data.get("objects_3d")) or bool((mission_data.get("semantic_scene") or {}).get("objects"))
    if has_fusion:
        stage_breakdown["spatial_fusion"] = "COMPLETED"

    # Evaluate Overall Status
    # Did reconstruction completely fail when attempted?
    if total_imgs > 0 and reg_cams == 0:
        reason = recon.get("sfm_failure") or recon.get("error") or "SfM registered 0 cameras (insufficient stereoscopic parallax or feature correspondences)"
        if has_detections or has_tracks:
            return MissionStatus.PARTIAL, "reconstruction", reason, stage_breakdown
        return MissionStatus.FAILED, "reconstruction", reason, stage_breakdown

    # Approximate / proxy geometry or partial reconstruction (never plain COMPLETE)
    if stage_breakdown["reconstruction"] == "PARTIAL":
        if is_approximate and reg_cams >= total_imgs * SFM_MIN_REGISTRATION_RATIO:
            reason = recon.get("error") or "Approximate / proxy geometry (monocular or geometric fallback; not full SfM)"
        else:
            reason = f"Reconstruction partial: {reg_cams}/{total_imgs} cameras registered (approximate / proxy geometry)"
        return MissionStatus.PARTIAL, None, reason, stage_breakdown

    # Complete
    if stage_breakdown["detection"] == "COMPLETED" and stage_breakdown["reconstruction"] in ("COMPLETED", "PARTIAL") and reg_cams > 0:
        return MissionStatus.COMPLETE, None, None, stage_breakdown

    # If detections succeeded but reconstruction was not run
    if has_detections and total_imgs == 0:
        return MissionStatus.PARTIAL, None, "AI detections and tracking complete; 3D reconstruction was not executed", stage_breakdown

    if raw_status in ("completed", "complete"):
        return MissionStatus.COMPLETE, None, None, stage_breakdown

    return MissionStatus.NOT_RUN, None, "No pipeline stages have executed", stage_breakdown


PIPELINE_STAGE_ORDER: list[tuple[str, str, str]] = [
    ("video", "01 Video", "ingest"),
    ("quality", "02 Quality", "quality"),
    ("detection", "03 AI detection", "detection"),
    ("trajectory", "04 Trajectory", "tracking"),
    ("reconstruction", "05 3D model", "reconstruction"),
    ("measurements", "06 Measurements", "measurements"),
    ("intelligence", "07 Intelligence", "spatial_fusion"),
    ("report", "08 Report", "report"),
]


def _stage_key_status_to_pipeline(raw: str) -> str:
    val = (raw or "").upper()
    if val in ("COMPLETED", "COMPLETE", "SUCCEEDED", "SUCCESS"):
        return "done"
    if val in ("FAILED", "ERROR"):
        return "failed"
    if val in ("IN_PROGRESS", "PROCESSING", "RUNNING"):
        return "running"
    if val == "SKIPPED_LIGHT_MODE":
        return "skipped_light_mode"
    return "pending"


def build_mission_pipeline_state(
    mission_data: dict[str, Any],
    job_data: dict[str, Any] | None = None,
    reconstruction_data: dict[str, Any] | None = None,
    lightweight_mode: bool = False,
    request_id: str | None = None,
    worker_online: bool | None = None,
) -> dict[str, Any]:
    """Build canonical mission.pipeline model: UPLOADED_AWAITING_COMPUTE, QUEUED, RUNNING, COMPLETED, FAILED, CANCELLED."""
    job = job_data or {}
    proc = mission_data.get("processing") if isinstance(mission_data.get("processing"), dict) else {}
    raw_status = str(mission_data.get("status") or "").strip().lower()
    job_status = str(job.get("status") or "").strip().upper()
    job_stage = str(job.get("stage") or proc.get("step") or "").strip().lower()

    if raw_status in ("cancelled", "canceled") or job_status in ("CANCELLED", "CANCELED"):
        state = "CANCELLED"
        failed_stage = None
        err_msg = job.get("error_message") or mission_data.get("error") or "Processing was cancelled."
        breakdown: dict[str, str] = {}
    else:
        mission_status, failed_stage, err_msg, breakdown = resolve_mission_status(
            mission_data,
            job_data=job_data,
            reconstruction_data=reconstruction_data,
        )
        if mission_status == MissionStatus.QUEUED:
            state = "QUEUED"
        elif mission_status == MissionStatus.PROCESSING:
            state = "RUNNING"
        elif mission_status in (MissionStatus.FAILED, MissionStatus.INTERRUPTED, MissionStatus.UPLOAD_FAILED):
            state = "FAILED"
        elif mission_status in (MissionStatus.COMPLETE, MissionStatus.PARTIAL):
            state = "COMPLETED"
        elif lightweight_mode:
            state = "UPLOADED_AWAITING_COMPUTE"
        else:
            state = "UPLOADED_AWAITING_COMPUTE" if raw_status in ("video_uploaded", "uploaded") else "QUEUED" if raw_status == "queued" else "UPLOADED_AWAITING_COMPUTE"

    video = mission_data.get("video") if isinstance(mission_data.get("video"), dict) else {}
    has_video = bool(video.get("size_bytes") or video.get("storage_key") or video.get("url") or mission_data.get("video_path"))
    has_quality = bool(mission_data.get("quality") or mission_data.get("frameQuality"))
    has_det = bool(mission_data.get("detections")) or bool(mission_data.get("findings"))
    has_tracks = bool(mission_data.get("tracks"))
    recon = reconstruction_data or (mission_data.get("reconstruction") if isinstance(mission_data.get("reconstruction"), dict) else {})
    has_recon = int(recon.get("registered_cameras") or 0) >= 3 or int(recon.get("mesh_faces") or 0) > 0
    has_meas = bool(mission_data.get("measurements"))
    has_intel = bool(mission_data.get("objects_3d"))
    has_report = bool(mission_data.get("report_path") or (mission_data.get("report") or {}).get("url"))

    evidence_map = {
        "video": has_video,
        "quality": has_quality,
        "detection": has_det,
        "trajectory": has_tracks,
        "reconstruction": has_recon,
        "measurements": has_meas,
        "intelligence": has_intel,
        "report": has_report,
    }
    stage_timings = proc.get("stage_timings") if isinstance(proc.get("stage_timings"), dict) else {}

    stages: list[dict[str, Any]] = []
    done_count = 0
    current_stage = None
    for idx, (sid, label, breakdown_key) in enumerate(PIPELINE_STAGE_ORDER):
        timing = stage_timings.get(sid) if isinstance(stage_timings.get(sid), dict) else {}
        st = _stage_key_status_to_pipeline(breakdown.get(breakdown_key, ""))
        if st == "pending" and evidence_map.get(sid):
            st = "done"
        if state == "RUNNING" and st == "pending" and job_stage and (sid in job_stage or breakdown_key in job_stage):
            st = "running"
        if state == "FAILED" and failed_stage and (sid in str(failed_stage).lower() or breakdown_key in str(failed_stage).lower()):
            st = "failed"
        if state == "UPLOADED_AWAITING_COMPUTE" and idx > 0 and st == "pending":
            st = "skipped_light_mode"
        if st == "done":
            done_count += 1
        if st == "running" and current_stage is None:
            current_stage = sid
        stages.append(
            {
                "id": sid,
                "label": label,
                "status": st,
                "started_at": timing.get("started_at"),
                "completed_at": timing.get("completed_at"),
                "duration_seconds": timing.get("duration_seconds"),
            }
        )

    if state == "RUNNING":
        raw_pct = job.get("progress") if job.get("progress") is not None else proc.get("progress")
        percent = int(raw_pct) if raw_pct is not None else int((done_count / len(PIPELINE_STAGE_ORDER)) * 100)
        percent = max(0, min(99, percent))
        if current_stage is None and job_stage:
            current_stage = job_stage
    elif state == "COMPLETED":
        percent = 100
    else:
        percent = 0

    worker_info = mission_data.get("worker") if isinstance(mission_data.get("worker"), dict) else None
    worker_status_message = None
    if state == "UPLOADED_AWAITING_COMPUTE" and worker_online is False:
        worker_status_message = "No worker online, your job will start when one is available."
    elif state in ("QUEUED", "RUNNING") and worker_info:
        w_label = worker_info.get("hostname") or worker_info.get("worker_id") or "local worker"
        worker_status_message = f"Processing on {w_label}"

    return {
        "state": state,
        "current_stage": current_stage,
        "percent": percent,
        "started_at": job.get("started_at") or proc.get("started_at"),
        "completed_at": job.get("completed_at") or proc.get("completed_at"),
        "failed_stage": failed_stage if state == "FAILED" else None,
        "error_summary": err_msg if state == "FAILED" else None,
        "request_id": request_id or job.get("request_id") or proc.get("request_id"),
        "worker": worker_info,
        "worker_online": worker_online,
        "worker_status_message": worker_status_message,
        "stages": stages,
    }
