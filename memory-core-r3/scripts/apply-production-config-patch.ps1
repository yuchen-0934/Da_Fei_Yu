param([switch]$Apply)

$ErrorActionPreference = 'Stop'
$target = 'D:\DaFeiYu\Config\Secrets\memory-core-prod.json'
$expectedSha256 = '6749ea085d4b7d71c33de33a5d9c41a2fad18e625651de5e8671437ea3096dbd'
$expectedDataDir = 'D:\DaFeiYu\Runtime\Data\MemoryCore'

if (-not (Test-Path -LiteralPath $target -PathType Leaf)) {
    throw "生产配置不存在：$target"
}

$actualSha256 = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actualSha256 -ne $expectedSha256) {
    throw "生产配置 SHA256 前置检查失败：expected=$expectedSha256 actual=$actualSha256"
}

$raw = Get-Content -LiteralPath $target -Raw -Encoding UTF8
$cfg = $raw | ConvertFrom-Json
if ($cfg.host -ne '127.0.0.1' -or [int]$cfg.port -ne 7921) {
    throw '监听地址或端口前置检查失败'
}
if ([string]$cfg.dataDir -ne $expectedDataDir) {
    throw '权威数据库路径前置检查失败'
}
$qq = $cfg.callers.'qq-plugin'
if ($null -eq $qq -or -not @($qq.perms).Contains('forget:cancel')) {
    if ($null -eq $qq) { throw '缺少 qq-plugin caller' }
} else {
    throw 'qq-plugin 已包含 forget:cancel，拒绝重复执行'
}
foreach ($name in $cfg.callers.PSObject.Properties.Name) {
    if ($name -ne 'qq-plugin' -and $name -ne 'admin' -and @($cfg.callers.$name.perms).Contains('forget:cancel')) {
        throw "其他 caller 已显式获得 forget:cancel：$name"
    }
}

if (-not $Apply) {
    Write-Output '[DRY-RUN] 前置检查通过；将只向 qq-plugin.perms 添加 forget:cancel。未修改文件，未重启服务。'
    exit 0
}

$beforeNormalized = $raw | ConvertFrom-Json
$beforeNormalized.callers.'qq-plugin'.perms = @()
$qq.perms = @($qq.perms) + 'forget:cancel'
$afterRaw = ($cfg | ConvertTo-Json -Depth 100)
$afterNormalized = $afterRaw | ConvertFrom-Json
$afterNormalized.callers.'qq-plugin'.perms = @()
if (($beforeNormalized | ConvertTo-Json -Depth 100 -Compress) -ne ($afterNormalized | ConvertTo-Json -Depth 100 -Compress)) {
    throw '变更范围检查失败：除 qq-plugin.perms 外存在其他字段变化'
}
if (@($cfg.callers.'qq-plugin'.perms).Count -ne 11 -or -not @($cfg.callers.'qq-plugin'.perms).Contains('forget:cancel')) {
    throw '后置权限集合检查失败'
}

$backup = "$target.bak-f01-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
Copy-Item -LiteralPath $target -Destination $backup -ErrorAction Stop
$temp = "$target.tmp-f01-$PID"
try {
    [System.IO.File]::WriteAllText($temp, $afterRaw + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding($false)))
    $check = Get-Content -LiteralPath $temp -Raw -Encoding UTF8 | ConvertFrom-Json
    if (-not @($check.callers.'qq-plugin'.perms).Contains('forget:cancel')) {
        throw '临时文件后置校验失败'
    }
    Move-Item -LiteralPath $temp -Destination $target -Force -ErrorAction Stop
} finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force }
}

Write-Output "[APPLIED] 已仅添加 qq-plugin forget:cancel；备份=$backup；未重启服务。"
