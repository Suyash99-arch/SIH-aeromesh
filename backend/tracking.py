from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any, Iterable
import os

from .detection import (
    DetectionRecord,
    calculate_frame_interval,
    generate_tiles,
    resolve_allowed_classes,
    suppress_tile_duplicates,
)
from .pipeline_config import (
    TRACK_IOU_THRESHOLD,
    TRACK_MAX_MISSED_FRAMES,
    TRACK_MIN_APPEARANCE_SIM,
    TRACK_STITCH_MAX_DIST_PX,
    TRACK_STITCH_MAX_GAP_S,
)


@dataclass
class TrackRecord:
    track_id: str
    class_name: str
    first_frame: str
    last_frame: str
    first_timestamp: float
    last_timestamp: float
    detection_count: int = 0
    confidences: list[float] = field(default_factory=list)
    trajectory: list[list[float]] = field(default_factory=list)
    observations: list[dict[str, Any]] = field(default_factory=list)
    class_votes: dict[str, float] = field(default_factory=dict)
    missed_frames: int = 0

    @property
    def duration_seconds(self) -> float:
        return max(0.0, self.last_timestamp - self.first_timestamp)

    @property
    def average_confidence(self) -> float:
        return sum(self.confidences) / len(self.confidences) if self.confidences else 0.0

    def to_dict(self) -> dict[str, Any]:
        value = asdict(self)
        value["duration_seconds"] = round(self.duration_seconds, 4)
        value["average_confidence"] = round(self.average_confidence, 4)
        return value


class ByteTrackAdapter:
    """Deterministic adapter boundary for Ultralytics ByteTrack/BoT-SORT output."""

    def __init__(self, max_missed_frames: int = TRACK_MAX_MISSED_FRAMES, iou_threshold: float = TRACK_IOU_THRESHOLD):
        self.max_missed_frames = max_missed_frames
        self.iou_threshold = iou_threshold
        self.active: list[TrackRecord] = []
        self.completed: list[TrackRecord] = []
        self.next_id: int = 1

    @staticmethod
    def configured_tracker() -> str:
        tracker = os.getenv("TRACKER_TYPE", "bytetrack").strip().lower()
        if tracker not in {"bytetrack", "botsort"}:
            raise ValueError("TRACKING_FAILED: TRACKER_TYPE must be bytetrack or botsort")
        return tracker

    def update_frame(
        self,
        frame_detections: Iterable[DetectionRecord],
        camera_motion: CameraMotion | None = None,
    ) -> list[DetectionRecord]:
        """Update active tracks with detections from a single frame and assign track IDs."""
        detections = list(frame_detections)
        matched: set[int] = set()
        assigned_records: list[DetectionRecord] = []

        for detection in detections:
            candidate = self._best_track(self.active, detection, matched, camera_motion=camera_motion)
            if candidate is None:
                candidate = TrackRecord(
                    f"T{self.next_id:04d}",
                    detection.class_name,
                    detection.frame_id,
                    detection.frame_id,
                    detection.timestamp,
                    detection.timestamp,
                )
                self.next_id += 1
                self.active.append(candidate)
            candidate.last_frame = detection.frame_id
            candidate.last_timestamp = detection.timestamp
            candidate.detection_count += 1
            candidate.confidences.append(detection.confidence)
            candidate.class_votes[detection.class_name] = (
                candidate.class_votes.get(detection.class_name, 0.0) + float(detection.confidence)
            )
            candidate.class_name = max(candidate.class_votes.items(), key=lambda kv: kv[1])[0]
            candidate.trajectory.append([(detection.bbox[0] + detection.bbox[2]) / 2, (detection.bbox[1] + detection.bbox[3]) / 2])
            candidate.observations.append({
                "frame_id": detection.frame_id,
                "bbox": [float(v) for v in detection.bbox],
                "confidence": float(detection.confidence),
                "class_name": detection.class_name,
                "timestamp": float(detection.timestamp),
            })
            candidate.missed_frames = 0
            matched.add(id(candidate))
            assigned_records.append(
                DetectionRecord(
                    frame_id=detection.frame_id,
                    class_name=candidate.class_name,
                    confidence=detection.confidence,
                    bbox=detection.bbox,
                    timestamp=detection.timestamp,
                    track_id=candidate.track_id,
                )
            )

        survivors = []
        for track in self.active:
            if id(track) not in matched:
                track.missed_frames += 1
            if track.missed_frames > self.max_missed_frames:
                self.completed.append(track)
            else:
                survivors.append(track)
        self.active = survivors
        return assigned_records

    def track(self, detections_by_frame: Iterable[Iterable[DetectionRecord]], min_hits: int | None = None) -> list[TrackRecord]:
        for frame_detections in detections_by_frame:
            self.update_frame(frame_detections)
        return finalize_tracks(self.completed + self.active, min_hits=min_hits)


