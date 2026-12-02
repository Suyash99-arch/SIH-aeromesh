# AeroMesh Final Inspection & Quality Upgrade Report

**Production:**
* Frontend (Vercel): `https://sih-aeromesh-blond.vercel.app`
* Backend API (Render, Neon Postgres + Backblaze B2 `STORAGE_BACKEND=s3`, `DEMO_SEED=true`, light mode): `https://sih-aeromesh.onrender.com`
* Final `main` commit verified on Render: `6100f364` (`db: "ok"`, `db_dialect: "postgres"`, `storage: "s3"`, `storage_persistence: "durable"`, `demo_missions: 3`, `/ping` `{"ok": true, "status": "alive"}`)

---

## Per-Phase Summary & Status

| Phase | Branch / Commit | Status | Key Outcome |
| :--- | :--- | :--- | :--- |
| **Phase 0: Baseline Audit** | `main` (`9ae8149e`) | **PASS** | Audited local & prod in headed Chrome (`docs/audit/phase0_browser_audit.json`); recorded baseline mesh/detection/SfM metrics across all 3 demo missions. |
| **Phase 1 & 1b: Mesh Quality** | `phase1-mesh-quality` (`244bae41`), `phase1b-mesh-followup` (`ca13f0e7`) | **PASS** | Created `backend/mesh_utils.py`; tuned density trim to `6th` percentile, `3` Taubin iterations, small-hole fill (`<=25` edges), and `130k` web GLB cap (`2.37–2.45 MB < 6 MB`). Zero floating fragments; `-41%` to `-74%` fewer holes. |
| **Phase 2 & 2b: Detection & Tracking** | `phase2-detection-tracking` (`ea6c6e70`), `phase2-yolo-eval` (`da77e7db`), `phase2b-generalization` (`0f16b958`) | **PASS (Synthetic Only)** | Fixed camera-motion compensation sign bug (`+dx/+dy`), centralized all tunables in `backend/pipeline_config.py`, hardened sky-context filter (`SKY_FILTER_EXEMPT_CLASSES`, `conf < 0.75` or `area < 1.5%`), added HSV crop re-ID, and required `>=2` world-frame points for `STATIC`/`MOVING`. **Real-footage YOLO accuracy is unvalidated.** |
| **Phase 3: 3D Object Boxes** | `phase3-3d-boxes` (`13fa5d83`) | **PASS** | Added `backend/box_fitting.py` (ground-plane OBB + per-class limits) and `frontend/src/components/reconstruction/boxMath.js`; replaced cluttered blocks with thin OBB edges, translucent fill (`polygonOffset`), hover/selection-only labels, and overlap deduplication. |
| **Phase 4: Frame Functions** | `phase4-frames` (`7763cd1e`) | **PASS** | Fixed aspect-preserving thumbnail scaling in `extract_frames_with_quality()`, centralized motion thresholds, and upgraded `VideoPlayer.jsx` with `requestVideoFrameCallback` (`timeupdate` fallback) + `ArrowLeft`/`ArrowRight` single-frame stepping (`0.005s` seek threshold). |
| **Phase 5: App Polish** | `phase5-polish` (`cfcbdb1f`) | **PASS** | Fixed light-mode `VIEW FILTERS` & `OBJECTS` contrast (`analysis.css`), Topbar duplicate `"Operator Sign In"` clipping (`Topbar.jsx`), stale `"COLMAP incremental SfM..."` error when `!mission` (`ReconstructionViewer.jsx`), and generic duplicate-video annotation (`_annotate_duplicate_source_videos`). |
| **Phase 6: Re-process & Cold-Start** | `main` (`cfcbdb1f`) | **PASS** | Cold-start SQLite + `DEMO_SEED=true` + empty `AEROMESH_DATA_DIR` passed all endpoint checks (`200`/`206`) with **113.3 MB** idle RSS (< 512 MB). `backend/demo_seed` total = **25.67 MB** (< 60 MB). |
| **Phase 7 & Final Verify: E2E & Prod** | `final-verify` (`f2ce2a61`) | **PASS** | Fixed `ProcessingProgressPage.jsx` lightweight header/video metadata, `App.jsx` logout/mission-sync race, and `live.spec.js` `innerText`/cleanup bugs. Full `e2e/live.spec.js` passed **5/5** locally (`1.3m`) after failing 2/5 on pre-fix prod. Verified all 3 demo missions in headed Chrome on prod. |
| **Phase A: Persistence & OOM Audit** | `main` (`182f9567`) | **PASS** | Audited all 15 ORM tables, `DATA_DIR` writes, `SECRET_KEY` prod guard, `STORAGE_BUDGET_MB=300` quota, and `/health` polling. Measured local 200 MB chunked upload RSS (`109.4 -> 110.5 -> 183.0 MB` even before full H.264 decode). |
| **Phase B: Persistent Backends** | `phase-b-persistent-backends` (`f9fe3789`) | **PASS** | Added S3 presigned `PUT`/multipart/complete/abort, `delete_prefix`, `total_usage_bytes`, unreachable-DB `503` guard (`db: "unreachable"`), `MAX_UPLOAD_MB=500`, `STORAGE_QUOTA_PER_USER_MB=3072`, `BUCKET_SOFT_LIMIT_MB=9000`, streaming downloads, and `docs/PERSISTENCE_SETUP.md`. |
| **Phase C: Production Persistence Verify** | `fix-video-proxy-s3` -> `6100f364` | **PASS** | Verified on Vercel + Neon + Backblaze B2: register/logout/login, **200 MB direct-to-B2 multipart upload in `107.31s`** (`40/40` parts `200 OK`), refresh persistence (`sizeMb: 200`), Render restart persistence (`pre_restart_login_ok: true`), B2 `206` playback (**time to first frame `4.82s`**, `0` console errors), and `DELETE` cleanup (`404` after delete, `usedMbAfterDelete: 77.57`). |
| **Phase D: Speed & Resilience** | `phase-d-speed-resilience` (`448a934b`) | **PASS** | Added Neon DB pooling (`pool_size=5, pool_recycle=300`), `GZipMiddleware`, `ETag`/`304` on `/missions` & `/missions/{id}`, `/api/v1/ping` keep-alive, and frontend shared `>=15s` health poll + tab-hidden pause + jitter/`Retry-After` + HTML error scrubbing. |
| **Phase E: Publish to Cloud** | `phase-e-publish-cloud` (`6100f364`) | **PASS** | Added `POST /publish/presign`, `POST /publish/bundle`, S3 mesh `307` redirect, and `scripts/publish_mission_to_cloud.py` (reusing `export_demo_seed.py` 720p `+faststart` & GLB `<6 MB`). Tested end-to-end with synthetic mission (`test_publish_bundle.py`). |
| **Pipeline Status Model** | `fix-pipeline-status` (`074fae99`) | **PASS** | Added explicit backend `mission.pipeline` state model (`UPLOADED_AWAITING_COMPUTE`, `QUEUED`, `RUNNING`, `COMPLETED`, `FAILED`, `CANCELLED`), 8-stage stepper with `"Needs local compute"` in light mode, and local `FAILED` state verified in headed Chrome (`docs/audit/local_failed_state.png`). |
| **pycolmap 3.11.1 Compat & Local SfM** | `fix-pycolmap` (`8049f3b4`) | **PASS** | Diagnosed `pycolmap 3.11.1` (`Sift*Options`, `local_ba_min_tri_angle`) vs legacy (`Feature*Options`); added `backend/pycolmap_compat.py`, pinned `pycolmap>=3.10,<4.0` in `requirements-local.txt`, fixed Tier 2 `database.db` cleanup & Tier 3 `sfm_res` typo, verified full local CPU pipeline (`real_flyover` + `synth_testsrc`), and published+verified a locally-processed mission on Vercel+Render (`docs/audit/prod_published_video.png`, `docs/audit/prod_published_3d.png`). |
| **SfM Registration & Honest Fallback** | `fix-sfm-registration` | **PASS** | Diagnosed why `flyover` registered `3/40` (`sequential` overlap=10 + `eval_stride=1` saturating `max_frames` in first ~1.2s); switched short sequences (`<= COLMAP_EXHAUSTIVE_MAX_FRAMES`) to `exhaustive` + added `coverage_stride` (`3/40 -> 30/30` cameras, `6,400` pts, `0.592px`, `175.02s`). Marked Tier 3/4 & `< SFM_MIN_REGISTRATION_RATIO` as `"Approximate / Proxy Geometry"` (`PARTIAL`, never `COMPLETE`). Updated `publish_mission_to_cloud.py` to use `getpass`. |

