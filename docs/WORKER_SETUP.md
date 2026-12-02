# AeroMesh Multi-Machine Worker Setup Guide

This guide explains how to connect your Windows or Linux machine as an AeroMesh compute worker so videos uploaded on the website are processed automatically without any inbound ports or manual publish commands.

---

## 1. Prerequisites
- Python 3.11+
- `ffmpeg` and `ffprobe` on `PATH`
- A named **Worker Token** created by an AeroMesh admin (`POST /api/v1/admin/worker-tokens`)

---

## 2. Windows Quick Setup (`setup_worker.ps1`)
Run from the repository root in PowerShell:
```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup_worker.ps1
```
The script will:
1. Create `.venv` and install `requirements.txt` + `requirements-local.txt`.
2. Detect NVIDIA GPUs (`nvidia-smi`) and install CUDA PyTorch (or CPU PyTorch if none).
3. Download/verify `aeromesh_yolo.pt`.
4. Run a self-test checking `ffmpeg`, `torch` device, `pycolmap` (`has_cuda`), and `open3d`.
5. Prompt for `PROD_API_URL`, `WORKER_ID`, and `WORKER_TOKEN` (hidden input) and write `.env.worker` (gitignored).

Start the worker with either:
```powershell
npm run worker
# or:
scripts\start_worker.bat
```

---

## 3. Linux Setup
```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt -r requirements-local.txt
python -c "from backend.model_downloader import ensure_yolo_weights; ensure_yolo_weights()"
cat > .env.worker << 'EOF'
PROD_API_URL=https://sih-aeromesh.onrender.com/api/v1
WORKER_TOKEN=<paste-worker-token>
WORKER_ID=$(hostname)
WORKER_MAX_VIDEO_MB=500
WORKER_POLL_INTERVAL_S=10
EOF
python scripts/local_worker.py
```

---

## 4. Optional CUDA `pycolmap` Install
By default, `pip install pycolmap` installs the CPU-only wheel (`pycolmap.has_cuda == False`), while YOLO and Depth Anything V2 automatically use your NVIDIA GPU via CUDA PyTorch if available.
- **Linux / Windows (optional GPU SIFT & matching):** If you build COLMAP with CUDA (`-DCUDA_ENABLED=ON`) and install `pycolmap` from that build (or a CUDA-enabled wheel matching your CUDA toolkit), `backend/hardware.py` checks `pycolmap.has_cuda` and automatically switches SIFT extraction and feature matching to `pycolmap.Device.cuda`.
- If `pycolmap.has_cuda` is `False`, SfM safely falls back to `pycolmap.Device.cpu` with no configuration needed.

---

## 5. Multi-Machine Behaviour & Safety
- Workers only make **outbound HTTPS** requests (`GET /api/v1/worker/jobs/next`, `POST .../heartbeat`, `progress`, `presign`, `complete`).
- Multiple machines can run concurrently: job claiming uses an atomic database lease (`worker_leases`), and crashed workers' jobs automatically return to the queue after `WORKER_LEASE_SECONDS` (default `300s`).
- Each worker token is stored in the database only as a SHA-256 hash and can be revoked individually via `DELETE /api/v1/admin/worker-tokens/{id}`.
