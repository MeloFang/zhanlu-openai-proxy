@echo off
rem zhanlu-proxy watchdog: restart the gateway forever, so a crash never leaves you without a model.
rem Usage: watchdog.cmd [account] [port]
rem   default: lingji 8788
setlocal
set "DIR=%~dp0"
set "ACCOUNT=%~1"
if "%ACCOUNT%"=="" set "ACCOUNT=lingji"
set "PORT=%~2"
if "%PORT%"=="" set "PORT=8788"
set "ACCOUNT=%ACCOUNT%"
set "PORT=%PORT%"

set "NODE=node"
where node >nul 2>nul
if errorlevel 1 set "NODE=C:\Program Files\nodejs\node.exe"

:loop
"%NODE%" "%DIR%index.mjs" >> "%DIR%run.log" 2>&1
rem gateway exited; wait ~3s then restart
ping -n 4 -w 500 127.0.0.1 >nul
goto loop