def finalize_tracks(tracks: list[TrackRecord], min_hits: int | None = None) -> list[TrackRecord]:
    """Resolve confidence-weighted majority class per track and drop tracks shorter than min_hits."""
    req_hits = max(1, int(os.getenv("TRACK_MIN_HITS", "2")) if min_hits is None else int(min_hits))
    kept: list[TrackRecord] = []
    for t in tracks:
        if t.class_votes:
            t.class_name = max(t.class_votes.items(), key=lambda kv: kv[1])[0]
        if t.detection_count >= req_hits:
            kept.append(t)
    return kept


def classify_track_motion_compensated(
    observations: list[dict[str, Any]],
    camera_motions: dict[str, CameraMotion] | None = None,
    threshold_px: float | None = None,
) -> tuple[str, float]:
    """Classify STATIC vs MOVING from residual 2D motion after ego-motion compensation (class-agnostic)."""
    if len(observations) < 2:
        return "STATIC", 0.5
    thresh = float(os.getenv("MOTION_COMPENSATED_PX_THRESHOLD", "12.0")) if threshold_px is None else float(threshold_px)
    motions = camera_motions or {}

    net_dx = 0.0
    net_dy = 0.0
    step_disps: list[float] = []
    for i in range(1, len(observations)):
        b_prev = observations[i - 1].get("bbox") or [0, 0, 0, 0]
        b_curr = observations[i].get("bbox") or [0, 0, 0, 0]
        cx0, cy0 = (b_prev[0] + b_prev[2]) / 2.0, (b_prev[1] + b_prev[3]) / 2.0
        cx1, cy1 = (b_curr[0] + b_curr[2]) / 2.0, (b_curr[1] + b_curr[3]) / 2.0
        fid = str(observations[i].get("frame_id") or "")
        cm = motions.get(fid)
        cam_dx = cm.dx if (cm is not None and cm.success) else 0.0
        cam_dy = cm.dy if (cm is not None and cm.success) else 0.0
        rdx = (cx1 - cx0) - cam_dx
        rdy = (cy1 - cy0) - cam_dy
        net_dx += rdx
        net_dy += rdy
        step_disps.append((rdx * rdx + rdy * rdy) ** 0.5)

    net_disp = (net_dx * net_dx + net_dy * net_dy) ** 0.5
    if net_disp >= thresh:
        conf = min(0.99, 0.55 + 0.45 * min(1.0, (net_disp - thresh) / max(1.0, thresh)))
        return "MOVING", round(conf, 3)
    conf = min(0.99, 0.55 + 0.45 * (1.0 - net_disp / max(1.0, thresh)))
    return "STATIC", round(conf, 3)

    def _best_track(
        self,
        tracks: list[TrackRecord],
        detection: DetectionRecord,
        matched: set[int],
        camera_motion: CameraMotion | None = None,
    ) -> TrackRecord | None:
        best = None
        best_score = self.iou_threshold
        dynamic_vehicles = {"car", "van", "truck", "bus", "tricycle", "automobile", "vehicle"}
        for track in tracks:
            classes_compatible = (
                track.class_name == detection.class_name or
                (track.class_name.lower() in dynamic_vehicles and detection.class_name.lower() in dynamic_vehicles)
            )
            if id(track) in matched or not classes_compatible or not track.trajectory:
                continue
            if track.observations:
                prev_bbox = track.observations[-1]["bbox"]
                if camera_motion is not None and camera_motion.success:
                    prev_bbox = [
                        prev_bbox[0] + camera_motion.dx,
                        prev_bbox[1] + camera_motion.dy,
                        prev_bbox[2] + camera_motion.dx,
                        prev_bbox[3] + camera_motion.dy,
                    ]
                det_bbox = detection.bbox
                ix1 = max(prev_bbox[0], det_bbox[0])
                iy1 = max(prev_bbox[1], det_bbox[1])
                ix2 = min(prev_bbox[2], det_bbox[2])
                iy2 = min(prev_bbox[3], det_bbox[3])
                iw = max(0.0, ix2 - ix1)
                ih = max(0.0, iy2 - iy1)
                inter = iw * ih
                a1 = max(0.0, prev_bbox[2] - prev_bbox[0]) * max(0.0, prev_bbox[3] - prev_bbox[1])
                a2 = max(0.0, det_bbox[2] - det_bbox[0]) * max(0.0, det_bbox[3] - det_bbox[1])
                union = a1 + a2 - inter
                iou = inter / union if union > 0 else 0.0
                score = iou
                if score < self.iou_threshold:
                    cx1 = (prev_bbox[0] + prev_bbox[2]) / 2.0
                    cy1 = (prev_bbox[1] + prev_bbox[3]) / 2.0
                    cx2 = (det_bbox[0] + det_bbox[2]) / 2.0
                    cy2 = (det_bbox[1] + det_bbox[3]) / 2.0
                    dist = ((cx1 - cx2)**2 + (cy1 - cy2)**2)**0.5
                    diag = max(30.0, ((prev_bbox[2] - prev_bbox[0])**2 + (prev_bbox[3] - prev_bbox[1])**2)**0.5)
                    if dist <= diag * 1.5:
                        score = max(score, max(0.0, 1.0 - dist / (diag * 1.5)))
                if score >= best_score:
                    best_score = score
                    best = track
            else:
                previous = track.trajectory[-1]
                current = [(detection.bbox[0] + detection.bbox[2]) / 2, (detection.bbox[1] + detection.bbox[3]) / 2]
                distance = abs(previous[0] - current[0]) + abs(previous[1] - current[1])
                score = 1 / (1 + distance)
                if score > best_score:
                    best_score = score
                    best = track
        return best


