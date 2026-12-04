"""Pull-based local compute worker for AeroMesh (no inbound ports required).

Polls production API for UPLOADED_AWAITING_COMPUTE missions, claims atomically with lease+heartbeat,
downloads video via streaming GET, runs the full local pipeline (auto-selecting CUDA/CPU),
and uploads the compressed 3D bundle back via presigned PUT + /worker/jobs/{id}/complete.
"""

from __future__ import annotations

import argparse
import json
import logging
import mimetypes
import os
import socket
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Callable

import httpx

_REPO_ROOT = str(Path(__file__).resolve().parent.parent)
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from backend.hardware import detect_compute_hardware

logger = logging.getLogger("aeromesh.worker")


def load_env_worker(env_path: Path | None = None) -> None:
    """Load key=value pairs from .env.worker into os.environ without overwriting existing env vars."""
    p = env_path or (Path(_REPO_ROOT) / ".env.worker")
    if not p.is_file():
        return
    for raw_line in p.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip().strip('"').strip("'")
        if k and k not in os.environ:
            os.environ[k] = v


def _worker_headers(token: str) -> dict[str, str]:
    return {"X-Worker-Token": token}


def _stream_download(
    client: httpx.Client,
    url: str,
    dest: Path,
    *,
    worker_token: str,
    api_base: str,
) -> int:
    """Stream video from presigned S3 URL or relative worker endpoint without loading into RAM."""
    headers: dict[str, str] = {}
    full_url = url
    if url.startswith("/"):
        root = api_base.split("/api/")[0]
        full_url = f"{root}{url}"
        headers = _worker_headers(worker_token)

    total = 0
    dest.parent.mkdir(parents=True, exist_ok=True)
    try:
        with client.stream("GET", full_url, headers=headers, timeout=120.0) as resp:
            if resp.status_code == 404:
                raise RuntimeError("[video] source video missing")
            resp.raise_for_status()
            with dest.open("wb") as fh:
                for chunk in resp.iter_bytes(chunk_size=1024 * 1024):
                    fh.write(chunk)
                    total += len(chunk)
    except httpx.HTTPStatusError as exc:
        if exc.response is not None and exc.response.status_code == 404:
            raise RuntimeError("[video] source video missing") from exc
        raise
    return total


def compute_adaptive_worker_settings(probe: dict[str, Any], hw: dict[str, Any]) -> dict[str, Any]:
    """Choose safe frame sampling, frame cap, and CPU threads from video duration and host hardware."""
    duration = max(float(probe.get("duration") or 0.0), 1.0)
    cpu_cores = max(int(hw.get("cpu_cores") or hw.get("safe_threads") or os.cpu_count() or 2), 1)
    ram_gb = float(hw.get("ram_gb") or 8.0)
    has_gpu = bool(hw.get("has_gpu") or hw.get("cuda_available"))

    if has_gpu:
        max_frames = 60
        base_fps = 2.5
    elif ram_gb < 6.0 or cpu_cores <= 2:
        max_frames = 30
        base_fps = 1.5
    else:
        # CPU-only laptop with >= 8 GB RAM: target 40-60 parallax-selected frames for SfM overlap
        max_frames = max(40, min(60, int(round(duration * 1.5)))) if duration >= 15.0 else 40
        base_fps = 2.0

    if duration > 120.0:
        sample_fps = max(0.5, round(max_frames / duration, 2))
    elif duration > 45.0:
        sample_fps = max(0.8, round(min(base_fps, max_frames / duration), 2))
    else:
        sample_fps = base_fps

    threads = min(cpu_cores, 4 if ram_gb < 8.0 else 8)
    est_seconds = round(max(20.0, (max_frames * (0.8 if has_gpu else 3.0)) + (duration * 0.4)), 1)
    return {
        "max_frames": max_frames,
        "sample_fps": sample_fps,
        "threads": threads,
        "estimated_seconds": est_seconds,
    }


