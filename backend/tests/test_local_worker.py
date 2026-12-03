from datetime import datetime, timedelta
from types import SimpleNamespace
import importlib
import json
import os

from fastapi.testclient import TestClient

from backend.hardware import detect_compute_hardware, get_pycolmap_device
from backend.models import WorkerLease, WorkerToken
from backend.worker_queue import hash_worker_token
import scripts.local_worker as lw


def _setup_light_app(tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    db_path = tmp_path / "worker_test.db"
    monkeypatch.setenv("AEROMESH_DATA_DIR", str(data_dir))
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{db_path.as_posix()}")
    monkeypatch.setenv("DEMO_SEED", "false")
    monkeypatch.setenv("PIPELINE_ENABLED", "false")
    monkeypatch.setenv("PIPELINE_MODE", "light")
    monkeypatch.setenv("WORKER_ADMIN_TOKEN", "admin-boot-secret")
    monkeypatch.delenv("WORKER_TOKEN", raising=False)

    import backend.database as db_mod
    import backend.main as main_mod
    db_mod._cached_engine = None
    db_mod._cached_db_url = None
    importlib.reload(main_mod)
    return main_mod, db_mod, data_dir


def test_hardware_selection_with_fakes():
    fake_torch_gpu = SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: True, get_device_name=lambda i: "RTX 4070"))
    fake_pycolmap_gpu = SimpleNamespace(has_cuda=True, Device=SimpleNamespace(cpu="cpu", cuda="cuda"))
    hw_gpu = detect_compute_hardware(torch_mod=fake_torch_gpu, pycolmap_mod=fake_pycolmap_gpu, cpu_count=16, ram_mb=32768)
    assert hw_gpu["yolo_device"] == "cuda"
    assert hw_gpu["depth_device"] == "cuda"
    assert hw_gpu["sfm_device"] == "cuda"
    assert hw_gpu["safe_threads"] == 8
    assert get_pycolmap_device(fake_pycolmap_gpu) == "cuda"

    fake_torch_cpu = SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: False))
    fake_pycolmap_cpu = SimpleNamespace(has_cuda=False, Device=SimpleNamespace(cpu="cpu", cuda="cuda"))
    hw_cpu = detect_compute_hardware(torch_mod=fake_torch_cpu, pycolmap_mod=fake_pycolmap_cpu, cpu_count=4, ram_mb=2048)
    assert hw_cpu["yolo_device"] == "cpu"
    assert hw_cpu["sfm_device"] == "cpu"
    assert hw_cpu["safe_threads"] == 2
    assert get_pycolmap_device(fake_pycolmap_cpu) == "cpu"


def test_worker_token_lifecycle_and_jwt_rejection(tmp_path, monkeypatch):
    main_mod, db_mod, _ = _setup_light_app(tmp_path, monkeypatch)
    with TestClient(main_mod.app) as client:
        # Guest JWT cannot create worker tokens or poll worker endpoints
        guest = client.post("/api/v1/auth/guest").json()
        guest_hdr = {"Authorization": f"Bearer {guest['access_token']}"}
        assert client.post("/api/v1/admin/worker-tokens", json={"name": "w1"}, headers=guest_hdr).status_code == 403
        assert client.get("/api/v1/worker/jobs/next?worker_id=w1", headers=guest_hdr).status_code == 401

        # Admin bootstrap header creates a named token
        admin_hdr = {"X-Worker-Admin-Token": "admin-boot-secret"}
        created = client.post("/api/v1/admin/worker-tokens", json={"name": "laptop-1"}, headers=admin_hdr)
        assert created.status_code == 200
        tok_data = created.json()
        raw_tok = tok_data["token"]
        tok_id = tok_data["id"]

        # DB stores only SHA-256 hash, never raw token
        with db_mod.session_scope() as sess:
            row = sess.get(WorkerToken, tok_id)
            assert row is not None
            assert row.token_hash == hash_worker_token(raw_tok)
            assert raw_tok not in row.token_hash

        # List omits raw token and hash
        listed = client.get("/api/v1/admin/worker-tokens", headers=admin_hdr).json()
        assert len(listed["tokens"]) == 1
        assert "token" not in listed["tokens"][0]
        assert "token_hash" not in listed["tokens"][0]

        # Worker poll works with valid token
        assert client.get("/api/v1/worker/jobs/next?worker_id=laptop-1", headers={"X-Worker-Token": raw_tok}).status_code == 200

        # Revoke token -> immediate 401
        assert client.delete(f"/api/v1/admin/worker-tokens/{tok_id}", headers=admin_hdr).status_code == 200
        assert client.get("/api/v1/worker/jobs/next?worker_id=laptop-1", headers={"X-Worker-Token": raw_tok}).status_code == 401
    if db_mod._cached_engine:
        db_mod._cached_engine.dispose()


