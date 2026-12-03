import os
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Iterable

from .model_registry import ModelRecord, ModelRegistry
from .pipeline_config import (
    CLASS_CONFIDENCE_THRESHOLDS,
    DETECTION_MAX_AREA_RATIO,
    DETECTION_MAX_ASPECT_RATIO,
    DETECTION_MIN_AREA_RATIO,
    DETECTION_MIN_BOX_PX,
    ENABLE_SKY_CONTEXT_FILTER,
    SKY_FILTER_EXEMPT_CLASSES,
    SKY_FILTER_MAX_AREA_RATIO,
    SKY_FILTER_MAX_CONF,
    SKY_RING_THRESHOLD,
)

DEFAULT_DETECTION_CONFIDENCE = float(os.getenv("DETECTION_CONFIDENCE", "0.35"))
DEFAULT_DETECTION_IOU = float(os.getenv("DETECTION_IOU", "0.7"))
DEFAULT_DETECTION_SAMPLE_FPS = float(os.getenv("DETECTION_SAMPLE_FPS", "2.0"))
DEFAULT_DETECTION_IMGSZ = int(os.getenv("DETECTION_IMGSZ", "1280"))
DEFAULT_TILE_IOU = float(os.getenv("DETECTION_TILE_IOU", "0.5"))
DEFAULT_TILE_OVERLAP = float(os.getenv("DETECTION_TILE_OVERLAP", "0.15"))


def _is_surrounded_by_sky(
    frame: Any,
    x1: float,
    y1: float,
    x2: float,
    y2: float,
    sky_ring_threshold: float = SKY_RING_THRESHOLD,
) -> bool:
    """Return True if >= sky_ring_threshold of the expanded ring around a bbox is open sky."""
    import cv2
    import numpy as np

    h, w = frame.shape[:2]
    pad = max(6, int(0.35 * max(x2 - x1, y2 - y1)))
    rx1, ry1 = max(0, int(x1) - pad), max(0, int(y1) - pad)
    rx2, ry2 = min(w, int(x2) + pad), min(h, int(y2) + pad)
    if rx2 - rx1 < 8 or ry2 - ry1 < 8:
        return False
    patch = frame[ry1:ry2, rx1:rx2]
    mask = np.ones((ry2 - ry1, rx2 - rx1), dtype=bool)
    ix1, iy1 = max(0, int(x1) - rx1), max(0, int(y1) - ry1)
    ix2, iy2 = max(0, int(x2) - rx1), max(0, int(y2) - ry1)
    mask[iy1:iy2, ix1:ix2] = False
    ring_bgr = patch[mask]
    if len(ring_bgr) < 20:
        return False
    hsv = cv2.cvtColor(ring_bgr.reshape(-1, 1, 3), cv2.COLOR_BGR2HSV).reshape(-1, 3)
    blue_sky = (hsv[:, 0] >= 85) & (hsv[:, 0] <= 135) & (hsv[:, 1] >= 40) & (hsv[:, 2] >= 120)
    bright_overcast = (hsv[:, 1] <= 35) & (hsv[:, 2] >= 200)
    sky_ratio = float(np.mean(blue_sky | bright_overcast))
    return sky_ratio >= sky_ring_threshold


