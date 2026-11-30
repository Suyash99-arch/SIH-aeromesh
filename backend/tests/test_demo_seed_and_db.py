from pathlib import Path
from fastapi.testclient import TestClient

from backend.database import _postgres_connect_args, normalize_database_url
from backend.demo_seed_loader import DEMO_SEED_DIR, seed_demo_missions_if_enabled


def _discovered_seed_ids() -> list[str]:
    if not DEMO_SEED_DIR.is_dir():
        return []
    return sorted(p.name for p in DEMO_SEED_DIR.iterdir() if p.is_dir() and (p / "mission.json").is_file())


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

    expected_ids = _discovered_seed_ids()
    assert len(expected_ids) >= 1

    missions_dir = tmp_path / "missions"
    missions_dir.mkdir(parents=True, exist_ok=True)
    seeded = seed_demo_missions_if_enabled(missions_dir)
    assert set(seeded) == set(expected_ids)
    for mid in seeded:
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

    expected_ids = _discovered_seed_ids()
    client = TestClient(main.app)
    health_resp = client.get("/api/v1/health")
    assert health_resp.status_code == 200
    h = health_resp.json()
    assert h["db"] == "ok"
    assert h["db_dialect"] == "sqlite"
    assert h["pipeline_enabled"] is False
    assert h["demo_missions"] == len(expected_ids)

    list_resp = client.get("/api/v1/missions")
    assert list_resp.status_code == 200
    listed_ids = {m["id"] for m in list_resp.json()["missions"]}
    assert set(expected_ids).issubset(listed_ids)

    for mid in expected_ids:
        vid = client.get(f"/api/missions/{mid}/video/proxy", headers={"Range": "bytes=0-1023"})
        assert vid.status_code == 206, f"{mid} video/proxy returned {vid.status_code}"
        mesh = client.get(f"/api/v1/missions/{mid}/reconstruction/mesh")
        pc = client.get(f"/api/v1/missions/{mid}/reconstruction/pointcloud")
        assert mesh.status_code == 200 or pc.status_code == 200
        if mesh.status_code == 404:
            assert "reason" in mesh.json()
        ee = client.get(f"/api/v1/missions/{mid}/entry-exit")
        assert ee.status_code == 200, f"{mid} entry-exit returned {ee.status_code}"
