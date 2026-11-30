from backend.detection import DetectionRecord, filter_aerial_detections
from backend.spatial_fusion import classify_object_motion_state
from backend.tracking import ByteTrackAdapter, CameraMotion, stitch_tracklets


def test_filter_aerial_detections_class_thresholds_and_sanity():
    recs = [
        DetectionRecord("0", "van", 0.42, [100, 100, 180, 150], 0.0),       # valid
        DetectionRecord("0", "van", 0.30, [100, 100, 180, 150], 0.0),       # below class threshold 0.38
        DetectionRecord("0", "pedestrian", 0.39, [200, 200, 220, 250], 0.0), # below 0.42
        DetectionRecord("0", "car", 0.90, [0, 0, 5, 5], 0.0),               # too small (<8px)
        DetectionRecord("0", "car", 0.90, [10, 10, 400, 30], 0.0),          # extreme aspect > 6
    ]
    kept = filter_aerial_detections(recs, 1280, 720)
    assert len(kept) == 1
    assert kept[0].class_name == "van"


def test_bytetrack_adapter_camera_motion_compensation_sign():
    tracker = ByteTrackAdapter(max_missed_frames=4, iou_threshold=0.25)
    f0 = [DetectionRecord("0", "car", 0.85, [100, 100, 160, 150], 0.0)]
    out0 = tracker.update_frame(f0)
    tid0 = out0[0].track_id

    # Camera pans so static car shifts by (+35, +10) in image coordinates
    motion = CameraMotion(dx=35.0, dy=10.0, success=True)
    f1 = [DetectionRecord("1", "car", 0.86, [135, 110, 195, 160], 0.5)]
    out1 = tracker.update_frame(f1, camera_motion=motion)
    assert out1[0].track_id == tid0


def test_stitch_tracklets_merges_broken_fragments():
    recs = [
        DetectionRecord("0", "van", 0.8, [100, 100, 150, 140], 0.0, track_id="T0001"),
        DetectionRecord("10", "van", 0.82, [110, 102, 160, 142], 0.4, track_id="T0001"),
        DetectionRecord("40", "van", 0.81, [125, 105, 175, 145], 1.6, track_id="T0002"),
        DetectionRecord("50", "van", 0.84, [135, 107, 185, 147], 2.0, track_id="T0002"),
    ]
    stitched, merges = stitch_tracklets(recs, max_gap_seconds=3.0, max_spatial_distance=100.0)
    assert merges == 1
    assert len({r.track_id for r in stitched}) == 1


def test_classify_object_motion_state_requires_world_evidence():
    assert classify_object_motion_state([[1.0, 2.0, 3.0]], evidence_count=1) == "UNKNOWN"
    static_pts = [[1.0, 0.0, 2.0], [1.1, 0.0, 2.05], [0.95, 0.0, 1.98]]
    assert classify_object_motion_state(static_pts, evidence_count=3) == "STATIC"
    moving_pts = [[0.0, 0.0, 0.0], [2.5, 0.0, 1.0], [5.2, 0.0, 2.1]]
    assert classify_object_motion_state(moving_pts, evidence_count=3) == "MOVING"


def test_sky_context_filter_drops_flag_in_sky():
    import numpy as np
    # Blue sky BGR (220, 160, 100) with a dark object in the center
    frame = np.full((200, 200, 3), (220, 160, 100), dtype=np.uint8)
    frame[80:110, 80:110] = (20, 20, 30)
    # Low-conf or small non-exempt object surrounded by sky is dropped
    sky_fp = [DetectionRecord("0", "van", 0.65, [80, 80, 110, 110], 0.0)]
    assert filter_aerial_detections(sky_fp, 200, 200, frame=frame) == []
    # Exempt class (person on ridge) against sky is kept
    person_ridge = [DetectionRecord("0", "person", 0.65, [80, 80, 110, 110], 0.0)]
    assert len(filter_aerial_detections(person_ridge, 200, 200, frame=frame)) == 1

    # Ground/asphalt BGR (60, 65, 70) keeps the vehicle
    road_frame = np.full((200, 200, 3), (60, 65, 70), dtype=np.uint8)
    assert len(filter_aerial_detections(sky_fp, 200, 200, frame=road_frame)) == 1