def filter_aerial_detections(
    records: Iterable["DetectionRecord"],
    img_width: int,
    img_height: int,
    min_box_px: float = DETECTION_MIN_BOX_PX,
    max_area_ratio: float = DETECTION_MAX_AREA_RATIO,
    min_area_ratio: float = DETECTION_MIN_AREA_RATIO,
    max_aspect_ratio: float = DETECTION_MAX_ASPECT_RATIO,
    frame: Any = None,
    enable_sky_filter: bool = ENABLE_SKY_CONTEXT_FILTER,
) -> list["DetectionRecord"]:
    """Apply class-aware confidence thresholds, size/aspect sanity, and conservative sky-context filters."""
    img_area = float(max(1, img_width * img_height))
    kept: list[DetectionRecord] = []
    for r in records:
        cls_key = (r.class_name or "").strip().lower()
        min_conf = CLASS_CONFIDENCE_THRESHOLDS.get(cls_key, DEFAULT_DETECTION_CONFIDENCE)
        if float(r.confidence) < min_conf:
            continue
        x1, y1, x2, y2 = [float(v) for v in r.bbox[:4]]
        bw = max(0.0, x2 - x1)
        bh = max(0.0, y2 - y1)
        if bw < min_box_px or bh < min_box_px:
            continue
        area = bw * bh
        area_ratio = area / img_area
        if area_ratio < min_area_ratio or area_ratio > max_area_ratio:
            continue
        aspect = max(bw / max(bh, 1e-6), bh / max(bw, 1e-6))
        if aspect > max_aspect_ratio:
            continue
        if (
            enable_sky_filter
            and frame is not None
            and cls_key not in SKY_FILTER_EXEMPT_CLASSES
            and (float(r.confidence) < SKY_FILTER_MAX_CONF or area_ratio < SKY_FILTER_MAX_AREA_RATIO)
            and _is_surrounded_by_sky(frame, x1, y1, x2, y2)
        ):
            continue
        kept.append(r)
    return kept


@dataclass(frozen=True)
class DetectionRecord:
    frame_id: str
    class_name: str
    confidence: float
    bbox: list[float]
    timestamp: float
    track_id: str | None = None


def calculate_frame_interval(fps: float, sample_fps: float = DEFAULT_DETECTION_SAMPLE_FPS) -> int:
    """Calculate frame stride/interval from video FPS and target sampling FPS."""
    if fps <= 0:
        return 1
    safe_sample_fps = max(0.1, float(sample_fps))
    return max(1, round(float(fps) / safe_sample_fps))


ROAD_SCENE_CLASSES: frozenset[str] = frozenset({
    "car",
    "motorcycle",
    "bus",
    "truck",
    "bicycle",
    "person",
    "pedestrian",
    "people",
    "van",
    "motor",
    "tricycle",
    "awning-tricycle",
    "vehicle",
})

SCENE_PROFILES: dict[str, frozenset[str] | None] = {
    "all": None,
    "default": None,
    "road": ROAD_SCENE_CLASSES,
    "terrestrial_road": ROAD_SCENE_CLASSES,
    "rail": frozenset({"train", "person", "car", "truck"}),
    "maritime": frozenset({"boat", "ship", "vessel", "person"}),
    "aerial": frozenset({"airplane"}),
}


def resolve_allowed_classes(
    scene_profile: str | None = None,
    allowed_classes: Iterable[str] | None = None,
) -> set[str] | None:
    """Resolve allowed classes set from explicit list or named scene profile.

    If neither is specified, returns None (all classes permitted, preserving default behavior).
    """
    if allowed_classes is not None:
        return set(allowed_classes)
    if scene_profile:
        profile_key = str(scene_profile).strip().lower()
        if profile_key in SCENE_PROFILES:
            profile_set = SCENE_PROFILES[profile_key]
            return set(profile_set) if profile_set is not None else None
        raise ValueError(
            f"Unknown scene_profile '{scene_profile}'. Supported profiles: {list(SCENE_PROFILES.keys())}"
        )
    return None



def generate_tiles(
    img_width: int,
    img_height: int,
    rows: int = 2,
    cols: int = 2,
    overlap: float = 0.15,
) -> list[tuple[int, int, int, int]]:
    """Generate (x1, y1, x2, y2) bounding coordinates for overlapping tiles spanning an image."""
    def get_1d_intervals(length: int, count: int, ov: float) -> list[tuple[int, int]]:
        if count <= 1 or length <= 0:
            return [(0, length)]
        safe_ov = max(0.0, min(0.5, float(ov)))
        s = length / (count - (count - 1) * safe_ov)
        tile_size = int(round(s))
        step = s * (1.0 - safe_ov)
        intervals = []
        for i in range(count):
            if i == count - 1:
                start = max(0, length - tile_size)
                end = length
            else:
                start = int(round(i * step))
                end = min(length, start + tile_size)
            intervals.append((start, end))
        return intervals

    x_intervals = get_1d_intervals(img_width, cols, overlap)
    y_intervals = get_1d_intervals(img_height, rows, overlap)

    tiles = []
    for y1, y2 in y_intervals:
        for x1, x2 in x_intervals:
            tiles.append((x1, y1, x2, y2))
    return tiles


