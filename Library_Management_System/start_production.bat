@echo off
title Athena LMS - Production Intranet Server
cd /d "%~dp0"

set PYTHON_EXE=%~dp0.venv\Scripts\python.exe
if not exist "%PYTHON_EXE%" (
    echo [Error] Virtual environment not found at "%PYTHON_EXE%".
    pause
    exit /b 1
)

echo ============================================================
echo   IRIEEN / ATHENA LMS - PRODUCTION INTRANET SERVER
echo ============================================================
echo.
"%PYTHON_EXE%" wsgi.py
pause
