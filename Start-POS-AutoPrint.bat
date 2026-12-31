@echo off
setlocal
title Happi Family Dhaba POS - Auto-Print Mode (0.0.0.0:3000)
cd /d "%~dp0"

set "APP_DIR=%~dp0"
set "VENV_DIR=%APP_DIR%.venv"
set "VENV_PYTHON=%VENV_DIR%\Scripts\python.exe"
set "REQ_FILE=%APP_DIR%requirements.txt"
set "SERVER_PY=%APP_DIR%server.py"
set "POS_HOST=0.0.0.0"
set "POS_PORT=3000"
set "POS_URL=http://127.0.0.1:3000"
set "LOCAL_IP="
set "LAN_URL="
set "POS_CHROME_PROFILE=%APP_DIR%data\chrome-pos-profile"
set "PYTHON_EXE="
set "SYS_PYTHON="

if not exist "%SERVER_PY%" (
    echo [ERROR] POS server script not found at:
    echo         "%SERVER_PY%"
    pause
    exit /b 1
)

call :resolve_python
if errorlevel 1 (
    pause
    exit /b 1
)

call :detect_local_ip

:: Locate Google Chrome without hardcoded drive letters
set "CHROME_EXE="
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "CHROME_EXE=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not defined CHROME_EXE if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" set "CHROME_EXE=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not defined CHROME_EXE if exist "%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe" set "CHROME_EXE=%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"
if not defined CHROME_EXE (
    for /f "delims=" %%C in ('where chrome 2^>nul') do (
        if not defined CHROME_EXE set "CHROME_EXE=%%~C"
    )
)

if not defined CHROME_EXE (
    echo [ERROR] Google Chrome was not found on this PC.
    echo         Please install Google Chrome or update CHROME_EXE in this script.
    pause
    exit /b 1
)

:: Ensure dedicated Chrome profile directory exists so --kiosk-printing always works
:: even when another regular Chrome window is already open
if not exist "%POS_CHROME_PROFILE%" mkdir "%POS_CHROME_PROFILE%"

:: Check if POS server is already listening on port 3000
"%PYTHON_EXE%" -c "import socket, sys; s=socket.socket(); s.settimeout(0.4); rc=s.connect_ex(('127.0.0.1', 3000)); s.close(); sys.exit(0 if rc==0 else 1)" >nul 2>&1
if not errorlevel 1 (
    echo Happi Family Dhaba POS is already running!
    echo   Local URL:       http://localhost:%POS_PORT% ^(%POS_URL%^)
    if defined LAN_URL (
        echo   LAN / Wi-Fi URL: %LAN_URL%
    ) else (
        echo   LAN / Wi-Fi URL: Connect to Wi-Fi and open http://^<LAN-IP^>:%POS_PORT%
    )
    echo Launching Chrome with --kiosk-printing ^(silent direct thermal printing^)...
    start "" "%CHROME_EXE%" --kiosk-printing --user-data-dir="%POS_CHROME_PROFILE%" "%POS_URL%"
    exit /b 0
)

echo ================================================================
echo  Starting Happi Family Dhaba POS on %POS_HOST%:%POS_PORT%
echo  Local URL:       http://localhost:%POS_PORT% ^(%POS_URL%^)
if defined LAN_URL (
    echo  LAN / Wi-Fi URL: %LAN_URL%
) else (
    echo  LAN / Wi-Fi URL: Connect to Wi-Fi and open http://^<LAN-IP^>:%POS_PORT%
)
echo  Using Python: "%PYTHON_EXE%"
echo  Chrome will open automatically with --kiosk-printing ^(no print confirmation dialog^).
echo  Keep this console window open while using the POS. Press Ctrl+C to stop.
echo ================================================================
echo.

:: Wait until port 3000 is accepting connections, then launch Chrome in --kiosk-printing mode
start "" /b "%PYTHON_EXE%" -c "import os, socket, subprocess, time; end=time.time()+15; exec('while time.time()<end:\n s=socket.socket()\n s.settimeout(0.3)\n rc=s.connect_ex((\'127.0.0.1\',3000))\n s.close()\n if rc==0:\n  subprocess.Popen([os.environ[\'CHROME_EXE\'], \'--kiosk-printing\', \'--user-data-dir=\' + os.environ[\'POS_CHROME_PROFILE\'], os.environ[\'POS_URL\']])\n  break\n time.sleep(0.25)')"

"%PYTHON_EXE%" "%SERVER_PY%"
echo.
echo Happi Family Dhaba POS stopped.
pause
exit /b 0

:detect_local_ip
for /f "usebackq delims=" %%I in (`""%PYTHON_EXE%" "%SERVER_PY%" --print-lan-ip" 2^>nul`) do (
    if not defined LOCAL_IP set "LOCAL_IP=%%I"
)
if defined LOCAL_IP set "LAN_URL=http://%LOCAL_IP%:%POS_PORT%"
exit /b 0

:: ============================================================================
:: Resolve Python: use healthy .venv, else auto-create .venv + install deps,
:: else fall back to global Python.
:: ============================================================================
:resolve_python
if exist "%VENV_PYTHON%" (
    "%VENV_PYTHON%" -c "import sys" >nul 2>&1
    if not errorlevel 1 (
        set "PYTHON_EXE=%VENV_PYTHON%"
        goto :verify_venv_deps
    )
    echo [INFO] Local .venv appears broken ^(for example after moving to another PC^).
    echo [INFO] Recreating local .venv...
    rmdir /s /q "%VENV_DIR%" >nul 2>&1
) else (
    echo [INFO] Local .venv not found. Setting up Python environment automatically...
)

