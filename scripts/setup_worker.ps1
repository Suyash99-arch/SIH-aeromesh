<#
.SYNOPSIS
  Set up an AeroMesh local compute worker on Windows.
.DESCRIPTION
  Creates .venv, installs requirements.txt + requirements-local.txt, installs CUDA or CPU PyTorch
  appropriately, downloads YOLO weights, runs a self-test (ffmpeg, torch device, pycolmap, open3d),
  and writes .env.worker from prompts without echoing the worker token.
#>

$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $RepoRoot

Write-Host "=== AeroMesh Worker Setup ===" -ForegroundColor Cyan

if (-not (Test-Path ".venv\Scripts\python.exe")) {
    Write-Host "Creating Python virtual environment (.venv)..."
    python -m venv .venv
}

$Py = Join-Path $RepoRoot ".venv\Scripts\python.exe"
$Pip = Join-Path $RepoRoot ".venv\Scripts\pip.exe"

& $Py -m pip install --upgrade pip
& $Pip install -r requirements.txt
& $Pip install -r requirements-local.txt

# Detect NVIDIA GPU via nvidia-smi to pick CUDA vs CPU PyTorch
$HasNvidia = $false
try {
    $null = & nvidia-smi --query-gpu=name --format=csv,noheader 2>$null
    if ($LASTEXITCODE -eq 0) { $HasNvidia = $true }
} catch {}

if ($HasNvidia) {
    Write-Host "NVIDIA GPU detected; installing CUDA PyTorch wheel..." -ForegroundColor Green
    & $Pip install --upgrade torch torchvision --index-url https://download.pytorch.org/whl/cu124
} else {
    Write-Host "No NVIDIA GPU detected; ensuring CPU PyTorch wheel..." -ForegroundColor Yellow
    & $Pip install --upgrade torch torchvision --index-url https://download.pytorch.org/whl/cpu
}

Write-Host "Verifying/downloading YOLO model weights..."
& $Py -c "from backend.model_downloader import ensure_yolo_weights; print('Weights:', ensure_yolo_weights())"

Write-Host "Running self-test (ffmpeg, torch device, pycolmap, open3d)..." -ForegroundColor Cyan
& $Py -c "
import shutil, torch, pycolmap, open3d
from backend.hardware import detect_compute_hardware
hw = detect_compute_hardware()
print('ffmpeg:', shutil.which('ffmpeg') or 'MISSING')
print('torch:', torch.__version__, 'cuda=', torch.cuda.is_available())
print('pycolmap:', getattr(pycolmap, '__version__', 'unknown'), 'has_cuda=', getattr(pycolmap, 'has_cuda', False))
print('open3d:', open3d.__version__)
print('hardware_summary:', hw['summary'])
"

$ApiUrl = Read-Host "Production API URL [https://sih-aeromesh.onrender.com/api/v1]"
if ([string]::IsNullOrWhiteSpace($ApiUrl)) { $ApiUrl = "https://sih-aeromesh.onrender.com/api/v1" }

$WorkerId = Read-Host "Worker ID [$env:COMPUTERNAME]"
if ([string]::IsNullOrWhiteSpace($WorkerId)) { $WorkerId = $env:COMPUTERNAME }

$SecureTok = Read-Host "Worker Token (input hidden)" -AsSecureString
$Bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecureTok)
try {
    $PlainTok = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($Bstr)
} finally {
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($Bstr)
}

if ([string]::IsNullOrWhiteSpace($PlainTok)) {
    throw "Worker token cannot be empty."
}

$EnvLines = @(
    "PROD_API_URL=$ApiUrl",
    "WORKER_TOKEN=$PlainTok",
    "WORKER_ID=$WorkerId",
    "WORKER_MAX_VIDEO_MB=500",
    "WORKER_POLL_INTERVAL_S=10"
)
Set-Content -Path (Join-Path $RepoRoot ".env.worker") -Value $EnvLines -Encoding UTF8
Write-Host ".env.worker written (gitignored). Start the worker with: npm run worker  OR  scripts\start_worker.bat" -ForegroundColor Green
