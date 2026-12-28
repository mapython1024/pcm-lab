@echo off
chcp 65001 >nul
cd /d "%~dp0"

where py >nul 2>nul
if %errorlevel%==0 (
  py -3 app.py --open
) else (
  where python >nul 2>nul
  if errorlevel 1 (
    echo.
    echo 未找到 Python 3。请先安装 Python 3.8 或更高版本，并勾选 "Add to PATH"。
    echo.
    pause
    exit /b 1
  )
  python app.py --open
)

if errorlevel 1 pause
