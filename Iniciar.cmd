@echo off
cd /d "%~dp0"
set "APP_PORT=5000"

rem Si el puerto 5000 ya pertenece a la versión anterior, iniciar esta versión en 5001 sin interrumpirla.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$p=Get-NetTCPConnection -LocalPort 5000 -State Listen -ErrorAction SilentlyContinue; if ($p) { exit 1 } else { exit 0 }" >nul 2>&1
if errorlevel 1 set "APP_PORT=5001"
echo Sistema DXN actualizado: http://127.0.0.1:%APP_PORT%/

py -3.10 -c "import fastapi,uvicorn" >nul 2>&1
if not errorlevel 1 (
  py -3.10 -m uvicorn app:app --host 127.0.0.1 --port %APP_PORT%
  exit /b
)
if not exist ".venv\Scripts\python.exe" py -m venv .venv
if errorlevel 1 goto error
".venv\Scripts\python.exe" -m pip install -r requirements.txt
if errorlevel 1 goto error
".venv\Scripts\python.exe" -m uvicorn app:app --host 127.0.0.1 --port %APP_PORT%
exit /b
:error
pause
