@echo off
setlocal
title Happi Family Dhaba POS - One-Time Printer Calibration
cd /d "%~dp0"

set "POS_URL=http://127.0.0.1:3000"
set "POS_CHROME_PROFILE=%~dp0data\chrome-pos-profile"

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
    pause
    exit /b 1
)

if not exist "%POS_CHROME_PROFILE%" mkdir "%POS_CHROME_PROFILE%"

echo Opening POS Chrome profile with Print Dialog enabled for one-time setup...
echo 1. Print one test Bill or KOT.
echo 2. Choose Destination: EPSON TM-T82X Receipt
echo 3. Set Paper size: 80mm Roll, Margins: None, Scale: Default ^(100%%^), Headers and footers: OFF
echo 4. Click Print, then close this Chrome window and use Start-POS-AutoPrint.bat from now on.
echo.

start "" "%CHROME_EXE%" --user-data-dir="%POS_CHROME_PROFILE%" "%POS_URL%"
