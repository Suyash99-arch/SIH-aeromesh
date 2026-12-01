import importlib
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient


class _FakeS3Storage:
    """In-memory S3ObjectStorage test double for CI without cloud credentials."""

    def __init__(self, bucket: str = "test-bucket", public_base_url: str | None = None):
        self.bucket = bucket
        self.public_base_url = public_base_url
        self.objects: dict[str, dict] = {}
        self.multipart: dict[str, dict] = {}
        self.aborted: list[tuple[str, str]] = []
        self.deleted_prefixes: list[str] = []

    def exists(self, key: str) -> bool:
        return key in self.objects

    def signed_url(self, key: str, expires_in: int = 3600) -> str:
        if self.public_base_url:
            return f"{self.public_base_url.rstrip('/')}/{key.lstrip('/')}"
        return f"https://s3.example.test/{self.bucket}/{key}?X-Amz-Expires={expires_in}"

    def presign_put_url(self, key: str, content_type: str = "video/mp4", expires_in: int = 3600) -> str:
        return f"https://s3.example.test/{self.bucket}/{key}?put=1&ct={content_type}"

    def create_multipart_upload(self, key: str, content_type: str = "video/mp4") -> str:
        upload_id = f"mpu_{len(self.multipart) + 1}"
        self.multipart[upload_id] = {"key": key, "content_type": content_type, "parts": []}
        return upload_id

    def presign_part_url(self, key: str, upload_id: str, part_number: int, expires_in: int = 3600) -> str:
        return f"https://s3.example.test/{self.bucket}/{key}?uploadId={upload_id}&partNumber={part_number}"

    def complete_multipart_upload(self, key: str, upload_id: str, parts: list[dict]) -> dict:
        self.multipart.pop(upload_id, None)
        return {"etag": "etag-multipart"}

    def abort_multipart_upload(self, key: str, upload_id: str) -> None:
        self.multipart.pop(upload_id, None)
        self.aborted.append((key, upload_id))

    def head_object(self, key: str) -> dict:
        if key not in self.objects:
            raise FileNotFoundError(key)
        return self.objects[key]

    def delete(self, key: str) -> None:
        self.objects.pop(key, None)

    def delete_prefix(self, prefix: str) -> int:
        self.deleted_prefixes.append(prefix)
        keys = [k for k in self.objects if k.startswith(prefix)]
        for k in keys:
            self.objects.pop(k, None)
        return len(keys)

    def total_usage_bytes(self, prefix: str = "") -> int:
        return sum(v["size_bytes"] for k, v in self.objects.items() if k.startswith(prefix))


def test_auth_persists_across_fresh_data_dir(tmp_path, monkeypatch):
    shared_db = tmp_path / "shared_auth.db"
    db_url = f"sqlite:///{shared_db.as_posix()}"
    data_dir_1 = tmp_path / "data_run_1"
    data_dir_2 = tmp_path / "data_run_2"
    data_dir_1.mkdir()
    data_dir_2.mkdir()

    monkeypatch.setenv("DATABASE_URL", db_url)
    monkeypatch.setenv("AEROMESH_DATA_DIR", str(data_dir_1))
    monkeypatch.setenv("DEMO_SEED", "false")
    monkeypatch.setenv("PIPELINE_ENABLED", "false")
    monkeypatch.setenv("PIPELINE_MODE", "light")

    import backend.database as db_mod
    import backend.main as main_mod
    db_mod._cached_engine = None
    db_mod._cached_db_url = None
    importlib.reload(main_mod)

    import uuid
    email = f"persist_{uuid.uuid4().hex[:8]}@example.com"
    password = "StrongPassword123!"
    with TestClient(main_mod.app) as client:
        reg = client.post(
            "/api/v1/auth/register",
            json={"email": email, "password": password, "full_name": "Persist User"},
        )
        assert reg.status_code == 200, reg.text
    if db_mod._cached_engine is not None:
        db_mod._cached_engine.dispose()
        db_mod._cached_engine = None

    # Simulate container restart with brand new empty local disk against same DB
    monkeypatch.setenv("AEROMESH_DATA_DIR", str(data_dir_2))
    importlib.reload(main_mod)
    with TestClient(main_mod.app) as client2:
        login = client2.post("/api/v1/auth/login", json={"email": email, "password": password})
        assert login.status_code == 200, login.text
        assert login.json().get("access_token")
    if db_mod._cached_engine is not None:
        db_mod._cached_engine.dispose()
        db_mod._cached_engine = None


def test_unreachable_database_reports_unreachable_and_rejects_writes(tmp_path, monkeypatch):
    monkeypatch.setenv("AEROMESH_DATA_DIR", str(tmp_path / "unreachable_data"))
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{(tmp_path / 'unreachable.db').as_posix()}")
    monkeypatch.setenv("DEMO_SEED", "false")
    monkeypatch.setenv("PIPELINE_ENABLED", "false")

    import backend.database as db_mod
    import backend.main as main_mod
    db_mod._cached_engine = None
    db_mod._cached_db_url = None
    importlib.reload(main_mod)
    monkeypatch.setattr(main_mod, "check_database", lambda *_args, **_kwargs: False)

    with TestClient(main_mod.app) as client:
        h = client.get("/api/v1/health")
        assert h.status_code == 200
        body = h.json()
        assert body["db"] == "unreachable"
        assert body["ok"] is False

        reg = client.post(
            "/api/v1/auth/register",
            json={"email": "u@example.com", "password": "Password123!"},
        )
        assert reg.status_code == 503
    if db_mod._cached_engine is not None:
        db_mod._cached_engine.dispose()
        db_mod._cached_engine = None


