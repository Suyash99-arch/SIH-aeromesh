import importlib

from fastapi.testclient import TestClient


class _RequeueFakeS3:
    def __init__(self):
        self.objects = {}

    def exists(self, key: str) -> bool:
        return key in self.objects

    def signed_url(self, key: str, expires_in: int = 3600) -> str:
        return f"https://s3.example.test/bucket/{key}"

    def presign_get_url(self, key: str, expires_in: int = 900) -> str:
        return self.signed_url(key, expires_in=expires_in)


def _setup_app(tmp_path, monkeypatch):
    cloud_db = tmp_path / "cloud.db"
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{cloud_db.as_posix()}")
    monkeypatch.setenv("AEROMESH_DATA_DIR", str(tmp_path / "cloud_data"))
    monkeypatch.setenv("DEMO_SEED", "false")
    monkeypatch.setenv("PIPELINE_ENABLED", "false")
    monkeypatch.setenv("PIPELINE_MODE", "light")
    monkeypatch.setenv("STORAGE_BACKEND", "s3")
    monkeypatch.setenv("S3_BUCKET", "publish-bucket")
    monkeypatch.setenv("WORKER_TOKEN", "worker-tok-123")
    monkeypatch.setenv("WORKER_ADMIN_TOKEN", "admin-tok-456")

    import backend.database as db_mod
    import backend.main as main_mod

    db_mod._cached_engine = None
    db_mod._cached_db_url = None
    importlib.reload(main_mod)

    fake_s3 = _RequeueFakeS3()
    monkeypatch.setattr(main_mod, "get_storage", lambda *_args, **_kwargs: fake_s3)
    return db_mod, main_mod, fake_s3


def test_admin_requeue_auth_demo_missing_video_and_claim(tmp_path, monkeypatch):
    db_mod, main_mod, fake_s3 = _setup_app(tmp_path, monkeypatch)

    with TestClient(main_mod.app) as tc:
        guest = tc.post("/api/v1/auth/guest").json()
        token = guest["access_token"]
        mid = tc.post(
            "/api/v1/missions",
            params={"name": "Requeue Target"},
            headers={"Authorization": f"Bearer {token}"},
        ).json()["mission"]["id"]

        # 1. Missing or wrong X-Worker-Admin-Token -> 403
        assert tc.post(f"/api/v1/admin/missions/{mid}/requeue").status_code == 403
        assert (
            tc.post(
                f"/api/v1/admin/missions/{mid}/requeue",
                headers={"X-Worker-Admin-Token": "wrong-token"},
            ).status_code
            == 403
        )

        # 2. Seeded demo mission IDs -> 409
        for demo_id in (
            "5b42657c-2f5f-4b41-826b-0f7664e51954",
            "72452997-c43e-40ca-8fa0-bace0476e4ee",
            "aae53e06-76a2-4b8f-aded-f5ad48ac763a",
        ):
            r_demo = tc.post(
                f"/api/v1/admin/missions/{demo_id}/requeue",
                headers={"X-Worker-Admin-Token": "admin-tok-456"},
            )
            assert r_demo.status_code == 409

        # 3. Missing source video -> 409
        r_novid = tc.post(
            f"/api/v1/admin/missions/{mid}/requeue",
            headers={"X-Worker-Admin-Token": "admin-tok-456"},
        )
        assert r_novid.status_code == 409

        # 4. Seed complete published_from_local mission with video in S3
        vkey = f"missions/{mid}/original/TAJ_MAHAL.mp4"
        fake_s3.objects[vkey] = b"ftypisom"
        m_obj = main_mod.MissionData(mid)
        m_obj.update(
            {
                "status": "complete",
                "published_from_local": True,
                "video": {"storage_key": vkey, "filename": "TAJ_MAHAL.mp4", "size_bytes": 8},
                "reconstruction": {"status": "COMPLETED", "quality_label": "Full"},
                "quality": {"score": 90},
                "assets": {"mesh": "/api/v1/missions/x/reconstruction/mesh", "mesh_key": "stale"},
                "worker": {"worker_id": "old-worker"},
            }
        )

        # Admin requeue succeeds, preserves S3 video, clears stale fields, and claim_next_job picks it up
        r_ok = tc.post(
            f"/api/v1/admin/missions/{mid}/requeue",
            headers={"X-Worker-Admin-Token": "admin-tok-456"},
        )
        assert r_ok.status_code == 200
        body = r_ok.json()
        assert body["status"] == "video_uploaded"
        assert fake_s3.exists(vkey)

        refreshed = main_mod.MissionData(mid).data
        assert refreshed.get("published_from_local") is False
        assert refreshed.get("reconstruction") is None
        assert refreshed.get("quality") is None
        assert "mesh_key" not in (refreshed.get("assets") or {})

        claim_res = tc.get(
            "/api/v1/worker/jobs/next",
            params={"worker_id": "test-worker-1"},
            headers={"Authorization": "Bearer worker-tok-123"},
        )
        assert claim_res.status_code == 200
        job = claim_res.json().get("job")
        assert job is not None
        assert job["mission_id"] == mid

    if db_mod._cached_engine is not None:
        db_mod._cached_engine.dispose()
        db_mod._cached_engine = None
