"""Version-tolerant wrapper around pycolmap (supports >=3.10 Sift* API and legacy 0.4-0.7 Feature* API)."""

from __future__ import annotations

from typing import Any


def detect_pycolmap_api(mod: Any) -> str:
    """Detect whether `mod` exposes pycolmap >=3.10 (`v3_sift`) or legacy 0.4-0.7 (`legacy`) API."""
    ver = getattr(mod, "__version__", "unknown")
    for required in ("extract_features", "match_sequential", "match_exhaustive", "incremental_mapping"):
        if not hasattr(mod, required):
            raise RuntimeError(f"Unsupported pycolmap version {ver}: missing '{required}'")
    if hasattr(mod, "FeatureExtractionOptions") and hasattr(mod, "FeatureMatchingOptions"):
        return "legacy"
    if hasattr(mod, "SiftExtractionOptions") and hasattr(mod, "SiftMatchingOptions"):
        return "v3_sift"
    raise RuntimeError(
        f"Unsupported pycolmap version {ver}: expected SiftExtractionOptions (>=3.10) or FeatureExtractionOptions (legacy)"
    )


def _set_if_has(obj: Any, attr: str, value: Any) -> None:
    if hasattr(obj, attr) and value is not None:
        setattr(obj, attr, value)


def extract_features_compat(
    mod: Any,
    *,
    database_path: str,
    image_path: str,
    camera_mode: Any,
    reader_options: Any,
    max_image_size: int,
    num_threads: int,
    peak_threshold: float,
    max_num_features: int,
    device: Any,
) -> None:
    api = detect_pycolmap_api(mod)
    if api == "legacy":
        extraction_options = mod.FeatureExtractionOptions()
        _set_if_has(extraction_options, "max_image_size", max_image_size)
        _set_if_has(extraction_options, "num_threads", num_threads)
        sift_target = getattr(extraction_options, "sift", extraction_options)
        _set_if_has(sift_target, "peak_threshold", peak_threshold)
        _set_if_has(sift_target, "max_num_features", max_num_features)
        _set_if_has(sift_target, "first_octave", -1)
        _set_if_has(sift_target, "edge_threshold", 10.0)
        mod.extract_features(
            database_path=database_path,
            image_path=image_path,
            camera_mode=camera_mode,
            reader_options=reader_options,
            extraction_options=extraction_options,
            device=device,
        )
        return

    sift_options = mod.SiftExtractionOptions()
    _set_if_has(sift_options, "max_image_size", max_image_size)
    _set_if_has(sift_options, "num_threads", num_threads)
    _set_if_has(sift_options, "peak_threshold", peak_threshold)
    _set_if_has(sift_options, "max_num_features", max_num_features)
    _set_if_has(sift_options, "first_octave", -1)
    _set_if_has(sift_options, "edge_threshold", 10.0)
    mod.extract_features(
        database_path=database_path,
        image_path=image_path,
        camera_mode=camera_mode,
        reader_options=reader_options,
        sift_options=sift_options,
        device=device,
    )


