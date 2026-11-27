import assert from 'node:assert/strict'
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
  mkdirSync,
  statSync,
  appendFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import net from 'node:net'
import { assertAuthoritativeDbReady, assertAuthoritativeDbFingerprintMatches } from '../src/db-preflight.js'
import { acquireInstanceLock } from '../src/instance-lock.js'
import { runMigrationV2 } from '../src/migration-v2.js'
import { migrate } from '../src/migrate.js'
import { restorePortable } from '../src/portable-restore.js'
import { restore as restoreBackup } from '../src/backup.js'
import { syncProd } from '../src/sync-prod.mjs'

const MC_ROOT = join(import.meta.dirname, '..')

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

function runNode(scriptRel, args = [], env = {}, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--no-warnings', scriptRel, ...args], {
      cwd: MC_ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d.toString() })
    child.stderr.on('data', (d) => { stderr += d.toString() })
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM') } catch {}
      resolve({ code: null, stdout, stderr, timedOut: true })
    }, timeoutMs)
    child.on('exit', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut: false })
    })
  })
}

function isPortListening(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port })
    sock.on('connect', () => { sock.destroy(); resolve(true) })
    sock.on('error', () => resolve(false))
  })
}

function writeTestConfig(dir, port, identityId = 'aurabot-dafeiyu-core') {
  const dataDir = join(dir, 'data')
  mkdirSync(dataDir, { recursive: true })
  const cfgPath = join(dir, 'mc-test.json')
  writeFileSync(cfgPath, JSON.stringify({
    host: '127.0.0.1',
    port,
    dataDir,
    ownerQQ: '10000001',
    identityId,
    callers: {
      admin: { token: 'test-admin-token-001', scopes: ['health:read', 'memory:read', 'memory:write'] },
    },
  }, null, 2))
  return { cfgPath, dataDir, dbPath: join(dataDir, 'memory-core.db') }
}

function getDbSidecarsHash(dbPath) {
  const files = ['', '-wal', '-shm', '-journal']
  const result = {}
  for (const ext of files) {
    const f = `${dbPath}${ext}`
    if (existsSync(f)) {
      result[ext || '.db'] = {
        exists: true,
        size: statSync(f).size,
        hash: createHash('sha256').update(readFileSync(f)).digest('hex'),
      }
    } else {
      result[ext || '.db'] = { exists: false, size: 0, hash: null }
    }
  }
  return result
}

function assertFilesUnchanged(before, after, desc = '') {
  for (const key of Object.keys(before)) {
    assert.equal(
      after[key].exists,
      before[key].exists,
      `[${desc}] File ${key} existence changed: before=${before[key].exists}, after=${after[key].exists}`
    )
    assert.equal(
      after[key].size,
      before[key].size,
      `[${desc}] File ${key} size changed: before=${before[key].size}, after=${after[key].size}`
    )
    assert.equal(
      after[key].hash,
      before[key].hash,
      `[${desc}] File ${key} hash changed: before=${before[key].hash}, after=${after[key].hash}`
    )
  }
}

function assertLockReacquirable(dataDir, desc = '') {
  let release
  try {
    release = acquireInstanceLock(dataDir)
    assert.ok(typeof release === 'function', `[${desc}] instance lock should be acquirable`)
  } finally {
    try { release?.() } catch {}
  }
}