def _prepare_worker_video(video_path: Path, work_dir: Path, hw: dict[str, Any]) -> tuple[Path, dict[str, Any]]:
    """Validate downloaded video with ffprobe, transcode unsupported codecs/VFR/MOV/rotated clips, and log adaptive settings."""
    from backend.video_ingest import check_cv2_decodable, probe_video, should_transcode, transcode_to_normalized_h264

    probe = probe_video(video_path)
    if probe.get("is_corrupt"):
        raise RuntimeError(f"[video] {probe.get('corrupt_reason') or 'Corrupt or audio-only video'}")
    probe["container_ext"] = video_path.suffix.lower()

    cv2_ok = True
    try:
        cv2_ok, _ = check_cv2_decodable(video_path)
    except Exception:
        cv2_ok = True

    needs_tx, reason = should_transcode(probe, cv2_ok)
    prepared_path = video_path
    if needs_tx:
        logger.info("Transcoding video (%s)...", reason)
        prepared_path = transcode_to_normalized_h264(video_path, work_dir / "normalized_video.mp4")
        probe = probe_video(prepared_path)

    settings = compute_adaptive_worker_settings(probe, hw)
    logger.info(
        "Adaptive pipeline settings: %sx%s %.2ffps %.1fs codec=%s -> max_frames=%s sample_fps=%s threads=%s est=%.1fs",
        probe.get("width"),
        probe.get("height"),
        float(probe.get("fps") or 0.0),
        float(probe.get("duration") or 0.0),
        probe.get("codec"),
        settings["max_frames"],
        settings["sample_fps"],
        settings["threads"],
        settings["estimated_seconds"],
    )
    return prepared_path, settings


def compute_stage_timeouts(settings: dict[str, Any], hw: dict[str, Any]) -> tuple[float, float, float]:
    """Compute (stage_timeout_s, recon_timeout_s, total_timeout_s) scaled by frame count and CPU/GPU."""
    has_gpu = bool(hw.get("has_gpu") or hw.get("cuda_available"))
    max_frames = max(1, int(settings.get("max_frames") or 20))
    stage_timeout_s = max(30.0, float(os.getenv("WORKER_STAGE_TIMEOUT_S", "600")))
    default_recon = max(2400.0, max_frames * (25.0 if has_gpu else 90.0))
    recon_timeout_s = max(stage_timeout_s, float(os.getenv("WORKER_RECON_TIMEOUT_S", str(default_recon))))
    total_timeout_s = max(recon_timeout_s + 1200.0, float(os.getenv("WORKER_TOTAL_TIMEOUT_S", "3600")))
    return stage_timeout_s, recon_timeout_s, total_timeout_s


