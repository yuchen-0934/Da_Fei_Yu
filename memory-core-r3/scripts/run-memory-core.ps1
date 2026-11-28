$ErrorActionPreference = "Stop"

$root = "D:\DaFeiYu"
if ($env:DAFEIYU_ROOT -and [string]::Compare($env:DAFEIYU_ROOT.TrimEnd('\'), $root, [StringComparison]::OrdinalIgnoreCase) -ne 0) {
    throw "DAFEIYU_ROOT 与唯一生产根目录不一致，拒绝回退旧盘符。"
}
$env:DAFEIYU_ROOT = $root

$preflightRoot = Join-Path $root "Source-Code\Aurabot-Core\canonical\memory-core-r3"
$prodDir = Join-Path $root "Runtime\MemoryCore-R3-Prod"
$configPath = Join-Path $root "Config\Secrets\memory-core-prod.json"
$dataDir = Join-Path $root "Memory\MemoryCore"
$logDir = Join-Path $root "Runtime\DSH-Prod\supervisor\logs"
$preflightScript = Join-Path $preflightRoot "scripts\preflight-production.mjs"
$mainScript = Join-Path $prodDir "src\main.js"

foreach ($path in @($preflightRoot, $prodDir, $configPath, $dataDir, $preflightScript, $mainScript)) {
    if (-not (Test-Path -LiteralPath $path)) { throw "Memory Core 自身依赖缺失：$path" }
}
if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }

$nodeExe = (Get-Command node -ErrorAction Stop | Select-Object -First 1).Source
$preflightLog = Join-Path $logDir "memory-core.preflight.log"
$outLog = Join-Path $logDir "memory-core.service.out.log"
$errLog = Join-Path $logDir "memory-core.service.err.log"

$env:MC_CONFIG = $configPath
$env:MC_EXPECTED_ROOT = $preflightRoot
$env:MC_EXPECTED_DATA_DIR = $dataDir
$env:MC_EXPECTED_PORT = "7921"
$env:MC_REQUIRED_CALLERS = "qq-plugin,admin,extract-worker"

& $nodeExe --no-warnings $preflightScript >> $preflightLog 2>&1
$preflightExitCode = if ($null -eq $LASTEXITCODE) { 1 } else { $LASTEXITCODE }
if ($preflightExitCode -ne 0) {
    throw "Memory Core G1 自身依赖预检失败（exit=$preflightExitCode），拒绝启动；详见 $preflightLog"
}

$listeners = @(Get-NetTCPConnection -State Listen -LocalPort 7921 -ErrorAction SilentlyContinue)
if ($listeners.Count -gt 0) {
    $pids = ($listeners | ForEach-Object { $_.OwningProcess }) -join ","
    throw "端口 7921 已被占用（PID=$pids），拒绝双开；不终止不明进程。"
}

Write-Output "Starting Memory Core from production runtime at $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')..."
Push-Location $prodDir
try {
    & $nodeExe --no-warnings $mainScript >> $outLog 2>> $errLog
    $nodeExitCode = if ($null -eq $LASTEXITCODE) { 1 } else { $LASTEXITCODE }
} finally {
    Pop-Location
}
exit $nodeExitCode
