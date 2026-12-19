@echo off
title AIC Dashboard Server - BAND MAT KARNA
cd /d "%~dp0"

rem Windows Firewall: allow phones to reach this laptop (needs Administrator; harmless if it fails)
netsh advfirewall firewall show rule name="AIC Dashboard" >nul 2>&1 || netsh advfirewall firewall add rule name="AIC Dashboard" dir=in action=allow protocol=TCP localport=3000,3443 profile=any >nul 2>&1

set "ACCESS_CODE="
if exist "%~dp0access-code.txt" set /p ACCESS_CODE=<"%~dp0access-code.txt"
set "APP_TIMEZONE=Asia/Kolkata"
set "DATA_DIR=%~dp0data"

echo.
echo Server shuru ho raha hai... (pehli baar 10-20 second lag sakte hain)
"%~dp0node\node.exe" --disable-warning=ExperimentalWarning "%~dp0app\server.js"

echo.
echo ============================================================
echo  Server band ho gaya. Dobara chalane ke liye start.bat kholo.
echo ============================================================
pause
