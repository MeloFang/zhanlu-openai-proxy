<#
.SYNOPSIS
  zhanlu-openai-proxy 前台启动器（检测端口占用、UTF-8 输出）。

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File start.ps1
  powershell -ExecutionPolicy Bypass -File start.ps1 -Account ecloud -Port 8789
  powershell -ExecutionPolicy Bypass -File start.ps1 -ModelPrefix ecloud
#>
param(
  [string]$Account = 'lingji',
  [int]$Port = 8788,
  [string]$ModelPrefix = ''
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$entry = Join-Path $root 'index.mjs'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host '[zhanlu-proxy] 未找到 node，请先安装 Node 18 或更高版本' -ForegroundColor Red
  exit 1
}

# 端口被历史遗留实例占用时先清掉，避免 EADDRINUSE
$occupy = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($occupy) {
  $p = Get-Process -Id $occupy.OwningProcess -ErrorAction SilentlyContinue
  if ($p -and $p.ProcessName -eq 'node') {
    Stop-Process -Id $p.Id -Force
    Write-Host "[zhanlu-proxy] 已停止占用端口 $Port 的旧实例 (PID=$($p.Id))" -ForegroundColor Yellow
    Start-Sleep -Seconds 1
  } else {
    Write-Host "[zhanlu-proxy] 端口 $Port 被 $($p.ProcessName) (PID=$($occupy.OwningProcess)) 占用，非本程序" -ForegroundColor Red
    exit 1
  }
}

$env:ACCOUNT = $Account
$env:PORT = "$Port"
if ($ModelPrefix) { $env:MODEL_PREFIX = $ModelPrefix }

Write-Host "[zhanlu-proxy] 账号=$Account  端口=$Port  Base URL=http://127.0.0.1:$Port/v1" -ForegroundColor Cyan
Write-Host '[zhanlu-proxy] API Key 填任意值（默认本机回环免校验）'
node $entry
