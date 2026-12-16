@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
set "BASE=http://127.0.0.1:12345"
set "LOG=%~dp0launcher.log"
call :main >>"%LOG%" 2>&1
exit /b 0

:main
echo.
echo ==== [%date% %time%] 开机自启检查 ====
where node >nul 2>nul
if errorlevel 1 (
  echo   错误: 找不到 node，跳过。
  exit /b 1
)
if not exist "qoder_auth_wasm_bg.wasm" (
  echo   错误: 缺少 qoder_auth_wasm_bg.wasm，跳过。
  exit /b 1
)
curl.exe -s -m 2 "%BASE%/health" >nul 2>nul
if not errorlevel 1 (
  echo   服务已在运行，无需处理。
  exit /b 0
)
set "PM2=pm2"
where pm2 >nul 2>nul
if errorlevel 1 set "PM2=%APPDATA%\npm\pm2.cmd"
call "%PM2%" describe qwenwork2api >nul 2>nul
if errorlevel 1 (
  echo   首次启动: pm2 start ecosystem.config.cjs
  call "%PM2%" start ecosystem.config.cjs
) else (
  echo   恢复已有进程表: pm2 start / restart
  call "%PM2%" start qwenwork2api >nul 2>nul
  call "%PM2%" restart qwenwork2api >nul 2>nul
)
call "%PM2%" save >nul 2>nul
for /l %%i in (1,1,40) do (
  curl.exe -s -m 1 "%BASE%/health" >nul 2>nul
  if not errorlevel 1 (
    echo   启动成功，服务已就绪。
    exit /b 0
  )
  ping -n 2 127.0.0.1 >nul
)
echo   警告: 40 秒内没有就绪，看 pm2 logs qwenwork2api。
exit /b 1