def test_atomic_claim_lease_timeout_and_worker_loop_with_fake_s3(tmp_path, monkeypatch):
    main_mod, db_mod, data_dir = _setup_light_app(tmp_path, monkeypatch)

    # Fake S3 storage double
    s3_store = {}

    class FakeS3Storage:
        def presign_get_url(self, key, expires_in=900):
            return f"https://fake-s3.local/get/{key}"

        def presign_put_url(self, key, content_type="application/octet-stream"):
            return f"https://fake-s3.local/put/{key}"

        def signed_url(self, key):
            return f"https://fake-s3.local/get/{key}"

        def exists(self, key):
            return key in s3_store

        def save_bytes(self, key, data, content_type=None):
            s3_store[key] = data
            return key

        def total_usage_bytes(self, prefix=""):
            return sum(len(v) for k, v in s3_store.items() if k.startswith(prefix))

    monkeypatch.setattr(main_mod, "get_storage", lambda *_a, **_kw: FakeS3Storage())

    with TestClient(main_mod.app) as client:
        # Register an original user and create a mission with video metadata
        import uuid
        reg = client.post("/api/v1/auth/register", json={"email": f"owner_{uuid.uuid4().hex[:8]}@example.com", "password": "Password123!", "name": "Owner"}).json()
        owner_id = reg["user"]["id"]
        owner_hdr = {"Authorization": f"Bearer {reg['access_token']}"}
        mid = client.post("/api/v1/missions?name=Worker+Test", headers=owner_hdr).json()["mission"]["id"]

        # Simulate uploaded video on the mission
        m_obj = main_mod.MissionData(mid)
        m_obj.update({
            "status": "video_uploaded",
            "video": {"storage_key": f"missions/{mid}/original/test.mp4", "filename": "test.mp4", "size_bytes": 1024},
        })
        s3_store[f"missions/{mid}/original/test.mp4"] = b"fake-mp4-bytes"

        # Create 2 worker tokens
        admin_hdr = {"X-Worker-Admin-Token": "admin-boot-secret"}
        t1 = client.post("/api/v1/admin/worker-tokens", json={"name": "worker-a"}, headers=admin_hdr).json()["token"]
        t2 = client.post("/api/v1/admin/worker-tokens", json={"name": "worker-b"}, headers=admin_hdr).json()["token"]

        # Worker A claims; Worker B gets null (atomic claim)
        c1 = client.get("/api/v1/worker/jobs/next?worker_id=w-a&hostname=host-a", headers={"X-Worker-Token": t1}).json()
        c2 = client.get("/api/v1/worker/jobs/next?worker_id=w-b&hostname=host-b", headers={"X-Worker-Token": t2}).json()
        assert c1["job"] is not None and c1["job"]["mission_id"] == mid
        assert c2["job"] is None

        # Simulate Worker A crash (expire lease) -> Worker B can reclaim it
        with db_mod.session_scope() as sess:
            lease = sess.get(WorkerLease, mid)
            lease.lease_expires_at = datetime.utcnow() - timedelta(seconds=10)

        c2_retry = client.get("/api/v1/worker/jobs/next?worker_id=w-b&hostname=host-b", headers={"X-Worker-Token": t2}).json()
        assert c2_retry["job"] is not None and c2_retry["job"]["mission_id"] == mid
        lease_b = c2_retry["job"]["lease_token"]

        # Heartbeat + Progress + Fail + Retry
        assert client.post(
            f"/api/v1/worker/jobs/{mid}/heartbeat",
            json={"worker_id": "w-b", "lease_token": lease_b, "hostname": "host-b"},
            headers={"X-Worker-Token": t2},
        ).status_code == 200
        assert client.post(
            f"/api/v1/worker/jobs/{mid}/progress",
            json={"worker_id": "w-b", "lease_token": lease_b, "hostname": "host-b", "stage": "reconstruction", "percent": 55, "elapsed_sec": 12.5},
            headers={"X-Worker-Token": t2},
        ).status_code == 200

        m_prog = client.get(f"/api/v1/missions/{mid}", headers=owner_hdr).json()["mission"]
        assert m_prog["pipeline"]["state"] == "RUNNING"
        assert m_prog["pipeline"]["worker"]["hostname"] == "host-b"

        # Presign validation: reject .exe and >6MB .glb
        assert client.post(
            f"/api/v1/worker/jobs/{mid}/presign",
            json={"worker_id": "w-b", "lease_token": lease_b, "files": [{"rel_path": "evil.exe", "size_bytes": 10}]},
            headers={"X-Worker-Token": t2},
        ).status_code == 400
        assert client.post(
            f"/api/v1/worker/jobs/{mid}/presign",
            json={"worker_id": "w-b", "lease_token": lease_b, "files": [{"rel_path": "mesh.glb", "size_bytes": 7 * 1024 * 1024}]},
            headers={"X-Worker-Token": t2},
        ).status_code == 413

        # Fail -> Retry -> re-queued for worker
        assert client.post(
            f"/api/v1/worker/jobs/{mid}/fail",
            json={"worker_id": "w-b", "lease_token": lease_b, "failed_stage": "reconstruction", "error": "boom"},
            headers={"X-Worker-Token": t2},
        ).status_code == 200
        assert client.get(f"/api/v1/missions/{mid}", headers=owner_hdr).json()["mission"]["pipeline"]["state"] == "FAILED"
        assert client.post(f"/api/v1/missions/{mid}/retry", headers=owner_hdr).status_code == 200

        # Run full worker loop once with a fake pipeline & fake HTTP transport
        def fake_pipeline(*, mission_id, video_path, work_dir, hw, progress_cb):
            progress_cb("detection", 35, 1.0)
            staged = work_dir / "staged"
            (staged / "reconstruction").mkdir(parents=True, exist_ok=True)
            (staged / "mission.json").write_text(json.dumps({"frames": 10, "duration": "00:05"}))
            (staged / "detections.json").write_text(json.dumps({"detections": []}))
            (staged / "reconstruction" / "reconstruction_metadata.json").write_text(
                json.dumps({"status": "COMPLETED", "tier_used": 1, "registered_cameras": 10, "total_images": 10})
            )
            (staged / "reconstruction" / "dense_mesh.glb").write_bytes(b"glb-data")
            return {"staged_dir": staged, "stage_timings": {"detection": 1.0}}

        class HybridClient:
            def get(self, url, **kw):
                if url.startswith("https://fake-s3.local/get/"):
                    key = url.split("/get/", 1)[1]
                    return SimpleNamespace(status_code=200, content=s3_store[key], raise_for_status=lambda: None, iter_bytes=lambda chunk_size=1024: [s3_store[key]])
                path = "/" + url.split("://", 1)[1].split("/", 1)[1]
                return client.get(path, params=kw.get("params"), headers=kw.get("headers"))

            def stream(self, method, url, **kw):
                resp = self.get(url, **kw)
                class _CM:
                    def __enter__(self_cm): return resp
                    def __exit__(self_cm, *a): return False
                return _CM()

            def post(self, url, **kw):
                path = "/" + url.split("://", 1)[1].split("/", 1)[1]
                return client.post(path, json=kw.get("json"), headers=kw.get("headers"))

            def put(self, url, **kw):
                key = url.split("/put/", 1)[1]
                s3_store[key] = kw.get("content", b"")
                return SimpleNamespace(status_code=200, raise_for_status=lambda: None)

        did = lw.process_one_job(
            HybridClient(),
            api_url="http://testserver/api/v1",
            worker_token=t1,
            worker_id="w-a",
            hostname="host-a",
            hw={"summary": "YOLO=cpu, SfM=cpu"},
            max_size_mb=500,
            pipeline_runner=fake_pipeline,
        )
        assert did is True

        # Verify original owner_id is preserved and mission is COMPLETED
        final_m = client.get(f"/api/v1/missions/{mid}", headers=owner_hdr).json()["mission"]
        assert final_m["owner_id"] == owner_id
        assert final_m["pipeline"]["state"] == "COMPLETED"
        assert final_m["pipeline"]["worker"]["hostname"] == "host-a"

        # Fail on an already COMPLETE mission must be rejected (409) and never overwrite COMPLETE
        with db_mod.session_scope() as sess:
            sess.add(WorkerLease(
                mission_id=mid,
                worker_id="w-a",
                worker_hostname="host-a",
                lease_token="fake-lease",
                leased_at=datetime.utcnow(),
                lease_expires_at=datetime.utcnow() + timedelta(minutes=5),
                last_heartbeat_at=datetime.utcnow(),
            ))
        fail_complete = client.post(
            f"/api/v1/worker/jobs/{mid}/fail",
            json={"worker_id": "w-a", "lease_token": "fake-lease", "failed_stage": "video", "error": "should-not-overwrite"},
            headers={"X-Worker-Token": t1},
        )
        assert fail_complete.status_code == 409
        after_fail_attempt = client.get(f"/api/v1/missions/{mid}", headers=owner_hdr).json()["mission"]
        assert after_fail_attempt["pipeline"]["state"] == "COMPLETED"
    if db_mod._cached_engine:
        db_mod._cached_engine.dispose()