def _default_pipeline_runner(
    *,
    mission_id: str,
    video_path: Path,
    work_dir: Path,
    hw: dict[str, Any],
    progress_cb: Callable[[str, int, float], None],
) -> dict[str, Any]:
    """Run the full local AeroMesh pipeline directly in an isolated temporary AEROMESH_DATA_DIR (no HTTP upload limits)."""
    import importlib
    import shutil
    import uuid

    progress_cb("video", 12, 0.5)
    prepared_video, settings = _prepare_worker_video(video_path, work_dir, hw)
    stage_timeout_s, recon_timeout_s, total_timeout_s = compute_stage_timeouts(settings, hw)

    data_dir = work_dir / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    os.environ["AEROMESH_DATA_DIR"] = str(data_dir)
    os.environ["DATABASE_URL"] = f"sqlite:///{(data_dir / 'worker.db').as_posix()}"
    os.environ["DEMO_SEED"] = "false"
    os.environ["PIPELINE_ENABLED"] = "true"
    os.environ["PIPELINE_MODE"] = "full"
    os.environ["COLMAP_NUM_THREADS"] = str(settings["threads"])
    os.environ["SFM_MAX_FRAMES"] = str(settings["max_frames"])
    os.environ["RECON_MAX_FRAMES"] = str(settings["max_frames"])

    import backend.database as db_mod
    import backend.main as main_mod
    from backend.models import Base
    from backend.status import build_mission_pipeline_state
    from backend.video_ingest import probe_video

    import sys
    db_mod._cached_engine = None
    db_mod._cached_db_url = None
    for mod_name in (
        "backend.reconstruction",
        "backend.fuse_mission_3d",
        "backend.damage_detection",
        "backend.entry_exit",
        "backend.object_detail",
        "backend.reporting",
        "backend.scenes",
        "backend.eta_engine",
    ):
        if mod_name in sys.modules:
            importlib.reload(sys.modules[mod_name])
    importlib.reload(main_mod)
    eng = db_mod.get_configured_engine()
    if eng is not None:
        Base.metadata.create_all(bind=eng)

    t0 = time.perf_counter()
    local_mid = str(uuid.uuid4())
    mission_dir = main_mod.MISSIONS_DIR / local_mid
    mission_dir.mkdir(parents=True, exist_ok=True)
    local_video_path = mission_dir / "video.mp4"
    shutil.copy2(prepared_video, local_video_path)

    probe = probe_video(local_video_path)
    video_info = {
        "filename": prepared_video.name,
        "size_bytes": local_video_path.stat().st_size,
        "fps": float(probe.get("fps") or 0.0),
        "duration_seconds": float(probe.get("duration") or 0.0),
        "width": int(probe.get("width") or 0),
        "height": int(probe.get("height") or 0),
        "codec": probe.get("codec") or "h264",
    }
    local_mission = main_mod.MissionData(local_mid)
    local_mission.data = {
        "id": local_mid,
        "name": f"worker_{mission_id[:8]}",
        "status": "video_uploaded",
        "video_path": str(local_video_path),
        "video": video_info,
    }
    local_mission.save()

    job = main_mod.create_job(local_mid)
    job_id = job["id"]
    local_mission.update({"processing_job_id": job_id, "status": "processing"})
    progress_cb("quality", 15, time.perf_counter() - t0)

    task_error: list[BaseException] = []

    def _run_pipeline() -> None:
        try:
            main_mod.run_full_pipeline_task(
                job_id=job_id,
                mission_id=local_mid,
                video_path=local_video_path,
                video_info=video_info,
                frame_sampling=settings["sample_fps"],
            )
        except BaseException as exc:
            task_error.append(exc)

    worker_thread = threading.Thread(target=_run_pipeline, daemon=True)
    worker_thread.start()

    last_stage = "quality"
    last_pct = -1
    last_msg = ""
    last_activity = time.perf_counter()
    final_m: dict[str, Any] = {}
    while True:
        now_t = time.perf_counter()
        cur_mission = main_mod.MissionData(local_mid).data
        cur_job = main_mod.get_job(job_id) or {}
        pipe = build_mission_pipeline_state(
            cur_mission,
            job_data=cur_job,
            reconstruction_data=cur_mission.get("reconstruction") if isinstance(cur_mission.get("reconstruction"), dict) else None,
            lightweight_mode=False,
        )
        cur_mission["pipeline"] = pipe
        st = str(pipe.get("state") or "").upper()
        stage = str(pipe.get("current_stage") or cur_job.get("current_stage_id") or cur_job.get("stage") or "processing")
        pct = int(pipe.get("percent") or cur_job.get("progress_percent") or 0)
        msg = str(cur_job.get("message") or "")
        if stage != last_stage or pct != last_pct or msg != last_msg:
            if stage != last_stage or pct != last_pct:
                progress_cb(stage, pct, now_t - t0)
            last_activity = now_t
            last_stage = stage
            last_pct = pct
            last_msg = msg
        if st in ("COMPLETED", "FAILED", "CANCELLED") or not worker_thread.is_alive():
            final_m = cur_mission
            break
        active_limit = recon_timeout_s if ("reconstruct" in last_stage.lower() or "sfm" in last_stage.lower()) else stage_timeout_s
        if (now_t - t0) > total_timeout_s:
            raise RuntimeError(f"[{last_stage}] Overall worker timeout exceeded ({int(total_timeout_s)}s)")
        if (now_t - last_activity) > active_limit:
            raise RuntimeError(f"[{last_stage}] Stage timed out with no progress for {int(active_limit)}s")
        time.sleep(1.0)

    worker_thread.join(timeout=10.0)
    refreshed_m = main_mod.MissionData(local_mid).data
    if isinstance(refreshed_m, dict) and refreshed_m:
        pipe_backup = final_m.get("pipeline")
        final_m = refreshed_m
        if pipe_backup is not None and "pipeline" not in final_m:
            final_m["pipeline"] = pipe_backup
    frames_dir_exists = (main_mod.MISSIONS_DIR / local_mid / "reconstruction" / "frames").is_dir()
    if task_error:
        raise RuntimeError(f"[{last_stage}] {task_error[0]}") from task_error[0]

    if (final_m.get("pipeline") or {}).get("state") == "FAILED":
        err = (final_m.get("pipeline") or {}).get("error_summary") or "Local pipeline failed"
        fstage = (final_m.get("pipeline") or {}).get("failed_stage") or "pipeline"
        raise RuntimeError(f"[{fstage}] {err}")

    if db_mod._cached_engine is not None:
        db_mod._cached_engine.dispose()
        db_mod._cached_engine = None

    # Export bundle using export_demo_seed
    from scripts.export_demo_seed import export_mission
    staged_root = work_dir / "staged"
    staged_root.mkdir(parents=True, exist_ok=True)
    staged_dir = export_mission(local_mid, dest_root=staged_root, data_dir=data_dir, demo_mode=False)

    stage_timings = {}
    for s in ((final_m.get("pipeline") or {}).get("stages") or []):
        if s.get("id") and s.get("duration_seconds") is not None:
            stage_timings[s["id"]] = s.get("duration_seconds")
    if isinstance(final_m.get("processing"), dict) and isinstance(final_m["processing"].get("stage_timings"), dict):
        for k, v in final_m["processing"]["stage_timings"].items():
            stage_timings.setdefault(k, v)
    if isinstance(final_m.get("timings"), dict):
        for k, v in final_m["timings"].items():
            if v is not None:
                stage_timings.setdefault(k, v)
    return {
        "staged_dir": staged_dir,
        "stage_timings": stage_timings,
        "local_mission": final_m,
        "frames_dir_exists": frames_dir_exists,
    }


