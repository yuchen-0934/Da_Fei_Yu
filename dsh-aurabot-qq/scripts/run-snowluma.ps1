$ErrorActionPreference = "Stop"

$root = "D:\DaFeiYu"
if ($env:DAFEIYU_ROOT -and [string]::Compare($env:DAFEIYU_ROOT.TrimEnd('\'), $root, [StringComparison]::OrdinalIgnoreCase) -ne 0) {
    throw "DAFEIYU_ROOT 与唯一生产根目录不一致，拒绝回退旧盘符。"
}
$env:DAFEIYU_ROOT = $root
$configPath = "D:\DaFeiYu\Config\snowluma-prod.json"
$pluginDir = Join-Path $root "Source-Code\Aurabot-Core\canonical\dsh-aurabot-qq"
$preflightScript = Join-Path $pluginDir "scripts\verify-external-runtime.mjs"
$baseline = Join-Path $pluginDir "config\external-dependencies.json"
$nodeExe = (Get-Command node -ErrorAction Stop | Select-Object -First 1).Source

& $nodeExe $preflightScript --root $root --baseline $baseline --component snowluma
if ($LASTEXITCODE -ne 0) { throw "SnowLuma 生产入口自身依赖预检失败，拒绝启动。" }

$snowCfg = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
$snowDir = [string]$snowCfg.dir
if ([string]::IsNullOrWhiteSpace($snowDir)) { throw "SnowLuma 配置缺少 dir，禁止回退用户目录" }
if (-not (Test-Path -LiteralPath (Join-Path $snowDir "index.mjs"))) { throw "SnowLuma 入口不存在：$snowDir\index.mjs" }
$snowNode = Join-Path $snowDir "node.exe"
if (-not (Test-Path -LiteralPath $snowNode)) { throw "SnowLuma Node 不存在：$snowNode" }
$logDir = "D:\DaFeiYu\Runtime\DSH-Prod\supervisor\logs"
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }

$outLog = Join-Path $logDir "snowluma.service.out.log"
$errLog = Join-Path $logDir "snowluma.service.err.log"
Set-Location $snowDir
Write-Output "Starting SnowLuma at $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')..."
& $snowNode (Join-Path $snowDir "index.mjs") >> $outLog 2>> $errLog