def test_claim_skips_demo_and_missing_video_missions(tmp_path, monkeypatch):
    main_mod, db_mod, _ = _setup_light_app(tmp_path, monkeypatch)
    s3_store = {}

    class FakeS3Storage:
        def exists(self, key):
            return key in s3_store

        def presign_get_url(self, key, expires_in=900):
            return f"https://fake-s3.local/get/{key}"

    monkeypatch.setattr(main_mod, "get_storage", lambda *_a, **_kw: FakeS3Storage())

    with TestClient(main_mod.app) as client:
        admin_hdr = {"X-Worker-Admin-Token": "admin-boot-secret"}
        wtok = client.post("/api/v1/admin/worker-tokens", json={"name": "w-guard"}, headers=admin_hdr).json()["token"]
        guest = client.post("/api/v1/auth/guest").json()
        ghdr = {"Authorization": f"Bearer {guest['access_token']}"}

        # 1. Demo mission even if status="video_uploaded" and video exists -> never claimed
        demo_id = client.post("/api/v1/missions?name=Demo+Guard", headers=ghdr).json()["mission"]["id"]
        main_mod.MissionData(demo_id).update({
            "status": "video_uploaded",
            "is_demo": True,
            "created_by": "demo_public",
            "video": {"storage_key": f"missions/{demo_id}/original/v.mp4", "size_bytes": 100},
        })
        s3_store[f"missions/{demo_id}/original/v.mp4"] = b"abc"

        # 2. Mission without video in storage -> never claimed
        no_vid_id = client.post("/api/v1/missions?name=Missing+Vid", headers=ghdr).json()["mission"]["id"]
        main_mod.MissionData(no_vid_id).update({
            "status": "video_uploaded",
            "video": {"storage_key": f"missions/{no_vid_id}/original/missing.mp4", "size_bytes": 100},
        })

        res = client.get("/api/v1/worker/jobs/next?worker_id=w-guard", headers={"X-Worker-Token": wtok}).json()
        assert res["job"] is None
    if db_mod._cached_engine:
        db_mod._cached_engine.dispose()


