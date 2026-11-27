param([switch]$Apply)

$ErrorActionPreference = 'Stop'
$target = 'D:\DaFeiYu\Config\Secrets\memory-core-prod.json'
$expectedDataDir = 'D:\DaFeiYu\Runtime\Data\MemoryCore'
$expectedIdentityId = 'aurabot-dafeiyu-core'

if (-not (Test-Path -LiteralPath $target -PathType Leaf)) { throw "生产配置不存在：$target" }
$raw = Get-Content -LiteralPath $target -Raw -Encoding UTF8
$cfg = $raw | ConvertFrom-Json
if ($cfg.host -ne '127.0.0.1' -or [int]$cfg.port -ne 7921) { throw '监听地址或端口前置检查失败' }
if ([string]$cfg.dataDir -ne $expectedDataDir) { throw '权威数据库路径前置检查失败' }
if ($cfg.PSObject.Properties.Name -contains 'identityId' -and [string]$cfg.identityId -ne $expectedIdentityId) {
    throw "配置 identityId 与数据库身份不一致：$($cfg.identityId)"
}

$dbPath = Join-Path $cfg.dataDir 'memory-core.db'
if (-not (Test-Path -LiteralPath $dbPath -PathType Leaf)) { throw "权威数据库不存在：$dbPath" }
$js = @'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1], { readOnly: true });
const row = db.prepare('SELECT value FROM meta WHERE key = \'identity_id\'').get();
db.close();
if (!row || !row.value) process.exit(2);
process.stdout.write(String(row.value));
'@
$dbIdentity = & node --no-warnings -e $js $dbPath
if ($LASTEXITCODE -ne 0 -or [string]$dbIdentity -ne $expectedIdentityId) {
    throw "数据库 identity_id 前置检查失败：$dbIdentity"
}

if (-not $Apply) {
    Write-Output '[DRY-RUN] 前置检查通过；将只添加 identityId=aurabot-dafeiyu-core。未修改文件，未重启服务。'
    exit 0
}
if ($cfg.PSObject.Properties.Name -contains 'identityId') {
    throw 'identityId 已存在，拒绝重复执行'
}

$beforeNormalized = $raw | ConvertFrom-Json
$cfg | Add-Member -NotePropertyName identityId -NotePropertyValue $expectedIdentityId
$afterRaw = ($cfg | ConvertTo-Json -Depth 100)
$afterNormalized = $afterRaw | ConvertFrom-Json
$afterNormalized.PSObject.Properties.Remove('identityId')
if (($beforeNormalized | ConvertTo-Json -Depth 100 -Compress) -ne ($afterNormalized | ConvertTo-Json -Depth 100 -Compress)) {
    throw '变更范围检查失败：除 identityId 外存在其他字段变化'
}

$backup = "$target.bak-f06-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
Copy-Item -LiteralPath $target -Destination $backup -ErrorAction Stop
$temp = "$target.tmp-f06-$PID"
try {
    [System.IO.File]::WriteAllText($temp, $afterRaw + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding($false)))
    $check = Get-Content -LiteralPath $temp -Raw -Encoding UTF8 | ConvertFrom-Json
    if ([string]$check.identityId -ne $expectedIdentityId) { throw '临时文件 identityId 后置校验失败' }
    Move-Item -LiteralPath $temp -Destination $target -Force -ErrorAction Stop
} finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force }
}

Write-Output "[APPLIED] 已仅添加 identityId；备份=$backup；未重启服务。"
