import importlib
import json
import shutil
import subprocess
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from scripts.publish_mission_to_cloud import publish_mission


class _FakePublishS3:
    def __init__(self, bucket: str = "publish-bucket"):
        self.bucket = bucket
        self.objects: dict[str, bytes] = {}

    def exists(self, key: str) -> bool:
        return key in self.objects

    def signed_url(self, key: str, expires_in: int = 3600) -> str:
        return f"https://s3.example.test/{self.bucket}/{key}"

    def presign_put_url(self, key: str, content_type: str = "application/octet-stream", expires_in: int = 3600) -> str:
        return f"https://s3.example.test/{self.bucket}/{key}"

    def total_usage_bytes(self, prefix: str = "") -> int:
        return sum(len(v) for k, v in self.objects.items() if k.startswith(prefix))

    def delete_prefix(self, prefix: str) -> int:
        keys = [k for k in self.objects if k.startswith(prefix)]
        for k in keys:
            del self.objects[k]
        return len(keys)

    def delete(self, key: str) -> None:
        self.objects.pop(key, None)


def test_publish_synthetic_mission_bundle(tmp_path, monkeypatch):
    if shutil.which("ffmpeg") is None:
        pytest.skip("ffmpeg not available")

    local_data = tmp_path / "local_data"
    mid = "synth-mission-001"
    m_dir = local_data / "missions" / mid
    (m_dir / "reconstruction" / "model").mkdir(parents=True)
    (m_dir / "damage_frames").mkdir(parents=True)

    # Create tiny valid synthetic video
    vid = m_dir / "video.mp4"
    subprocess.run(
        ["ffmpeg", "-y", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=10", "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(vid)],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    (m_dir / "reconstruction" / "model" / "dense_mesh.glb").write_bytes(b"glTF" + b"\x00" * 64)
    (m_dir / "reconstruction" / "model" / "point_cloud.ply").write_text("ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\nproperty float y\nproperty float z\nend_header\n0 0 0\n", encoding="utf-8")
    (m_dir / "reconstruction" / "reconstruction_metadata.json").write_text(json.dumps({"total_images": 10, "registered_cameras": 10, "sparse_point_count": 500, "point_count": 500, "status": "COMPLETE"}), encoding="utf-8")
    (m_dir / "detections.json").write_text(json.dumps({"detections": [{"class_name": "car", "confidence": 0.9, "frame_idx": 0}], "tracks": [{"track_id": "T1", "class_name": "car"}]}), encoding="utf-8")
    (m_dir / "entry_exit.json").write_text(json.dumps({"total_entries": 1}), encoding="utf-8")
    (m_dir / "semantic_scene.json").write_text(json.dumps({"objects_3d": [{"id": "OBJ_1", "class": "car", "center": [1.0, 0.0, 2.0]}]}), encoding="utf-8")
    (m_dir / "mission.json").write_text(json.dumps({"id": mid, "name": "Synthetic Local Mission", "status": "complete", "frames": 10, "duration": "00:01"}), encoding="utf-8")

    # Configure cloud API test app with fake S3
    cloud_db = tmp_path / "cloud.db"
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{cloud_db.as_posix()}")
    monkeypatch.setenv("AEROMESH_DATA_DIR", str(tmp_path / "cloud_data"))
    monkeypatch.setenv("DEMO_SEED", "false")
    monkeypatch.setenv("PIPELINE_ENABLED", "false")
    monkeypatch.setenv("PIPELINE_MODE", "light")
    monkeypatch.setenv("STORAGE_BACKEND", "s3")
    monkeypatch.setenv("S3_BUCKET", "publish-bucket")

    import backend.database as db_mod
    import backend.main as main_mod
    db_mod._cached_engine = None
    db_mod._cached_db_url = None
    importlib.reload(main_mod)

    fake_s3 = _FakePublishS3()
    monkeypatch.setattr(main_mod, "get_storage", lambda *_args, **_kwargs: fake_s3)

    with TestClient(main_mod.app) as tc:
        guest = tc.post("/api/v1/auth/guest").json()
        token = guest["access_token"]

        class _ClientBridge:
            def get(self, url, **kw):
                return tc.get(url.replace("http://cloud.test", ""), **kw)

            def post(self, url, **kw):
                return tc.post(url.replace("http://cloud.test", ""), **kw)

            def put(self, url, **kw):
                assert url.startswith("https://s3.example.test/publish-bucket/")
                key = url.split("/publish-bucket/", 1)[1]
                fake_s3.objects[key] = kw["content"]
                return type("Resp", (), {"status_code": 200, "raise_for_status": lambda self: None})()

        res = publish_mission(mid, "http://cloud.test/api/v1", token, data_dir=local_data, client=_ClientBridge())
        assert res["success"] is True
        assert res["status"] == "complete"
        published_id = res["mission_id"]

        # Verify mission detail + mesh redirect on cloud
        m_get = tc.get(f"/api/v1/missions/{published_id}", headers={"Authorization": f"Bearer {token}"})
        assert m_get.status_code == 200
        m_data = m_get.json()["mission"]
        assert m_data["status"] in ("COMPLETE", "PARTIAL", "complete")
        assert len(m_data["objects_3d"]) == 1

        mesh_res = tc.get(f"/api/v1/missions/{published_id}/reconstruction/mesh", follow_redirects=False)
        assert mesh_res.status_code == 307
        assert "s3.example.test" in mesh_res.headers["location"]

    if db_mod._cached_engine is not None:
        db_mod._cached_engine.dispose()
        db_mod._cached_engine = None