def test_demo_reseed_clears_failure_and_strips_local_paths(tmp_path, monkeypatch):
    import backend.demo_seed_loader as seed_mod
    from datetime import datetime, timezone, timedelta
    from backend.models import WorkerLease

    main_mod, db_mod, _ = _setup_light_app(tmp_path, monkeypatch)
    fake_seed = tmp_path / "demo_seed"
    demo_id = "72452997-c43e-40ca-8fa0-bace0476e4ee"
    (fake_seed / demo_id).mkdir(parents=True)
    (fake_seed / demo_id / "mission.json").write_text(
        json.dumps({
            "id": demo_id,
            "name": "mission 02",
            "status": "video_uploaded",
            "video_path": r"C:\Users\kc889\OneDrive\Desktop\Sih\data\missions\demo\video.mp4",
            "video": {"url": f"/api/v1/missions/{demo_id}/video", "size_bytes": 1234},
            "reconstruction": {"registered_cameras": 10, "mesh_faces": 100},
        }),
        encoding="utf-8",
    )
    monkeypatch.setattr(seed_mod, "DEMO_SEED_DIR", fake_seed)

    with TestClient(main_mod.app) as client:
        admin_hdr = {"X-Worker-Admin-Token": "admin-boot-secret"}
        # Seed and then corrupt the demo mission as if a worker failed it with a lease
        seed_mod.restore_demo_missions(main_mod.MISSIONS_DIR)
        main_mod.MissionData(demo_id).update({
            "status": "failed",
            "failed_stage": "pipeline",
            "error": "404 Not Found",
            "error_summary": "404 Not Found",
            "worker": {"worker_id": "w1", "lease_token": "tok"},
            "pipeline": {"state": "FAILED", "failed_stage": "pipeline", "error_summary": "404 Not Found"},
        })
        eng = db_mod.get_configured_engine()
        with db_mod.session_scope(eng) as sess:
            now = datetime.now(timezone.utc)
            sess.add(WorkerLease(
                mission_id=demo_id,
                worker_id="w1",
                lease_token="tok",
                leased_at=now,
                lease_expires_at=now + timedelta(minutes=5),
                last_heartbeat_at=now,
            ))

        res = client.post("/api/v1/admin/demo-reseed", headers=admin_hdr)
        assert res.status_code == 200
        assert demo_id in res.json()["restored"]

        with db_mod.session_scope(eng) as sess:
            assert sess.get(WorkerLease, demo_id) is None

        m = client.get(f"/api/v1/missions/{demo_id}").json()["mission"]
        assert m["status"] == "COMPLETE"
        assert m["pipeline"]["state"] == "COMPLETED"
        assert m["pipeline"]["failed_stage"] is None
        assert m["pipeline"]["error_summary"] is None
        assert m["failed_stage"] is None
        assert m.get("worker") is None
        assert "video_path" not in m
        assert r"C:\Users\kc889" not in json.dumps(m)

    if db_mod._cached_engine:
        db_mod._cached_engine.dispose()


def test_upload_confirm_claim_abort_and_admin_diagnose(tmp_path, monkeypatch):
    main_mod, db_mod, _ = _setup_light_app(tmp_path, monkeypatch)
    s3_store = {}

    class FakeS3Storage:
        def presign_put_url(self, key, content_type="video/mp4", expires_in=3600):
            return f"https://fake-s3.local/put/{key}"

        def presign_get_url(self, key, expires_in=900):
            return f"https://fake-s3.local/get/{key}"

        def signed_url(self, key, expires_in=3600):
            return f"https://fake-s3.local/get/{key}"

        def head_object(self, key):
            if key not in s3_store:
                raise KeyError("404")
            return {"size_bytes": len(s3_store[key]), "content_type": "video/mp4", "etag": "abc123"}

        def exists(self, key):
            return key in s3_store

        def delete(self, key):
            s3_store.pop(key, None)

        def list_multipart_uploads(self, prefix=""):
            return [{"key": f"{prefix}part.mp4", "upload_id": "upl-1", "initiated": "2026-12-03T00:00:00"}]

        def abort_multipart_upload(self, key, upload_id):
            return None

    monkeypatch.setattr(main_mod, "get_storage", lambda *_a, **_kw: FakeS3Storage())

    with TestClient(main_mod.app) as client:
        admin_hdr = {"X-Worker-Admin-Token": "admin-boot-secret"}
        wtok = client.post("/api/v1/admin/worker-tokens", json={"name": "w-flow"}, headers=admin_hdr).json()["token"]
        guest = client.post("/api/v1/auth/guest").json()
        ghdr = {"Authorization": f"Bearer {guest['access_token']}"}

        # 1. Create mission -> before upload/complete, never claimed
        mid = client.post("/api/v1/missions?name=Upload+Flow", headers=ghdr).json()["mission"]["id"]
        assert client.get("/api/v1/worker/jobs/next?worker_id=w-flow", headers={"X-Worker-Token": wtok}).json()["job"] is None

        # 2. Abort/fail upload -> marks upload_failed, never claimed
        abort_res = client.post(
            f"/api/v1/missions/{mid}/upload/abort",
            json={"storage_key": f"missions/{mid}/original/clip.mp4", "upload_id": "upl-1", "reason": "CORS blocked"},
            headers=ghdr,
        )
        assert abort_res.status_code == 200
        assert abort_res.json()["status"] == "upload_failed"
        assert client.get("/api/v1/worker/jobs/next?worker_id=w-flow", headers={"X-Worker-Token": wtok}).json()["job"] is None

        # 3. Upload complete when object missing in B2 -> 400 + upload_failed, never claimed
        bad_comp = client.post(
            f"/api/v1/missions/{mid}/upload/complete",
            json={"storage_key": f"missions/{mid}/original/clip.mp4", "filename": "clip.mp4"},
            headers=ghdr,
        )
        assert bad_comp.status_code == 400
        assert client.get("/api/v1/worker/jobs/next?worker_id=w-flow", headers={"X-Worker-Token": wtok}).json()["job"] is None

        # 4. Upload object exists in B2 -> upload/complete succeeds -> claimed in 1 poll
        s3_store[f"missions/{mid}/original/clip.mp4"] = b"0" * 2048
        good_comp = client.post(
            f"/api/v1/missions/{mid}/upload/complete",
            json={"storage_key": f"missions/{mid}/original/clip.mp4", "filename": "clip.mp4"},
            headers=ghdr,
        )
        assert good_comp.status_code == 200

        # Admin diagnose rejects guest and succeeds for WORKER_ADMIN_TOKEN without leaking secrets
        assert client.get(f"/api/v1/admin/missions/{mid}/diagnose", headers=ghdr).status_code == 403
        diag = client.get(f"/api/v1/admin/missions/{mid}/diagnose", headers=admin_hdr)
        assert diag.status_code == 200
        djson = diag.json()
        assert djson["db_status"] == "video_uploaded"
        assert djson["pipeline_state"] == "UPLOADED_AWAITING_COMPUTE"
        assert djson["head_object"]["exists"] is True
        assert djson["head_object"]["size_bytes"] == 2048
        assert "admin-boot-secret" not in json.dumps(djson)

        claimed = client.get("/api/v1/worker/jobs/next?worker_id=w-flow", headers={"X-Worker-Token": wtok}).json()["job"]
        assert claimed is not None
        assert claimed["mission_id"] == mid

    if db_mod._cached_engine:
        db_mod._cached_engine.dispose()