@dataclass
class CameraMotion:
    dx: float = 0.0
    dy: float = 0.0
    scale: float = 1.0
    rotation: float = 0.0
    inliers: int = 0
    success: bool = True


class CameraMotionEstimator:
    """Estimates inter-frame camera motion using sparse optical flow (Lucas-Kanade) and partial affine."""

    def __init__(self, target_width: int = 480, min_inliers: int = 8):
        self.target_width = target_width
        self.min_inliers = min_inliers
        self.prev_gray = None
        self.scale_factor = 1.0

    def estimate(self, frame: Any, exclude_boxes: list[list[float]] | None = None) -> CameraMotion:
        import cv2
        import numpy as np

        h, w = frame.shape[:2]
        target_w = self.target_width
        target_h = int(h * (target_w / w))
        self.scale_factor = w / target_w

        small = cv2.resize(frame, (target_w, target_h))
        curr_gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)

        if self.prev_gray is None:
            self.prev_gray = curr_gray
            return CameraMotion(success=True)

        mask = np.full((target_h, target_w), 255, dtype=np.uint8)
        if exclude_boxes:
            for b in exclude_boxes:
                bx1 = max(0, int(b[0] / self.scale_factor))
                by1 = max(0, int(b[1] / self.scale_factor))
                bx2 = min(target_w, int(b[2] / self.scale_factor))
                by2 = min(target_h, int(b[3] / self.scale_factor))
                mask[by1:by2, bx1:bx2] = 0

        p0 = cv2.goodFeaturesToTrack(self.prev_gray, maxCorners=150, qualityLevel=0.01, minDistance=20, mask=mask)
        if p0 is None or len(p0) < self.min_inliers:
            p0 = cv2.goodFeaturesToTrack(self.prev_gray, maxCorners=150, qualityLevel=0.01, minDistance=20)

        if p0 is None or len(p0) < self.min_inliers:
            self.prev_gray = curr_gray
            return CameraMotion(success=False)

        p1, st, _ = cv2.calcOpticalFlowPyrLK(self.prev_gray, curr_gray, p0, None)
        good_p0 = p0[st == 1]
        good_p1 = p1[st == 1]

        self.prev_gray = curr_gray

        if len(good_p0) < self.min_inliers:
            return CameraMotion(success=False, inliers=len(good_p0))

        matrix, inliers = cv2.estimateAffinePartial2D(good_p0, good_p1, method=cv2.RANSAC, ransacReprojThreshold=3.0)
        if matrix is None:
            return CameraMotion(success=False, inliers=0)

        inlier_count = int(inliers.sum()) if inliers is not None else 0
        if inlier_count < self.min_inliers:
            return CameraMotion(success=False, inliers=inlier_count)

        a = matrix[0, 0]
        b = matrix[1, 0]
        tx = matrix[0, 2] * self.scale_factor
        ty = matrix[1, 2] * self.scale_factor
        scale = float(np.sqrt(a * a + b * b))
        rotation = float(np.arctan2(b, a))

        return CameraMotion(
            dx=float(tx),
            dy=float(ty),
            scale=scale,
            rotation=rotation,
            inliers=inlier_count,
            success=True,
        )


def compute_crop_hsv_hist(frame: Any, bbox: list[float]) -> Any:
    """Compute a normalized 16x8 HS histogram for lightweight appearance re-identification."""
    import cv2
    import numpy as np

    h, w = frame.shape[:2]
    x1, y1 = max(0, int(bbox[0])), max(0, int(bbox[1]))
    x2, y2 = min(w, int(bbox[2])), min(h, int(bbox[3]))
    if x2 - x1 < 4 or y2 - y1 < 4:
        return None
    hsv = cv2.cvtColor(frame[y1:y2, x1:x2], cv2.COLOR_BGR2HSV)
    hist = cv2.calcHist([hsv], [0, 1], None, [16, 8], [0, 180, 0, 256])
    cv2.normalize(hist, hist, 0, 1, cv2.NORM_MINMAX)
    return hist.astype(np.float32)


