@echo off
chcp 65001 >nul
title PRTS - Arknights Vector Vault
cd /d "%~dp0"

echo ========================================================
echo   PRTS // 明日方舟矢量图库 (Arknights Vector Vault)
echo   正在启动本地服务... (关闭此窗口即可停止服务)
echo ========================================================
echo.

where py >nul 2>nul
if %errorlevel%==0 (
    py -3 scripts\serve.py %*
    goto :after_run
)

python --version >nul 2>nul
if %errorlevel%==0 (
    python scripts\serve.py %*
    goto :after_run
)

echo [错误] 未检测到可用的 Python 3 环境，请先安装 Python 3。
echo.
pause
exit /b 1

:after_run
echo.
echo [提示] 本地服务已停止。按任意键关闭窗口...
pause >nul