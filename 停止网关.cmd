@echo off
chcp 65001 >nul
title 千问办公网关 - 停止
cd /d "%~dp0"
set "PM2=pm2"
where pm2 >nul 2>nul
if errorlevel 1 set "PM2=%APPDATA%\npm\pm2.cmd"
echo 正在停止 qwenwork2api……
call "%PM2%" stop qwenwork2api
call "%PM2%" save >nul 2>nul
echo.
echo 已停止。按任意键关闭。
pause >nul
exit /b 0