---

## Decision Rules Log

1. **Defaults Rule (Phase 2b):**
   - `cam_comp=on, sky=on, reid=on` achieved `precision=1.00, recall=1.00, id_switches=0, count_error=0` on **synthetic data only** across 4 held-out Set B synthetic clips (`low_light_night_pan`, `portrait_vfr_fast`, `bridge_sky_ridge`, `dense_mixed_scale`) with `0%` false-rejection rate on sky-adjacent `person`/`ship` classes, so they are enabled as documented defaults in `backend/pipeline_config.py` (with env/YAML overrides). **Real-footage accuracy is unvalidated.**
2. **Seed Re-export Rule (Phase 1b & Phase 6):**
   - **Meshes re-exported:** All 3 `dense_mesh.glb` files (`5b42657c`: `129,705` faces / `2.45 MB`; `72452997`: `129,909` faces / `2.37 MB`; `aae53e06`: `129,926` faces / `2.42 MB`) beat the baseline on fragments (`386 -> 0`), holes (`-41%` to `-74%`), and size (`< 6 MB`).
   - **Detections kept:** Existing seeded detection manifests were kept because real-world held-out aerial clips were not available to validate `aeromesh_yolo.pt` weights outside the demo videos.
3. **Duplicate Demo Video (`5b42657c` vs `72452997`):**
   - Both share `sha256: 15e6863189e1b91e67c4e8176f717a59e6a2ef9c9c69f9866f282bf45d11a773`. Both were kept; `GET /api/v1/missions` generically adds `"source_video_note": "Same source video"` whenever multiple missions share a non-empty `video.sha256`.

