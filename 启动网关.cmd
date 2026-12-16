@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
title 千问办公网关 - qwenwork2api
cd /d "%~dp0"

set "PORT=12345"
set "BASE=http://127.0.0.1:%PORT%"

echo ============================================
echo    千问办公 → OpenAI 兼容网关  启动器
echo ============================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 找不到 node。请安装 Node.js 18.17 以上版本，并确认它在 PATH 里。
  goto :fail
)

if not exist "qoder_auth_wasm_bg.wasm" (
  echo [错误] 缺少签名组件 qoder_auth_wasm_bg.wasm。
  echo        请从官方 deb 里提取后放回本目录再试。
  goto :fail
)

set "PM2=pm2"
where pm2 >nul 2>nul
if errorlevel 1 (
  if exist "%APPDATA%\npm\pm2.cmd" (
    set "PM2=%APPDATA%\npm\pm2.cmd"
  ) else (
    echo [提示] 没找到 pm2，正在安装……
    call npm i -g pm2
    if errorlevel 1 goto :fail
    set "PM2=%APPDATA%\npm\pm2.cmd"
  )
)

rem 先看服务是不是已经在跑
curl.exe -s -m 2 "%BASE%/health" >nul 2>nul
if not errorlevel 1 (
  echo [状态] 服务已在运行。
  goto :ready
)

echo [启动] 正在拉起服务……
call "%PM2%" describe qwenwork2api >nul 2>nul
if errorlevel 1 (
  call "%PM2%" start ecosystem.config.cjs
) else (
  call "%PM2%" restart qwenwork2api >nul 2>nul
  call "%PM2%" start qwenwork2api >nul 2>nul
)
call "%PM2%" save >nul 2>nul

echo [等待] 等待服务就绪……
set "OK="
for /l %%i in (1,1,30) do (
  curl.exe -s -m 1 "%BASE%/health" >nul 2>nul
  if not errorlevel 1 (
    set "OK=1"
    goto :ok
  )
  ping -n 2 127.0.0.1 >nul
)
:ok
if not defined OK (
  echo [错误] 30 秒内服务没有起来。
  echo        看日志： pm2 logs qwenwork2api
  goto :fail
)

:ready
echo.
echo [完成] 管理后台  %BASE%/admin
echo        接口地址  %BASE%/v1
echo.
curl.exe -s -m 5 "%BASE%/health"
echo.
start "" "%BASE%/admin"
echo.
echo 窗口会自动关闭；需要常驻请用 pm2，开机自启见 README。
ping -n 9 127.0.0.1 >nul
endlocal
exit /b 0

:fail
echo.
echo 启动失败，按任意键关闭窗口。
pause >nul
endlocal
exit /b 1
