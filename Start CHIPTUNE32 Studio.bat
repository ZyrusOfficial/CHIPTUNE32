@echo off
setlocal
title CHIPTUNE32 Studio
cd /d "%~dp0chiptune-converter"
if errorlevel 1 goto :bad_dir

where node >nul 2>nul
if errorlevel 1 goto :no_node

if exist "node_modules\@tonejs\midi\build\Midi.js" goto :have_deps
echo Installing converter runtime dependencies...
call npm install --no-audit --no-fund
if errorlevel 1 goto :fail
:have_deps

if exist "dist\studio.js" goto :have_dist
echo Building CHIPTUNE32 Studio...
call npm run build
if errorlevel 1 goto :fail
:have_dist

echo.
echo   Starting CHIPTUNE32 Studio...
echo   Keep this window open while using the Studio app. Press Ctrl+C to stop.
echo.
node dist/studio.js --open
if errorlevel 1 goto :fail
goto :eof

:no_node
echo.
echo   [ERROR] Node.js 18+ was not found in your PATH.
echo   Download Node.js LTS from https://nodejs.org/ and run this launcher again.
echo.
pause
exit /b 1

:bad_dir
echo.
echo   [ERROR] Could not find the chiptune-converter folder next to this launcher.
echo   Make sure you extracted the entire ZIP archive before running.
echo.
pause
exit /b 1

:fail
echo.
pause
exit /b 1
