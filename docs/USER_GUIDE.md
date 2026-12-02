# AeroMesh User Guide

## Uploading & Automatic Processing
1. Sign in on the AeroMesh web app (`https://sih-aeromesh-blond.vercel.app`) and click **New Mission**.
2. Upload an aerial drone video (`.mp4`, `.mov`, up to `500 MB`).
3. If your local compute worker is running on your laptop (`npm run worker` or `scripts\start_worker.bat`), it automatically claims the uploaded mission, runs the 8-stage pipeline locally, and uploads the 720p proxy video, 3D mesh (`< 6 MB` GLB), point cloud, detections, and entry/exit intelligence back to the website.
4. While processing runs, **Mission Command** and **Flight Processing** display live stage progress (`stage x of 8`), percentage, and the active worker hostname.
5. If no worker is online (`Waiting for the local worker (is your laptop on?)`), start the worker on your laptop — it will pick up queued missions automatically.

## Important Honest Limits
- **Laptop must be on:** Render runs in lightweight API mode (`PIPELINE_ENABLED=false`). Automatic 3D reconstruction requires at least one local worker running on your laptop or workstation.
- **Processing takes minutes:** Full CPU SfM + meshing typically takes **3–10 minutes** depending on video length and hardware (an NVIDIA GPU speeds up YOLO and depth estimation).
- **Real-footage accuracy:** Object detection (`aeromesh_yolo.pt`) and tracking filters were tuned and validated on synthetic benchmark clips; precision/recall on arbitrary unseen real aerial footage is **unvalidated**.
- **Approximate / Proxy Geometry:** When SfM registers fewer than `50%` of cameras (`SFM_MIN_REGISTRATION_RATIO`) or falls back to Tier 3/4, the mission is marked **`PARTIAL`** (`Approximate / Proxy Geometry`), never `COMPLETE`.