def test_worker_adaptive_settings_and_corrupt_rejection(tmp_path, monkeypatch):
    import scripts.local_worker as lw

    s_cpu = lw.compute_adaptive_worker_settings({"duration": 180.0}, {"cpu_cores": 4, "ram_gb": 8.0, "has_gpu": False})
    assert 40 <= s_cpu["max_frames"] <= 60
    assert s_cpu["sample_fps"] <= 1.0
    assert s_cpu["threads"] == 4

    s_gpu = lw.compute_adaptive_worker_settings({"duration": 15.0}, {"cpu_cores": 8, "ram_gb": 16.0, "has_gpu": True})
    assert s_gpu["max_frames"] == 60

    bad_file = tmp_path / "corrupt.mp4"
    bad_file.write_bytes(b"not a real video")
    import backend.video_ingest as vi
    monkeypatch.setattr(vi, "probe_video", lambda _p: {"is_corrupt": True, "corrupt_reason": "No video stream found"})
    try:
        lw._prepare_worker_video(bad_file, tmp_path, {"cpu_cores": 4, "ram_gb": 8.0, "has_gpu": False})
        assert False, "Expected RuntimeError for corrupt video"
    except RuntimeError as exc:
        assert "[video]" in str(exc)


def test_presigned_upload_claim_and_worker_video_stream(tmp_path, monkeypatch):
    main_mod, db_mod, _ = _setup_light_app(tmp_path, monkeypatch)
    raw_bytes = b"\x00\x00\x00\x18ftypmp42" + (b"aeromesh-video-bytes-" * 200)
    s3_store = {}

    class RemoteS3NoLocalPath:
        def create_multipart_upload(self, key, content_type="video/mp4"):
            return "upl-1"

        def presign_put_url(self, key, content_type="video/mp4", expires_in=3600):
            return f"https://fake-b2.local/put/{key}"

        def presign_get_url(self, key, expires_in=900):
            return f"https://fake-b2.local/get/{key}"

        def signed_url(self, key, expires_in=3600):
            return f"https://fake-b2.local/get/{key}"

        def head_object(self, key):
            if key not in s3_store:
                raise KeyError("404")
            return {"size_bytes": len(s3_store[key]), "content_type": "video/mp4", "etag": "etag123"}

        def exists(self, key):
            return key in s3_store

        def get_size(self, key):
            return len(s3_store[key])

        def get_stream(self, key, start=0, length=None, chunk_size=65536):
            data = s3_store[key]
            for i in range(0, len(data), chunk_size):
                yield data[i:i + chunk_size]

    monkeypatch.setattr(main_mod, "get_storage", lambda *_a, **_kw: RemoteS3NoLocalPath())

    with TestClient(main_mod.app) as client:
        admin_hdr = {"X-Worker-Admin-Token": "admin-boot-secret"}
        wtok = client.post("/api/v1/admin/worker-tokens", json={"name": "w-stream"}, headers=admin_hdr).json()["token"]
        guest = client.post("/api/v1/auth/guest").json()
        ghdr = {"Authorization": f"Bearer {guest['access_token']}"}

        mid = client.post("/api/v1/missions?name=Stream+Check", headers=ghdr).json()["mission"]["id"]
        presign = client.post(
            f"/api/v1/missions/{mid}/upload/presign",
            json={"filename": "clip.mp4", "size_bytes": len(raw_bytes), "content_type": "video/mp4"},
            headers=ghdr,
        )
        assert presign.status_code == 200
        storage_key = presign.json()["storage_key"]
        s3_store[storage_key] = raw_bytes

        comp = client.post(
            f"/api/v1/missions/{mid}/upload/complete",
            json={"storage_key": storage_key, "filename": "clip.mp4", "content_type": "video/mp4"},
            headers=ghdr,
        )
        assert comp.status_code == 200

        claimed = client.get("/api/v1/worker/jobs/next?worker_id=w-stream", headers={"X-Worker-Token": wtok}).json()["job"]
        assert claimed is not None
        assert claimed["mission_id"] == mid
        assert claimed["video_url"].startswith("https://fake-b2.local/get/")

        dl = client.get(f"/api/v1/worker/jobs/{mid}/video", headers={"X-Worker-Token": wtok})
        assert dl.status_code == 200
        assert dl.content == raw_bytes

    if db_mod._cached_engine:
        db_mod._cached_engine.dispose()