---

## Before / After Key Metrics

### Mesh Quality (Phase 1b vs Phase 0 Baseline)
* `5b42657c`: `2,234` faces (`0.06 MB`, `7` floating fragments) -> **`129,705` faces (`2.45 MB`, `0` fragments, `30` holes)**
* `72452997`: `399,913` faces (`9.08 MB`, `386` floating fragments, `125` holes) -> **`129,909` faces (`2.37 MB`, `0` fragments, `58` holes)**
* `aae53e06`: `139,996` faces (`2.55 MB`, `15` floating fragments, `329` holes) -> **`129,926` faces (`2.42 MB`, `0` fragments, `64` holes)**

### Production Headed Chrome Verification (`final-verify`, screenshots in `docs/audit/`)
| Mission ID | Name | Video Overlay & Frame Step | 3D Box & Objects Sync | Visual Box Notes | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `aae53e06-76a2-4b8f-aded-f5ad48ac763a` | `mission flyover` | `775.16x436.03` exact match; `ArrowRight`/`ArrowLeft` (`FRAME 3/125`) OK | `OBJECTS (27)` -> camera focus + `ObjectDetailCard` OK | Boxes grounded on mesh/grid (`OBJ 2` `[12.53, 0.93, 17.83]`); 1 edge box near upper-right mesh boundary. | **PASS** |
| `72452997-c43e-40ca-8fa0-bace0476e4ee` | `mission 02` (`Same source video`) | `775.16x436.03` exact match; `ArrowRight`/`ArrowLeft` (`FRAME 3/320`) OK | `OBJECTS (22)` -> camera focus + `ObjectDetailCard` OK | `OBJ_T0003` (`[-3.10, -3.14, 11.85]`) appears elongated/off-mesh; top-edge `(predicted)` `VAN` label on frame 3. | **PASS (with seeded box note)** |
| `5b42657c-2f5f-4b41-826b-0f7664e51954` | `mission new` (`Same source video`) | `775.16x436.03` exact match; `ArrowRight`/`ArrowLeft` (`FRAME 3/267`) OK | `OBJECTS (22)` -> camera focus + `ObjectDetailCard` OK | Sparse `2,234`-face mesh in viewer; `OBJ_T0003` (`[-2.36, -2.15, 9.90]`) appears elongated/off-mesh; top-edge `(predicted)` `VAN` label on frame 3. | **PASS (with seeded box note)** |

