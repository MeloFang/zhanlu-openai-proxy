@echo off
rem Auto-elevate launcher for restart-task-elevated.ps1
setlocal
chcp 936 >nul 2>nul
set "PS1=C:\Users\admin\WorkBuddy\2026-12-29-17-06-01\restart-task-elevated.ps1"
set "LOG=C:\Users\admin\WorkBuddy\2026-12-29-17-06-01\restart-task-out.log"
set "PROBE=%TEMP%\zhanlu-probe-%RANDOM%.txt"

if not exist "%PS1%" goto :nops1

echo [1/3] 正在请求管理员权限（UAC 弹窗请点“是”）...
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { $p = Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','%PS1%' -Verb RunAs -Wait -PassThru; exit $p.ExitCode } catch { Write-Host ('提权失败或已取消: ' + $_.Exception.Message); exit 1 }"
if errorlevel 1 goto :fail

echo [2/3] 执行完成，脚本日志：
echo ----------------------------------------
if exist "%LOG%" type "%LOG%"
echo ----------------------------------------

echo [3/3] 探测 8789 端口上的代码版本：
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 8 -Method Post -Uri 'http://127.0.0.1:8789/v1/responses' -ContentType 'application/json' -Body '{}'; $r.StatusCode } catch { $_.Exception.Response.StatusCode.value__ }" > "%PROBE%" 2>nul
set "CODE=000"
set /p CODE=<"%PROBE%"
del "%PROBE%" >nul 2>nul
if "%CODE%"=="" set "CODE=000"
echo   POST /v1/responses -^> %CODE%
if "%CODE%"=="404" goto :old
if "%CODE%"=="000" goto :down
echo   结论：新代码已加载（/v1/responses 路由存在）
goto :end

:old
echo   结论：还是旧代码，重启没生效
goto :end

:down
echo   结论：8789 没起来，看上面的 health 行和 run-ecloud.log
goto :end

:nops1
echo 找不到脚本: %PS1%
goto :end

:fail
echo 未执行：UAC 被取消或提权失败。

:end
echo.
pause