call :find_system_python
if not defined SYS_PYTHON (
    echo [ERROR] Python 3 was not found on this computer.
    echo         Please install Python 3 from https://www.python.org/downloads/
    echo         ^(check "Add python.exe to PATH" during setup^) and try again.
    exit /b 1
)

echo [INFO] Creating .venv using "%SYS_PYTHON%" ...
"%SYS_PYTHON%" -m venv "%VENV_DIR%"
if not errorlevel 1 (
    "%VENV_PYTHON%" -c "import sys" >nul 2>&1
    if not errorlevel 1 (
        set "PYTHON_EXE=%VENV_PYTHON%"
        goto :verify_venv_deps
    )
)

echo [WARN] Could not create .venv. Falling back to global Python: "%SYS_PYTHON%"
set "PYTHON_EXE=%SYS_PYTHON%"
goto :verify_global_deps

:verify_venv_deps
"%PYTHON_EXE%" -c "import cryptography, argon2" >nul 2>&1
if not errorlevel 1 exit /b 0

if exist "%REQ_FILE%" (
    echo [INFO] Installing required Python packages from requirements.txt...
    "%PYTHON_EXE%" -m pip install -r "%REQ_FILE%"
)
"%PYTHON_EXE%" -c "import cryptography, argon2" >nul 2>&1
if not errorlevel 1 exit /b 0

:: If offline or pip failed in .venv, fall back to global Python if it already has the packages
call :find_system_python
if defined SYS_PYTHON (
    "%SYS_PYTHON%" -c "import cryptography, argon2" >nul 2>&1
    if not errorlevel 1 (
        echo [WARN] Could not install packages into .venv. Using global Python instead.
        set "PYTHON_EXE=%SYS_PYTHON%"
        exit /b 0
    )
)

echo [ERROR] Required Python packages ^(cryptography, argon2-cffi^) are not installed.
echo         Please connect to the internet once so dependencies can be installed,
echo         or run: "%PYTHON_EXE%" -m pip install -r "%REQ_FILE%"
exit /b 1

:verify_global_deps
"%PYTHON_EXE%" -c "import cryptography, argon2" >nul 2>&1
if not errorlevel 1 exit /b 0

if exist "%REQ_FILE%" (
    echo [INFO] Installing required Python packages for global Python...
    "%PYTHON_EXE%" -m pip install --user -r "%REQ_FILE%"
    "%PYTHON_EXE%" -c "import cryptography, argon2" >nul 2>&1
    if not errorlevel 1 exit /b 0
    "%PYTHON_EXE%" -m pip install -r "%REQ_FILE%"
)
"%PYTHON_EXE%" -c "import cryptography, argon2" >nul 2>&1
if not errorlevel 1 exit /b 0

echo [ERROR] Required Python packages ^(cryptography, argon2-cffi^) are missing.
echo         Please connect to the internet once so dependencies can be installed,
echo         or run: "%PYTHON_EXE%" -m pip install -r "%REQ_FILE%"
exit /b 1

:find_system_python
if defined SYS_PYTHON exit /b 0

for /f "delims=" %%P in ('where python 2^>nul') do (
    if not defined SYS_PYTHON call :test_python "%%~P"
)
if defined SYS_PYTHON exit /b 0

for /f "delims=" %%P in ('py -3 -c "import sys; print(sys.executable)" 2^>nul') do (
    if not defined SYS_PYTHON call :test_python "%%~P"
)
if defined SYS_PYTHON exit /b 0

for /f "delims=" %%P in ('py -c "import sys; print(sys.executable)" 2^>nul') do (
    if not defined SYS_PYTHON call :test_python "%%~P"
)
if defined SYS_PYTHON exit /b 0

if exist "%LOCALAPPDATA%\Python\bin\python.exe" (
    call :test_python "%LOCALAPPDATA%\Python\bin\python.exe"
)
if defined SYS_PYTHON exit /b 0

for /d %%D in ("%LOCALAPPDATA%\Python\pythoncore-*") do (
    if not defined SYS_PYTHON if exist "%%~D\python.exe" call :test_python "%%~D\python.exe"
)
if defined SYS_PYTHON exit /b 0

for /d %%D in ("%LOCALAPPDATA%\Programs\Python\Python3*") do (
    if not defined SYS_PYTHON if exist "%%~D\python.exe" call :test_python "%%~D\python.exe"
)
if defined SYS_PYTHON exit /b 0

for /d %%D in ("%ProgramFiles%\Python3*") do (
    if not defined SYS_PYTHON if exist "%%~D\python.exe" call :test_python "%%~D\python.exe"
)
if defined SYS_PYTHON exit /b 0

for /d %%D in ("%ProgramFiles(x86)%\Python3*") do (
    if not defined SYS_PYTHON if exist "%%~D\python.exe" call :test_python "%%~D\python.exe"
)
exit /b 0

:test_python
set "CANDIDATE=%~1"
if not exist "%CANDIDATE%" exit /b 1
"%CANDIDATE%" -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 1)" >nul 2>&1
if not errorlevel 1 set "SYS_PYTHON=%CANDIDATE%"
exit /b 0
