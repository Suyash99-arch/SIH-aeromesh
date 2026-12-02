"""Pull-based multi-machine worker queue, per-worker token auth, and atomic lease management."""

from __future__ import annotations

import hashlib
import hmac
import os
import secrets
import time
import uuid
from collections import defaultdict, deque
from datetime import datetime, timedelta
from typing import Any

from fastapi import HTTPException
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from backend.models import Mission, WorkerHeartbeat, WorkerLease, WorkerToken
from backend.status import CLAIMABLE_MISSION_STATUSES


def get_worker_lease_seconds() -> int:
    try:
        return max(30, int(os.getenv("WORKER_LEASE_SECONDS", "300")))
    except ValueError:
        return 300


def get_worker_offline_minutes() -> float:
    try:
        return max(0.5, float(os.getenv("WORKER_OFFLINE_MINUTES", "3.0")))
    except ValueError:
        return 3.0


def hash_worker_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


# Simple sliding-window rate limiter for worker polling
_POLL_WINDOWS: dict[str, deque[float]] = defaultdict(deque)


def enforce_worker_rate_limit(key: str, max_per_minute: int | None = None) -> None:
    limit = max_per_minute or max(10, int(os.getenv("WORKER_POLL_RPM", "60")))
    now = time.monotonic()
    q = _POLL_WINDOWS[key]
    while q and now - q[0] > 60.0:
        q.popleft()
    if len(q) >= limit:
        raise HTTPException(
            status_code=429,
            detail="Worker poll rate limit exceeded",
            headers={"Retry-After": "10"},
        )
    q.append(now)


def authenticate_worker_token(raw_token: str | None, session: Session | None) -> dict[str, Any]:
    """Validate a worker bearer/header token. Explicitly rejects user JWTs."""
    token = (raw_token or "").strip()
    if not token:
        raise HTTPException(status_code=401, detail="Missing worker token")

    # Reject JWTs (3 dot-separated base64 segments)
    if token.count(".") == 2 and token.startswith("eyJ"):
        raise HTTPException(status_code=401, detail="User JWTs are not accepted on worker endpoints")

    candidate_hash = hash_worker_token(token)
    if session is not None:
        row = session.execute(
            select(WorkerToken).where(WorkerToken.token_hash == candidate_hash)
        ).scalar_one_or_none()
        if row is not None and hmac.compare_digest(row.token_hash, candidate_hash):
            if row.revoked_at is not None:
                raise HTTPException(status_code=401, detail="Worker token has been revoked")
            row.last_used_at = datetime.utcnow()
            return {"token_id": row.id, "name": row.name, "source": "db"}

    env_token = os.getenv("WORKER_TOKEN", "").strip()
    if env_token and hmac.compare_digest(env_token, token):
        return {"token_id": "env-bootstrap", "name": "env-bootstrap", "source": "env"}

    raise HTTPException(status_code=401, detail="Invalid worker token")


def create_worker_token(session: Session, name: str, created_by: str | None = None) -> tuple[WorkerToken, str]:
    clean_name = (name or "").strip()
    if not clean_name:
        raise HTTPException(status_code=400, detail="Worker token name is required")
    raw_token = f"amw_{secrets.token_urlsafe(32)}"
    rec = WorkerToken(
        id=str(uuid.uuid4()),
        name=clean_name[:120],
        token_hash=hash_worker_token(raw_token),
        token_prefix=raw_token[:12],
        created_by=created_by,
        created_at=datetime.utcnow(),
    )
    session.add(rec)
    session.flush()
    return rec, raw_token


def list_worker_tokens(session: Session) -> list[dict[str, Any]]:
    rows = session.execute(
        select(WorkerToken).order_by(WorkerToken.created_at.desc())
    ).scalars().all()
    return [
        {
            "id": r.id,
            "name": r.name,
            "token_prefix": r.token_prefix,
            "created_by": r.created_by,
            "created_at": r.created_at.isoformat() if r.created_at else None,
            "last_used_at": r.last_used_at.isoformat() if r.last_used_at else None,
            "revoked_at": r.revoked_at.isoformat() if r.revoked_at else None,
            "active": r.revoked_at is None,
        }
        for r in rows
    ]


def revoke_worker_token(session: Session, token_id: str) -> bool:
    row = session.get(WorkerToken, token_id)
    if row is None:
        return False
    if row.revoked_at is None:
        row.revoked_at = datetime.utcnow()
    return True


