@echo off
title AIC - Saara data saaf karo
cd /d "%~dp0"
echo.
echo  DHYAN DO: Ye saare tanks aur scan history DELETE kar dega.
echo  (Pehle server wali black window band kar do.)
echo  Ek backup copy data\backup folder me rahegi.
echo.
set /p OK=Pakka? Likho  RESET  aur Enter dabao: 
if /I not "%OK%"=="RESET" (
  echo Cancel kar diya. Kuch delete nahi hua.
  pause
  exit /b
)
if not exist "%~dp0data\backup" mkdir "%~dp0data\backup"
if exist "%~dp0data\aic.db" copy /Y "%~dp0data\aic.db" "%~dp0data\backup\aic-before-manual-reset.db" >nul
del /Q "%~dp0data\aic.db" "%~dp0data\aic.db-wal" "%~dp0data\aic.db-shm" 2>nul
echo.
echo Done. Data saaf ho gaya. Ab start.bat chalao.
pause