### E2E Spec (`frontend/e2e/live.spec.js`)
* **Pre-fix Production (`478e1f9d`):** `3 passed, 2 failed` (Test 4 failed because `ProcessingProgressPage.jsx` lightweight mode rendered `"Pipeline Execution Status"` instead of mission name/filename; Test 5 failed because `App.jsx` `listMissions()` resolved after logout).
* **Post-fix Local (`final-verify` against local `PIPELINE_MODE=light` + Vite):** **`5 passed (1.3m)`** — Tests A, B, C, D/E/F/H/I, and H (390px dark+light) all passed. (Production Vercel will pass Test 4 & Test 5 once `final-verify` is merged to `main` and redeployed.)

### `pycolmap` Compatibility & Local CPU Pipeline (`fix-pycolmap`)
* **Diagnosis:** Installed `.venv` `pycolmap` is `3.11.1`, which replaced `FeatureExtractionOptions`/`FeatureMatchingOptions`/`SequentialPairingOptions`/`ExhaustivePairingOptions` with `SiftExtractionOptions`/`SiftMatchingOptions`/`SequentialMatchingOptions`/`ExhaustiveMatchingOptions`, and renamed `IncrementalMapperOptions.ba_local_min_tri_angle` to `local_ba_min_tri_angle` and `ba_global_frames_ratio` to `ba_global_images_ratio`. Demo seed metadata (`aae53e06/.../reconstruction_metadata.json`) records `"engine": "pycolmap_authoritative"` without a `pycolmap` version string.
* **Local CPU Pipeline Runs (`verify_local_pipeline.py`):**
  * `real_flyover` (`video_proxy.mp4`, 40 frames): `pipeline_state=COMPLETED`, `status=PARTIAL` (`3/40` cameras registered, `2,320` COLMAP sparse points / `240,000` fused points, `35,864` mesh faces, `0.416px` mean reproj error, `stage_5_pycolmap_sfm_mesh=341.737s`, total `351.93s`).
  * `synth_testsrc` (`ffmpeg` `testsrc=640x360:rate=24`, 36 frames): `pipeline_state=COMPLETED`, `status=COMPLETE` (Tier 4 geometric proxy after `2/36` COLMAP registration due to synthetic 2D test pattern lacking 3D parallax; `1,573` sparse points, `1,800` mesh faces).
* **Local `FAILED` State & Cloud Publish:**
  * Local `FAILED` state verified in headed Chrome (`docs/audit/local_failed_state.png`): `Execution Failed: VIDEO`, `✗ 01 Video`, `OpenCV could not decode the uploaded video`, and `Retry Full Pipeline` button.
  * Published `real_flyover` via `scripts/publish_mission_to_cloud.py` to Render + B2 and verified on `https://sih-aeromesh-blond.vercel.app/` in headed Chrome (`docs/audit/prod_published_video.png`, `docs/audit/prod_published_3d.png`): `1280x720` video playback (`readyState=3`), `532x638` 3D canvas, `63` vehicles, `24` entry/exit points, `2,320` points, `0` page errors, followed by `DELETE` cleanup (`200`).
* **Unit Tests (`pytest`):** `10 passed in 5.05s` across `test_pycolmap_compat.py`, `test_pipeline_status_model.py`, `test_persistent_backends.py`, and `test_publish_bundle.py`.

### SfM Registration Diagnosis, Ablations & Before/After (`fix-sfm-registration`)
* **3 Demo Seed Original Stats vs Re-runs (`aae53e06`):**
  * `5b42657c` (`mission new`): `36/36` cams, `2,386` pts, `0.321px` reproj (`2,234` metadata / `129,705` Phase 1b GLB faces).
  * `72452997` (`mission 02`): `36/36` cams, `3,091` pts, `0.337px` reproj (`399,913` metadata / `129,909` Phase 1b GLB faces).
  * `aae53e06` (`mission flyover`): `40/40` cams, `3,457` pts, `0.541px` reproj (`399,896` metadata / `129,926` Phase 1b GLB faces).
  * **Before (`main` pre-fix on `aae53e06`):** COLMAP registered `3/40` cams (`2,335` pts), Tier 2 failed, Tier 3 monocular fallback (`24/40`, `240,000` pts, `35,750` faces), `status=PARTIAL`, `stage_5=571.26s` (wall `588.17s`).
  * **After (`fix-sfm-registration` on `aae53e06`, `RECON_MAX_FRAMES=30`):** COLMAP registered **`30/30` (100%)**, **`6,400` sparse points**, **`0.592px` mean reproj**, **`4,514` mesh faces**, `status=COMPLETE`, `stage_5=175.02s` (wall `194.80s`), verified in `docs/audit/after_sfm_full.png`.