def record_worker_heartbeat(
    session: Session,
    *,
    worker_id: str,
    hostname: str | None = None,
    device: str | None = None,
    status: str = "idle",
) -> None:
    wid = (worker_id or "").strip()[:120]
    if not wid:
        return
    now = datetime.utcnow()
    row = session.get(WorkerHeartbeat, wid)
    if row is None:
        row = WorkerHeartbeat(
            worker_id=wid,
            hostname=(hostname or "")[:255] or None,
            last_seen_at=now,
            device=(device or "")[:80] or None,
            status=status[:40],
        )
        session.add(row)
    else:
        if hostname:
            row.hostname = hostname[:255]
        if device:
            row.device = device[:80]
        row.last_seen_at = now
        row.status = status[:40]
    session.flush()


def get_worker_fleet_status(session: Session | None, offline_minutes: float | None = None) -> dict[str, Any]:
    if session is None:
        return {"worker_online": False, "online_count": 0, "latest_heartbeat_at": None, "workers": []}
    cutoff = datetime.utcnow() - timedelta(minutes=offline_minutes or get_worker_offline_minutes())
    rows = session.execute(
        select(WorkerHeartbeat).order_by(WorkerHeartbeat.last_seen_at.desc())
    ).scalars().all()
    online_workers = [r for r in rows if r.last_seen_at and r.last_seen_at >= cutoff]
    latest = rows[0].last_seen_at.isoformat() if rows and rows[0].last_seen_at else None
    return {
        "worker_online": len(online_workers) > 0,
        "online_count": len(online_workers),
        "latest_heartbeat_at": latest,
        "workers": [
            {
                "worker_id": r.worker_id,
                "hostname": r.hostname,
                "device": r.device,
                "status": r.status,
                "last_seen_at": r.last_seen_at.isoformat() if r.last_seen_at else None,
                "online": bool(r.last_seen_at and r.last_seen_at >= cutoff),
            }
            for r in rows[:20]
        ],
    }


def claim_next_job(
    session: Session,
    *,
    worker_id: str,
    hostname: str | None = None,
    device: str | None = None,
    max_size_mb: float | None = None,
    lease_seconds: int | None = None,
    storage: Any = None,
) -> dict[str, Any] | None:
    """Atomically claim one awaiting (or expired-lease) mission for processing."""
    now = datetime.utcnow()
    ttl = lease_seconds or get_worker_lease_seconds()
    expires_at = now + timedelta(seconds=ttl)
    max_bytes = int(max_size_mb * 1024 * 1024) if max_size_mb and max_size_mb > 0 else None

    record_worker_heartbeat(session, worker_id=worker_id, hostname=hostname, device=device, status="polling")

    # Candidate missions: awaiting compute, or currently processing with an expired lease
    candidates = session.execute(
        select(Mission)
        .where(func.lower(Mission.status).in_(CLAIMABLE_MISSION_STATUSES))
        .order_by(Mission.created_at.asc())
    ).scalars().all()

    for m in candidates:
        payload = dict(m.payload or {})
        raw_status = str(m.status or "").strip().lower()
        payload_status = str(payload.get("status") or "").strip().lower()
        # Never claim demo_public / seeded / already-published / completed / upload_failed missions
        if (
            m.created_by == "demo_public"
            or payload.get("is_demo") is True
            or payload.get("created_by") == "demo_public"
            or payload.get("owner_id") == "demo_public"
            or payload.get("published_from_local") is True
            or raw_status in ("complete", "completed", "partial", "upload_failed", "failed", "cancelled")
            or payload_status in ("complete", "completed", "partial", "upload_failed", "failed", "cancelled")
        ):
            continue

        video = payload.get("video") if isinstance(payload.get("video"), dict) else {}
        storage_key = str(video.get("storage_key") or "").strip()
        video_path = str(payload.get("video_path") or "").strip()
        size_bytes = int(video.get("size_bytes") or 0)

        # Verify source video actually exists and is non-empty in storage (or on local disk) before claiming
        has_source = False
        if storage_key:
            if storage is not None and hasattr(storage, "head_object"):
                try:
                    meta = storage.head_object(storage_key)
                    head_size = int((meta or {}).get("size_bytes") or 0)
                    has_source = head_size > 0
                    if size_bytes <= 0 and head_size > 0:
                        size_bytes = head_size
                except Exception:
                    has_source = False
            elif storage is not None and hasattr(storage, "exists"):
                try:
                    has_source = bool(storage.exists(storage_key))
                except Exception:
                    has_source = False
            else:
                has_source = True
        elif video_path:
            from pathlib import Path as _Path
            has_source = _Path(video_path).is_file()

        if not has_source:
            continue
        if max_bytes is not None and size_bytes > max_bytes:
            continue

        # Check existing lease
        existing_lease = session.get(WorkerLease, m.id)
        if existing_lease is not None:
            if existing_lease.lease_expires_at > now:
                continue
            # Lease expired (crashed worker): remove stale lease before re-claiming
            session.delete(existing_lease)
            session.flush()
        elif str(m.status).lower() == "processing":
            # Actively processing without a lease row (e.g. local in-process run) -> skip
            continue

        lease_token = secrets.token_urlsafe(24)
        new_lease = WorkerLease(
            mission_id=m.id,
            worker_id=worker_id[:120],
            worker_hostname=(hostname or "")[:255] or None,
            lease_token=lease_token,
            leased_at=now,
            lease_expires_at=expires_at,
            last_heartbeat_at=now,
            stage="queued",
            progress=0,
            elapsed_sec=0.0,
            device=(device or "")[:80] or None,
        )
        try:
            with session.begin_nested():
                session.add(new_lease)
                session.flush()
        except IntegrityError:
            # Another worker claimed this mission concurrently
            continue

        m.status = "queued"
        payload["status"] = "queued"
        payload["worker"] = {
            "worker_id": worker_id,
            "hostname": hostname,
            "device": device,
            "leased_at": now.isoformat(),
            "lease_expires_at": expires_at.isoformat(),
            "last_heartbeat_at": now.isoformat(),
        }
        m.payload = payload
        record_worker_heartbeat(session, worker_id=worker_id, hostname=hostname, device=device, status="busy")
        session.flush()
        return {
            "mission_id": m.id,
            "name": m.name,
            "lease_token": lease_token,
            "lease_expires_at": expires_at.isoformat(),
            "video_storage_key": storage_key,
            "video_filename": video.get("filename") or "video.mp4",
            "video_size_bytes": size_bytes,
            "owner_id": m.owner_id,
        }

    return None


