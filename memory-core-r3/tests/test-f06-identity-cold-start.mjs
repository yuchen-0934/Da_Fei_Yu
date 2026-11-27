import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { openDb } from '../src/db.js'
import { initIdentity, getIdentity } from '../src/identity.js'
import { createStore } from '../src/store.js'

const coreRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const mainPath = path.join(coreRoot, 'src/main.js')

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}

function makeEnv(t, { identityId = 'cold-start-identity', ownerQQ = '10000001', withIdentity = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f06-cold-start-'))
  const dataDir = path.join(dir, 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  const dbPath = path.join(dataDir, 'memory-core.db')
  if (withIdentity) {
    const db = openDb(dbPath)
    initIdentity(db, { identityId, creator: ownerQQ, now: 1 })
    db.close()
  }
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { dir, dataDir, dbPath, identityId, ownerQQ }
}

async function writeConfig(env, { includeIdentity = true, port } = {}) {
  const cfg = {
    port,
    host: '127.0.0.1',
    dataDir: env.dataDir,
    ownerQQ: env.ownerQQ,
    auditReads: false,
    recallLogKeep: 50,
    bodyLimitBytes: 262144,
    source: {},
    extract: {},
    callers: {
      admin: { token: 'synthetic-cold-start-token', base: 'admin', perms: ['*'] },
    },
  }
  if (includeIdentity) cfg.identityId = env.identityId
  const configPath = path.join(env.dir, 'config.json')
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2))
  return configPath
}

function startCore(configPath) {
  const proc = spawn(process.execPath, ['--no-warnings', mainPath], {
    cwd: coreRoot,
    env: { ...process.env, MC_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  proc.stdout.on('data', (chunk) => { stdout += chunk.toString() })
  proc.stderr.on('data', (chunk) => { stderr += chunk.toString() })
  return { proc, output: () => stdout + stderr }
}

async function waitHealth(proc, port, output) {
  const started = Date.now()
  while (Date.now() - started < 5000) {
    if (proc.exitCode !== null) throw new Error(`Core exited before health: ${proc.exitCode}\n${output()}`)
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`)
      if (response.ok) return await response.json()
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`Core health timeout\n${output()}`)
}

async function stopCore(proc) {
  if (proc.exitCode !== null) return
  proc.kill('SIGTERM')
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 3000)
    proc.once('exit', () => { clearTimeout(timer); resolve() })
  })
}

async function waitExit(proc, timeoutMs = 5000) {
  if (proc.exitCode !== null) return proc.exitCode
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('process did not exit')), timeoutMs)
    proc.once('exit', (code) => { clearTimeout(timer); resolve(code) })
  })
}

test('F-06 empty DB with explicit identity starts and remains stable across restart', async (t) => {
  const env = makeEnv(t)
  const port = await freePort()
  const configPath = await writeConfig(env, { port })
  // 首次安装需显式授权初始化（Redline 2 Fail-Closed）
  const initProc = spawn(process.execPath, ['--no-warnings', path.join(coreRoot, 'src', 'init-db.js'), '--confirm-init'], {
    cwd: coreRoot,
    env: { ...process.env, MC_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  assert.equal(await waitExit(initProc), 0)
  let core = startCore(configPath)
  let health = await waitHealth(core.proc, port, core.output)
  assert.equal(health.identity.identity_id, env.identityId)
  await stopCore(core.proc)

  core = startCore(configPath)
  health = await waitHealth(core.proc, port, core.output)
  assert.equal(health.identity.identity_id, env.identityId)
  await stopCore(core.proc)

  const db = openDb(env.dbPath)
  try {
    assert.equal(getIdentity(db).identity_id, env.identityId)
    assert.equal(getIdentity(db).creator, env.ownerQQ)
  } finally {
    db.close()
  }
})

test('F-06 existing identity DB starts without configured identityId', async (t) => {
  const env = makeEnv(t, { withIdentity: true })
  const port = await freePort()
  const configPath = await writeConfig(env, { includeIdentity: false, port })
  const core = startCore(configPath)
  const health = await waitHealth(core.proc, port, core.output)
  assert.equal(health.identity.identity_id, env.identityId)
  await stopCore(core.proc)
})

test('F-06 missing identityId fails clearly before listening and does not bind a default owner', async (t) => {
  const env = makeEnv(t)
  const port = await freePort()
  const configPath = await writeConfig(env, { includeIdentity: false, port })
  const core = startCore(configPath)
  const code = await waitExit(core.proc)
  assert.notEqual(code, 0)
  assert.match(core.output(), /AUTHORITATIVE_DB_MISSING|MEMORY_CORE_IDENTITY_ID_REQUIRED/)
  assert.doesNotMatch(core.output(), /ReferenceError/)
  assert.equal(fs.existsSync(env.dbPath), false)
})

test('F-06 configured identity mismatch rejects an existing identity DB', async (t) => {
  const env = makeEnv(t, { identityId: 'identity-a', withIdentity: true })
  const port = await freePort()
  const configPath = await writeConfig(env, { port })
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  cfg.identityId = 'identity-b'
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2))
  const core = startCore(configPath)
  const code = await waitExit(core.proc)
  assert.notEqual(code, 0)
  assert.match(core.output(), /MEMORY_CORE_IDENTITY_MISMATCH/)
})

test('F-06 store rejects missing owner or identity instead of guessing', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f06-store-config-'))
  const db = openDb(path.join(dir, 'memory-core.db'))
  t.after(() => {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  assert.throws(() => createStore({ db, cfg: { identityId: 'test-id' } }), /MEMORY_CORE_OWNER_QQ_REQUIRED/)
  assert.throws(() => createStore({ db, cfg: { ownerQQ: '10000001' } }), /MEMORY_CORE_IDENTITY_ID_REQUIRED/)
})
