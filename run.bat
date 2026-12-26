@echo off
setlocal enableextensions
cd /d "%~dp0"
title YouTube Research ^& Watcher MCP (hookgrid)

if not exist ".env" (
  if exist ".env.example" (
    copy ".env.example" ".env" >nul
    echo [!] Created .env from .env.example - review it before exposing publicly.
  )
)

rem Clear inherited ngrok vars so this project's .env always takes precedence
set "NGROK_AUTHTOKEN="
set "NGROK_DOMAIN="

set "CONDA_BAT=C:\Users\abuzar\miniconda3\condabin\conda.bat"
if exist "%CONDA_BAT%" (
  echo [*] Activating conda environment: voiceassistenv
  call "%CONDA_BAT%" activate voiceassistenv
) else (
  echo [!] conda.bat not found at %CONDA_BAT% - continuing with system PATH.
)

if not exist "node_modules" (
  echo [*] Installing Node dependencies...
  set "npm_config_allow_scripts="
  call npm.cmd install --no-audit --no-fund
  if errorlevel 1 (
    echo [!] npm install failed.
    pause
    exit /b 1
  )
)

echo [*] Starting YouTube Research ^& Watcher MCP...
node src/server.js

echo.
echo [*] Server stopped.
pause
