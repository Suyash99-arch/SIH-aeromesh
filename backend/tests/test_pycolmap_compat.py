from types import SimpleNamespace
import subprocess

import pytest

from backend.pycolmap_compat import (
    build_incremental_options_compat,
    detect_pycolmap_api,
    extract_features_compat,
    match_features_compat,
)


def _make_fake_legacy():
    calls = []

    class FeatureExtractionOptions:
        def __init__(self):
            self.sift = SimpleNamespace()

    class FeatureMatchingOptions:
        pass

    class SequentialPairingOptions:
        pass

    class ExhaustivePairingOptions:
        pass

    return SimpleNamespace(
        __version__="0.6.1",
        Device=SimpleNamespace(cpu="cpu"),
        FeatureExtractionOptions=FeatureExtractionOptions,
        FeatureMatchingOptions=FeatureMatchingOptions,
        SequentialPairingOptions=SequentialPairingOptions,
        ExhaustivePairingOptions=ExhaustivePairingOptions,
        extract_features=lambda **kw: calls.append(("extract", kw)),
        match_sequential=lambda **kw: calls.append(("match_seq", kw)),
        match_exhaustive=lambda **kw: calls.append(("match_ex", kw)),
        incremental_mapping=lambda **kw: calls.append(("map", kw)),
        calls=calls,
    )


def _make_fake_v3():
    calls = []

    class SiftExtractionOptions:
        pass

    class SiftMatchingOptions:
        pass

    class SequentialMatchingOptions:
        pass

    class ExhaustiveMatchingOptions:
        pass

    return SimpleNamespace(
        __version__="3.11.1",
        Device=SimpleNamespace(cpu="cpu"),
        SiftExtractionOptions=SiftExtractionOptions,
        SiftMatchingOptions=SiftMatchingOptions,
        SequentialMatchingOptions=SequentialMatchingOptions,
        ExhaustiveMatchingOptions=ExhaustiveMatchingOptions,
        extract_features=lambda **kw: calls.append(("extract", kw)),
        match_sequential=lambda **kw: calls.append(("match_seq", kw)),
        match_exhaustive=lambda **kw: calls.append(("match_ex", kw)),
        incremental_mapping=lambda **kw: calls.append(("map", kw)),
        calls=calls,
    )


def test_detect_and_call_legacy_and_v3_fakes():
    legacy = _make_fake_legacy()
    assert detect_pycolmap_api(legacy) == "legacy"
    extract_features_compat(
        legacy,
        database_path="db.sqlite",
        image_path="imgs",
        camera_mode="SINGLE",
        reader_options="ro",
        max_image_size=1280,
        num_threads=2,
        peak_threshold=0.0033,
        max_num_features=1024,
        device=legacy.Device.cpu,
    )
    match_features_compat(legacy, database_path="db.sqlite", matcher_type="sequential", num_threads=2)
    match_features_compat(legacy, database_path="db.sqlite", matcher_type="exhaustive", num_threads=2)
    assert "extraction_options" in legacy.calls[0][1]
    assert "pairing_options" in legacy.calls[1][1]
    assert "pairing_options" in legacy.calls[2][1]

    v3 = _make_fake_v3()
    assert detect_pycolmap_api(v3) == "v3_sift"
    extract_features_compat(
        v3,
        database_path="db.sqlite",
        image_path="imgs",
        camera_mode="SINGLE",
        reader_options="ro",
        max_image_size=1280,
        num_threads=2,
        peak_threshold=0.0033,
        max_num_features=1024,
        device=v3.Device.cpu,
    )
    match_features_compat(v3, database_path="db.sqlite", matcher_type="sequential", num_threads=2)
    match_features_compat(v3, database_path="db.sqlite", matcher_type="exhaustive", num_threads=2, guided_matching=True)
    assert "sift_options" in v3.calls[0][1]
    assert "sift_options" in v3.calls[1][1] and "matching_options" in v3.calls[1][1]
    assert "sift_options" in v3.calls[2][1] and "matching_options" in v3.calls[2][1]