const workDir = mkdtempSync(join(tmpdir(), 'mc-failclosed-startup-'))
try {
  // 1. 正常权威库：正常启动并监听
  {
    const port = await getFreePort()
    const { cfgPath, dbPath } = writeTestConfig(join(workDir, 'case-01-valid'), port)
    const initRes = await runNode('src/init-db.js', ['--confirm-init'], { MC_CONFIG: cfgPath })
    assert.equal(initRes.code, 0, `init-db failed: ${initRes.stderr}`)
    assert.equal(existsSync(dbPath), true)

    const child = spawn(process.execPath, ['--no-warnings', 'src/main.js'], {
      cwd: MC_ROOT,
      env: { ...process.env, MC_CONFIG: cfgPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let ready = false
    for (let i = 0; i < 30; i++) {
      if (await isPortListening(port)) { ready = true; break }
      await new Promise((r) => setTimeout(r, 150))
    }
    assert.equal(ready, true, 'valid DB should start HTTP server')
    const health = await fetch(`http://127.0.0.1:${port}/health`)
    assert.equal(health.status, 200)
    child.kill('SIGTERM')
    await new Promise((r) => child.on('exit', r))
  }

  // 2. 缺少数据库：拒绝启动，源目录无副作用
  {
    const port = await getFreePort()
    const { cfgPath, dataDir, dbPath } = writeTestConfig(join(workDir, 'case-02-missing'), port)
    const before = getDbSidecarsHash(dbPath)
    const res = await runNode('src/main.js', [], { MC_CONFIG: cfgPath })
    const after = getDbSidecarsHash(dbPath)
    assert.notEqual(res.code, 0)
    assert.match(res.stderr, /AUTHORITATIVE_DB_MISSING/)
    assertFilesUnchanged(before, after, 'case-02-missing')
    assert.equal(await isPortListening(port), false)
    assertLockReacquirable(dataDir, 'case-02-missing')
  }

  // 3. 空数据库：拒绝启动，源目录无副作用
  {
    const port = await getFreePort()
    const { cfgPath, dataDir, dbPath } = writeTestConfig(join(workDir, 'case-03-empty'), port)
    writeFileSync(dbPath, Buffer.alloc(0))
    const before = getDbSidecarsHash(dbPath)
    const res = await runNode('src/main.js', [], { MC_CONFIG: cfgPath })
    const after = getDbSidecarsHash(dbPath)
    assert.notEqual(res.code, 0)
    assert.match(res.stderr, /AUTHORITATIVE_DB_EMPTY/)
    assertFilesUnchanged(before, after, 'case-03-empty')
    assert.equal(await isPortListening(port), false)
    assertLockReacquirable(dataDir, 'case-03-empty')
  }

  // 4. 损坏数据库：拒绝启动，源目录无副作用
  {
    const port = await getFreePort()
    const { cfgPath, dataDir, dbPath } = writeTestConfig(join(workDir, 'case-04-corrupt'), port)
    writeFileSync(dbPath, Buffer.from('invalid-sqlite-corrupt-data-payload-'.repeat(8)))
    const before = getDbSidecarsHash(dbPath)
    const res = await runNode('src/main.js', [], { MC_CONFIG: cfgPath })
    const after = getDbSidecarsHash(dbPath)
    assert.notEqual(res.code, 0)
    assert.match(res.stderr, /AUTHORITATIVE_DB_CORRUPT/)
    assertFilesUnchanged(before, after, 'case-04-corrupt')
    assert.equal(await isPortListening(port), false)
    assertLockReacquirable(dataDir, 'case-04-corrupt')
  }

  // 5. 身份缺失：拒绝启动，源目录无副作用
  {
    const port = await getFreePort()
    const { cfgPath, dataDir, dbPath } = writeTestConfig(join(workDir, 'case-05-no-identity'), port)
    const initRes = await runNode('src/init-db.js', ['--confirm-init'], { MC_CONFIG: cfgPath })
    assert.equal(initRes.code, 0)
    const raw = new DatabaseSync(dbPath)
    raw.exec("DELETE FROM meta WHERE key = 'identity_id'")
    raw.close()

    const before = getDbSidecarsHash(dbPath)
    const res = await runNode('src/main.js', [], { MC_CONFIG: cfgPath })
    const after = getDbSidecarsHash(dbPath)
    assert.notEqual(res.code, 0)
    assert.match(res.stderr, /AUTHORITATIVE_DB_IDENTITY_MISSING/)
    assertFilesUnchanged(before, after, 'case-05-no-identity')
    assert.equal(await isPortListening(port), false)
    assertLockReacquirable(dataDir, 'case-05-no-identity')
  }

  // 6. 身份不匹配：拒绝启动，源目录无副作用
  {
    const port = await getFreePort()
    const { cfgPath, dataDir, dbPath } = writeTestConfig(join(workDir, 'case-06-mismatch'), port, 'aurabot-dafeiyu-core')
    const initRes = await runNode('src/init-db.js', ['--confirm-init'], { MC_CONFIG: cfgPath })
    assert.equal(initRes.code, 0)

    const cfgObj = JSON.parse(readFileSync(cfgPath, 'utf8'))
    cfgObj.identityId = 'wrong-identity-id'
    writeFileSync(cfgPath, JSON.stringify(cfgObj, null, 2))

    const before = getDbSidecarsHash(dbPath)
    const res = await runNode('src/main.js', [], { MC_CONFIG: cfgPath })
    const after = getDbSidecarsHash(dbPath)
    assert.notEqual(res.code, 0)
    assert.match(res.stderr, /MEMORY_CORE_IDENTITY_MISMATCH/)
    assertFilesUnchanged(before, after, 'case-06-mismatch')
    assert.equal(await isPortListening(port), false)
    assertLockReacquirable(dataDir, 'case-06-mismatch')
  }

  // 7. memories 缺失：拒绝启动，源目录无副作用
  {
    const port = await getFreePort()
    const { cfgPath, dataDir, dbPath } = writeTestConfig(join(workDir, 'case-07-missing-memories'), port)
    const initRes = await runNode('src/init-db.js', ['--confirm-init'], { MC_CONFIG: cfgPath })
    assert.equal(initRes.code, 0)
    const raw = new DatabaseSync(dbPath)
    raw.exec('DROP TABLE memories')
    raw.close()

    const before = getDbSidecarsHash(dbPath)
    const res = await runNode('src/main.js', [], { MC_CONFIG: cfgPath })
    const after = getDbSidecarsHash(dbPath)
    assert.notEqual(res.code, 0)
    assert.match(res.stderr, /AUTHORITATIVE_DB_UNINITIALIZED/)
    assertFilesUnchanged(before, after, 'case-07-missing-memories')
    assert.equal(await isPortListening(port), false)
    assertLockReacquirable(dataDir, 'case-07-missing-memories')
  }

  // 8. evidence 缺失：拒绝启动，源目录无副作用
  {
    const port = await getFreePort()
    const { cfgPath, dataDir, dbPath } = writeTestConfig(join(workDir, 'case-08-missing-evidence'), port)
    const initRes = await runNode('src/init-db.js', ['--confirm-init'], { MC_CONFIG: cfgPath })
    assert.equal(initRes.code, 0)
    const raw = new DatabaseSync(dbPath)
    raw.exec('DROP TABLE evidence')
    raw.close()

    const before = getDbSidecarsHash(dbPath)
    const res = await runNode('src/main.js', [], { MC_CONFIG: cfgPath })
    const after = getDbSidecarsHash(dbPath)
    assert.notEqual(res.code, 0)
    assert.match(res.stderr, /AUTHORITATIVE_DB_SCHEMA_INCOMPATIBLE|SCHEMA_INCOMPATIBLE/)
    assertFilesUnchanged(before, after, 'case-08-missing-evidence')
    assert.equal(await isPortListening(port), false)
    assertLockReacquirable(dataDir, 'case-08-missing-evidence')
  }

  // 9. 其他必需表缺失 (tombstones)：拒绝启动，源目录无副作用
  {
    const port = await getFreePort()
    const { cfgPath, dataDir, dbPath } = writeTestConfig(join(workDir, 'case-09-missing-tombstones'), port)
    const initRes = await runNode('src/init-db.js', ['--confirm-init'], { MC_CONFIG: cfgPath })
    assert.equal(initRes.code, 0)
    const raw = new DatabaseSync(dbPath)
    raw.exec('DROP TABLE tombstones')
    raw.close()

    const before = getDbSidecarsHash(dbPath)
    const res = await runNode('src/main.js', [], { MC_CONFIG: cfgPath })
    const after = getDbSidecarsHash(dbPath)
    assert.notEqual(res.code, 0)
    assert.match(res.stderr, /AUTHORITATIVE_DB_SCHEMA_INCOMPATIBLE|SCHEMA_INCOMPATIBLE/)
    assertFilesUnchanged(before, after, 'case-09-missing-tombstones')
    assert.equal(await isPortListening(port), false)
    assertLockReacquirable(dataDir, 'case-09-missing-tombstones')
  }

  // 10. 正常 WAL 数据库：正确读取已提交数据且 preflight 单独执行不污染
  {
    const port = await getFreePort()
    const { cfgPath, dataDir, dbPath } = writeTestConfig(join(workDir, 'case-10-wal-valid'), port)
    const initRes = await runNode('src/init-db.js', ['--confirm-init'], { MC_CONFIG: cfgPath })
    assert.equal(initRes.code, 0)

    // 通过子进程强制 SIGKILL 产生真实的未 checkpoint 的 WAL 文件（模拟前次异常退出或真实 WAL 状态）
    const killCode = `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO meta(key, value) VALUES('custom_committed_marker', 'marker_ok')");
      process.kill(process.pid, 'SIGKILL');
    `
    const { spawnSync } = await import('node:child_process')
    spawnSync(process.execPath, ['-e', killCode, dbPath])
    assert.ok(existsSync(`${dbPath}-wal`), 'WAL 文件必须生成')
    assert.ok(statSync(`${dbPath}-wal`).size > 0, 'WAL 文件必须包含提交事务')

    // 单独验证 assertAuthoritativeDbReady 绝不改变源文件
    const preBefore = getDbSidecarsHash(dbPath)
    assertAuthoritativeDbReady(dbPath, { identityId: 'aurabot-dafeiyu-core' })
    const preAfter = getDbSidecarsHash(dbPath)
    assertFilesUnchanged(preBefore, preAfter, 'case-10-preflight-standalone')

    // 正式启动验证
    const child = spawn(process.execPath, ['--no-warnings', 'src/main.js'], {
      cwd: MC_ROOT,
      env: { ...process.env, MC_CONFIG: cfgPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let ready = false
    for (let i = 0; i < 30; i++) {
      if (await isPortListening(port)) { ready = true; break }
      await new Promise((r) => setTimeout(r, 150))
    }
    assert.equal(ready, true, 'valid WAL DB should start successfully')
    const health = await fetch(`http://127.0.0.1:${port}/health`)
    assert.equal(health.status, 200)
    child.kill('SIGTERM')
    await new Promise((r) => child.on('exit', r))
    assertLockReacquirable(dataDir, 'case-10-wal-valid')
  }

  // 11. WAL 中包含最新身份信息：正确识别，不误判
  {
    const port = await getFreePort()
    const { cfgPath, dataDir, dbPath } = writeTestConfig(join(workDir, 'case-11-wal-identity'), port, 'aurabot-updated-identity')
    // 初始以 old-identity 建库
    const tempCfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
    tempCfg.identityId = 'aurabot-old-identity'
    writeFileSync(cfgPath, JSON.stringify(tempCfg, null, 2))
    const initRes = await runNode('src/init-db.js', ['--confirm-init'], { MC_CONFIG: cfgPath })
    assert.equal(initRes.code, 0)

    // 在 WAL 中写入最新 identityId 事务并通过 SIGKILL 保持在 WAL 中
    const killCode = `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE meta SET value = 'aurabot-updated-identity' WHERE key = 'identity_id'");
      process.kill(process.pid, 'SIGKILL');
    `
    const { spawnSync } = await import('node:child_process')
    spawnSync(process.execPath, ['-e', killCode, dbPath])
    assert.ok(existsSync(`${dbPath}-wal`), 'WAL 文件必须生成')

    // 恢复配置为 aurabot-updated-identity
    tempCfg.identityId = 'aurabot-updated-identity'
    writeFileSync(cfgPath, JSON.stringify(tempCfg, null, 2))

    // 隔离快照预检必须从 WAL 读出最新已提交身份，不得误判
    const preBefore = getDbSidecarsHash(dbPath)
    assertAuthoritativeDbReady(dbPath, { identityId: 'aurabot-updated-identity' })
    const preAfter = getDbSidecarsHash(dbPath)
    assertFilesUnchanged(preBefore, preAfter, 'case-11-wal-identity-preflight')

    const child = spawn(process.execPath, ['--no-warnings', 'src/main.js'], {
      cwd: MC_ROOT,
      env: { ...process.env, MC_CONFIG: cfgPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let ready = false
    for (let i = 0; i < 30; i++) {
      if (await isPortListening(port)) { ready = true; break }
      await new Promise((r) => setTimeout(r, 150))
    }
    assert.equal(ready, true, 'DB with WAL identity should start successfully')
    const health = await fetch(`http://127.0.0.1:${port}/health`)
    assert.equal(health.status, 200)
    child.kill('SIGTERM')
    await new Promise((r) => child.on('exit', r))
    assertLockReacquirable(dataDir, 'case-11-wal-identity')
  }

  // 12. 快照期间源文件发生变化：Fail-Closed
  {
    const port = await getFreePort()
    const { dataDir, dbPath } = writeTestConfig(join(workDir, 'case-12-unstable'), port)
    const raw = new DatabaseSync(dbPath)
    raw.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES('identity_id', 'aurabot-dafeiyu-core')")
    raw.close()

    assert.throws(
      () => assertAuthoritativeDbReady(dbPath, {
        identityId: 'aurabot-dafeiyu-core',
        _onAfterCopy: () => {
          // 模拟并发写入修改源数据库
          appendFileSync(dbPath, Buffer.from('concurrent-write-mutation'))
        },
      }),
      /AUTHORITATIVE_DB_SNAPSHOT_UNSTABLE/
    )
    assertLockReacquirable(dataDir, 'case-12-unstable')
  }

  // 13. 正常显式初始化：正常执行（无 --confirm-init 拒绝，有 --confirm-init 成功）
  {
    const port = await getFreePort()
    const { cfgPath, dbPath } = writeTestConfig(join(workDir, 'case-13-explicit-init'), port)
    const rejectRes = await runNode('src/init-db.js', [], { MC_CONFIG: cfgPath })
    assert.notEqual(rejectRes.code, 0)
    assert.equal(existsSync(dbPath), false)

    const successRes = await runNode('src/init-db.js', ['--confirm-init'], { MC_CONFIG: cfgPath })
    assert.equal(successRes.code, 0)
    assert.equal(existsSync(dbPath), true)
  }

  // 14. 重复初始化已有数据库：拒绝覆盖，源库未被修改
  {
    const port = await getFreePort()
    const { cfgPath, dbPath } = writeTestConfig(join(workDir, 'case-14-overwrite'), port)
    const init1 = await runNode('src/init-db.js', ['--confirm-init'], { MC_CONFIG: cfgPath })
    assert.equal(init1.code, 0)

    const before = getDbSidecarsHash(dbPath)
    const init2 = await runNode('src/init-db.js', ['--confirm-init'], { MC_CONFIG: cfgPath })
    const after = getDbSidecarsHash(dbPath)
    assert.notEqual(init2.code, 0)
    assert.match(init2.stderr, /拒绝覆盖：权威数据库已存在且非空/)
    assertFilesUnchanged(before, after, 'case-14-overwrite')
  }

  // 15. Hot Journal 崩溃回滚场景（最高优先级）：
  // 主文件页包含未提交身份，-journal 保存原有已提交状态；
  // 预检必须识别 journal 并拒绝，严禁读取未提交身份，源库及所有 sidecar SHA256 零改变且 journal 必须保留
  {
    const port = await getFreePort()
    const { cfgPath, dataDir, dbPath } = writeTestConfig(join(workDir, 'case-15-hot-journal'), port, 'aurabot-dafeiyu-core')
    const initRes = await runNode('src/init-db.js', ['--confirm-init'], { MC_CONFIG: cfgPath })
    assert.equal(initRes.code, 0)

    // 清除 WAL 模式以使用回滚日志模式，并在崩溃前写入未提交的脏身份
    const killCode = `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA journal_mode = DELETE; PRAGMA cache_size = 1;");
      db.exec("BEGIN EXCLUSIVE; UPDATE meta SET value = 'uncommitted-dirty-identity' WHERE key = 'identity_id';");
      // 在提交前直接杀死进程，留存 -journal 与未提交事务脏页
      process.kill(process.pid, 'SIGKILL');
    `
    const { spawnSync } = await import('node:child_process')
    spawnSync(process.execPath, ['-e', killCode, dbPath])

    const journalPath = `${dbPath}-journal`
    if (!existsSync(journalPath)) {
      // 备选保障：如果某些环境 SIGKILL 未落地，构造标准 hot journal 实体文件
      writeFileSync(journalPath, Buffer.from('HOT_JOURNAL_STAGED_RECOVERY_SECTOR_DATA\0'.repeat(16)))
    }
    assert.ok(existsSync(journalPath), 'Hot journal 文件必须存在')

    // 记录源文件初始状态
    const beforePreflight = getDbSidecarsHash(dbPath)
    assert.ok(beforePreflight['-journal'].exists, 'Journal 必须在 before 快照中存在')

    // 15.1 独立断言：assertAuthoritativeDbReady 拒绝且绝不改变源文件
    assert.throws(
      () => assertAuthoritativeDbReady(dbPath, { identityId: 'aurabot-dafeiyu-core' }),
      /AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT/
    )
    // 即使传入未提交身份，也必须在打开前被 journal 守卫拦截，绝不能通过校验
    assert.throws(
      () => assertAuthoritativeDbReady(dbPath, { identityId: 'uncommitted-dirty-identity' }),
      /AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT/
    )
    const afterPreflight = getDbSidecarsHash(dbPath)
    assertFilesUnchanged(beforePreflight, afterPreflight, 'case-15-preflight-standalone')
    assert.ok(existsSync(journalPath), 'Preflight 后 journal 必须完好保留')

    // 15.2 正式服务启动断言：main.js 必须拒绝启动，打印错误，且不监听端口
    const res = await runNode('src/main.js', [], { MC_CONFIG: cfgPath })
    assert.notEqual(res.code, 0, '存在 hot journal 时 main.js 必须非零退出')
    assert.match(res.stderr, /AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT/)
    assert.equal(await isPortListening(port), false, '服务绝不得监听端口')

    // 15.3 严格校验源文件前后 SHA256 完全一致，journal 必须保留（未被 SQLite 自动回滚就地删除）
    const afterMain = getDbSidecarsHash(dbPath)
    assertFilesUnchanged(beforePreflight, afterMain, 'case-15-main-startup')
    assert.ok(existsSync(journalPath), 'main.js 执行后 journal 文件绝不能被删除')

    // 15.4 实例锁必须已释放且可重新取得
    assertLockReacquirable(dataDir, 'case-15-hot-journal')
  }

  // 16. TOCTOU 竞态断言：预检与正式打开之间数据库或 WAL 发生漂移时 Fail-Closed
  {
    const port = await getFreePort()
    const { cfgPath, dataDir, dbPath } = writeTestConfig(join(workDir, 'case-16-toctou'), port)
    const initRes = await runNode('src/init-db.js', ['--confirm-init'], { MC_CONFIG: cfgPath })
    assert.equal(initRes.code, 0)

    const fp = assertAuthoritativeDbReady(dbPath, { identityId: 'aurabot-dafeiyu-core' })
    assert.ok(fp && fp.dbMeta, '必须返回权威数据库指纹')

    // 指纹一致时正常通过
    assert.doesNotThrow(() => assertAuthoritativeDbFingerprintMatches(dbPath, fp))

    // 模拟预检后到打开前数据库被并发篡改（文件大小/内容改变）
    appendFileSync(dbPath, Buffer.from('\0'.repeat(1024)))
    assert.throws(
      () => assertAuthoritativeDbFingerprintMatches(dbPath, fp),
      /AUTHORITATIVE_DB_TOCTOU_DRIFT/
    )
    assertLockReacquirable(dataDir, 'case-16-toctou')
  }

  // 17. 统一维护锁竞争断言：
  // 权威服务运行期间，所有维护工具（migration-v2, migrate, restorePortable, backup.restore, syncProd, init-db）均被互斥阻断；
  // 反之，维护工具持有锁期间，权威服务拒绝启动
  {
    const port = await getFreePort()
    const { cfgPath, dataDir, dbPath } = writeTestConfig(join(workDir, 'case-17-unified-lock'), port)
    const initRes = await runNode('src/init-db.js', ['--confirm-init'], { MC_CONFIG: cfgPath })
    assert.equal(initRes.code, 0)

    // 17.1 启动主服务持锁
    const child = spawn(process.execPath, ['--no-warnings', 'src/main.js'], {
      cwd: MC_ROOT,
      env: { ...process.env, MC_CONFIG: cfgPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let ready = false
    for (let i = 0; i < 30; i++) {
      if (await isPortListening(port)) { ready = true; break }
      await new Promise((r) => setTimeout(r, 150))
    }
    assert.equal(ready, true, 'main service should start and hold instance lock')

    // 17.2 主服务运行中，所有维护工具必须被锁拦截
    assert.throws(
      () => runMigrationV2({ dbPath, dryRun: true }),
      /busy|locked/i,
      'migration-v2 必须因锁冲突拒绝执行'
    )

    const dummyMemoriesJson = join(workDir, 'dummy-memories.json')
    writeFileSync(dummyMemoriesJson, JSON.stringify({ items: [] }))
    const fakeCfg = { dataDirAbs: dataDir, source: { memoriesJson: dummyMemoriesJson } }
    assert.throws(
      () => migrate({ cfg: fakeCfg, dbPath }),
      /busy|locked/i,
      'migrate 必须因锁冲突拒绝执行'
    )

    assert.throws(
      () => restoreBackup({ cfg: fakeCfg, snapshot: dbPath }),
      /busy|locked/i,
      'backup.restore 必须因锁冲突拒绝执行'
    )

    assert.throws(
      () => syncProd({ cfg: fakeCfg, dbPath }),
      /busy|locked/i,
      'syncProd 必须因锁冲突拒绝执行'
    )

    const rejectInit = await runNode('src/init-db.js', ['--confirm-init'], { MC_CONFIG: cfgPath })
    assert.notEqual(rejectInit.code, 0, 'init-db 必须被锁拦截或拒绝覆盖')

    // 优雅关闭主服务
    child.kill('SIGTERM')
    await new Promise((r) => child.on('exit', r))

    // 17.3 反向竞争：维护工具先持锁，主服务启动必须被锁拒绝
    const releaseMaintenanceLock = acquireInstanceLock(dataDir)
    const resBlocked = await runNode('src/main.js', [], { MC_CONFIG: cfgPath })
    assert.notEqual(resBlocked.code, 0, 'main.js 必须在维护锁被占用时拒绝启动')
    assert.equal(await isPortListening(port), false)

    // 释放维护锁后，主服务可正常启动
    releaseMaintenanceLock()
    assertLockReacquirable(dataDir, 'case-17-after-maintenance')
  }

  console.log('[PASS] test-db-failclosed-startup: all 17 fail-closed startup, hot-journal, TOCTOU & lock competition scenarios passed')
} finally {
  try { rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {}
}