def test_embedded_worker_runner_accepts_video_over_5mb(tmp_path, monkeypatch):
    from pathlib import Path
    import backend.main as main_mod
    import backend.video_ingest as vi
    import scripts.local_worker as lw

    big_video = tmp_path / "large_clip.mp4"
    big_video.write_bytes(b"\x00\x00\x00\x18ftypmp42" + (b"x" * (5 * 1024 * 1024 + 1024)))

    monkeypatch.setattr(vi, "probe_video", lambda _p: {
        "is_corrupt": False,
        "codec": "h264",
        "pix_fmt": "yuv420p",
        "is_hevc": False,
        "is_vfr": False,
        "rotation": 0,
        "width": 1280,
        "height": 720,
        "fps": 30.0,
        "duration": 5.0,
    })
    monkeypatch.setattr(vi, "check_cv2_decodable", lambda _p: (True, ""))
    monkeypatch.setenv("SECRET_KEY", "ci-secret-key-testing-environment-purposes-only-32bytes")
    monkeypatch.setenv("RECON_MAX_FRAMES", "")
    monkeypatch.setenv("SFM_MAX_FRAMES", "")

    def fake_run_full_pipeline_task(*, job_id, mission_id, video_path, video_info, **_kwargs):
        assert video_path.stat().st_size > 5 * 1024 * 1024
        proxy_dir = main_mod.MISSIONS_DIR / mission_id / "proxy"
        proxy_dir.mkdir(parents=True, exist_ok=True)
        (proxy_dir / "video_proxy.mp4").write_bytes(b"proxy-ok")
        m = main_mod.MissionData(mission_id)
        m.update({
            "status": "complete",
            "detection": {"total_detections": 2},
            "reconstruction": {"registered_cameras": 5, "sparse_point_count": 100},
            "processing": {"stage_timings": {"stage_1_video_validation": 0.1}},
        })
        main_mod.update_job(job_id, status="COMPLETED", stage="COMPLETED", progress_percent=100)
        return {"success": True}

    import importlib
    real_reload = importlib.reload

    def fake_reload(mod):
        reloaded = real_reload(mod)
        if mod is main_mod:
            reloaded.run_full_pipeline_task = fake_run_full_pipeline_task
        return reloaded

    monkeypatch.setattr(importlib, "reload", fake_reload)

    work_dir = tmp_path / "work"
    work_dir.mkdir()
    res = lw._default_pipeline_runner(
        mission_id="big-clip-mission",
        video_path=big_video,
        work_dir=work_dir,
        hw={"cpu_cores": 4, "ram_gb": 16.0, "has_gpu": False, "safe_threads": 3},
        progress_cb=lambda *_a: None,
    )
    assert res["local_mission"]["pipeline"]["state"] == "COMPLETED"
    assert Path(res["staged_dir"]).is_dir()


def test_slow_reconstruction_stage_completes_and_frames_dir_exists(tmp_path, monkeypatch):
    import importlib
    import time
    from pathlib import Path
    import backend.main as main_mod
    import backend.video_ingest as vi
    import scripts.local_worker as lw

    st, rt, tt = lw.compute_stage_timeouts({"max_frames": 20}, {"has_gpu": False})
    assert rt >= 2400.0
    assert tt >= rt + 1200.0

    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"0" * 4096)

    monkeypatch.setattr(vi, "probe_video", lambda _p: {
        "is_corrupt": False, "codec": "h264", "pix_fmt": "yuv420p",
        "is_hevc": False, "is_vfr": False, "rotation": 0,
        "width": 1280, "height": 720, "fps": 30.0, "duration": 10.0,
    })
    monkeypatch.setattr(vi, "check_cv2_decodable", lambda _p: (True, ""))
    monkeypatch.setenv("SECRET_KEY", "ci-secret-key-testing-environment-purposes-only-32bytes")
    monkeypatch.setenv("RECON_MAX_FRAMES", "")
    monkeypatch.setenv("SFM_MAX_FRAMES", "")
    monkeypatch.setenv("WORKER_STAGE_TIMEOUT_S", "0.5")
    monkeypatch.setenv("WORKER_RECON_TIMEOUT_S", "10")
    monkeypatch.setenv("WORKER_TOTAL_TIMEOUT_S", "30")

    def slow_recon_pipeline(*, job_id, mission_id, video_path, video_info, **_kwargs):
        frames_dir = main_mod.MISSIONS_DIR / mission_id / "reconstruction" / "frames"
        frames_dir.mkdir(parents=True, exist_ok=True)
        (frames_dir / "frame_00000.jpg").write_bytes(b"jpg")
        proxy_dir = main_mod.MISSIONS_DIR / mission_id / "proxy"
        proxy_dir.mkdir(parents=True, exist_ok=True)
        (proxy_dir / "video_proxy.mp4").write_bytes(b"proxy-ok")

        main_mod.update_job(job_id, status="PROCESSING", stage="RECONSTRUCTING", current_stage_id="reconstruction", progress_percent=68, message="SfM running")
        time.sleep(1.6)  # Exceeds 0.5s WORKER_STAGE_TIMEOUT_S, but well within WORKER_RECON_TIMEOUT_S
        m = main_mod.MissionData(mission_id)
        m.update({
            "status": "complete",
            "detection": {"total_detections": 1},
            "reconstruction": {"registered_cameras": 10, "sparse_point_count": 200},
            "processing": {"stage_timings": {"stage_5_pycolmap_sfm_mesh": 1.6}},
        })
        main_mod.update_job(job_id, status="COMPLETED", stage="COMPLETED", progress_percent=100)
        return {"success": True}

    real_reload = importlib.reload

    def fake_reload(mod):
        reloaded = real_reload(mod)
        if mod is main_mod:
            reloaded.run_full_pipeline_task = slow_recon_pipeline
        return reloaded

    monkeypatch.setattr(importlib, "reload", fake_reload)

    work_dir = tmp_path / "work"
    work_dir.mkdir()
    res = lw._default_pipeline_runner(
        mission_id="slow-recon-mission",
        video_path=clip,
        work_dir=work_dir,
        hw={"cpu_cores": 4, "ram_gb": 16.0, "has_gpu": False, "safe_threads": 3},
        progress_cb=lambda *_a: None,
    )
    assert res["local_mission"]["pipeline"]["state"] == "COMPLETED"
    assert res["frames_dir_exists"] is True
    assert res["stage_timings"].get("stage_5_pycolmap_sfm_mesh") == 1.6


