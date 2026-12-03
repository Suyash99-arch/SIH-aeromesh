# Deploying the AeroMesh Worker on a Cloud VM

The pull-based worker (`scripts/local_worker.py`) makes **outbound HTTPS requests only** (`GET /api/v1/worker/jobs/next`, `POST .../progress`, `POST .../presign`, `POST .../complete`), so it can run on any Linux cloud VM without opening inbound ports or changing the Render/Vercel/B2 architecture.

## 1. Prerequisites on the VM (Ubuntu 22.04 / 24.04)

- Python 3.11+, `ffmpeg`, `libgl1`, `libglib2.0-0`
- At least 4 vCPU and 8–16 GB RAM (or an NVIDIA GPU for faster YOLO/Depth/SfM)

```bash
sudo apt-get update && sudo apt-get install -y python3.11 python3.11-venv ffmpeg libgl1 libglib2.0-0 git
git clone git@github.com:Suyash99-arch/SIH-aeromesh.git
cd SIH-aeromesh
python3.11 -m venv .venv
source .venv/bin/activate
pip install -r requirements-local.txt
```

## 2. Configure `.env.worker`

Create `.env.worker` (never commit this file):

```env
PROD_API_URL=https://sih-aeromesh.onrender.com/api/v1
WORKER_TOKEN=<token minted via POST /api/v1/admin/worker-tokens>
WORKER_ID=cloud-vm-1
WORKER_POLL_INTERVAL_S=10
WORKER_MAX_VIDEO_MB=500
```

## 3. Run as a `systemd` Service

Create `/etc/systemd/system/aeromesh-worker.service`:

```ini
[Unit]
Description=AeroMesh Pull-Based Compute Worker
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/home/ubuntu/SIH-aeromesh
EnvironmentFile=/home/ubuntu/SIH-aeromesh/.env.worker
ExecStart=/home/ubuntu/SIH-aeromesh/.venv/bin/python scripts/local_worker.py
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

Enable and start:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now aeromesh-worker
sudo journalctl -u aeromesh-worker -f
```

## 4. Optional GPU Worker Mode (Colab / RunPod / CUDA VM)

The exact same `scripts/local_worker.py` automatically detects CUDA GPUs via `backend/hardware.py` (`detect_compute_hardware()`) and switches YOLO, Depth Anything V2, and dense MVS/SfM to GPU acceleration when `torch.cuda.is_available()` is `True`:

```bash
# On a CUDA VM / RunPod / Colab:
pip install -r requirements-local.txt  # pulls CUDA-enabled PyTorch wheels on Linux
export PROD_API_URL="https://sih-aeromesh.onrender.com/api/v1"
export WORKER_TOKEN="<your-worker-token>"
export WORKER_ID="gpu-worker-1"
python scripts/local_worker.py
```

## 5. Windows Auto-Start (Optional Laptop Fallback)

On Windows, you can also register the worker to start automatically at sign-in:

```bat
scripts\start_worker.bat --install-autostart
```

And remove it anytime with:

```bat
scripts\start_worker.bat --remove-autostart
```
