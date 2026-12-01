import importlib

from fastapi.testclient import TestClient

from backend.status import build_mission_pipeline_state


def test_build_mission_pipeline_state_variants():
    # 1. Light mode uploaded -> UPLOADED_AWAITING_COMPUTE, stages 2-8 skipped_light_mode
    light = build_mission_pipeline_state(
        {"id": "m1", "status": "video_uploaded", "video": {"size_bytes": 1234}},
        lightweight_mode=True,
    )
    assert light["state"] == "UPLOADED_AWAITING_COMPUTE"
    assert light["percent"] == 0
    assert light["stages"][0]["status"] == "done"
    assert all(s["status"] == "skipped_light_mode" for s in light["stages"][1:])

    # 2. Running -> RUNNING with current_stage, percent, started_at
    running = build_mission_pipeline_state(
        {"id": "m2", "status": "processing"},
        job_data={
            "status": "PROCESSING",
            "stage": "detection",
            "progress": 37,
            "started_at": "2026-12-01T07:00:00Z",
        },
        lightweight_mode=False,
    )
    assert running["state"] == "RUNNING"
    assert running["current_stage"] == "detection"
    assert running["percent"] == 37
    assert running["started_at"] == "2026-12-01T07:00:00Z"
    assert any(s["status"] == "running" and s["id"] == "detection" for s in running["stages"])

    # 3. Failed -> FAILED with failed_stage, error_summary, request_id
    failed = build_mission_pipeline_state(
        {"id": "m3", "status": "failed"},
        job_data={
            "status": "FAILED",
            "failed_stage": "reconstruction",
            "error_message": "SfM failed: insufficient parallax",
        },
        request_id="req-999",
    )
    assert failed["state"] == "FAILED"
    assert failed["failed_stage"] == "reconstruction"
    assert "insufficient parallax" in failed["error_summary"]
    assert failed["request_id"] == "req-999"
    assert any(s["status"] == "failed" and s["id"] == "reconstruction" for s in failed["stages"])

    # 4. Cancelled -> CANCELLED
    cancelled = build_mission_pipeline_state({"id": "m4", "status": "cancelled"})
    assert cancelled["state"] == "CANCELLED"
    assert cancelled["percent"] == 0


def test_mission_api_exposes_pipeline_field_in_light_mode(tmp_path, monkeypatch):
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{(tmp_path / 'pipe.db').as_posix()}")
    monkeypatch.setenv("AEROMESH_DATA_DIR", str(tmp_path / "pipe_data"))
    monkeypatch.setenv("DEMO_SEED", "false")
    monkeypatch.setenv("PIPELINE_ENABLED", "false")
    monkeypatch.setenv("PIPELINE_MODE", "light")

    import backend.database as db_mod
    import backend.main as main_mod
    db_mod._cached_engine = None
    db_mod._cached_db_url = None
    importlib.reload(main_mod)

    with TestClient(main_mod.app) as client:
        guest = client.post("/api/v1/auth/guest").json()
        hdr = {"Authorization": f"Bearer {guest['access_token']}"}
        m_resp = client.post("/api/v1/missions?name=pipe_api_test", headers=hdr).json()
        mid = (m_resp.get("mission") or m_resp)["id"]

        detail = client.get(f"/api/v1/missions/{mid}", headers=hdr)
        assert detail.status_code == 200
        pipeline = detail.json()["mission"]["pipeline"]
        assert pipeline["state"] == "UPLOADED_AWAITING_COMPUTE"
        assert len(pipeline["stages"]) == 8
        assert all(s["status"] == "skipped_light_mode" for s in pipeline["stages"][1:])

        proc_status = client.get(f"/api/v1/missions/{mid}/processing-status", headers=hdr)
        assert proc_status.status_code == 200
        assert proc_status.json()["pipeline"]["state"] == "UPLOADED_AWAITING_COMPUTE"

    if db_mod._cached_engine is not None:
        db_mod._cached_engine.dispose()
        db_mod._cached_engine = None
