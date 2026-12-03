<#
.SYNOPSIS
  把 zhanlu-openai-proxy 注册成「开机自启、关掉终端也不掉」的常驻服务。

.DESCRIPTION
  用 Windows 计划任务实现，关键在于三点：
    1. LogonType = S4U —— 任务跑在 session 0（系统会话），不依赖任何终端窗口，
       关掉 PowerShell / CMD / Windows Terminal 都不影响；
    2. 外面套一层 watchdog.cmd 死循环 —— 进程崩了 3 秒后自动拉起；
    3. ExecutionTimeLimit = 0 —— 不设时限，否则 Windows 默认 72 小时后会杀掉任务。

  需要管理员权限（注册 S4U 任务）。

.EXAMPLE
  # 内网账号，端口 8788
  powershell -ExecutionPolicy Bypass -File install-task.ps1

.EXAMPLE
  # 公网账号，端口 8789，模型名加前缀避免与上一条冲突
  powershell -ExecutionPolicy Bypass -File install-task.ps1 -Account ecloud -Port 8789 -ModelPrefix ecloud

.EXAMPLE
  # 卸载
  powershell -ExecutionPolicy Bypass -File install-task.ps1 -Account ecloud -Uninstall
#>
param(
  [string]$Account = 'lingji',
  [int]$Port = 8788,
  [string]$Name = '',
  [string]$ModelPrefix = '',
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$entry = Join-Path $root 'index.mjs'
if (-not $Name) { $Name = "zhanlu-proxy-$Account" }

# ---------- 卸载 ----------
if ($Uninstall) {
  if (Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $Name -Confirm:$false
    Write-Host "[zhanlu-proxy] 已移除计划任务 $Name" -ForegroundColor Yellow
  } else {
    Write-Host "[zhanlu-proxy] 计划任务 $Name 不存在" -ForegroundColor DarkGray
  }
  return
}

# ---------- 前置检查 ----------
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw '未找到 node，请先安装 Node 18 或更高版本' }

if (-not (Test-Path $entry)) { throw "找不到 $entry" }

Write-Host '[zhanlu-proxy] 读取湛卢登录态：' -ForegroundColor Cyan
& $node $entry --accounts
if ($LASTEXITCODE -ne 0) { throw '读取登录态失败，请先安装湛卢并在客户端登录一次' }

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Write-Host '[zhanlu-proxy] 提示：注册 S4U 任务需要管理员权限，请以管理员身份运行 PowerShell' -ForegroundColor Yellow
}

# ---------- 生成该实例专属的 watchdog ----------
# 每个实例一个 watchdog，各自带账号/端口/前缀参数，互不干扰
$wdName = "watchdog-$Account.cmd"
$wdPath = Join-Path $root $wdName
$logPath = Join-Path $root "run-$Account.log"

$wdLines = @(
  '@echo off',
  "rem zhanlu-openai-proxy watchdog for account=$Account port=$Port",
  'setlocal',
  "set `"ACCOUNT=$Account`"",
  "set `"PORT=$Port`"",
  "set `"MODEL_PREFIX=$ModelPrefix`"",
  "set `"NODE=$node`"",
  ':loop',
  "`"%NODE%`" `"$entry`" >> `"$logPath`" 2>&1",
  'ping -n 4 -w 500 127.0.0.1 >NUL',
  'goto loop'
)
[IO.File]::WriteAllText($wdPath, (($wdLines -join "`r`n") + "`r`n"), [Text.Encoding]::GetEncoding(936))
Write-Host "[zhanlu-proxy] 已生成看门狗 $wdName" -ForegroundColor DarkGray

# ---------- 注册计划任务 ----------
if (Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue) {
  Write-Host "[zhanlu-proxy] 任务 $Name 已存在，将覆盖" -ForegroundColor Yellow
  Stop-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $Name -Confirm:$false
}

$cmdExe = Join-Path $env:WINDIR 'System32\cmd.exe'
$action = New-ScheduledTaskAction -Execute $cmdExe -Argument "/c `"$wdPath`"" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType S4U -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -Hidden `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -MultipleInstances IgnoreNew `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskName $Name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description "湛卢模型反代 127.0.0.1:$Port ($Account)" -Force | Out-Null
Start-ScheduledTask -TaskName $Name
Start-Sleep -Seconds 3

# ---------- 验证 ----------
$t = Get-ScheduledTask -TaskName $Name
Write-Host ''
Write-Host "[zhanlu-proxy] 任务 $Name 状态=$($t.State)  LogonType=$($t.Principal.LogonType)  时限=$($t.Settings.ExecutionTimeLimit)" -ForegroundColor Green

$listen = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($listen) {
  Write-Host "[zhanlu-proxy] 端口 $Port 已监听 (PID=$($listen[0].OwningProcess))" -ForegroundColor Green
  try {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 8
    Write-Host "[zhanlu-proxy] 健康检查 OK：账号=$($h.account) 上游=$($h.modelBaseUrl)" -ForegroundColor Green
  } catch {
    Write-Host "[zhanlu-proxy] 健康检查失败：$($_.Exception.Message)" -ForegroundColor Red
  }
} else {
  Write-Host "[zhanlu-proxy] 端口 $Port 没有监听，看日志：$logPath" -ForegroundColor Red
}

Write-Host ''
Write-Host '客户端配置：' -ForegroundColor Cyan
Write-Host "  Base URL : http://127.0.0.1:$Port/v1"
Write-Host '  API Key  : 任意（默认本机回环免校验）'
Write-Host ''
Write-Host "本任务跑在 session 0，关掉所有终端窗口不影响；停止用：install-task.ps1 -Account $Account -Uninstall" -ForegroundColor DarkGray
