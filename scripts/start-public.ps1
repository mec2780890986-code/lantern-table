$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

$projectRoot = Split-Path -Parent $PSScriptRoot
$dataDir = Join-Path $env:LOCALAPPDATA "LanternTable\data"
$settingsPath = Join-Path $dataDir "server-settings.json"
$legacyDataDir = Join-Path $projectRoot "data"
$helperPath = Join-Path $PSScriptRoot "tailscale-funnel-admin.ps1"
$localUrl = "http://127.0.0.1:3000/?room=emberfall"
$healthUrl = "http://127.0.0.1:3000/api/health"

$serverProcess = $null
$adminProcess = $null
$sessionDir = $null
$stopSignalPath = $null

function Write-Stage([string]$message) {
  Write-Host ""
  Write-Host "  $message" -ForegroundColor Cyan
}

function Read-PlainSecret([string]$prompt) {
  $secure = Read-Host $prompt -AsSecureString
  $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try {
    return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
  }
}

function Test-LanternHealth {
  try {
    $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
    return $health.status -eq "ok"
  } catch {
    return $false
  }
}

function Save-FirstRunSettings {
  if (Test-Path -LiteralPath $settingsPath) { return }

  Write-Stage "首次运行：设置开团密码"
  Write-Host "  房间密码可以发给玩家；DM 密码只由你自己保存。"
  Write-Host "  输入时屏幕不会显示字符，这是正常的。"

  $roomKey = Read-PlainSecret "  设置默认房间密码（至少 6 位）"
  $dmKey = Read-PlainSecret "  设置 DM 管理密码（至少 6 位）"
  if ($roomKey.Length -lt 6 -or $dmKey.Length -lt 6) {
    throw "两个密码都必须至少 6 位。请重新运行启动器。"
  }
  if ($roomKey -eq $dmKey) {
    throw "房间密码和 DM 密码不能相同。请重新运行启动器。"
  }

  $json = @{ roomKey = $roomKey; dmKey = $dmKey } | ConvertTo-Json
  [IO.File]::WriteAllText($settingsPath, $json, (New-Object Text.UTF8Encoding($false)))
  Write-Host "  密码已保存到本机应用数据目录。" -ForegroundColor Green
}