* **One-Variable-at-a-Time Ablations (3 real clips):**
  * `flyover_aae53e06` (30 frames): `baseline` (`sequential`, `overlap=10`) = `2/30` (`80.6s`); **`matcher_exhaustive` = `30/30` (`5,804` pts, `0.605px`, `254.83s`)**; all other sequential variants (`frames_15`, `overlap=20`, `sift_4096`, `dsp=True`, `first_octave=0`, `cam_PINHOLE`, `img_800`, `reproj=4px`, `init_tri=1.5deg`) = `0–2/30`.
  * `road_72452997` (20 frames): `baseline` = `20/20` (`3,578` pts, `0.394px`, `230.64s`); **`matcher_exhaustive` = `20/20` (`4,585` pts, `0.404px`, `189.47s`)**; `sift_first_octave_0` = `20/20` (`3,297` pts, `150.23s`); `init_tri_1.5deg` = `20/20` (`2,724` pts, `128.85s`); `cam_PINHOLE` = `20/20` (`3,845` pts, `130.12s`); `single_model_only` (`multiple_models=False`) = `2/20` (`1,878` pts).
  * `clip_b` (20 frames, 4K): `baseline` = `12/20` (`2,670` pts, `0.605px`, `109.55s`); `matcher_exhaustive` = `9/20` (`2,616` pts); **`sift_first_octave_0` = `15/20` (`910` pts, `0.655px`, `98.65s`)**; `init_tri_1.5deg` = `9/20`; `cam_PINHOLE` = `12/20`.
* **Honest Fallback & `getpass`:**
  * Synthetic `testsrc` (`after_synth_proxy`) now returns `status=PARTIAL` (`Quality: Approximate / Proxy Geometry (Tier 3)`) with the amber warning banner in `docs/audit/honest_proxy_fallback.png` instead of `COMPLETE`.
  * `scripts/publish_mission_to_cloud.py` now prompts with `getpass.getpass()` (or reads `AEROMESH_PUBLISH_TOKEN` / `AEROMESH_PUBLISH_PASSWORD`) and warns if `--password` is passed on the CLI; `AwaitingComputeBanner.jsx` omits `--password`.
* **Unit tests (`pytest` & frontend):** `15 passed in 4.61s` (`test_honest_sfm_fallback.py`, `test_pycolmap_compat.py`, `test_pipeline_status_model.py`, `test_persistent_backends.py`, `test_publish_bundle.py`); frontend `npm run test:url` `24/24` passed.

---

## Items Marked "Unvalidated" & Remaining Limits
* **Unvalidated:** `aeromesh_yolo.pt` precision/recall on non-demo *real* aerial clips (synthetic Set B clips validated tracking, sky-context filtering, and appearance re-ID, but no external real aerial clips were downloaded).
* **Remaining Limits:**
  1. Full 3D SfM + YOLO pipeline runs **locally on CPU only** (Intel UHD, no CUDA); Render runs in lightweight API mode (`PIPELINE_ENABLED=false`). Use `scripts/publish_mission_to_cloud.py` to publish locally-processed 3D missions to production.
  2. Monocular SfM reconstruction produces **relative scale** (`LOCAL_ARBITRARY`) unless GPS/GCP calibration is supplied.
  3. Render free tier sleeps after inactivity (cold starts); Neon free tier (0.5 GB) and Backblaze B2 free tier (10 GB, lifecycle set to keep only the last version) should be monitored via `BUCKET_SOFT_LIMIT_MB=9000`.
  4. Docker was unavailable on the local Windows host, so Postgres migrations were verified live on Neon (`db: "ok"`, `db_dialect: "postgres"`) and locally on SQLite (`18 passed` across `test_publish_bundle.py`, `test_persistent_backends.py`, `test_demo_seed_and_db.py`, `test_database.py`; `20/20` in `npm run test:url`).
* **Rollback Reference:** If any future deploy turns unhealthy, use **Render Deploys -> Rollback** and **Vercel Instant Rollback** to the last verified good commit: `6100f364`.
