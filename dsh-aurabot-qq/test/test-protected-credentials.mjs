import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { spawnSync, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const execute = promisify(execFile)

function protect(token) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$raw = [Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd())
try {
  $sealed = [Security.Cryptography.ProtectedData]::Protect($raw, $null,
    [Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Console]::Write([Convert]::ToBase64String($sealed))
} finally { [Array]::Clear($raw, 0, $raw.Length) }
`], { input: token, encoding: 'ascii', windowsHide: true, timeout: 10000 })
  assert.equal(result.status, 0, 'DPAPI fixture provisioning failed')
  return result.stdout
}

test('真实插件配置及 module 重启后使用 DPAPI QQ 和 admin 凭据', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qq-protected-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const credentialDir = join(root, 'credentials')
  mkdirSync(credentialDir)
  const qq = randomBytes(32).toString('hex')
  const admin = randomBytes(32).toString('hex')
  writeFileSync(join(credentialDir, 'qq-plugin.dpapi'), protect(qq))
  writeFileSync(join(credentialDir, 'admin.dpapi'), protect(admin))
  let qqRequests = 0
  let adminRequests = 0
  const server = createServer((req, res) => {
    const isAdmin = req.url === '/v1/forget/retry'
    const ok = req.headers.authorization === 'Bearer ' + (isAdmin ? admin : qq)
    if (ok && isAdmin) adminRequests++
    if (ok && !isAdmin) qqRequests++
    req.resume()
    res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => new Promise((done) => server.close(done)))
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    memory: {
      useCore: true, resilient: false, credentialDir, coreUrl: 'http://127.0.0.1:' + server.address().port,
    },
  }))
  const script = `
    import memoryModule from './src/modules/memory/index.js'
    import { loadConfig } from './src/core/config.js'
    const cfg = loadConfig()
    const noop = () => {}
    const api = { core: {}, config: () => cfg, context: noop, on: noop, every: noop, tool: noop, route: noop, log: noop }
    const memory = memoryModule.setup(api)
    await memory.retryForget('synthetic-retry')
    await memory.stats()
  `
  for (let run = 0; run < 2; run++) {
    const { stdout, stderr } = await execute(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, AURABOT_DATA_DIR: root }, timeout: 12000, windowsHide: true,
    })
    assert.equal((stdout + stderr).includes(qq) || (stdout + stderr).includes(admin), false)
  }
  assert.ok(qqRequests >= 2)
  assert.equal(adminRequests, 2)
})
