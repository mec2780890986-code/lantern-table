@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo 未找到 Node.js，请先安装 Node.js 24 或更高版本。
  echo https://nodejs.org/
  pause
  exit /b 1
)

set "DATA_DIR=%LOCALAPPDATA%\LanternTable\data"
if not exist "%DATA_DIR%" mkdir "%DATA_DIR%"

if exist "%~dp0data\lantern-table.db" if not exist "%DATA_DIR%\lantern-table.db" (
  echo 检测到旧版战役数据，正在迁移到本机数据目录……
  xcopy "%~dp0data\*" "%DATA_DIR%\" /E /I /Y >nul
)

if not exist "%DATA_DIR%\server-settings.json" (
  echo 首次运行需要设置两个密码。输入内容只保存在这台电脑。
  powershell -NoProfile -Command "$ErrorActionPreference='Stop'; function Read-Secret([string]$prompt){ $secure=Read-Host $prompt -AsSecureString; $ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure); try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) } }; $room=Read-Secret '设置默认房间密码（至少 6 位）'; $dm=Read-Secret '设置 DM 管理密码（至少 6 位）'; if($room.Length -lt 6 -or $dm.Length -lt 6){ throw '密码至少需要 6 位，请重新运行' }; $json=@{roomKey=$room;dmKey=$dm}|ConvertTo-Json; [IO.File]::WriteAllText('%DATA_DIR%\server-settings.json',$json,(New-Object Text.UTF8Encoding($false)))"
  if errorlevel 1 (
    echo 配置没有保存，请重新双击启动。
    pause
    exit /b 1
  )
)

start "" powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 1; Start-Process 'http://localhost:3000/?room=emberfall'"

echo 提灯桌正在运行：http://localhost:3000/?room=emberfall
echo 请保持此窗口开启。关闭窗口会停止本地服务。
echo 数据保存在：%DATA_DIR%
echo.
node server.mjs

echo.
echo 服务已停止。
pause
