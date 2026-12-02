from backend.pipeline_config import COLMAP_EXHAUSTIVE_MAX_FRAMES, SFM_MIN_REGISTRATION_RATIO
from backend.reconstruction import _colmap_matcher_settings
from backend.status import MissionStatus, resolve_mission_status


def _base_mission():
    return {
        "status": "complete",
        "detections": {"observations": [{"class": "car"}]},
        "tracks": [{"track_id": "t1"}],
        "objects_3d": [{"id": "o1"}],
    }


def test_tier4_synthetic_proxy_is_never_marked_complete():
    mission = _base_mission()
    recon = {
        "status": "PARTIAL",
        "engine": "geometric_proxy_fallback",
        "tier_used": 4,
        "is_approximate": True,
        "quality_label": "Approximate / Proxy Geometry",
        "registered_cameras": 36,
        "total_images": 36,
        "sparse_point_count": 1573,
        "mesh": {"face_count": 1800},
    }
    st, _, reason, breakdown = resolve_mission_status(mission, reconstruction_data=recon)
    assert st == MissionStatus.PARTIAL
    assert breakdown["reconstruction"] == "PARTIAL"
    assert "Approximate / proxy geometry" in (reason or "")


def test_tier3_monocular_fallback_is_never_marked_complete():
    mission = _base_mission()
    recon = {
        "status": "PARTIAL",
        "engine": "depth_anything_monocular",
        "tier_used": 3,
        "is_approximate": True,
        "quality_label": "Approximate / Proxy Geometry",
        "registered_cameras": 24,
        "total_images": 24,
        "sparse_point_count": 240000,
        "mesh": {"face_count": 35000},
    }
    st, _, reason, breakdown = resolve_mission_status(mission, reconstruction_data=recon)
    assert st == MissionStatus.PARTIAL
    assert breakdown["reconstruction"] == "PARTIAL"
    assert "Approximate / proxy geometry" in (reason or "")


def test_low_registration_ratio_uses_configurable_threshold():
    mission = _base_mission()
    low_cams = max(1, int(20 * SFM_MIN_REGISTRATION_RATIO) - 1)
    recon_low = {
        "engine": "pycolmap_authoritative",
        "tier_used": 1,
        "registered_cameras": low_cams,
        "total_images": 20,
        "sparse_point_count": 500,
        "mesh": {"face_count": 1000},
    }
    st_low, _, reason_low, bd_low = resolve_mission_status(mission, reconstruction_data=recon_low)
    assert st_low == MissionStatus.PARTIAL
    assert bd_low["reconstruction"] == "PARTIAL"
    assert "approximate / proxy geometry" in (reason_low or "").lower()

    ok_cams = min(20, max(3, int(20 * SFM_MIN_REGISTRATION_RATIO) + 1))
    recon_ok = {
        "engine": "pycolmap_authoritative",
        "tier_used": 1,
        "registered_cameras": ok_cams,
        "total_images": 20,
        "sparse_point_count": 2500,
        "mesh": {"face_count": 50000},
    }
    st_ok, _, _, bd_ok = resolve_mission_status(mission, reconstruction_data=recon_ok)
    assert st_ok == MissionStatus.COMPLETE
    assert bd_ok["reconstruction"] == "COMPLETED"


def test_colmap_matcher_uses_exhaustive_for_short_sequences(monkeypatch):
    monkeypatch.delenv("COLMAP_MATCHER", raising=False)
    matcher_short, _, _ = _colmap_matcher_settings(min(30, COLMAP_EXHAUSTIVE_MAX_FRAMES))
    matcher_long, _, _ = _colmap_matcher_settings(COLMAP_EXHAUSTIVE_MAX_FRAMES + 15)
    assert matcher_short == "exhaustive"
    assert matcher_long == "sequential"


def test_publish_cli_uses_getpass_and_warns_on_password_flag(monkeypatch):
    import sys
    import warnings
    import scripts.publish_mission_to_cloud as pub

    called = {"getpass": 0, "published": False}

    def fake_getpass(prompt=""):
        called["getpass"] += 1
        return "secret-from-prompt"

    class FakeResp:
        def raise_for_status(self):
            return None

        def json(self):
            return {"access_token": "tok-123"}

    class FakeClient:
        def __init__(self, *a, **kw):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def post(self, *a, **kw):
            return FakeResp()

    monkeypatch.setattr(pub.getpass, "getpass", fake_getpass)
    monkeypatch.setattr(pub.httpx, "Client", FakeClient)
    monkeypatch.setattr(pub, "publish_mission", lambda *a, **kw: called.update({"published": True}) or {"ok": True})
    monkeypatch.delenv("AEROMESH_PUBLISH_TOKEN", raising=False)
    monkeypatch.delenv("AEROMESH_PUBLISH_PASSWORD", raising=False)

    monkeypatch.setattr(sys, "argv", ["publish_mission_to_cloud.py", "--mission-id", "m1", "--email", "u@example.com"])
    pub.main()
    assert called["getpass"] == 1
    assert called["published"] is True

    monkeypatch.setattr(sys, "argv", ["publish_mission_to_cloud.py", "--mission-id", "m1", "--email", "u@example.com", "--password", "cli-pw"])
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        pub.main()
    assert any("shell history" in str(w.message).lower() for w in caught)