def stitch_tracklets(
    records: list[DetectionRecord],
    camera_motions_by_frame: dict[int, CameraMotion] | None = None,
    max_gap_seconds: float = TRACK_STITCH_MAX_GAP_S,
    max_spatial_distance: float = TRACK_STITCH_MAX_DIST_PX,
    max_area_ratio_diff: float = 0.50,
    appearance_hists: dict[tuple[str, str], Any] | None = None,
    min_appearance_sim: float = TRACK_MIN_APPEARANCE_SIM,
) -> tuple[list[DetectionRecord], int]:
    """Conservatively stitch broken tracklet fragments of the same physical object.

    Safety constraints:
    - Never merge tracks that co-occur in the same frame (prevents merging distinct vehicles).
    - Never merge tracks with different classes.
    - Strictly limit temporal gap <= max_gap_seconds.
    - Compensate for camera displacement across the temporal gap.
    - Require area/scale ratio compatibility <= max_area_ratio_diff.
    """
    from collections import defaultdict
    import numpy as np

    tracks: dict[str, list[DetectionRecord]] = defaultdict(list)
    untracked = []
    for r in records:
        if r.track_id is None:
            untracked.append(r)
        else:
            tracks[r.track_id].append(r)

    if not tracks:
        return records, 0

    summaries = {}
    for tid, obs in tracks.items():
        sorted_obs = sorted(obs, key=lambda x: x.timestamp)
        first_obs = sorted_obs[0]
        last_obs = sorted_obs[-1]
        first_box = first_obs.bbox
        last_box = last_obs.bbox
        first_center = [(first_box[0] + first_box[2]) / 2, (first_box[1] + first_box[3]) / 2]
        last_center = [(last_box[0] + last_box[2]) / 2, (last_box[1] + last_box[3]) / 2]
        first_area = max(1.0, (first_box[2] - first_box[0]) * (first_box[3] - first_box[1]))
        last_area = max(1.0, (last_box[2] - last_box[0]) * (last_box[3] - last_box[1]))
        frames = {int(o.frame_id) for o in sorted_obs}

        velocity = [0.0, 0.0]
        if len(sorted_obs) >= 2:
            dt = last_obs.timestamp - sorted_obs[-2].timestamp
            if dt > 0:
                p_prev = [(sorted_obs[-2].bbox[0] + sorted_obs[-2].bbox[2]) / 2, (sorted_obs[-2].bbox[1] + sorted_obs[-2].bbox[3]) / 2]
                velocity = [(last_center[0] - p_prev[0]) / dt, (last_center[1] - p_prev[1]) / dt]

        summaries[tid] = {
            "track_id": tid,
            "class_name": first_obs.class_name,
            "first_frame_str": first_obs.frame_id,
            "last_frame_str": last_obs.frame_id,
            "first_timestamp": first_obs.timestamp,
            "last_timestamp": last_obs.timestamp,
            "first_frame": int(first_obs.frame_id),
            "last_frame": int(last_obs.frame_id),
            "first_center": first_center,
            "last_center": last_center,
            "first_area": first_area,
            "last_area": last_area,
            "velocity": velocity,
            "frames": frames,
            "hits": len(sorted_obs),
        }

    candidates = []
    track_ids = list(summaries.keys())
    for i in range(len(track_ids)):
        tA = summaries[track_ids[i]]
        for j in range(len(track_ids)):
            if i == j:
                continue
            tB = summaries[track_ids[j]]

            if tA["class_name"] != tB["class_name"]:
                continue

            gap = tB["first_timestamp"] - tA["last_timestamp"]
            if gap <= 0 or gap > max_gap_seconds:
                continue

            if tA["frames"].intersection(tB["frames"]):
                continue

            area_a = tA["last_area"]
            area_b = tB["first_area"]
            max_area = max(area_a, area_b)
            if max_area > 0 and abs(area_a - area_b) / max_area > max_area_ratio_diff:
                continue

            cam_dx = 0.0
            cam_dy = 0.0
            if camera_motions_by_frame:
                start_f = tA["last_frame"]
                end_f = tB["first_frame"]
                for f_num, m in camera_motions_by_frame.items():
                    if start_f < f_num <= end_f and m.success:
                        cam_dx += m.dx
                        cam_dy += m.dy

            pred_x = tA["last_center"][0] + tA["velocity"][0] * gap + cam_dx
            pred_y = tA["last_center"][1] + tA["velocity"][1] * gap + cam_dy

            dist_pred = float(np.sqrt((pred_x - tB["first_center"][0]) ** 2 + (pred_y - tB["first_center"][1]) ** 2))
            dist_cam_only = float(np.sqrt((tA["last_center"][0] + cam_dx - tB["first_center"][0]) ** 2 + (tA["last_center"][1] + cam_dy - tB["first_center"][1]) ** 2))
            dist_direct = float(np.sqrt((tA["last_center"][0] - tB["first_center"][0]) ** 2 + (tA["last_center"][1] - tB["first_center"][1]) ** 2))

            effective_dist = min(dist_pred, dist_cam_only, dist_direct)
            if effective_dist <= max_spatial_distance:
                app_penalty = 0.0
                if appearance_hists is not None:
                    import cv2
                    ha = appearance_hists.get((tA["last_frame_str"], track_ids[i]))
                    hb = appearance_hists.get((tB["first_frame_str"], track_ids[j]))
                    if ha is not None and hb is not None:
                        sim = float(cv2.compareHist(ha, hb, cv2.HISTCMP_CORREL))
                        if sim < min_appearance_sim:
                            continue
                        app_penalty = (1.0 - max(0.0, sim)) * 40.0
                score = effective_dist + gap * 20.0 + app_penalty
                candidates.append((score, track_ids[i], track_ids[j]))

    candidates.sort(key=lambda x: x[0])

    parent = {tid: tid for tid in track_ids}

    def find(i):
        if parent[i] == i:
            return i
        parent[i] = find(parent[i])
        return parent[i]

    def union(i, j):
        root_i = find(i)
        root_j = find(j)
        if root_i != root_j:
            if summaries[root_i]["first_timestamp"] <= summaries[root_j]["first_timestamp"]:
                parent[root_j] = root_i
            else:
                parent[root_i] = root_j
            return True
        return False

    merged_a = set()
    merged_b = set()
    num_stitched = 0

    for score, id_a, id_b in candidates:
        if id_a in merged_a or id_b in merged_b:
            continue
        root_a = find(id_a)
        root_b = find(id_b)
        if root_a == root_b:
            continue

        frames_a = set()
        frames_b = set()
        for tid in track_ids:
            if find(tid) == root_a:
                frames_a.update(summaries[tid]["frames"])
            if find(tid) == root_b:
                frames_b.update(summaries[tid]["frames"])
        if frames_a.intersection(frames_b):
            continue

        union(id_a, id_b)
        merged_a.add(id_a)
        merged_b.add(id_b)
        num_stitched += 1

    stitched_records = []
    for r in records:
        if r.track_id is None:
            stitched_records.append(r)
        else:
            final_id = find(r.track_id)
            stitched_records.append(
                DetectionRecord(
                    frame_id=r.frame_id,
                    class_name=r.class_name,
                    confidence=r.confidence,
                    bbox=r.bbox,
                    timestamp=r.timestamp,
                    track_id=final_id,
                )
            )

    return stitched_records, num_stitched


