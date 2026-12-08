@echo off
chcp 65001 >nul
where node >nul 2>nul && goto run
echo.
echo Node.js is not installed. Version 18 or newer is required.
where winget >nul 2>nul || goto manual
set A=Y
set /p A="Install Node.js LTS automatically now using winget? [Y/n]: "
if /i "%A%"=="n" goto manual
winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
echo.
echo Node.js installation finished.
echo IMPORTANT: close this window, open a NEW one and run deploy.bat again.
pause
exit /b 0
:manual
echo Install the LTS version from https://nodejs.org then run deploy.bat again.
pause
exit /b 1
:run
if "%~1"=="" goto panel
if /i "%~1"=="--cli" goto cli
node "%~dp0scripts\deploy.mjs" %*
pause
exit /b %errorlevel%
:panel
node "%~dp0scripts\admin.mjs"
pause
exit /b %errorlevel%
:cli
node "%~dp0scripts\deploy.mjs"
pause
