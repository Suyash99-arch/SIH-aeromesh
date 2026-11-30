import json
import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient

import backend.entry_exit as entry_exit
import backend.main as main
import backend.object_detail as object_detail

client = TestClient(main.app)
MISSION_ID = "ci-fixture-interactive"


@pytest.fixture(autouse=True)
def seeded_interactive_mission(tmp_path, monkeypatch):
    missions_dir = tmp_path / "missions"
    m_dir = missions_dir / MISSION_ID
    (m_dir / "frames").mkdir(parents=True, exist_ok=True)

    img = np.full((128, 128, 3), 120, dtype=np.uint8)
    cv2.imwrite(str(m_dir / "frames" / "frame_00000.jpg"), img)

    mission_payload = {
        "id": MISSION_ID,
        "name": "CI Interactive Fixture",
        "status": "completed",
        "video": {"duration": 10.0, "fps": 25.0, "width": 128, "height": 128},
        "detections": {
            "observations": [
                {
                    "trackId": "T0001",
                    "frame": 0,
                    "timestamp": 0.0,
                    "class": "car",
                    "confidence": 0.91,
                    "boundingBox": [16, 16, 80, 80],
                }
            ]
        },
        "objects_3d": [
            {
                "object_id": "T0001",
                "track_id": "T0001",
                "class": "car",
                "motion_state": "STATIC",
                "position_3d": [1.0, 0.0, 2.0],
            }
        ],
    }
    (missions_dir / f"{MISSION_ID}.json").write_text(json.dumps(mission_payload), encoding="utf-8")
    (m_dir / "mission.json").write_text(json.dumps(mission_payload), encoding="utf-8")

    monkeypatch.setattr(object_detail, "DATA_DIR", tmp_path)
    monkeypatch.setattr(object_detail, "MISSIONS_DIR", missions_dir)
    monkeypatch.setattr(entry_exit, "DATA_DIR", tmp_path)
    monkeypatch.setattr(entry_exit, "MISSIONS_DIR", missions_dir)
    monkeypatch.setattr(main, "DATA_DIR", tmp_path)
    monkeypatch.setattr(main, "MISSIONS_DIR", missions_dir)


def test_api_object_detail():
    resp = client.get(f"/api/v1/missions/{MISSION_ID}/objects/T0001")
    assert resp.status_code == 200
    data = resp.json()
    assert data["success"] is True
    assert data["track_id"] == "T0001"
    assert "class" in data
    assert "observations" in data
    assert len(data["observations"]) > 0


def test_api_object_detail_404():
    resp = client.get(f"/api/v1/missions/{MISSION_ID}/objects/UNKNOWN_99999")
    assert resp.status_code == 404
    data = resp.json()
    assert "not found" in data["detail"].lower()


def test_api_thumbnail():
    resp = client.get(f"/api/v1/missions/{MISSION_ID}/objects/T0001/thumbnails/thumb_T0001_f0.jpg")
    assert resp.status_code == 200
    assert resp.headers["content-type"] == "image/jpeg"
    assert len(resp.content) > 0


def test_api_entry_exit():
    resp = client.get(f"/api/v1/missions/{MISSION_ID}/entry-exit")
    assert resp.status_code == 200
    data = resp.json()
    assert data["success"] is True
    assert "data" in data
    assert "entries" in data["data"]
    assert "exits" in data["data"]