class UltralyticsTracker:
    """Run Ultralytics' persistent ByteTrack or BoT-SORT implementation with camera motion compensation and tracklet stitching."""

    @staticmethod
    def configured_tracker() -> str:
        return ByteTrackAdapter.configured_tracker()

    def __init__(self, model: Any, tracker_type: str | None = None):
        self.model = model
        self.tracker_type = (tracker_type or self.configured_tracker())
        if self.tracker_type not in {"bytetrack", "botsort"}:
            raise ValueError("TRACKING_FAILED: unsupported tracker type")
        self.last_motion_failures: int = 0
        self.last_stitched_count: int = 0
        self.last_raw_tracks: int = 0
        self.last_final_tracks: int = 0
        self.last_tile_duplicates_suppressed: int = 0
        self.last_dropped_box_size: int = 0
        self.last_dropped_aspect_ratio: int = 0
        self.last_dropped_short_tracks: int = 0

    def track_video(
        self,
        video_path,
        sample_fps: float = 2.0,
        confidence: float = 0.35,
        iou: float = 0.7,
        classes: set[str] | list[str] | None = None,
        scene_profile: str | None = None,
        enable_motion_compensation: bool = True,
        enable_stitching: bool = True,
        stitching_max_gap: float = 3.5,
        stitching_max_distance: float = 250.0,
        tile_inference: bool = False,
        tile_rows: int = 2,
        tile_cols: int = 2,
        tile_overlap: float = 0.15,
        tile_iou: float = 0.5,
        min_box_size: tuple[float, float] | None = None,
        min_track_hits: int | None = None,
        raw_frame_callback: Any = None,
        decoded_frames: list | None = None,
    ) -> list[DetectionRecord]:
        import cv2
        allowed_classes = resolve_allowed_classes(scene_profile, classes)
        motion_estimator = CameraMotionEstimator(target_width=480) if enable_motion_compensation else None
        camera_motions: dict[int, CameraMotion] = {}
        motion_failures = 0

        online_tracker = ByteTrackAdapter(
            max_missed_frames=max(3, int(sample_fps * 1.5)),
            iou_threshold=0.25,
        ) if tile_inference else None
        total_tile_duplicates = 0
        dropped_box_size_count = 0
        dropped_aspect_ratio_count = 0

        records = []
        target_min_hits = min_track_hits if min_track_hits is not None else max(2, int(round(sample_fps * 1.0)))

        # 1. Gather frame items: list of (frame_number, timestamp_s, frame_bgr)
        frame_items: list[tuple[int, float, Any]] = []
        if decoded_frames is not None and len(decoded_frames) > 0:
            frame_items = decoded_frames
            fps = float(len(frame_items) / max(0.1, frame_items[-1][1])) if frame_items[-1][1] > 0 else 30.0
        else:
            capture = cv2.VideoCapture(str(video_path))
            if not capture.isOpened():
                raise ValueError("INVALID_VIDEO")
            fps = float(capture.get(cv2.CAP_PROP_FPS) or 0.0)
            if fps <= 0:
                capture.release()
                raise ValueError("INVALID_VIDEO")
            interval = calculate_frame_interval(fps, sample_fps)
            frame_number = 0
            while True:
                ok, frame = capture.read()
                if not ok:
                    break
                if frame_number % interval == 0:
                    frame_items.append((frame_number, float(frame_number / fps), frame))
                frame_number += 1
            capture.release()

        # 2. Inference & tracking pass (batched when not tiled)
        if tile_inference:
            sampled_frame_seq = 0
            for frame_number, timestamp, frame in frame_items:
                sampled_frame_seq += 1
                h, w = frame.shape[:2]
                rel_min_w = min_box_size[0] if min_box_size else max(8.0, float(w) * 0.005)
                rel_min_h = min_box_size[1] if min_box_size else max(8.0, float(h) * 0.005)

                motion = None
                if motion_estimator is not None:
                    motion = motion_estimator.estimate(frame)
                    camera_motions[frame_number] = motion
                    if not motion.success:
                        motion_failures += 1

                tiles = generate_tiles(w, h, rows=tile_rows, cols=tile_cols, overlap=tile_overlap)
                raw_frame_records = []
                for tx1, ty1, tx2, ty2 in tiles:
                    tile = frame[ty1:ty2, tx1:tx2]
                    try:
                        result = self.model(tile, conf=confidence, iou=iou, verbose=False)[0]
                    except Exception as exc:
                        if raw_frame_callback:
                            raw_frame_callback(sampled_frame_seq, frame_number, timestamp, None, getattr(self.model, "names", {}), exc)
                        raise
                    names = getattr(result, "names", {})
                    boxes = getattr(result, "boxes", [])
                    if raw_frame_callback:
                        raw_frame_callback(sampled_frame_seq, frame_number, timestamp, boxes, names, None)
                    for box in boxes:
                        class_id = int(_scalar(box.cls[0]))
                        class_name = str(names[class_id] if isinstance(names, dict) else names[class_id])
                        if allowed_classes is not None and class_name not in allowed_classes:
                            continue
                        confidence_value = float(_scalar(box.conf[0]))
                        raw_box = box.xyxy[0].tolist() if hasattr(box.xyxy[0], "tolist") else box.xyxy[0]
                        remapped_bbox = [
                            round(max(0.0, min(float(w), float(raw_box[0]) + tx1)), 4),
                            round(max(0.0, min(float(h), float(raw_box[1]) + ty1)), 4),
                            round(max(0.0, min(float(w), float(raw_box[2]) + tx1)), 4),
                            round(max(0.0, min(float(h), float(raw_box[3]) + ty1)), 4),
                        ]
                        bw = remapped_bbox[2] - remapped_bbox[0]
                        bh = remapped_bbox[3] - remapped_bbox[1]
                        if bw < rel_min_w or bh < rel_min_h:
                            dropped_box_size_count += 1
                            continue
                        if any(v in class_name.lower() for v in ("car", "van", "truck", "bus", "vehicle")):
                            ar = bw / max(1.0, bh)
                            if ar > 4.5 or ar < 0.22:
                                dropped_aspect_ratio_count += 1
                                continue

                        raw_frame_records.append(
                            DetectionRecord(
                                frame_id=str(frame_number),
                                class_name=class_name,
                                confidence=confidence_value,
                                bbox=remapped_bbox,
                                timestamp=timestamp,
                            )
                        )
                    del tile

                kept_records, dups = suppress_tile_duplicates(raw_frame_records, iou_threshold=tile_iou)
                total_tile_duplicates += dups
                assigned = online_tracker.update_frame(kept_records, camera_motion=motion)
                records.extend(assigned)
        else:
            # Batched track inference
            batch_size = max(1, min(8, int(os.getenv("YOLO_BATCH_SIZE", "4"))))
            for b_start in range(0, len(frame_items), batch_size):
                batch = frame_items[b_start : b_start + batch_size]
                batch_imgs = [item[2] for item in batch]

                if motion_estimator is not None:
                    for fn, ts, frm in batch:
                        m = motion_estimator.estimate(frm)
                        camera_motions[fn] = m
                        if not m.success:
                            motion_failures += 1

                try:
                    results = self.model.track(
                        batch_imgs,
                        persist=True,
                        tracker=f"{self.tracker_type}.yaml",
                        conf=confidence,
                        iou=iou,
                        verbose=False,
                    )
                except Exception as exc:
                    if raw_frame_callback:
                        for idx_sub, (fn, ts, frm) in enumerate(batch):
                            raw_frame_callback(b_start + idx_sub + 1, fn, ts, None, getattr(self.model, "names", {}), exc)
                    raise

                for idx_sub, (fn, ts, frm) in enumerate(batch):
                    sampled_seq = b_start + idx_sub + 1
                    res = results[idx_sub]
                    names = getattr(res, "names", {})
                    boxes = getattr(res, "boxes", [])
                    if raw_frame_callback:
                        raw_frame_callback(sampled_seq, fn, ts, boxes, names, None)

                    h, w = frm.shape[:2]
                    rel_min_w = min_box_size[0] if min_box_size else max(8.0, float(w) * 0.005)
                    rel_min_h = min_box_size[1] if min_box_size else max(8.0, float(h) * 0.005)

                    for box in boxes:
                        class_id = int(_scalar(box.cls[0]))
                        class_name = str(names[class_id] if isinstance(names, dict) else names[class_id])
                        if allowed_classes is not None and class_name not in allowed_classes:
                            continue
                        confidence_value = float(_scalar(box.conf[0]))
                        bbox = box.xyxy[0].tolist() if hasattr(box.xyxy[0], "tolist") else box.xyxy[0]
                        bw = float(bbox[2]) - float(bbox[0])
                        bh = float(bbox[3]) - float(bbox[1])
                        if bw < rel_min_w or bh < rel_min_h:
                            dropped_box_size_count += 1
                            continue
                        if any(v in class_name.lower() for v in ("car", "van", "truck", "bus", "vehicle")):
                            ar = bw / max(1.0, bh)
                            if ar > 4.5 or ar < 0.22:
                                dropped_aspect_ratio_count += 1
                                continue
                        ids = getattr(box, "id", None)
                        track_id = str(int(_scalar(ids[0]))) if ids is not None else f"U{fn:05d}_{len(records)+1:03d}"
                        records.append(
                            DetectionRecord(
                                str(fn),
                                class_name,
                                confidence_value,
                                [float(val) for val in bbox],
                                ts,
                                track_id,
                            )
                        )

        # Track persistence filtering: eliminate transient single-frame noise
        from collections import Counter
        self.last_motion_failures = motion_failures
        self.last_tile_duplicates_suppressed = total_tile_duplicates
        self.last_dropped_box_size = dropped_box_size_count
        self.last_dropped_aspect_ratio = dropped_aspect_ratio_count

        if enable_stitching and records:
            records, num_stitched = stitch_tracklets(
                records,
                camera_motions_by_frame=camera_motions if enable_motion_compensation else None,
                max_gap_seconds=stitching_max_gap,
                max_spatial_distance=stitching_max_distance,
            )
            self.last_stitched_count = num_stitched
        else:
            self.last_stitched_count = 0

        track_hit_counts = Counter(r.track_id for r in records if r.track_id)
        valid_track_ids = {tid for tid, count in track_hit_counts.items() if count >= target_min_hits}
        self.last_dropped_short_tracks = len(track_hit_counts) - len(valid_track_ids)
        if valid_track_ids:
            records = [r for r in records if r.track_id in valid_track_ids]
        elif len(track_hit_counts) > 0 and target_min_hits > 1:
            records = []

        self.last_raw_tracks = len(track_hit_counts)
        self.last_final_tracks = len({r.track_id for r in records if r.track_id})
        return apply_track_majority_vote(records)