_REQUIRED_UPLOAD_REL_PATHS = {
    "proxy/video_proxy.mp4",
    "reconstruction/model/mesh.glb",
    "reconstruction/model/dense_mesh.glb",
}


def _is_required_artifact(rel_path: str) -> bool:
    return rel_path in _REQUIRED_UPLOAD_REL_PATHS


def _set_prevent_sleep(active: bool) -> None:
    """Prevent Windows from sleeping while a worker job is actively running."""
    if os.name != "nt":
        return
    try:
        import ctypes
        ES_CONTINUOUS = 0x80000000
        ES_SYSTEM_REQUIRED = 0x00000001
        flags = (ES_CONTINUOUS | ES_SYSTEM_REQUIRED) if active else ES_CONTINUOUS
        ctypes.windll.kernel32.SetThreadExecutionState(flags)
    except Exception:
        pass


def _retry_http(fn: Callable[[], httpx.Response], label: str, attempts: int = 3, base_delay: float = 2.0) -> httpx.Response:
    """Retry HTTP requests on network errors (e.g. getaddrinfo failed) or 5xx/429 with exponential backoff."""
    last_exc: Exception | None = None
    for idx in range(attempts):
        try:
            resp = fn()
            if resp.status_code >= 500 or resp.status_code == 429:
                body = (resp.text or "")[:500]
                raise RuntimeError(f"{label} failed (HTTP {resp.status_code}): {body}")
            _raise_for_status_with_body(resp, label)
            return resp
        except (httpx.RequestError, RuntimeError) as exc:
            last_exc = exc
            # Do not retry deterministic 4xx client errors (other than 429)
            if isinstance(exc, RuntimeError) and "(HTTP 4" in str(exc) and "(HTTP 429)" not in str(exc):
                raise
            if idx + 1 < attempts:
                delay = base_delay * (2 ** idx)
                logger.warning("%s attempt %d/%d failed (%s); retrying in %.1fs...", label, idx + 1, attempts, exc, delay)
                time.sleep(delay)
    assert last_exc is not None
    raise last_exc


def _collect_upload_files(staged_dir: Path) -> list[dict[str, Any]]:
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
        ctype, _ = mimetypes.guess_type(path.name)
        files.append({
            "rel_path": rel,
            "path": path,
            "size_bytes": path.stat().st_size,
            "content_type": ctype or "application/octet-stream",
            "required": _is_required_artifact(rel),
        })
    return files


def _raise_for_status_with_body(resp: httpx.Response, context: str) -> None:
    """Log response body on any 4xx/5xx error so the real server validation reason is visible."""
    if resp.status_code >= 400:
        body = (resp.text or "")[:500]
        logger.error("%s failed with HTTP %s: %s", context, resp.status_code, body)
        raise RuntimeError(f"{context} failed (HTTP {resp.status_code}): {body}")


