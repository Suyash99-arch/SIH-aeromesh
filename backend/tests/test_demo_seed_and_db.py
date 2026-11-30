import os
from pathlib import Path

from fastapi.testclient import TestClient

from backend.database import _postgres_connect_args, normalize_database_url
from backend.demo_seed_loader import seed_demo_missions_if_enabled


def test_normalize_database_url_adds_sslmode_for_hosted_postgres():
    hosted = normalize_database_url("postgres://u:p@ep-cool.us-east-2.aws.neon.tech/neondb")
    assert hosted == "postgresql+psycopg://u:p@ep-cool.us-east-2.aws.neon.tech/neondb"
    assert _postgres_connect_args(hosted) == {"sslmode": "require"}

    local = normalize_database_url("postgresql://u:p@localhost:5432/aeromesh")
    assert local == "postgresql+psycopg://u:p@localhost:5432/aeromesh"
    assert _postgres_connect_args(local) == {}

    explicit = normalize_database_url("postgresql://u:p@host/db?sslmode=verify-full")
    assert _postgres_connect_args(explicit) == {}


def test_demo_seed_and_light_mode_endpoints(tmp_path, monkeypatch):
    monkeypatch.setenv("DEMO_SEED", "true")
    monkeypatch.setenv("PIPELINE_ENABLED", "false")
    monkeypatch.setenv("PIPELINE_MODE", "light")
    monkeypatch.setenv("PROFILE", "api")

    missions_dir = tmp_path / "missions"
    missions_dir.mkdir(parents=True, exist_ok=True)
    seeded = seed_demo_missions_if_enabled(missions_dir)
    assert len(seeded) == 3
    for mid in [
        "aae53e06-76a2-4b8f-aded-f5ad48ac763a",
        "5b42657c-2f5f-4b41-826b-0f7664e51954",
        "72452997-c43e-40ca-8fa0-bace0476e4ee",
    ]:
        assert mid in seeded
        assert (missions_dir / mid / "proxy" / "video_proxy.mp4").is_file()

    # Running a second time is idempotent
    seeded_again = seed_demo_missions_if_enabled(missions_dir)
    assert seeded_again == seeded


def test_cold_start_production_sqlite_demo_seed(tmp_path, monkeypatch):
    """Simulate a Render cold start: empty temp dir, DATABASE_URL unset, ENVIRONMENT=production, DEMO_SEED=true."""
    import asyncio
    from backend import database, main, reconstruction
    from backend.database import run_database_migrations

    monkeypatch.setattr(database, "_cached_engine", None)
    monkeypatch.setattr(database, "_cached_db_url", None)
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("DEMO_SEED", "true")
    monkeypatch.setenv("PIPELINE_ENABLED", "false")
    monkeypatch.setenv("PIPELINE_MODE", "light")
    monkeypatch.setenv("PROFILE", "api")
    monkeypatch.setenv("AEROMESH_DATA_DIR", str(tmp_path))

    missions_dir = tmp_path / "missions"
    missions_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(main, "DATA_DIR", tmp_path)
    monkeypatch.setattr(main, "MISSIONS_DIR", missions_dir)
    monkeypatch.setattr(reconstruction, "DATA_DIR", tmp_path)
    monkeypatch.setattr(reconstruction, "MISSIONS_DIR", missions_dir)

    run_database_migrations()
    main._configure_app_logging()
    asyncio.run(main.startup_hardware_detection())

    client = TestClient(main.app)
    health_resp = client.get("/api/v1/health")
    assert health_resp.status_code == 200
    h = health_resp.json()
    assert h["db"] == "ok"
    assert h["db_dialect"] == "sqlite"
    assert h["pipeline_enabled"] is False
    assert h["demo_missions"] == 3

    list_resp = client.get("/api/v1/missions")
    assert list_resp.status_code == 200
    listed_ids = {m["id"] for m in list_resp.json()["missions"]}
    demo_ids = [
        "aae53e06-76a2-4b8f-aded-f5ad48ac763a",
        "5b42657c-2f5f-4b41-826b-0f7664e51954",
        "72452997-c43e-40ca-8fa0-bace0476e4ee",
    ]
    assert set(demo_ids).issubset(listed_ids)

    for mid in demo_ids:
        vid = client.get(f"/api/missions/{mid}/video/proxy", headers={"Range": "bytes=0-1023"})
        assert vid.status_code == 206, f"{mid} video/proxy returned {vid.status_code}"
        mesh = client.get(f"/api/v1/missions/{mid}/reconstruction/mesh")
        assert mesh.status_code == 200, f"{mid} mesh returned {mesh.status_code}"
        pc = client.get(f"/api/v1/missions/{mid}/reconstruction/pointcloud")
        assert pc.status_code == 200, f"{mid} pointcloud returned {pc.status_code}"
        ee = client.get(f"/api/v1/missions/{mid}/entry-exit")
        assert ee.status_code == 200, f"{mid} entry-exit returned {ee.status_code}"
