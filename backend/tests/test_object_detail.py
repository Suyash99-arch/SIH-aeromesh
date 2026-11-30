import json
import cv2
import numpy as np
import pytest

import backend.object_detail as object_detail
from backend.object_detail import get_object_detail, generate_thumbnail

MISSION_ID = "ci-fixture-object-detail"


@pytest.fixture(autouse=True)
def seeded_object_detail_mission(tmp_path, monkeypatch):
    missions_dir = tmp_path / "missions"
    m_dir = missions_dir / MISSION_ID
    (m_dir / "frames").mkdir(parents=True, exist_ok=True)

    img = np.full((128, 128, 3), 120, dtype=np.uint8)
    cv2.imwrite(str(m_dir / "frames" / "frame_00000.jpg"), img)

    mission_payload = {
        "id": MISSION_ID,
        "name": "CI Object Detail Fixture",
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


def test_get_object_detail_existing():
    obj = get_object_detail(MISSION_ID, "T0001")
    assert obj is not None
    assert obj["track_id"] == "T0001"
    assert "class" in obj
    assert "motion_state" in obj
    assert "position_3d" in obj
    assert len(obj["observations"]) > 0
    obs0 = obj["observations"][0]
    assert "frame_idx" in obs0
    assert "bbox" in obs0
    assert "thumb_url" in obs0


def test_get_object_detail_unknown_404():
    obj = get_object_detail(MISSION_ID, "NONEXISTENT_TRACK_9999")
    assert obj is None


def test_generate_thumbnail():
    obj = get_object_detail(MISSION_ID, "T0001")
    assert obj is not None
    obs = obj["observations"][0]
    thumb = generate_thumbnail(MISSION_ID, obj["track_id"], obs["frame_idx"], obs["bbox"])
    assert thumb is not None
    assert thumb.exists()
    assert thumb.stat().st_size > 0