def _validate_lease(session: Session, mission_id: str, worker_id: str, lease_token: str) -> WorkerLease:
    lease = session.get(WorkerLease, mission_id)
    if lease is None:
        raise HTTPException(status_code=409, detail="No active lease for this mission")
    if lease.worker_id != worker_id or not hmac.compare_digest(lease.lease_token, lease_token):
        raise HTTPException(status_code=403, detail="Lease does not belong to this worker")
    return lease


def heartbeat_lease(
    session: Session,
    *,
    mission_id: str,
    worker_id: str,
    lease_token: str,
    hostname: str | None = None,
    device: str | None = None,
    lease_seconds: int | None = None,
) -> dict[str, Any]:
    lease = _validate_lease(session, mission_id, worker_id, lease_token)
    now = datetime.utcnow()
    ttl = lease_seconds or get_worker_lease_seconds()
    lease.last_heartbeat_at = now
    lease.lease_expires_at = now + timedelta(seconds=ttl)
    if hostname:
        lease.worker_hostname = hostname[:255]
    if device:
        lease.device = device[:80]
    record_worker_heartbeat(session, worker_id=worker_id, hostname=hostname, device=device, status="busy")
    session.flush()
    return {"ok": True, "lease_expires_at": lease.lease_expires_at.isoformat()}


def update_lease_progress(
    session: Session,
    *,
    mission_id: str,
    worker_id: str,
    lease_token: str,
    stage: str,
    percent: int,
    elapsed_sec: float,
    hostname: str | None = None,
    device: str | None = None,
    message: str | None = None,
) -> dict[str, Any]:
    lease = _validate_lease(session, mission_id, worker_id, lease_token)
    now = datetime.utcnow()
    ttl = get_worker_lease_seconds()
    lease.stage = (stage or "")[:80]
    lease.progress = max(0, min(99, int(percent)))
    lease.elapsed_sec = float(elapsed_sec or 0.0)
    lease.last_heartbeat_at = now
    lease.lease_expires_at = now + timedelta(seconds=ttl)
    if hostname:
        lease.worker_hostname = hostname[:255]
    if device:
        lease.device = device[:80]

    m = session.get(Mission, mission_id)
    if m is not None:
        m.status = "processing"
        payload = dict(m.payload or {})
        payload["status"] = "processing"
        proc = dict(payload.get("processing") or {})
        proc.update({
            "step": lease.stage,
            "progress": lease.progress,
            "elapsed_sec": round(lease.elapsed_sec, 2),
            "message": message or f"Worker {lease.worker_hostname or worker_id}: {lease.stage}",
        })
        payload["processing"] = proc
        payload["worker"] = {
            "worker_id": worker_id,
            "hostname": lease.worker_hostname,
            "device": lease.device,
            "stage": lease.stage,
            "progress": lease.progress,
            "elapsed_sec": round(lease.elapsed_sec, 2),
            "last_heartbeat_at": now.isoformat(),
        }
        m.payload = payload

    record_worker_heartbeat(session, worker_id=worker_id, hostname=hostname, device=device, status="busy")
    session.flush()
    return {"ok": True, "stage": lease.stage, "percent": lease.progress}


def release_lease(session: Session, mission_id: str, worker_id: str, lease_token: str) -> None:
    lease = _validate_lease(session, mission_id, worker_id, lease_token)
    session.delete(lease)
    session.flush()
