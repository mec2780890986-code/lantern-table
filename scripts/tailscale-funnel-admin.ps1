param(
  [Parameter(Mandatory = $true)][string]$ResultPath,
  [Parameter(Mandatory = $true)][string]$StopSignalPath,
  [Parameter(Mandatory = $true)][int]$ParentProcessId
)

$ErrorActionPreference = "Stop"
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$tailscalePath = Join-Path $env:ProgramFiles "Tailscale\tailscale.exe"
$funnelStarted = $false

function Write-Result([bool]$success, [string]$message, [string]$url = "") {
  $payload = @{ success = $success; message = $message; url = $url } | ConvertTo-Json
  [IO.File]::WriteAllText($ResultPath, $payload, (New-Object Text.UTF8Encoding($false)))
}

try {
  if (-not (Test-Path -LiteralPath $tailscalePath)) {
    throw "未找到 Tailscale。请重新安装 Tailscale 后再试。"
  }

  $statusText = (& $tailscalePath status --json 2>&1 | Out-String)
  $status = $null
  try { $status = $statusText | ConvertFrom-Json } catch {}
  if (-not $status -or $status.BackendState -ne "Running") {
    Write-Host ""
    Write-Host "Tailscale 需要登录。浏览器打开后请完成账号授权。" -ForegroundColor Yellow
    & $tailscalePath up --unattended
    if ($LASTEXITCODE -ne 0) {
      throw "Tailscale 登录没有完成。"
    }
  }

  Write-Host ""
  Write-Host "正在开启提灯桌公网入口……" -ForegroundColor Cyan
  $startText = (& $tailscalePath funnel --bg 3000 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0) {
    throw ($startText.Trim())
  }
  $funnelStarted = $true

  $funnelStatus = (& $tailscalePath funnel status 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0) {
    throw ($funnelStatus.Trim())
  }
  $combined = "$startText`n$funnelStatus"
  $urlMatch = [regex]::Match($combined, 'https://[a-zA-Z0-9.-]+\.ts\.net')
  if (-not $urlMatch.Success) {
    throw "Funnel 已启动，但没有取得公开地址。请从 Tailscale 托盘菜单检查连接状态。"
  }

  Write-Result $true "Funnel 已启动" $urlMatch.Value.TrimEnd('/')
  while ((Get-Process -Id $ParentProcessId -ErrorAction SilentlyContinue) -and
         -not (Test-Path -LiteralPath $StopSignalPath)) {
    Start-Sleep -Seconds 1
  }
} catch {
  Write-Result $false $_.Exception.Message
  Write-Host ""
  Write-Host "公网入口启动失败：$($_.Exception.Message)" -ForegroundColor Red
  Start-Sleep -Seconds 5
} finally {
  if ($funnelStarted) {
    & $tailscalePath funnel reset 2>&1 | Out-Null
  }
}