def _pending_publish_dir(mission_id: str) -> Path:
    root = Path(os.getenv("WORKER_PENDING_DIR", str(Path(_REPO_ROOT) / "data" / "worker_pending_publish")))
    return root / mission_id


def _save_pending_bundle(mission_id: str, staged_dir: Path, stage_timings: dict[str, Any]) -> Path:
    import shutil
    p_dir = _pending_publish_dir(mission_id)
    staged_dst = p_dir / "staged"
    if staged_dst.exists():
        shutil.rmtree(staged_dst, ignore_errors=True)
    p_dir.mkdir(parents=True, exist_ok=True)
    shutil.copytree(staged_dir, staged_dst)
    (p_dir / "stage_timings.json").write_text(json.dumps(stage_timings or {}), encoding="utf-8")
    return p_dir


def _publish_bundle(
    client: httpx.Client,
    *,
    api_base: str,
    mission_id: str,
    worker_id: str,
    lease_token: str,
    hostname: str,
    hw: dict[str, Any],
    headers: dict[str, str],
    staged_dir: Path,
    stage_timings: dict[str, Any],
) -> None:
    metadata = _read_json_if_exists(staged_dir / "mission.json") or {}
    detections = _read_json_if_exists(staged_dir / "detections.json") or {}
    entry_exit = _read_json_if_exists(staged_dir / "entry_exit.json")
    semantic_scene = _read_json_if_exists(staged_dir / "semantic_scene.json")
    recon_meta = _read_json_if_exists(staged_dir / "reconstruction" / "reconstruction_metadata.json")

    upload_files = _collect_upload_files(staged_dir)
    uploaded_assets: dict[str, Any] = {}
    if upload_files:
        req_files = [f for f in upload_files if f["required"]]
        opt_files = [f for f in upload_files if not f["required"]]

        def _presign_batch(batch: list[dict[str, Any]], label: str) -> dict[str, Any]:
            if not batch:
                return {}
            res = _retry_http(
                lambda: client.post(
                    f"{api_base}/worker/jobs/{mission_id}/presign",
                    json={
                        "worker_id": worker_id,
                        "lease_token": lease_token,
                        "files": [
                            {"rel_path": f["rel_path"], "size_bytes": f["size_bytes"], "content_type": f["content_type"]}
                            for f in batch
                        ],
                    },
                    headers=headers,
                    timeout=30.0,
                ),
                label,
            )
            return res.json().get("uploads") or {}

        # Presign & upload REQUIRED files (3 retries with backoff; failure preserves local bundle)
        req_uploads = _presign_batch(req_files, "presign(required)")
        for f in req_files:
            rel = f["rel_path"]
            info = req_uploads.get(rel)
            if info and info.get("upload_url"):
                _retry_http(
                    lambda _info=info, _f=f: client.put(
                        _info["upload_url"],
                        content=_f["path"].read_bytes(),
                        headers={"Content-Type": _f["content_type"]},
                        timeout=120.0,
                    ),
                    f"upload({rel})",
                )
                skey = info["storage_key"]
                if rel.endswith(".glb"):
                    uploaded_assets["mesh_key"] = skey
                elif rel.endswith(".mp4"):
                    uploaded_assets["video_key"] = skey
                    uploaded_assets["video_size_bytes"] = f["size_bytes"]

        # Presign & upload OPTIONAL files individually/best-effort; skip with warning on failure
        if opt_files:
            try:
                opt_uploads = _presign_batch(opt_files, "presign(optional)")
            except Exception as opt_presign_exc:
                logger.warning("Skipping optional artifacts presign for %s: %s", mission_id, opt_presign_exc)
                opt_uploads = {}
            for f in opt_files:
                rel = f["rel_path"]
                info = opt_uploads.get(rel)
                if not (info and info.get("upload_url")):
                    continue
                try:
                    _retry_http(
                        lambda _info=info, _f=f: client.put(
                            _info["upload_url"],
                            content=_f["path"].read_bytes(),
                            headers={"Content-Type": _f["content_type"]},
                            timeout=120.0,
                        ),
                        f"upload_optional({rel})",
                    )
                    skey = info["storage_key"]
                    if rel.endswith("point_cloud.ply"):
                        uploaded_assets["point_cloud_key"] = skey
                    elif rel.endswith("dense_point_cloud_preview.ply") and "point_cloud_key" not in uploaded_assets:
                        uploaded_assets["point_cloud_key"] = skey
                except Exception as opt_put_exc:
                    logger.warning("Skipping optional artifact %s for %s: %s", rel, mission_id, opt_put_exc)

    _retry_http(
        lambda: client.post(
            f"{api_base}/worker/jobs/{mission_id}/complete",
            json={
                "worker_id": worker_id,
                "lease_token": lease_token,
                "hostname": hostname,
                "device_info": hw,
                "stage_timings": stage_timings,
                "metadata": metadata,
                "detections": detections,
                "entry_exit": entry_exit,
                "semantic_scene": semantic_scene,
                "reconstruction_metadata": recon_meta,
                "uploaded_assets": uploaded_assets,
            },
            headers=headers,
            timeout=30.0,
        ),
        "complete",
    )