def test_claim_presign_publish_jpg_and_retry_without_rerun(tmp_path, monkeypatch):
    import httpx
    import scripts.local_worker as lw

    main_mod, db_mod, _ = _setup_light_app(tmp_path, monkeypatch)
    s3_store = {}
    pending_root = tmp_path / "pending_publish"
    monkeypatch.setenv("WORKER_PENDING_DIR", str(pending_root))

    class FakeB2Storage:
        def presign_put_url(self, key, content_type="application/octet-stream", expires_in=3600):
            return f"https://fake-b2.local/put/{key}"

        def presign_get_url(self, key, expires_in=900):
            return f"https://fake-b2.local/get/{key}"

        def signed_url(self, key, expires_in=3600):
            return f"https://fake-b2.local/get/{key}"

        def head_object(self, key):
            if key not in s3_store:
                raise KeyError("404")
            return {"size_bytes": len(s3_store[key]), "content_type": "application/octet-stream", "etag": "e1"}

        def exists(self, key):
            return key in s3_store

        def get_size(self, key):
            return len(s3_store[key])

    monkeypatch.setattr(main_mod, "get_storage", lambda *_a, **_kw: FakeB2Storage())

    with TestClient(main_mod.app) as client:
        admin_hdr = {"X-Worker-Admin-Token": "admin-boot-secret"}
        wtok = client.post("/api/v1/admin/worker-tokens", json={"name": "w-pub"}, headers=admin_hdr).json()["token"]
        guest = client.post("/api/v1/auth/guest").json()
        ghdr = {"Authorization": f"Bearer {guest['access_token']}"}

        mid = client.post("/api/v1/missions?name=Publish+Bundle", headers=ghdr).json()["mission"]["id"]
        src_key = f"missions/{mid}/original/clip.mp4"
        s3_store[src_key] = b"0" * 1024
        comp_up = client.post(
            f"/api/v1/missions/{mid}/upload/complete",
            json={"storage_key": src_key, "filename": "clip.mp4"},
            headers=ghdr,
        )
        assert comp_up.status_code == 200

        run_count = {"n": 0}

        def fake_runner(*, mission_id, video_path, work_dir, hw, progress_cb):
            run_count["n"] += 1
            staged = work_dir / "staged"
            (staged / "proxy").mkdir(parents=True, exist_ok=True)
            (staged / "damage_frames").mkdir(parents=True, exist_ok=True)
            (staged / "reconstruction" / "model").mkdir(parents=True, exist_ok=True)
            (staged / "mission.json").write_text(json.dumps({"id": mission_id, "frames": 20, "duration": "00:10"}), encoding="utf-8")
            (staged / "detections.json").write_text(json.dumps({"total_detections": 3, "detections": [{"id": 1}, {"id": 2}, {"id": 3}], "tracks": []}), encoding="utf-8")
            (staged / "semantic_scene.json").write_text(json.dumps({"objects_3d": [{"id": "o1"}]}), encoding="utf-8")
            (staged / "reconstruction" / "reconstruction_metadata.json").write_text(json.dumps({"total_images": 10, "registered_cameras": 10, "sparse_point_count": 200, "mesh_faces": 100}), encoding="utf-8")
            (staged / "proxy" / "video_proxy.mp4").write_bytes(b"proxy-mp4")
            (staged / "damage_frames" / "damage_00000.jpg").write_bytes(b"jpg-bytes")
            (staged / "reconstruction" / "model" / "mesh.glb").write_bytes(b"glb-bytes")
            return {"staged_dir": staged, "stage_timings": {"stage_1_video_validation": 0.5}}

        # First attempt: fail B2 PUT once to verify bundle is preserved and retry skips pipeline
        fail_put = {"active": True}

        def fake_transport(request: httpx.Request) -> httpx.Response:
            u = str(request.url)
            if u.startswith("https://fake-b2.local/get/"):
                return httpx.Response(200, content=s3_store[src_key])
            if u.startswith("https://fake-b2.local/put/"):
                if fail_put["active"]:
                    return httpx.Response(503, text="simulated B2 outage")
                key = u.split("https://fake-b2.local/put/", 1)[1]
                s3_store[key] = request.content
                return httpx.Response(200, headers={"ETag": '"etag1"'})
            r = client.request(request.method, request.url.path + (f"?{request.url.query.decode()}" if request.url.query else ""), content=request.content, headers=dict(request.headers))
            return httpx.Response(r.status_code, content=r.content, headers=dict(r.headers))

        hw = {"summary": "CPU", "cpu_cores": 4, "ram_gb": 16.0, "has_gpu": False}
        with httpx.Client(transport=httpx.MockTransport(fake_transport)) as hc:
            ok1 = lw.process_one_job(hc, api_url="http://testserver/api/v1", worker_token=wtok, worker_id="w-pub", hostname="host", hw=hw, max_size_mb=500, pipeline_runner=fake_runner)
            assert ok1 is True
            assert (pending_root / mid / "staged" / "mission.json").is_file()
            assert run_count["n"] == 1
            assert client.get(f"/api/v1/missions/{mid}", headers=ghdr).json()["mission"]["status"] == "FAILED"

            # Retry mission -> worker publishes from preserved bundle without re-running pipeline
            retry_res = client.post(f"/api/v1/missions/{mid}/retry", headers=ghdr)
            assert retry_res.status_code == 200
            fail_put["active"] = False

            ok2 = lw.process_one_job(hc, api_url="http://testserver/api/v1", worker_token=wtok, worker_id="w-pub", hostname="host", hw=hw, max_size_mb=500, pipeline_runner=fake_runner)
            assert ok2 is True
            assert run_count["n"] == 1
            assert not (pending_root / mid).exists()

        final_m = client.get(f"/api/v1/missions/{mid}", headers=ghdr).json()["mission"]
        assert final_m["status"] == "COMPLETE"
        assert final_m["assets"]["video"]
        assert final_m["assets"]["mesh_key"].endswith("mesh.glb")
        assert final_m["detection"]["total_detections"] == 3

    if db_mod._cached_engine:
        db_mod._cached_engine.dispose()