def test_detect_unsupported_pycolmap_raises_clear_error():
    bad = SimpleNamespace(
        __version__="9.9.9",
        extract_features=lambda: None,
        match_sequential=lambda: None,
        match_exhaustive=lambda: None,
        incremental_mapping=lambda: None,
    )
    with pytest.raises(RuntimeError, match="9.9.9"):
        detect_pycolmap_api(bad)


def test_installed_pycolmap_wrapper_runs_extract_and_match(tmp_path):
    pycolmap = pytest.importorskip("pycolmap")
    api = detect_pycolmap_api(pycolmap)
    assert api in ("v3_sift", "legacy")

    # Generate 2 tiny textured frames so SIFT extraction + matching succeed cleanly
    import numpy as np
    from PIL import Image

    imgs_dir = tmp_path / "imgs"
    imgs_dir.mkdir()
    rng = np.random.default_rng(42)
    base = rng.integers(0, 255, (120, 160, 3), dtype=np.uint8)
    Image.fromarray(base).save(imgs_dir / "f0.jpg")
    Image.fromarray(np.roll(base, 5, axis=1)).save(imgs_dir / "f1.jpg")

    db_path = tmp_path / "test.db"
    ro = pycolmap.ImageReaderOptions()
    ro.camera_model = "SIMPLE_RADIAL"
    extract_features_compat(
        pycolmap,
        database_path=str(db_path),
        image_path=str(imgs_dir),
        camera_mode=pycolmap.CameraMode.SINGLE,
        reader_options=ro,
        max_image_size=320,
        num_threads=1,
        peak_threshold=0.0033,
        max_num_features=512,
        device=pycolmap.Device.cpu,
    )
    match_features_compat(
        pycolmap,
        database_path=str(db_path),
        matcher_type="exhaustive",
        num_threads=1,
        device=pycolmap.Device.cpu,
    )
    assert db_path.is_file() and db_path.stat().st_size > 0


def test_build_incremental_options_compat_for_legacy_and_v3():
    class LegacyMapper:
        def __init__(self):
            self.init_min_tri_angle = 0.0
            self.ba_local_min_tri_angle = 0.0
            self.ba_global_frames_ratio = 0.0

    class LegacyInc:
        def __init__(self):
            self.num_threads = 1
            self.min_num_matches = 15
            self.ba_global_frames_ratio = 0.0
            self.mapper = LegacyMapper()

    class V3Mapper:
        def __init__(self):
            self.init_min_tri_angle = 0.0
            self.local_ba_min_tri_angle = 0.0
            self.ba_global_images_ratio = 0.0

    class V3Inc:
        def __init__(self):
            self.num_threads = 1
            self.min_num_matches = 15
            self.ba_global_images_ratio = 0.0
            self.mapper = V3Mapper()

    legacy_mod = SimpleNamespace(IncrementalPipelineOptions=LegacyInc)
    opts_legacy = build_incremental_options_compat(
        legacy_mod, num_threads=3, min_num_matches=8, init_min_tri_angle=0.5, local_min_tri_angle=1.5
    )
    assert opts_legacy.num_threads == 3
    assert opts_legacy.min_num_matches == 8
    assert opts_legacy.ba_global_frames_ratio == 1.25
    assert opts_legacy.mapper.init_min_tri_angle == 0.5
    assert opts_legacy.mapper.ba_local_min_tri_angle == 1.5

    v3_mod = SimpleNamespace(IncrementalPipelineOptions=V3Inc)
    opts_v3 = build_incremental_options_compat(
        v3_mod, num_threads=4, min_num_matches=10, init_min_tri_angle=2.0, local_min_tri_angle=3.0
    )
    assert opts_v3.num_threads == 4
    assert opts_v3.min_num_matches == 10
    assert opts_v3.ba_global_images_ratio == 1.25
    assert opts_v3.mapper.init_min_tri_angle == 2.0
    assert opts_v3.mapper.local_ba_min_tri_angle == 3.0
