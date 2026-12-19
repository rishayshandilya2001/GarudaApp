@echo off
title AIC Dashboard Server - BAND MAT KARNA
cd /d "%~dp0"

rem Windows Firewall: allow phones to reach this laptop (needs Administrator; harmless if it fails)
netsh advfirewall firewall show rule name="AIC Dashboard" >nul 2>&1 || netsh advfirewall firewall add rule name="AIC Dashboard" dir=in action=allow protocol=TCP localport=3000,3443 profile=any >nul 2>&1

set "ACCESS_CODE="
if exist "%~dp0access-code.txt" set /p ACCESS_CODE=<"%~dp0access-code.txt"
set "APP_TIMEZONE=Asia/Kolkata"
set "DATA_DIR=%~dp0data"

rem node.exe 2 hisson me aata hai (upload limit ki wajah se). Yahan jod dete hain.
if not exist "%~dp0node\node.exe" (
  if exist "%~dp0node\node.part1" if exist "%~dp0node\node.part2" (
    echo Node ke 2 hisse jod raha hoon...
    copy /b "%~dp0node\node.part1" + "%~dp0node\node.part2" "%~dp0node\node.exe" >nul
  )
)
if not exist "%~dp0node\node.exe" (
  echo.
  echo ERROR: node\node.part2 file nahi mili.
  echo Doosri zip ^(AIC-Local-2of2.zip^) me se node.part2 nikaalo aur AIC-Local\node folder me copy karo.
  echo Phir start.bat dobara chalao.
  pause
  exit /b 1
)

echo.
echo Server shuru ho raha hai... (pehli baar 10-20 second lag sakte hain)
"%~dp0node\node.exe" --disable-warning=ExperimentalWarning "%~dp0app\server.js"

echo.
echo ============================================================
echo  Server band ho gaya. Dobara chalane ke liye start.bat kholo.
echo ============================================================
pause