def _compute_bbox_iou(b1: list[float], b2: list[float]) -> float:
    ix1 = max(b1[0], b2[0])
    iy1 = max(b1[1], b2[1])
    ix2 = min(b1[2], b2[2])
    iy2 = min(b1[3], b2[3])
    inter = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)
    if inter <= 0.0:
        return 0.0
    a1 = max(0.0, b1[2] - b1[0]) * max(0.0, b1[3] - b1[1])
    a2 = max(0.0, b2[2] - b2[0]) * max(0.0, b2[3] - b2[1])
    union = a1 + a2 - inter
    return inter / union if union > 0.0 else 0.0


def suppress_tile_duplicates(
    records: list[DetectionRecord],
    iou_threshold: float = 0.5,
    class_agnostic: bool = True,
) -> tuple[list[DetectionRecord], int]:
    """Suppress duplicate detections across tile overlaps using confidence-aware NMS.

    When class_agnostic=True, overlapping boxes of different classes (e.g. car vs van)
    with IoU >= max(iou_threshold, 0.6) are also merged, keeping the higher-confidence box.
    """
    if len(records) <= 1:
        return list(records), 0

    sorted_records = sorted(records, key=lambda r: r.confidence, reverse=True)
    kept: list[DetectionRecord] = []
    suppressed_count = 0
    cross_class_thresh = max(float(iou_threshold), 0.6)

    for candidate in sorted_records:
        is_dup = False
        for k in kept:
            iou = _compute_bbox_iou(k.bbox, candidate.bbox)
            if k.class_name == candidate.class_name and iou >= iou_threshold:
                is_dup = True
            elif class_agnostic and iou >= cross_class_thresh:
                is_dup = True
            if is_dup:
                suppressed_count += 1
                break
        if not is_dup:
            kept.append(candidate)

    return kept, suppressed_count


def map_detection_frame_index(timestamp_s: float, video_fps: float, total_frames: int) -> int:
    """Map a detection timestamp onto the exact frame index of a proxy/transcoded video."""
    if video_fps <= 0 or total_frames <= 0:
        return 0
    idx = int(round(max(0.0, float(timestamp_s)) * float(video_fps)))
    return max(0, min(int(total_frames) - 1, idx))