def test_optional_artifact_skip_network_retry_and_proxy_completion(tmp_path, monkeypatch):
    import httpx
    import scripts.local_worker as lw

    main_mod, db_mod, _ = _setup_light_app(tmp_path, monkeypatch)
    monkeypatch.setattr(lw.time, "sleep", lambda *_a: None)
    pending_root = tmp_path / "pending_opt"
    monkeypatch.setenv("WORKER_PENDING_DIR", str(pending_root))
    s3_store = {}

    class FakeB2Storage:
        def presign_put_url(self, key, content_type="application/octet-stream", expires_in=3600):
            return f"https://fake-b2.local/put/{key}"

        def presign_get_url(self, key, expires_in=900):
            return f"https://fake-b2.local/get/{key}"

        def signed_url(self, key, expires_in=3600):
            return f"https://fake-b2.local/get/{key}"

        def head_object(self, key):
            if key not in s3_store:
                raise KeyError("404")
            return {"size_bytes": len(s3_store[key]), "content_type": "application/octet-stream", "etag": "e1"}

        def exists(self, key):
            return key in s3_store

        def get_size(self, key):
            return len(s3_store[key])

    monkeypatch.setattr(main_mod, "get_storage", lambda *_a, **_kw: FakeB2Storage())

    with TestClient(main_mod.app) as client:
        admin_hdr = {"X-Worker-Admin-Token": "admin-boot-secret"}
        wtok = client.post("/api/v1/admin/worker-tokens", json={"name": "w-opt"}, headers=admin_hdr).json()["token"]
        guest = client.post("/api/v1/auth/guest").json()
        ghdr = {"Authorization": f"Bearer {guest['access_token']}"}

        mid = client.post("/api/v1/missions?name=Optional+Skip+Proxy", headers=ghdr).json()["mission"]["id"]
        src_key = f"missions/{mid}/original/clip.mp4"
        s3_store[src_key] = b"0" * 1024
        assert client.post(
            f"/api/v1/missions/{mid}/upload/complete",
            json={"storage_key": src_key, "filename": "clip.mp4"},
            headers=ghdr,
        ).status_code == 200

        def proxy_runner(*, mission_id, video_path, work_dir, hw, progress_cb):
            staged = work_dir / "staged"
            (staged / "proxy").mkdir(parents=True, exist_ok=True)
            (staged / "damage_frames").mkdir(parents=True, exist_ok=True)
            (staged / "reconstruction" / "model").mkdir(parents=True, exist_ok=True)
            (staged / "mission.json").write_text(json.dumps({"id": mission_id, "frames": 10, "duration": "00:05"}), encoding="utf-8")
            (staged / "detections.json").write_text(json.dumps({"total_detections": 1, "detections": [{"id": 1}], "tracks": []}), encoding="utf-8")
            (staged / "semantic_scene.json").write_text(json.dumps({"objects_3d": []}), encoding="utf-8")
            (staged / "reconstruction" / "reconstruction_metadata.json").write_text(
                json.dumps({"total_images": 10, "registered_cameras": 1, "tier_used": 4, "is_approximate": True}),
                encoding="utf-8",
            )
            (staged / "proxy" / "video_proxy.mp4").write_bytes(b"proxy-mp4")
            (staged / "damage_frames" / "damage_00000.jpg").write_bytes(b"jpg-bytes")
            (staged / "reconstruction" / "model" / "mesh.glb").write_bytes(b"glb-bytes")
            return {"staged_dir": staged, "stage_timings": {"stage_1_video_validation": 0.2}}

        req_attempts = {"mesh": 0}

        def transport(request: httpx.Request) -> httpx.Response:
            u = str(request.url)
            if u.startswith("https://fake-b2.local/get/"):
                return httpx.Response(200, content=s3_store[src_key])
            if u.startswith("https://fake-b2.local/put/"):
                key = u.split("https://fake-b2.local/put/", 1)[1]
                # Optional .jpg always fails -> should be skipped with warning
                if key.endswith(".jpg"):
                    return httpx.Response(503, text="optional jpg failed")
                # Required mesh.glb fails once with network error (getaddrinfo failed), then succeeds on retry
                if key.endswith("mesh.glb"):
                    req_attempts["mesh"] += 1
                    if req_attempts["mesh"] == 1:
                        raise httpx.ConnectError("getaddrinfo failed")
                s3_store[key] = request.content
                return httpx.Response(200, headers={"ETag": '"e1"'})
            r = client.request(request.method, request.url.path + (f"?{request.url.query.decode()}" if request.url.query else ""), content=request.content, headers=dict(request.headers))
            return httpx.Response(r.status_code, content=r.content, headers=dict(r.headers))

        hw = {"summary": "CPU", "cpu_cores": 4, "ram_gb": 16.0, "has_gpu": False}
        with httpx.Client(transport=httpx.MockTransport(transport)) as hc:
            ok = lw.process_one_job(hc, api_url="http://testserver/api/v1", worker_token=wtok, worker_id="w-opt", hostname="host", hw=hw, max_size_mb=500, pipeline_runner=proxy_runner)
            assert ok is True
        assert req_attempts["mesh"] == 2
        assert not (pending_root / mid).exists()

        final_m = client.get(f"/api/v1/missions/{mid}", headers=ghdr).json()["mission"]
        assert final_m["pipeline"]["state"] == "COMPLETED"
        assert final_m["reconstruction"]["quality_label"] == "Approximate / Proxy Geometry"
        assert final_m["assets"]["mesh_key"].endswith("mesh.glb")

    if db_mod._cached_engine:
        db_mod._cached_engine.dispose()
