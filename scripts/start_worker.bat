@echo off
setlocal EnableExtensions
cd /d "%~dp0\.."

if /I "%~1"=="--install-autostart" (
  echo Installing Windows Task Scheduler auto-start task "AeroMeshLocalWorker"...
  schtasks /Create /F /TN "AeroMeshLocalWorker" /SC ONLOGON /TR "\"%~f0\"" /RL LIMITED
  if errorlevel 1 (
    echo Failed to register Task Scheduler task. Try running as Administrator.
    exit /b 1
  )
  echo Installed. To start now: schtasks /Run /TN "AeroMeshLocalWorker"
  exit /b 0
)

if /I "%~1"=="--remove-autostart" (
  schtasks /Delete /F /TN "AeroMeshLocalWorker"
  exit /b %errorlevel%
)

set "PY_EXE=python"
if exist ".venv\Scripts\python.exe" set "PY_EXE=.venv\Scripts\python.exe"

:loop
"%PY_EXE%" scripts\local_worker.py %*
set "EXIT_CODE=%errorlevel%"
if "%EXIT_CODE%"=="0" exit /b 0
echo Worker exited with code %EXIT_CODE%. Restarting in 5 seconds... (Ctrl+C to stop)
timeout /t 5 /nobreak >nul
goto :loop