class DetectionService:
    def __init__(self, registry: ModelRegistry | None = None, model: Any = None):
        self.registry = registry or ModelRegistry()
        self.model = model
        self.record: ModelRecord | None = None
        self.last_tile_duplicates_suppressed: int = 0

    def _get_model(self):
        if self.model is None:
            self.record = self.registry.require_available()
            from ultralytics import YOLO
            self.model = YOLO(self.record.path)
        return self.model

    def detect_frame(
        self,
        frame: Any,
        frame_id: str,
        timestamp: float = 0.0,
        confidence: float | None = None,
        iou: float | None = None,
        classes: set[str] | None = None,
        tile_inference: bool = False,
        tile_rows: int = 2,
        tile_cols: int = 2,
        tile_overlap: float = DEFAULT_TILE_OVERLAP,
        tile_iou: float = DEFAULT_TILE_IOU,
        imgsz: int | None = None,
    ) -> list[DetectionRecord]:
        if frame is None:
            raise ValueError("INVALID_FRAME")
        model = self._get_model()
        target_imgsz = imgsz or DEFAULT_DETECTION_IMGSZ

        if not tile_inference:
            kwargs = {"conf": confidence, "iou": iou, "imgsz": target_imgsz, "verbose": False}
            result = model(frame, **{key: value for key, value in kwargs.items() if value is not None})[0]
            return self._normalize(result, frame_id, timestamp, classes, confidence)

        if not hasattr(frame, "shape"):
            raise ValueError("TILE_INFERENCE_REQUIRES_ARRAY")

        h, w = frame.shape[:2]
        tiles = [(0, 0, w, h)] + generate_tiles(w, h, rows=tile_rows, cols=tile_cols, overlap=tile_overlap)
        all_raw_records: list[DetectionRecord] = []

        for tx1, ty1, tx2, ty2 in tiles:
            tile = frame[ty1:ty2, tx1:tx2]
            kwargs = {"conf": confidence, "iou": iou, "imgsz": target_imgsz, "verbose": False}
            result = model(tile, **{key: value for key, value in kwargs.items() if value is not None})[0]
            tile_records = self._normalize(result, frame_id, timestamp, classes, confidence)
            del tile

            for rec in tile_records:
                remapped_bbox = [
                    round(max(0.0, min(float(w), rec.bbox[0] + tx1)), 4),
                    round(max(0.0, min(float(h), rec.bbox[1] + ty1)), 4),
                    round(max(0.0, min(float(w), rec.bbox[2] + tx1)), 4),
                    round(max(0.0, min(float(h), rec.bbox[3] + ty1)), 4),
                ]
                all_raw_records.append(
                    DetectionRecord(
                        frame_id=rec.frame_id,
                        class_name=rec.class_name,
                        confidence=rec.confidence,
                        bbox=remapped_bbox,
                        timestamp=rec.timestamp,
                    )
                )

        kept_records, suppressed = suppress_tile_duplicates(all_raw_records, iou_threshold=tile_iou)
        self.last_tile_duplicates_suppressed = suppressed
        return kept_records

    def detect_video(
        self,
        video_path: Path,
        sample_fps: float = DEFAULT_DETECTION_SAMPLE_FPS,
        confidence: float = DEFAULT_DETECTION_CONFIDENCE,
        iou: float = DEFAULT_DETECTION_IOU,
        classes: set[str] | None = None,
        scene_profile: str | None = None,
        tile_inference: bool = False,
        tile_rows: int = 2,
        tile_cols: int = 2,
        tile_overlap: float = DEFAULT_TILE_OVERLAP,
        tile_iou: float = DEFAULT_TILE_IOU,
        imgsz: int = DEFAULT_DETECTION_IMGSZ,
    ) -> list[DetectionRecord]:
        import cv2
        capture = cv2.VideoCapture(str(video_path))
        if not capture.isOpened():
            raise ValueError("INVALID_VIDEO")
        fps = float(capture.get(cv2.CAP_PROP_FPS) or 0.0)
        if fps <= 0:
            capture.release()
            raise ValueError("INVALID_VIDEO")
        interval = calculate_frame_interval(fps, sample_fps)
        effective_classes = resolve_allowed_classes(scene_profile, classes)
        records: list[DetectionRecord] = []
        frame_number = 0
        while True:
            ok, frame = capture.read()
            if not ok:
                break
            if frame_number % interval == 0:
                records.extend(
                    self.detect_frame(
                        frame,
                        str(frame_number),
                        frame_number / fps,
                        confidence,
                        iou,
                        effective_classes,
                        tile_inference=tile_inference,
                        tile_rows=tile_rows,
                        tile_cols=tile_cols,
                        tile_overlap=tile_overlap,
                        tile_iou=tile_iou,
                    )
                )
            frame_number += 1
        capture.release()
        return records

    @staticmethod
    def _normalize(result: Any, frame_id: str, timestamp: float, classes: set[str] | None, confidence_threshold: float | None = None) -> list[DetectionRecord]:
        names = getattr(result, "names", {})
        records = []
        for box in getattr(result, "boxes", []):
            class_id = int(DetectionService._scalar(box.cls[0]))
            class_name = str(names[class_id] if isinstance(names, dict) else names[class_id])
            confidence = float(DetectionService._scalar(box.conf[0]))
            if confidence_threshold is not None and confidence < confidence_threshold:
                continue
            if classes is not None and class_name not in classes:
                continue
            raw_bbox = box.xyxy[0]
            bbox = raw_bbox.tolist() if hasattr(raw_bbox, "tolist") else raw_bbox
            records.append(DetectionRecord(frame_id, class_name, confidence, [round(float(value), 4) for value in bbox], timestamp))
        return records

    @staticmethod
    def _scalar(value: Any) -> Any:
        while isinstance(value, (list, tuple)):
            value = value[0]
        if hasattr(value, "item"):
            return value.item()
        return value

    @staticmethod
    def serialize(records: Iterable[DetectionRecord]) -> list[dict[str, Any]]:
        return [asdict(record) for record in records]
