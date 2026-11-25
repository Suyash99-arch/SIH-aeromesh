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
