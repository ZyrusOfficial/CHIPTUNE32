@echo off
setlocal
title CHIPTUNE32 Studio
cd /d "%~dp0chiptune-converter"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   [ERROR] Node.js 18+ was not found in your PATH.
  echo   Download Node.js LTS from https://nodejs.org/ and run this launcher again.
  echo.
  pause
  exit /b 1
)

if not exist "dist\studio.js" (
  echo Building CHIPTUNE32 Studio...
  call npm run build
)

echo.
echo   Starting CHIPTUNE32 Studio...
echo   Keep this window open while using the Studio app. Press Ctrl+C to stop.
echo.
node dist/studio.js --open
if errorlevel 1 (
  echo.
  pause
)
