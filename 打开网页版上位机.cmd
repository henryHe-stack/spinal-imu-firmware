@echo off
chcp 65001 >nul
setlocal
set "IMU_NODE="
for /f "delims=" %%I in ('where node.exe 2^>nul') do if not defined IMU_NODE set "IMU_NODE=%%I"
if not defined IMU_NODE if exist "%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe" set "IMU_NODE=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
if not defined IMU_NODE (
  echo 找不到 Node.js。请安装 Node.js LTS 后重试。
  pause
  exit /b 1
)
"%IMU_NODE%" "%~dp0HostApp\start-web.cjs"
if errorlevel 1 pause
