@echo off
setlocal
cd /d "%~dp0"

if not defined PHONE_POS_PORT set "PHONE_POS_PORT=9002"
set "APP_DIR=%~dp0"
set "INSTALLER_PY=%APP_DIR%phone-pos\install_server.py"
set "PYTHON_EXE="

title Happi Phone POS — Offline Installer (%PHONE_POS_PORT%)

echo ==================================================================
echo  Happi Family Dhaba — Standalone Offline Phone POS
echo  Builds the offline phone app and opens QR transfer on port %PHONE_POS_PORT%
echo ==================================================================
echo.

if not exist "%INSTALLER_PY%" (
    echo [ERROR] Missing script: "%INSTALLER_PY%"
    pause
    exit /b 1
)

if exist "%APP_DIR%.venv\Scripts\python.exe" (
    set "PYTHON_EXE=%APP_DIR%.venv\Scripts\python.exe"
)
if not defined PYTHON_EXE (
    for /f "delims=" %%P in ('where python 2^>nul') do (
        if not defined PYTHON_EXE set "PYTHON_EXE=%%~P"
    )
)
if not defined PYTHON_EXE (
    echo [ERROR] Python 3 was not found.
    pause
    exit /b 1
)

"%PYTHON_EXE%" -u "%INSTALLER_PY%" --port %PHONE_POS_PORT% --open-browser
pause
