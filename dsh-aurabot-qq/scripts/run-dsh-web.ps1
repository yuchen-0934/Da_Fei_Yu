$ErrorActionPreference = "Stop"

$root = "D:\DaFeiYu"
if ($env:DAFEIYU_ROOT -and [string]::Compare($env:DAFEIYU_ROOT.TrimEnd('\'), $root, [StringComparison]::OrdinalIgnoreCase) -ne 0) {
    throw "DAFEIYU_ROOT 与唯一生产根目录不一致，拒绝回退旧盘符。"
}
$env:DAFEIYU_ROOT = $root
$env:DSH_HOME = "D:\DaFeiYu\Runtime\DSH-Prod\dsh-home"
$env:AURABOT_WORKSPACE = "D:\DaFeiYu\Runtime\qq-chats"
$workDir = "D:\DaFeiYu\Runtime\DSH-Prod"
$logDir = "D:\DaFeiYu\Runtime\DSH-Prod\supervisor\logs"
$pluginDir = Join-Path $root "Source-Code\Aurabot-Core\canonical\dsh-aurabot-qq"
$preflightScript = Join-Path $pluginDir "scripts\verify-external-runtime.mjs"
$baseline = Join-Path $pluginDir "config\external-dependencies.json"
$nodeExe = (Get-Command node -ErrorAction Stop | Select-Object -First 1).Source

& $nodeExe $preflightScript --root $root --baseline $baseline --component dsh
if ($LASTEXITCODE -ne 0) { throw "DSH Web 生产入口自身依赖预检失败，拒绝启动。" }

if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$errLog = Join-Path $logDir "dsh-web.service.err.log"
$launchUrlFile = "D:\DaFeiYu\Config\Secrets\dsh-web-launch-url.txt"
New-Item -ItemType File -Path $launchUrlFile -Force | Out-Null
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
& icacls.exe $launchUrlFile /inheritance:r /grant:r "*${sid}:(F)" "*S-1-5-18:(F)" | Out-Null

$binJs = "D:\DSH\DSH Desktop\resources\app\node_modules\@deepseek-ai\dsh\lib\bin.js"
Set-Location $workDir
$arguments = '"{0}" --profile web --port 43121 --no-open' -f $binJs
$process = Start-Process -FilePath $nodeExe -ArgumentList $arguments -WorkingDirectory $workDir -WindowStyle Hidden -RedirectStandardOutput $launchUrlFile -RedirectStandardError $errLog -PassThru
$process.WaitForExit()
exit $process.ExitCode
