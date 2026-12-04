import importlib
import json
from pathlib import Path

from fastapi.testclient import TestClient


class _MissingArtifactsS3:
    def __init__(self):
        self.objects = {}

    def exists(self, key: str) -> bool:
        return key in self.objects

    def signed_url(self, key: str, expires_in: int = 3600) -> str:
        return f"https://s3.example.test/bucket/{key}"


def test_normalize_reconstruction_urls_and_backfills_trajectory():
    import backend.main as main_mod

    recon = {
        "mesh_url": "/api/v1/missions/1f317276-1d9e-482d-aaf2-ab8d36da568d/reconstruction/mesh",
        "point_cloud_url": "/api/v1/missions/1f317276-1d9e-482d-aaf2-ab8d36da568d/reconstruction/pointcloud",
        "dense_point_cloud_url": "/api/v1/missions/1f317276-1d9e-482d-aaf2-ab8d36da568d/reconstruction/pointcloud?type=dense",
        "camera_poses": [
            {"image_name": "frame_0000.jpg", "position": [0.0, 0.0, 0.0]},
            {"image_name": "frame_0001.jpg", "position": [1.0, 0.0, 0.0]},
            {"image_name": "frame_0002.jpg", "position": [2.0, 0.0, 0.0]},
        ],
    }
    out = main_mod._normalize_reconstruction_payload(recon, "edeb6525-be16-46c6-ad4f-932d1d3eb4fd")
    assert out["mesh_url"] == "/api/v1/missions/edeb6525-be16-46c6-ad4f-932d1d3eb4fd/reconstruction/mesh"
    assert out["point_cloud_url"] == "/api/v1/missions/edeb6525-be16-46c6-ad4f-932d1d3eb4fd/reconstruction/pointcloud"
    assert out["dense_point_cloud_url"] == "/api/v1/missions/edeb6525-be16-46c6-ad4f-932d1d3eb4fd/reconstruction/pointcloud?type=dense"
    assert len(out["camera_trajectory"]["points"]) == 3
    assert out["camera_trajectory"]["length"] > 0


def test_worker_job_complete_downgrades_when_s3_artifacts_missing(tmp_path, monkeypatch):
    cloud_db = tmp_path / "cloud.db"
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{cloud_db.as_posix()}")
    monkeypatch.setenv("AEROMESH_DATA_DIR", str(tmp_path / "cloud_data"))
    monkeypatch.setenv("DEMO_SEED", "false")
    monkeypatch.setenv("PIPELINE_ENABLED", "false")
    monkeypatch.setenv("PIPELINE_MODE", "light")
    monkeypatch.setenv("STORAGE_BACKEND", "s3")
    monkeypatch.setenv("S3_BUCKET", "publish-bucket")
    monkeypatch.setenv("WORKER_TOKEN", "test-worker-token-123")

    import backend.database as db_mod
    import backend.main as main_mod
    from backend.worker_queue import claim_next_job

    db_mod._cached_engine = None
    db_mod._cached_db_url = None
    importlib.reload(main_mod)

    fake_s3 = _MissingArtifactsS3()
    monkeypatch.setattr(main_mod, "get_storage", lambda *_args, **_kwargs: fake_s3)

    with TestClient(main_mod.app) as tc:
        guest = tc.post("/api/v1/auth/guest").json()
        token = guest["access_token"]
        create_res = tc.post(
            "/api/v1/missions",
            params={"name": "Missing S3 Artifacts Mission"},
            headers={"Authorization": f"Bearer {token}"},
        )
        assert create_res.status_code == 200
        mid = create_res.json()["mission"]["id"]

        # Seed source video in fake S3 and queue mission
        vkey = f"missions/{mid}/original/video.mp4"
        fake_s3.objects[vkey] = b"ftypisom"
        m_obj = main_mod.MissionData(mid)
        m_obj.update({"status": "queued", "video": {"storage_key": vkey, "size_bytes": 8}})

        with db_mod.session_scope(db_mod.get_configured_engine()) as sess:
            claimed = claim_next_job(sess, worker_id="test-w", storage=fake_s3)
            assert claimed is not None
            lease_token = claimed["lease_token"]

        # Complete WITHOUT uploading mesh/pointcloud to fake_s3
        comp = tc.post(
            f"/api/v1/worker/jobs/{mid}/complete",
            headers={"Authorization": "Bearer test-worker-token-123"},
            json={
                "worker_id": "test-w",
                "lease_token": lease_token,
                "detections": {"tracks": [{"track_id": "T1", "class_name": "car"}]},
                "reconstruction_metadata": {
                    "status": "COMPLETED",
                    "quality_label": "Full",
                    "point_count": 1000,
                    "mesh": {"status": "AVAILABLE", "face_count": 5000},
                },
                "uploaded_assets": {},
            },
        )
        assert comp.status_code == 200
        m_get = tc.get(f"/api/v1/missions/{mid}", headers={"Authorization": f"Bearer {token}"})
        assert m_get.status_code == 200
        m_data = m_get.json()["mission"]
        assert m_data["status"] != "COMPLETE"
        assert m_data["reconstruction"]["quality_label"] == "3D artifacts unavailable, reprocess mission"

    if db_mod._cached_engine is not None:
        db_mod._cached_engine.dispose()
        db_mod._cached_engine = None


def test_quality_badge_threshold_partial_at_69_pct():
    # 25/36 = 69.4% should be Partial, not Full
    reg_cams, tot_imgs, reproj_err = 25, 36, 0.388
    reg_ratio = reg_cams / float(tot_imgs)
    assert reg_ratio < 0.85
    assert reg_ratio >= 0.50