def apply_track_majority_vote(records: list[DetectionRecord], min_track_length: int = 1) -> list[DetectionRecord]:
    """
    Apply per-track majority vote for the class label across all frames.
    Fixes car/van label flickering across frames for the same tracked physical object.
    """
    from collections import Counter
    track_classes: dict[str, list[str]] = {}
    for r in records:
        if r.track_id:
            track_classes.setdefault(r.track_id, []).append(r.class_name)

    majority_class_by_track: dict[str, str] = {}
    for tid, cl_list in track_classes.items():
        if len(cl_list) >= min_track_length:
            most_common = Counter(cl_list).most_common(1)[0][0]
            majority_class_by_track[tid] = most_common
        else:
            majority_class_by_track[tid] = cl_list[0]

    updated = []
    for r in records:
        if r.track_id and r.track_id in majority_class_by_track:
            voted = majority_class_by_track[r.track_id]
            if voted != r.class_name:
                updated.append(
                    DetectionRecord(
                        frame_id=r.frame_id,
                        class_name=voted,
                        confidence=r.confidence,
                        bbox=r.bbox,
                        timestamp=r.timestamp,
                        track_id=r.track_id,
                    )
                )
            else:
                updated.append(r)
        else:
            updated.append(r)
    return updated


def _scalar(value):
    while isinstance(value, (list, tuple)):
        value = value[0]
    return value.item() if hasattr(value, "item") else value