def test_s3_presign_complete_abort_quota_and_delete_prefix(tmp_path, monkeypatch):
    db_file = tmp_path / "s3_test.db"
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{db_file.as_posix()}")
    monkeypatch.setenv("AEROMESH_DATA_DIR", str(tmp_path / "s3_data"))
    monkeypatch.setenv("DEMO_SEED", "false")
    monkeypatch.setenv("PIPELINE_ENABLED", "false")
    monkeypatch.setenv("PIPELINE_MODE", "light")
    monkeypatch.setenv("STORAGE_BACKEND", "s3")
    monkeypatch.setenv("S3_BUCKET", "test-bucket")
    monkeypatch.setenv("MAX_UPLOAD_MB", "25")
    monkeypatch.setenv("MAX_UPLOAD_SIZE_BYTES", str(25 * 1024 * 1024))
    monkeypatch.setenv("STORAGE_QUOTA_PER_USER_MB", "30")

    import backend.database as db_mod
    import backend.main as main_mod
    db_mod._cached_engine = None
    db_mod._cached_db_url = None
    importlib.reload(main_mod)

    fake_s3 = _FakeS3Storage(bucket="test-bucket")
    monkeypatch.setattr(main_mod, "get_storage", lambda *_args, **_kwargs: fake_s3)

    with TestClient(main_mod.app) as client:
        guest = client.post("/api/v1/auth/guest").json()
        hdr = {"Authorization": f"Bearer {guest['access_token']}"}
        m_resp = client.post("/api/v1/missions?name=s3_mission", headers=hdr).json()
        mid = (m_resp.get("mission") or m_resp)["id"]

        # 1. Over MAX_UPLOAD_MB -> 413
        over_limit = client.post(
            f"/api/v1/missions/{mid}/upload/presign",
            json={"filename": "huge.mp4", "size_bytes": 26 * 1024 * 1024},
            headers=hdr,
        )
        assert over_limit.status_code == 413

        # 2. Multipart presign + abort
        mpu = client.post(
            f"/api/v1/missions/{mid}/upload/presign",
            json={"filename": "clip20.mp4", "size_bytes": 20 * 1024 * 1024},
            headers=hdr,
        )
        assert mpu.status_code == 200, mpu.text
        mpu_data = mpu.json()
        assert mpu_data["mode"] == "multipart"
        assert len(mpu_data["parts"]) >= 2

        abort_resp = client.post(
            f"/api/v1/missions/{mid}/upload/abort",
            json={"storage_key": mpu_data["storage_key"], "upload_id": mpu_data["upload_id"]},
            headers=hdr,
        )
        assert abort_resp.status_code == 200
        assert (mpu_data["storage_key"], mpu_data["upload_id"]) in fake_s3.aborted

        # 3. Single PUT presign + complete
        presign = client.post(
            f"/api/v1/missions/{mid}/upload/presign",
            json={"filename": "small.mp4", "size_bytes": 5 * 1024 * 1024},
            headers=hdr,
        )
        assert presign.status_code == 200
        pdata = presign.json()
        assert pdata["mode"] == "single_put"
        fake_s3.objects[pdata["storage_key"]] = {
            "size_bytes": 5 * 1024 * 1024,
            "content_type": "video/mp4",
            "etag": "abc123",
        }

        comp = client.post(
            f"/api/v1/missions/{mid}/upload/complete",
            json={"storage_key": pdata["storage_key"], "filename": "small.mp4"},
            headers=hdr,
        )
        assert comp.status_code == 200, comp.text
        assert comp.json()["status"] == "upload_complete"

        # 4. Video proxy redirects (307) to S3 presigned URL instead of 404/local read
        vp = client.get(f"/api/v1/missions/{mid}/video/proxy", headers=hdr, follow_redirects=False)
        assert vp.status_code == 307
        assert "s3.example.test" in vp.headers["location"]

        # 5. Storage quota endpoint reflects real stored size
        st = client.get("/api/v1/storage", headers=hdr).json()
        assert st["budget_mb"] == 30
        assert st["used_mb"] >= 5.0

        # 6. Keep-alive /ping and ETag 304 + pagination on /missions
        ping_res = client.get("/api/v1/ping")
        assert ping_res.status_code == 200
        assert ping_res.json()["ok"] is True

        m_list = client.get("/api/v1/missions?limit=10&offset=0", headers=hdr)
        assert m_list.status_code == 200
        etag = m_list.headers.get("ETag")
        assert etag
        m_list_304 = client.get("/api/v1/missions?limit=10&offset=0", headers={**hdr, "If-None-Match": etag})
        assert m_list_304.status_code == 304

        m_detail = client.get(f"/api/v1/missions/{mid}", headers=hdr)
        assert m_detail.status_code == 200
        d_etag = m_detail.headers.get("ETag")
        assert d_etag
        assert client.get(f"/api/v1/missions/{mid}", headers={**hdr, "If-None-Match": d_etag}).status_code == 304

        # 7. Delete mission removes S3 prefix + DB rows
        d = client.delete(f"/api/v1/missions/{mid}", headers=hdr)
        assert d.status_code == 200, d.text
        assert f"missions/{mid}/" in fake_s3.deleted_prefixes
        assert not fake_s3.exists(pdata["storage_key"])

    if db_mod._cached_engine is not None:
        db_mod._cached_engine.dispose()
        db_mod._cached_engine = None
