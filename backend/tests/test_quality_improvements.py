import json
from fastapi.testclient import TestClient

from backend.detection import DetectionRecord, map_detection_frame_index, suppress_tile_duplicates
from backend.tracking import ByteTrackAdapter, CameraMotion, classify_track_motion_compensated
from scripts.local_worker import compute_adaptive_worker_settings


def test_adaptive_cpu_frame_budget_floor():
    s = compute_adaptive_worker_settings({"duration": 55.0}, {"cpu_cores": 4, "ram_gb": 16.0, "has_gpu": False})
    assert 40 <= s["max_frames"] <= 60
    assert s["sample_fps"] >= 0.8


def test_class_agnostic_tile_nms_and_track_class_voting():
    # Overlapping car & van across tiles -> merged to higher-confidence class
    d1 = DetectionRecord("f0", "car", 0.91, [10.0, 10.0, 50.0, 50.0], 0.0)
    d2 = DetectionRecord("f0", "van", 0.62, [12.0, 11.0, 51.0, 51.0], 0.0)
    kept, suppressed = suppress_tile_duplicates([d1, d2], iou_threshold=0.5, class_agnostic=True)
    assert len(kept) == 1
    assert kept[0].class_name == "car"
    assert suppressed == 1

    # Track across 4 frames with 3x 'car' and 1x 'van' -> majority vote keeps 'car' and drops 1-hit noise
    tracker = ByteTrackAdapter(max_missed_frames=2, iou_threshold=0.2)
    frames = [
        [DetectionRecord("f0", "car", 0.9, [10, 10, 40, 40], 0.0)],
        [DetectionRecord("f1", "van", 0.55, [12, 10, 42, 40], 0.5), DetectionRecord("f1", "person", 0.4, [300, 300, 320, 340], 0.5)],
        [DetectionRecord("f2", "car", 0.88, [14, 10, 44, 40], 1.0)],
        [DetectionRecord("f3", "car", 0.92, [16, 10, 46, 40], 1.5)],
    ]
    tracks = tracker.track(frames, min_hits=2)
    assert len(tracks) == 1
    assert tracks[0].class_name == "car"


def test_ego_motion_compensated_static_vs_moving():
    # Camera pans +20px/frame in X; static object shifts +20px/frame -> residual ~0 -> STATIC
    cams = {f"f{i}": CameraMotion(dx=20.0, dy=0.0, success=True) for i in range(1, 5)}
    static_obs = [{"frame_id": f"f{i}", "bbox": [100 + 20 * i, 100, 130 + 20 * i, 130]} for i in range(5)]
    st_label, st_conf = classify_track_motion_compensated(static_obs, cams, threshold_px=12.0)
    assert st_label == "STATIC"
    assert st_conf > 0.7

    # Moving object shifts +35px/frame -> residual +15px/frame -> +60px total -> MOVING
    moving_obs = [{"frame_id": f"f{i}", "bbox": [100 + 35 * i, 100, 130 + 35 * i, 130]} for i in range(5)]
    mv_label, mv_conf = classify_track_motion_compensated(moving_obs, cams, threshold_px=12.0)
    assert mv_label == "MOVING"
    assert mv_conf > 0.7


def test_frame_index_mapping_after_proxy_transcode():
    assert map_detection_frame_index(0.0, 25.0, 267) == 0
    assert map_detection_frame_index(2.0, 25.0, 267) == 50
    assert map_detection_frame_index(99.0, 25.0, 267) == 266


def test_mesh_and_pointcloud_format_json_presigned_urls(tmp_path, monkeypatch):
    from backend.tests.test_local_worker import _setup_light_app

    main_mod, db_mod, _ = _setup_light_app(tmp_path, monkeypatch)
    s3_store = {}

    class FakeS3:
        def exists(self, key):
            return key in s3_store

        def signed_url(self, key, expires_in=3600):
            return f"https://fake-b2.local/signed/{key}"

    monkeypatch.setattr(main_mod, "get_storage", lambda *_a, **_kw: FakeS3())

    with TestClient(main_mod.app) as client:
        guest = client.post("/api/v1/auth/guest").json()
        hdr = {"Authorization": f"Bearer {guest['access_token']}"}
        mid = client.post("/api/v1/missions?name=Mesh+Json", headers=hdr).json()["mission"]["id"]
        s3_store[f"missions/{mid}/reconstruction/model/mesh.glb"] = b"glTF"
        s3_store[f"missions/{mid}/reconstruction/model/point_cloud.ply"] = b"ply\n"

        m_json = client.get(f"/api/v1/missions/{mid}/reconstruction/mesh?format=json", headers=hdr)
        assert m_json.status_code == 200
        assert m_json.json()["direct"] is True
        assert m_json.json()["url"].startswith("https://fake-b2.local/signed/")

        p_json = client.get(f"/api/v1/missions/{mid}/reconstruction/pointcloud?format=json", headers=hdr)
        assert p_json.status_code == 200
        assert p_json.json()["direct"] is True

    if db_mod._cached_engine:
        db_mod._cached_engine.dispose()
