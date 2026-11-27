import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

const command = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$encoded = [Console]::In.ReadToEnd()
$bytes = [Convert]::FromBase64String($encoded)
$plain = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null,
  [Security.Cryptography.DataProtectionScope]::CurrentUser)
try { [Console]::Write([Convert]::ToBase64String($plain)) }
finally { [Array]::Clear($plain, 0, $plain.Length) }
`

export function readProtectedCredential(directory, role) {
  try {
    if (process.platform !== 'win32' || typeof directory !== 'string' || !isAbsolute(directory) ||
        !['qq-plugin', 'admin', 'extract-worker'].includes(role)) throw new Error()
    const input = readFileSync(join(directory, role + '.dpapi'), 'ascii').trim()
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(input)) throw new Error()
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
      input, encoding: 'ascii', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 10000, maxBuffer: 16384,
    })
    if (result.status !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(result.stdout || '')) throw new Error()
    const token = Buffer.from(result.stdout, 'base64').toString('utf8')
    if (!/^[A-Za-z0-9_-]{32,}$/.test(token)) throw new Error()
    return token
  } catch {
    throw new Error('[PROTECTED_CREDENTIAL_UNAVAILABLE] ' + role)
  }
}
