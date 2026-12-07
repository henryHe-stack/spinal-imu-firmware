@echo off
setlocal
cd /d "%~dp0" || exit /b 1

set "HOSTAPP_NODE="
where.exe node.exe >nul 2>&1
if not errorlevel 1 set "HOSTAPP_NODE=node.exe"
if not defined HOSTAPP_NODE if exist "%ProgramFiles%\nodejs\node.exe" set "HOSTAPP_NODE=%ProgramFiles%\nodejs\node.exe"
if not defined HOSTAPP_NODE for /f "delims=" %%I in ('powershell.exe -NoProfile -NonInteractive -Command "Get-AppxPackage '*CodexPrimaryRuntime*' | Sort-Object Version -Descending | ForEach-Object { Join-Path $_.InstallLocation 'dependencies\node\bin\node.exe' } | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1"') do set "HOSTAPP_NODE=%%I"
if not defined HOSTAPP_NODE (
    echo Node.js was not found. Install Node.js from https://nodejs.org/ and try again.
    pause
    exit /b 1
)

"%HOSTAPP_NODE%" server.mjs --open-browser
if errorlevel 1 pause
