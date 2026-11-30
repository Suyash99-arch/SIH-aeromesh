import cv2
import numpy as np

from backend import reconstruction
from backend.reconstruction import extract_frames_with_quality


def _make_pan_video(path, w: int, h: int, n_frames: int = 36):
    fourcc = cv2.VideoWriter_fourcc(*"mp4v")
    writer = cv2.VideoWriter(str(path), fourcc, 24.0, (w, h))
    rng = np.random.default_rng(7)
    bg = np.full((h + 120, w + 240, 3), (60, 70, 80), dtype=np.uint8)
    for _ in range(250):
        px, py = int(rng.integers(0, w + 220)), int(rng.integers(0, h + 100))
        cv2.circle(bg, (px, py), 4, (220, 220, 220), -1)
    for i in range(n_frames):
        # First 10 frames static hover, then smooth pan
        dx = 0 if i < 10 else (i - 10) * 6
        frame = bg[40 : 40 + h, 20 + dx : 20 + dx + w]
        writer.write(frame)
    writer.release()


def test_extract_frames_with_quality_handles_portrait_and_odd_sizes(tmp_path, monkeypatch):
    monkeypatch.setattr(reconstruction, "MISSIONS_DIR", tmp_path / "missions")
    monkeypatch.setattr(reconstruction, "DATA_DIR", tmp_path / "data")
    (tmp_path / "missions").mkdir(parents=True, exist_ok=True)
    (tmp_path / "data").mkdir(parents=True, exist_ok=True)

    for label, w, h in [("portrait", 360, 640), ("odd", 641, 481)]:
        vid = tmp_path / f"{label}.mp4"
        _make_pan_video(vid, w, h, n_frames=36)
        res = extract_frames_with_quality(vid, f"m_{label}", max_frames=12)
        assert res["success"] is True
        assert res["selected_count"] >= 3
        first_img = cv2.imread(res["selected_frames"][0]["path"])
        assert first_img is not None
        ih, iw = first_img.shape[:2]
        # Aspect ratio preserved within 2%
        assert abs((iw / ih) - (w / h)) < 0.03