def retrack_observations(
    observations: list[dict[str, Any]],
    video_path: str | Path | None = None,
    *,
    img_width: int = 1280,
    img_height: int = 720,
    fps: float = 25.0,
    min_track_hits: int = 2,
    stitch_max_gap_s: float = 3.5,
    stitch_max_dist_px: float = 250.0,
) -> tuple[list[DetectionRecord], dict[str, Any]]:
    """Re-filter and re-track saved detections with camera-motion compensation and tracklet stitching."""
    from collections import Counter, defaultdict
    from pathlib import Path
    import cv2
    from .detection import filter_aerial_detections

    by_frame: dict[int, list[DetectionRecord]] = defaultdict(list)
    for o in observations:
        fi = int(o.get("frame", o.get("frame_index", 0)))
        bbox = o.get("boundingBox") or o.get("bbox") or [0.0, 0.0, 0.0, 0.0]
        ts = float(o.get("timestamp", fi / max(1.0, fps)) or (fi / max(1.0, fps)))
        by_frame[fi].append(
            DetectionRecord(
                frame_id=str(fi),
                class_name=str(o.get("class") or o.get("category") or "object"),
                confidence=float(o.get("confidence", 0.0) or 0.0),
                bbox=[float(v) for v in bbox[:4]],
                timestamp=ts,
            )
        )

    cap = cv2.VideoCapture(str(video_path)) if video_path and Path(video_path).is_file() else None
    if cap is not None and cap.isOpened():
        vw = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)) or img_width
        vh = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)) or img_height
    else:
        vw, vh = img_width, img_height

    motion_est = CameraMotionEstimator(target_width=480) if cap is not None else None
    tracker = ByteTrackAdapter(max_missed_frames=6, iou_threshold=0.25)
    camera_motions: dict[int, CameraMotion] = {}
    tracked_records: list[DetectionRecord] = []
    filtered_in = 0
    filtered_out = 0

    for fi in sorted(by_frame.keys()):
        raw_list = by_frame[fi]
        filtered_in += len(raw_list)
        kept = filter_aerial_detections(raw_list, vw, vh)
        filtered_out += len(kept)
        motion = None
        if cap is not None and motion_est is not None:
            cap.set(cv2.CAP_PROP_POS_FRAMES, fi)
            ok, frame = cap.read()
            if ok:
                motion = motion_est.estimate(frame, exclude_boxes=[r.bbox for r in kept])
                camera_motions[fi] = motion
        tracked_records.extend(tracker.update_frame(kept, camera_motion=motion))

    if cap is not None:
        cap.release()

    stitched_count = 0
    if tracked_records:
        tracked_records, stitched_count = stitch_tracklets(
            tracked_records,
            camera_motions_by_frame=camera_motions or None,
            max_gap_seconds=stitch_max_gap_s,
            max_spatial_distance=stitch_max_dist_px,
        )

    hit_counts = Counter(r.track_id for r in tracked_records if r.track_id)
    valid_ids = {tid for tid, c in hit_counts.items() if c >= min_track_hits}
    final_records = [r for r in tracked_records if r.track_id in valid_ids]
    final_records = apply_track_majority_vote(final_records)

    stats = {
        "raw_obs": filtered_in,
        "after_sanity_filter": filtered_out,
        "after_min_hits": len(final_records),
        "raw_tracks": len(hit_counts),
        "stitched_merges": stitched_count,
        "dropped_short_tracks": len(hit_counts) - len(valid_ids),
        "final_tracks": len({r.track_id for r in final_records if r.track_id}),
    }
    return final_records, stats
