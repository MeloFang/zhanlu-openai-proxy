@echo off
setlocal
set "DIR=%~dp0"
cd /d "%DIR%"

if /i "%~1"=="stop" goto :do_stop
if /i "%~1"=="status" goto :do_status

set "ACCOUNT=%~1"
if "%ACCOUNT%"=="" set "ACCOUNT=lingji"
set "PORT=%~2"
if "%PORT%"=="" set "PORT=8788"

set "ACCOUNT=%ACCOUNT%"
set "PORT=%PORT%"
echo [zhanlu-proxy] account=%ACCOUNT%  port=%PORT%
echo [zhanlu-proxy] Base URL = http://127.0.0.1:%PORT%/v1   API Key = any
node "%DIR%index.mjs"
echo.
echo [zhanlu-proxy] exited, code=%ERRORLEVEL%
pause
exit /b 0

:do_stop
echo Stopping zhanlu-proxy node processes under: %DIR%
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*zhanlu-openai-proxy*' } | ForEach-Object { Write-Host ('  kill PID ' + $_.ProcessId); Stop-Process -Id $_.ProcessId -Force }"
echo Done.
pause
exit /b 0

:do_status
echo Listening ports 8788 / 8789:
netstat -ano | findstr /R /C:":8788 .*LISTENING" /C:":8789 .*LISTENING"
echo.
echo Try: curl http://127.0.0.1:8788/health
pause
exit /b 0
