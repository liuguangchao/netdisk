@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo =========================================
echo   正在启动网盘服务...
echo =========================================
node server.js
if errorlevel 1 (
  echo.
  echo 启动失败。请先安装 Node.js，然后在本目录执行 npm install。
  pause
)