def _read_json_if_exists(path: Path) -> Any:
    if path.is_file():
        return json.loads(path.read_text(encoding="utf-8"))
    return None


def process_one_job(
    client: httpx.Client,
    *,
    api_url: str,
    worker_token: str,
    worker_id: str,
    hostname: str,
    hw: dict[str, Any],
    max_size_mb: float,
    pipeline_runner: Callable[..., dict[str, Any]] | None = None,
    heartbeat_interval_s: float = 30.0,
) -> bool:
    """Poll once for a job, claim it, process it, and upload results. Returns True if a job was handled."""
    api_base = api_url.rstrip("/")
    headers = _worker_headers(worker_token)
    resp = client.get(
        f"{api_base}/worker/jobs/next",
        params={
            "worker_id": worker_id,
            "hostname": hostname,
            "device": hw["summary"],
            "max_size_mb": max_size_mb,
        },
        headers=headers,
        timeout=30.0,
    )
    resp.raise_for_status()
    job = resp.json().get("job")
    if not job:
        return False

    mission_id = job["mission_id"]
    lease_token = job["lease_token"]
    logger.info("Claimed mission %s (%s) on %s [%s]", mission_id, job.get("name"), hostname, hw["summary"])

    stop_hb = threading.Event()

    def _hb_loop() -> None:
        while not stop_hb.wait(heartbeat_interval_s):
            try:
                client.post(
                    f"{api_base}/worker/jobs/{mission_id}/heartbeat",
                    json={"worker_id": worker_id, "lease_token": lease_token, "hostname": hostname, "device": hw["summary"]},
                    headers=headers,
                    timeout=15.0,
                )
            except Exception as hb_exc:
                logger.warning("Heartbeat failed for %s: %s", mission_id, hb_exc)

    hb_thread = threading.Thread(target=_hb_loop, daemon=True)
    hb_thread.start()
    t_start = time.perf_counter()

    _set_prevent_sleep(True)
    try:
        import shutil
        pending_dir = _pending_publish_dir(mission_id)
        pending_staged = pending_dir / "staged"
        if (pending_staged / "mission.json").is_file():
            logger.info("Found preserved local bundle at %s; retrying publish without re-running pipeline.", pending_dir)
            stage_timings = _read_json_if_exists(pending_dir / "stage_timings.json") or {}
            try:
                _publish_bundle(
                    client,
                    api_base=api_base,
                    mission_id=mission_id,
                    worker_id=worker_id,
                    lease_token=lease_token,
                    hostname=hostname,
                    hw=hw,
                    headers=headers,
                    staged_dir=pending_staged,
                    stage_timings=stage_timings,
                )
                shutil.rmtree(pending_dir, ignore_errors=True)
                logger.info("Completed mission %s from preserved bundle in %.1fs", mission_id, time.perf_counter() - t_start)
                return True
            except Exception as pub_exc:
                raise RuntimeError(f"[publish] {pub_exc} (local bundle preserved at {pending_dir})") from pub_exc

        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            work_dir = Path(tmp)
            vid_name = job.get("video_filename") or "video.mp4"
            video_path = work_dir / vid_name
            _stream_download(client, job["video_url"], video_path, worker_token=worker_token, api_base=api_base)

            def _report_progress(stage: str, percent: int, elapsed: float) -> None:
                try:
                    client.post(
                        f"{api_base}/worker/jobs/{mission_id}/progress",
                        json={
                            "worker_id": worker_id,
                            "lease_token": lease_token,
                            "hostname": hostname,
                            "device": hw["summary"],
                            "stage": stage,
                            "percent": percent,
                            "elapsed_sec": round(elapsed, 2),
                        },
                        headers=headers,
                        timeout=15.0,
                    )
                except Exception as p_exc:
                    logger.warning("Progress update error for %s: %s", mission_id, p_exc)

            runner = pipeline_runner or _default_pipeline_runner
            run_out = runner(
                mission_id=mission_id,
                video_path=video_path,
                work_dir=work_dir,
                hw=hw,
                progress_cb=_report_progress,
            )

            staged_dir = Path(run_out["staged_dir"])
            stage_timings = run_out.get("stage_timings") or {}
            preserved_dir = _save_pending_bundle(mission_id, staged_dir, stage_timings)
            try:
                _publish_bundle(
                    client,
                    api_base=api_base,
                    mission_id=mission_id,
                    worker_id=worker_id,
                    lease_token=lease_token,
                    hostname=hostname,
                    hw=hw,
                    headers=headers,
                    staged_dir=preserved_dir / "staged",
                    stage_timings=stage_timings,
                )
            except Exception as pub_exc:
                logger.error("Publish failed; local bundle preserved at %s", preserved_dir)
                raise RuntimeError(f"[publish] {pub_exc} (local bundle preserved at {preserved_dir})") from pub_exc

            shutil.rmtree(preserved_dir, ignore_errors=True)
            logger.info("Completed mission %s in %.1fs", mission_id, time.perf_counter() - t_start)
            return True
    except Exception as exc:
        logger.error("Worker failed on mission %s: %s", mission_id, exc)
        err_str = str(exc)
        failed_stage = "pipeline"
        if err_str.startswith("[") and "]" in err_str:
            failed_stage = err_str[1:err_str.index("]")]
        try:
            client.post(
                f"{api_base}/worker/jobs/{mission_id}/fail",
                json={
                    "worker_id": worker_id,
                    "lease_token": lease_token,
                    "failed_stage": failed_stage,
                    "error": err_str[:1000],
                },
                headers=headers,
                timeout=15.0,
            )
        except Exception:
            pass
        return True
    finally:
        stop_hb.set()
        hb_thread.join(timeout=2.0)
        _set_prevent_sleep(False)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
    load_env_worker()

    parser = argparse.ArgumentParser(description="AeroMesh pull-based local compute worker.")
    parser.add_argument("--api-url", default=os.getenv("PROD_API_URL", "https://sih-aeromesh.onrender.com/api/v1"))
    parser.add_argument("--worker-id", default=os.getenv("WORKER_ID", socket.gethostname()))
    parser.add_argument("--max-video-mb", type=float, default=float(os.getenv("WORKER_MAX_VIDEO_MB", "500")))
    parser.add_argument("--poll-seconds", type=float, default=float(os.getenv("WORKER_POLL_INTERVAL_S", "10")))
    parser.add_argument("--once", action="store_true", help="Poll once and exit.")
    args = parser.parse_args()

    worker_token = os.getenv("WORKER_TOKEN", "").strip()
    if not worker_token:
        raise SystemExit("WORKER_TOKEN is not set. Set it in .env.worker or environment variables.")

    hw = detect_compute_hardware()
    hostname = socket.gethostname()
    logger.info("Starting AeroMesh worker_id=%s host=%s hardware=[%s]", args.worker_id, hostname, hw["summary"])

    failures = 0
    with httpx.Client() as client:
        while True:
            try:
                did_work = process_one_job(
                    client,
                    api_url=args.api_url,
                    worker_token=worker_token,
                    worker_id=args.worker_id,
                    hostname=hostname,
                    hw=hw,
                    max_size_mb=args.max_video_mb,
                )
                failures = 0
                if args.once:
                    break
                if not did_work:
                    time.sleep(args.poll_seconds)
            except KeyboardInterrupt:
                logger.info("Worker stopped by user.")
                break
            except Exception as exc:
                failures += 1
                backoff = min(60.0, args.poll_seconds * (2 ** min(failures, 4)))
                logger.warning("Worker poll error (retry in %.1fs): %s", backoff, exc)
                if args.once:
                    break
                time.sleep(backoff)


if __name__ == "__main__":
    main()