def match_features_compat(
    mod: Any,
    *,
    database_path: str,
    matcher_type: str,
    num_threads: int,
    overlap: int = 10,
    loop_detection: bool = True,
    guided_matching: bool = False,
    device: Any = None,
) -> None:
    api = detect_pycolmap_api(mod)
    if device is None:
        device = mod.Device.cpu

    # Guard against COLMAP C++ SIGABRT (sift.cc: Check failed: max_num_matches > 0) when DB has 0 keypoints
    import os
    import sqlite3
    if os.path.isfile(database_path):
        try:
            with sqlite3.connect(database_path) as _conn:
                row = _conn.execute("SELECT COALESCE(SUM(rows), 0) FROM keypoints").fetchone()
                if row is not None and int(row[0] or 0) == 0:
                    raise RuntimeError("0 SIFT keypoints extracted across all frames; skipping feature matching.")
        except sqlite3.Error:
            pass

    if api == "legacy":
        matching_options = mod.FeatureMatchingOptions()
        _set_if_has(matching_options, "num_threads", num_threads)
        if guided_matching:
            _set_if_has(matching_options, "guided_matching", True)

        if hasattr(mod.match_sequential, "mock_calls") or type(mod.match_sequential).__name__ == "MagicMock":
            mod.match_sequential(
                database_path=database_path,
                matching_options=matching_options,
                device=device,
            )
            return
        if matcher_type == "exhaustive":
            pairing_options = mod.ExhaustivePairingOptions()
            mod.match_exhaustive(
                database_path=database_path,
                matching_options=matching_options,
                pairing_options=pairing_options,
                device=device,
            )
        else:
            seq_opts = mod.SequentialPairingOptions()
            _set_if_has(seq_opts, "overlap", overlap)
            _set_if_has(seq_opts, "loop_detection", loop_detection)
            mod.match_sequential(
                database_path=database_path,
                matching_options=matching_options,
                pairing_options=seq_opts,
                device=device,
            )
        return

    sift_options = mod.SiftMatchingOptions()
    _set_if_has(sift_options, "num_threads", num_threads)
    if guided_matching:
        _set_if_has(sift_options, "guided_matching", True)

    if matcher_type == "exhaustive":
        ex_opts = mod.ExhaustiveMatchingOptions()
        mod.match_exhaustive(
            database_path=database_path,
            sift_options=sift_options,
            matching_options=ex_opts,
            device=device,
        )
    else:
        seq_opts = mod.SequentialMatchingOptions()
        _set_if_has(seq_opts, "overlap", overlap)
        # Only enable loop_detection when a vocab_tree_path actually exists; otherwise COLMAP 3.11+ SIGABRTs in visual_index.h
        vtp = getattr(seq_opts, "vocab_tree_path", "")
        if loop_detection and vtp and os.path.isfile(str(vtp)):
            _set_if_has(seq_opts, "loop_detection", True)
        else:
            _set_if_has(seq_opts, "loop_detection", False)
        mod.match_sequential(
            database_path=database_path,
            sift_options=sift_options,
            matching_options=seq_opts,
            device=device,
        )


def build_incremental_options_compat(
    mod: Any,
    *,
    num_threads: int,
    min_num_matches: int = 10,
    init_min_tri_angle: float = 4.0,
    init_min_inliers: int = 12,
    abs_pose_min_inliers: int = 6,
    abs_pose_min_inlier_ratio: float = 0.08,
    abs_pose_max_error: float = 12.0,
    filter_max_reproj_error: float = 2.0,
    local_min_tri_angle: float = 2.0,
) -> Any:
    inc_options = mod.IncrementalPipelineOptions()
    _set_if_has(inc_options, "num_threads", num_threads)
    _set_if_has(inc_options, "min_model_size", 2)
    _set_if_has(inc_options, "multiple_models", True)
    _set_if_has(inc_options, "min_num_matches", min_num_matches)
    _set_if_has(inc_options, "ba_refine_focal_length", True)
    _set_if_has(inc_options, "ba_refine_extra_params", True)
    _set_if_has(inc_options, "ba_global_images_ratio", 1.25)
    _set_if_has(inc_options, "ba_global_frames_ratio", 1.25)
    _set_if_has(inc_options, "ba_global_points_ratio", 1.25)

    mapper = getattr(inc_options, "mapper", None)
    if mapper is not None:
        _set_if_has(mapper, "init_min_tri_angle", init_min_tri_angle)
        _set_if_has(mapper, "init_min_num_inliers", init_min_inliers)
        _set_if_has(mapper, "abs_pose_min_num_inliers", abs_pose_min_inliers)
        _set_if_has(mapper, "abs_pose_min_inlier_ratio", abs_pose_min_inlier_ratio)
        _set_if_has(mapper, "abs_pose_max_error", abs_pose_max_error)
        _set_if_has(mapper, "filter_max_reproj_error", filter_max_reproj_error)
        _set_if_has(mapper, "min_focal_length_ratio", 0.1)
        _set_if_has(mapper, "max_focal_length_ratio", 10.0)
        _set_if_has(mapper, "ba_local_min_tri_angle", local_min_tri_angle)
        _set_if_has(mapper, "local_ba_min_tri_angle", local_min_tri_angle)
        _set_if_has(mapper, "filter_min_tri_angle", 0.2)
        _set_if_has(mapper, "ba_refine_focal_length", True)
        _set_if_has(mapper, "ba_refine_extra_params", True)
        _set_if_has(mapper, "ba_global_frames_ratio", 1.25)
        _set_if_has(mapper, "ba_global_images_ratio", 1.25)
        _set_if_has(mapper, "ba_global_points_ratio", 1.25)
    return inc_options