try {
  Clear-Host
  Write-Host ""
  Write-Host "  ┌────────────────────────────────┐" -ForegroundColor DarkYellow
  Write-Host "  │       提灯桌 · 公网开团       │" -ForegroundColor Yellow
  Write-Host "  └────────────────────────────────┘" -ForegroundColor DarkYellow
  Write-Host "  本窗口保持开启时，玩家可以通过公网地址加入。"

  $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $nodeCommand) {
    throw "未找到 Node.js。请先安装 Node.js 24 或更高版本：https://nodejs.org/"
  }
  $nodeVersionText = & $nodeCommand.Source --version
  $nodeMajor = [int](($nodeVersionText -replace '^v', '').Split('.')[0])
  if ($nodeMajor -lt 24) {
    throw "当前 Node.js 是 $nodeVersionText，提灯桌需要 Node.js 24 或更高版本。"
  }

  $tailscalePath = Join-Path $env:ProgramFiles "Tailscale\tailscale.exe"
  if (-not (Test-Path -LiteralPath $tailscalePath)) {
    throw "未找到 Tailscale。请先从 https://tailscale.com/download/windows 安装并登录。"
  }
  if (-not (Test-Path -LiteralPath $helperPath)) {
    throw "缺少公网辅助脚本：$helperPath"
  }

  New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
  if ((Test-Path -LiteralPath (Join-Path $legacyDataDir "lantern-table.db")) -and
      -not (Test-Path -LiteralPath (Join-Path $dataDir "lantern-table.db"))) {
    Write-Stage "迁移旧版战役数据"
    Copy-Item -Path (Join-Path $legacyDataDir "*") -Destination $dataDir -Recurse -Force
  }
  Save-FirstRunSettings

  if (Test-LanternHealth) {
    Write-Stage "检测到提灯桌已经在本机运行，直接复用"
  } else {
    Write-Stage "启动提灯桌服务"
    $oldDataDir = $env:DATA_DIR
    $env:DATA_DIR = $dataDir
    try {
      $serverProcess = Start-Process -FilePath $nodeCommand.Source -ArgumentList "server.mjs" `
        -WorkingDirectory $projectRoot -WindowStyle Hidden -PassThru
    } finally {
      if ($null -eq $oldDataDir) {
        Remove-Item Env:DATA_DIR -ErrorAction SilentlyContinue
      } else {
        $env:DATA_DIR = $oldDataDir
      }
    }

    $ready = $false
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
      Start-Sleep -Milliseconds 500
      if ($serverProcess.HasExited) { break }
      if (Test-LanternHealth) { $ready = $true; break }
    }
    if (-not $ready) {
      throw "本地服务没有成功启动。端口 3000 可能被其他程序占用。"
    }
  }

  Write-Stage "建立 Tailscale Funnel 公网入口"
  Write-Host "  Windows 将显示一次管理员确认，请选择“是”。"
  Write-Host "  如果是首次使用，Tailscale 还会打开登录或 Funnel 授权页面。"

  $sessionDir = Join-Path $env:TEMP ("LanternTableFunnel-" + [Guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Path $sessionDir -Force | Out-Null
  $resultPath = Join-Path $sessionDir "result.json"
  $stopSignalPath = Join-Path $sessionDir "stop.signal"
  $adminArguments = "-NoProfile -ExecutionPolicy Bypass -File `"$helperPath`" -ResultPath `"$resultPath`" -StopSignalPath `"$stopSignalPath`" -ParentProcessId $PID"
  $adminProcess = Start-Process -FilePath "powershell.exe" -Verb RunAs -ArgumentList $adminArguments -PassThru

  $result = $null
  for ($wait = 0; $wait -lt 900; $wait++) {
    if (Test-Path -LiteralPath $resultPath) {
      try {
        $result = Get-Content -LiteralPath $resultPath -Raw -Encoding UTF8 | ConvertFrom-Json
        break
      } catch {}
    }
    if ($adminProcess.HasExited) { break }
    Start-Sleep -Seconds 1
  }
  if (-not $result) {
    throw "没有收到 Tailscale 的启动结果。请确认管理员窗口中的登录或授权步骤已经完成。"
  }
  if (-not $result.success) {
    throw $result.message
  }

  $publicUrl = [string]$result.url
  Write-Host ""
  Write-Host "  ┌────────────────────────────────────────────────────────────┐" -ForegroundColor DarkGreen
  Write-Host "  │  公网开团已经就绪                                          │" -ForegroundColor Green
  Write-Host "  └────────────────────────────────────────────────────────────┘" -ForegroundColor DarkGreen
  Write-Host ""
  Write-Host "  分享给玩家：" -ForegroundColor Gray
  Write-Host "  $publicUrl/?room=emberfall" -ForegroundColor Yellow
  Write-Host ""
  Write-Host "  玩家还需要你设置的房间密码。不要把 DM 密码发给玩家。"
  Write-Host "  电脑需要保持开机、联网，并让这个窗口保持开启。"
  Write-Host ""
  Start-Process "$publicUrl/?room=emberfall"
  Read-Host "  开团结束后按 Enter，关闭公网入口"
} catch {
  Write-Host ""
  Write-Host "  启动失败：$($_.Exception.Message)" -ForegroundColor Red
  Write-Host ""
  if (Test-LanternHealth) {
    Write-Host "  本机页面仍可打开：$localUrl"
  }
  Read-Host "  按 Enter 关闭窗口"
} finally {
  if ($stopSignalPath) {
    New-Item -ItemType File -Path $stopSignalPath -Force -ErrorAction SilentlyContinue | Out-Null
  }
  if ($adminProcess -and -not $adminProcess.HasExited) {
    try { $adminProcess.WaitForExit(10000) | Out-Null } catch {}
  }
  if ($serverProcess -and -not $serverProcess.HasExited) {
    Stop-Process -Id $serverProcess.Id -Force -ErrorAction SilentlyContinue
  }
  if ($sessionDir -and (Test-Path -LiteralPath $sessionDir)) {
    Remove-Item -LiteralPath $sessionDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
