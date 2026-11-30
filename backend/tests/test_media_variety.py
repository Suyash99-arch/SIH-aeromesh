import functools
import subprocess
import pytest
from fastapi.testclient import TestClient

from backend import main
from backend.tests.conftest import REQUIRES_FFMPEG
from backend.video_ingest import get_ffmpeg_bin


@functools.lru_cache(maxsize=1)
def _available_encoders(ffmpeg_bin: str) -> str:
    res = subprocess.run([ffmpeg_bin, "-hide_banner", "-encoders"], capture_output=True, text=True, check=False)
    return res.stdout or ""


def _pick_vcodec(ffmpeg_bin: str, candidates: tuple[str, ...]) -> str:
    encoders = _available_encoders(ffmpeg_bin)
    for codec in candidates:
        if f" {codec} " in encoders:
            return codec
    return candidates[0]


@REQUIRES_FFMPEG
@pytest.mark.parametrize(
    "label,size,fps,ext,audio,vcodec_candidates",
    [
        ("1080p_30_audio_mp4", "1920x1080", "30", ".mp4", True, ("libx264", "mpeg4")),
        ("portrait_30_noaudio_mp4", "1080x1920", "30", ".mp4", False, ("libx264", "mpeg4")),
        ("4_3_640x480_mp4", "640x480", "30", ".mp4", False, ("libx264", "mpeg4")),
        ("odd_1279x719_mov", "1279x719", "30", ".mov", False, ("mjpeg", "mpeg4")),
        ("60fps_720p_mp4", "1280x720", "60", ".mp4", False, ("libx264", "mpeg4")),
        ("webm_vp8", "640x480", "30", ".webm", False, ("libvpx", "libvpx-vp9")),
    ],
)
def test_video_variety_upload_range_and_endpoints(tmp_path, monkeypatch, label, size, fps, ext, audio, vcodec_candidates):
    ffmpeg_bin = get_ffmpeg_bin()
    vcodec = _pick_vcodec(ffmpeg_bin, vcodec_candidates)
    video_file = tmp_path / f"{label}{ext}"
    cmd = [
        ffmpeg_bin, "-y",
        "-f", "lavfi", "-i", f"testsrc=duration=1.2:size={size}:rate={fps}",
    ]
    if audio:
        cmd += ["-f", "lavfi", "-i", "sine=frequency=440:duration=1.2"]
    cmd += ["-c:v", vcodec]
    if vcodec == "libx264":
        cmd += ["-pix_fmt", "yuv420p", "-movflags", "+faststart"]
    if audio:
        cmd += ["-c:a", "aac", "-shortest"]
    cmd.append(str(video_file))
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    monkeypatch.setenv("PIPELINE_ENABLED", "false")
    monkeypatch.setenv("PIPELINE_MODE", "light")
    client = TestClient(main.app)

    create = client.post("/api/v1/missions", params={"name": f"Variety {label}", "mission_type": "single-pass"})
    assert create.status_code == 200
    mid = create.json()["mission"]["id"]

    with video_file.open("rb") as f:
        up = client.post(
            f"/api/v1/missions/{mid}/upload/chunk",
            params={"chunk_index": 0, "total_chunks": 1, "upload_id": f"var_{label}", "filename": video_file.name},
            files={"chunk": (video_file.name, f.read(), "application/octet-stream")},
        )
    assert up.status_code == 200, up.text

    rng = client.get(f"/api/v1/missions/{mid}/video", headers={"Range": "bytes=0-511"})
    assert rng.status_code == 206
    assert rng.headers.get("content-type", "").startswith("video/")

    ee = client.get(f"/api/v1/missions/{mid}/entry-exit")
    assert ee.status_code == 200

    mesh = client.get(f"/api/v1/missions/{mid}/reconstruction/mesh")
    assert mesh.status_code in (200, 404)
    if mesh.status_code == 404:
        assert "reason" in mesh.json()

    pc = client.get(f"/api/v1/missions/{mid}/reconstruction/pointcloud")
    assert pc.status_code in (200, 404)
    if pc.status_code == 404:
        assert "reason" in pc.json()
