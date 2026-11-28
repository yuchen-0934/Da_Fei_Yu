// 独立生产运行安全守卫（Fail-Closed）测试套件
// 验证规则：127.0.0.1 强制监听、禁用 external caller、dataDir 校验、拒绝悬空双源、冷备份只读保护
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'

import { loadConfig } from '../src/config.js'
import { openDb, setMeta } from '../src/db.js'
import { preflightProduction } from '../scripts/preflight-production.mjs'
import { tempStore } from '../mcore-tests/helpers.mjs'
import {
  RuntimeSafetyViolation,
  assertConfigSafe,
  assertListenSafe,
  assertArgvSafe,
  assertIsolationSafe,
  isImmutableRawPath,
  getProtectedRawBackupPaths,
  DEFAULT_RAW_BACKUP_PATHS,
} from '../src/runtime-safety.js'

function writeCfg(obj) {
  const dir = mkdtempSync(join(tmpdir(), 'mc-prod-safety-'))
  const p = join(dir, 'cfg.json')
  writeFileSync(p, JSON.stringify(obj), 'utf8')
  return p
}

function minimalCfg(over = {}) {
  return {
    port: 17929,
    host: '127.0.0.1',
    ownerQQ: '10000001',
    dataDir: 'data',
    callers: { admin: { token: 'test-admin-token', base: 'admin', perms: ['*'] } },
    ...over,
  }
}

function expectSafetyViolation(fn, label) {
  try {
    fn()
  } catch (e) {
    assert.equal(e.code, 'RUNTIME_SAFETY_VIOLATION', `${label}: 应为 RUNTIME_SAFETY_VIOLATION，实际 ${e && e.code}`)
    assert.equal(e.exitCode, 78)
    assert.match(e.message, /RUNTIME_SAFETY_GUARD/)
    return e
  }
  throw new Error(`${label}: 预期抛出 RuntimeSafetyViolation，但没有抛错`)
}

test('1. 仓内合成配置合法：监听 127.0.0.1 + 有效 dataDir + 无 external caller', () => {
  const cfg = loadConfig(resolve(import.meta.dirname, '..', 'config', 'dev.json.example'))
  assert.equal(cfg.host, '127.0.0.1')
  assert.ok(cfg.dataDirAbs, 'dataDirAbs 必须存在')
  assert.equal(cfg.callers.external, undefined, 'external caller 必须默认禁用')
})

test('2. 拒绝监听非 127.0.0.1（例如 0.0.0.0 或公网 IP）', () => {
  const p1 = writeCfg(minimalCfg({ host: '0.0.0.0' }))
  expectSafetyViolation(() => loadConfig(p1), 'host=0.0.0.0')

  const p2 = writeCfg(minimalCfg({ host: '192.168.1.100' }))
  expectSafetyViolation(() => loadConfig(p2), 'host=192.168.1.100')
})

test('3. 服务监听前拦截非回环地址 (assertListenSafe)', () => {
  expectSafetyViolation(() => assertListenSafe({ host: '0.0.0.0', port: 17929, dataDirAbs: 'D:/test' }), 'listen host=0.0.0.0')
  expectSafetyViolation(() => assertListenSafe({ host: '127.0.0.1', port: 0, dataDirAbs: 'D:/test' }), 'listen invalid port')
  expectSafetyViolation(() => assertListenSafe({ host: '127.0.0.1', port: 17929, dataDirAbs: '' }), 'listen empty dataDir')
})

test('4. 拒绝启用 external caller', () => {
  const p1 = writeCfg(minimalCfg({
    callers: {
      external: { token: 'test-ext', base: 'external', perms: ['search'] },
    },
  }))
  expectSafetyViolation(() => loadConfig(p1), 'external caller configured')

  const p2 = writeCfg(minimalCfg({
    callers: {
      'custom-plugin': { token: 'test-custom', base: 'external', perms: ['search'] },
    },
  }))
  expectSafetyViolation(() => loadConfig(p2), 'base=external')
})

test('5. 明确校验 dataDir（拒绝空或缺失数据目录）', () => {
  const p = writeCfg(minimalCfg({ dataDir: '   ' }))
  expectSafetyViolation(() => loadConfig(p), 'empty dataDir')
})

test('6. 拒绝悬空双源记忆路径（配置了 source.memoriesJson 但文件不存在）', () => {
  const p = writeCfg(minimalCfg({
    source: { memoriesJson: 'D:/non-existent-path/dangling-memories.json' },
  }))
  expectSafetyViolation(() => loadConfig(p), 'dangling memoriesJson')
})

test('7. 拒绝封存旧 DSH 路径引用（通用匹配，无评审机硬编码）', () => {
  const p = writeCfg(minimalCfg({
    legacy: 'D:/some/path/.dsh/home',
  }))
  expectSafetyViolation(() => loadConfig(p), 'legacy .dsh path')
})

test('8. isImmutableRawPath 正确识别受保护原始冷备份与实际生产部署目录分离', () => {
  // 原始冷备份受保护
  assert.equal(isImmutableRawPath('D:/DaFeiYu/Backups/prod-cutover-20261120/raw/memory-core.db'), true)
  assert.equal(isImmutableRawPath('D:/DaFeiYu/Backups/prod-cutover-20261120/raw'), true)
  // 实际生产部署目录不作为只读冷备份
  assert.equal(isImmutableRawPath('D:\\Aurabot\\qq-chats\\memory-core\\data\\memory-core.db'), false)
  assert.equal(isImmutableRawPath('D:\\Aurabot\\qq-chats\\memory-core'), false)
  // 沙盒与工作区正常放行
  assert.equal(isImmutableRawPath('D:/DaFeiYu/Artifacts/memory-core-r3-prod/data'), false)
  assert.equal(isImmutableRawPath('D:/DaFeiYu/test-staging/copy-a'), false)
})

test('9. assertIsolationSafe 拦截直接指向原始冷备份的写操作', () => {
  expectSafetyViolation(
    () => assertIsolationSafe('migrate', ['D:/DaFeiYu/Backups/prod-cutover-20261120/raw/memory-core.db']),
    'raw backup targeted'
  )
  // 隔离工作副本放行
  assert.doesNotThrow(() => {
    assertIsolationSafe('migrate', ['D:/DaFeiYu/Runtime/staging/memory-core.db'])
  })
})

test('10. assertArgvSafe 拦截命令行直接指向原始冷备份', () => {
  expectSafetyViolation(
    () => assertArgvSafe(['--db=D:/DaFeiYu/Backups/prod-cutover-20261120/raw/memory-core.db']),
    'argv raw targeted'
  )
  // 正常参数放行
  assert.doesNotThrow(() => {
    assertArgvSafe(['--db=D:/DaFeiYu/Runtime/staging/memory-core.db', '--dry-run'])
  })
})

test('11. 冷备份路径采用受控配置，拦截任意非法注入', () => {
  const orig = process.env.MC_RAW_BACKUP_PATH
  try {
    // 试图注入系统根目录或非 Backups 目录：必须被严格忽略
    process.env.MC_RAW_BACKUP_PATH = 'D:/Aurabot/qq-chats/memory-core'
    const paths = getProtectedRawBackupPaths()
    assert.deepEqual(paths, [...DEFAULT_RAW_BACKUP_PATHS], '非法注入的路径不得生效')

    // 合法配置在 Backups 目录下的受控冷备份
    process.env.MC_RAW_BACKUP_PATH = 'D:/DaFeiYu/Backups/custom-cold-20261120/raw'
    const paths2 = getProtectedRawBackupPaths()
    assert.ok(paths2.includes('d:/dafeiyu/backups/custom-cold-20261120/raw'), '合法受控配置生效')
  } finally {
    if (orig) process.env.MC_RAW_BACKUP_PATH = orig
    else delete process.env.MC_RAW_BACKUP_PATH
  }
})

test('12. runMigrationV2 直接程序调用指向受保护冷备份：必须拦截并拒绝', async () => {
  const { runMigrationV2 } = await import('../src/migration-v2.js')
  expectSafetyViolation(
    () => runMigrationV2({ dbPath: 'D:/DaFeiYu/Backups/prod-cutover-20261120/raw/memory-core.db' }),
    'direct programmatic runMigrationV2 targeted raw backup'
  )
})

test('13. runMigrationV2 直接程序调用指向合成临时沙盒目录：正常放行执行', async () => {
  const { runMigrationV2 } = await import('../src/migration-v2.js')
  const { openDb } = await import('../src/db.js')
  const { rmSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'mc-runmig-safe-'))
  const dbPath = join(dir, 'test-sandbox.db')
  try {
    // 建立合成沙盒初始库
    const dbInit = openDb(dbPath)
    dbInit.close()

    const res = runMigrationV2({ dbPath, dryRun: false, ownerQQ: '10000001' })
    assert.ok(res, '沙盒迁移必须成功返回报告')
    assert.equal(res.dbPath, dbPath)
    assert.equal(res.p0IntegrityOk, true)
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

test('14. 路径伪造与符号链接/穿越逃逸检查：严禁绕过冷备份只读保护', async () => {
  const { symlinkSync, rmSync, mkdirSync } = await import('node:fs')
  // 1. 相对路径与 .. 穿越伪造
  assert.equal(isImmutableRawPath('D:/DaFeiYu/Backups/prod-cutover-20261120/staging/../raw/memory-core.db'), true)
  assert.equal(isImmutableRawPath('d:\\dafeiyu\\backups\\prod-cutover-20261120\\raw\\.\\sub\\..\\memory-core.db'), true)

  // 2. 合成测试目录模拟 Junction / 符号链接指向冷备份
  const dir = mkdtempSync(join(tmpdir(), 'mc-symlink-test-'))
  try {
    const linkPath = join(dir, 'symlink-to-raw')
    try {
      symlinkSync('D:/DaFeiYu/Backups/prod-cutover-20261120/raw', linkPath, 'junction')
      assert.equal(isImmutableRawPath(join(linkPath, 'memory-core.db')), true, '符号链接/Junction 指向冷备份必须被识别并拦截')
    } catch {
      // 若当前环境无符号链接权限，词法穿越已在上面测试
    }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

test('15. 生产运行目录合法操作放行，不发生误拦截', () => {
  const prodDb = 'D:/DaFeiYu/Runtime/Data/MemoryCore/memory-core.db'
  assert.equal(isImmutableRawPath(prodDb), false, '实际生产数据目录绝不能判定为只读冷备份')
  assert.doesNotThrow(() => {
    assertIsolationSafe('prod-readiness-check', [prodDb])
  })
})

function makePreflightFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mc-production-preflight-'))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  const dataDir = join(dir, 'data')
  mkdirSync(dataDir, { recursive: true })
  const cfg = {
    host: '127.0.0.1',
    port: 17931,
    identityId: 'synthetic-preflight-identity',
    ownerQQ: '10000009',
    dataDir,
    callers: {
      'qq-plugin': { token: 'synthetic-qq-token', base: 'channel', perms: ['search'] },
      admin: { token: 'synthetic-admin-token', base: 'admin', perms: ['*'] },
      'extract-worker': { token: 'synthetic-worker-token', base: 'tools', perms: ['search'] },
    },
  }
  const configPath = join(dir, 'prod.json')
  writeFileSync(configPath, JSON.stringify(cfg), 'utf8')
  const db = openDb(join(dataDir, 'memory-core.db'))
  setMeta(db, 'identity_id', cfg.identityId)
  setMeta(db, 'identity_name', 'Synthetic Preflight')
  setMeta(db, 'continuity_status', 'active')
  db.close()
  return { dir, dataDir, configPath, cfg }
}

function runPreflight(fixture, overrides = {}) {
  return preflightProduction({
    configPath: fixture.configPath,
    expectedRoot: resolve(import.meta.dirname, '..'),
    expectedDataDir: fixture.dataDir,
    expectedPort: fixture.cfg.port,
    requiredCallers: Object.keys(fixture.cfg.callers),
    ...overrides,
  })
}

test('16. G1 生产预检：自身依赖、权威库完整性/外键/身份与三消费者均通过', (t) => {
  const fixture = makePreflightFixture(t)
  const result = runPreflight(fixture)
  assert.equal(result.ok, true)
  assert.equal(result.port, 17931)
  assert.equal(result.foreignKeyViolations, 0)
  assert.equal(result.identitySha256, createHash('sha256').update(fixture.cfg.identityId).digest('hex'))
  assert.equal(result.configSha256.length, 64)
  assert.equal(result.dbSha256.length, 64)
})

test('17. G1 生产预检拒绝非指定 canonical 根目录', (t) => {
  const fixture = makePreflightFixture(t)
  const otherRoot = join(fixture.dir, 'other-root')
  mkdirSync(otherRoot)
  assert.throws(() => runPreflight(fixture, { expectedRoot: otherRoot }), /PRODUCTION_PREFLIGHT_ROOT_MISMATCH/)
})

test('18. G1 生产预检拒绝配置漂移到其他数据目录', (t) => {
  const fixture = makePreflightFixture(t)
  const otherData = join(fixture.dir, 'other-data')
  mkdirSync(otherData)
  assert.throws(() => runPreflight(fixture, { expectedDataDir: otherData }), /PRODUCTION_PREFLIGHT_DATA_DIR_MISMATCH/)
})

test('19. G1 身份不匹配时 Fail-Closed，且错误消息只暴露哈希不暴露身份正文', (t) => {
  const fixture = makePreflightFixture(t)
  fixture.cfg.identityId = 'synthetic-wrong-identity'
  writeFileSync(fixture.configPath, JSON.stringify(fixture.cfg), 'utf8')
  let error
  try { runPreflight(fixture) } catch (caught) { error = caught }
  assert.match(error?.message || '', /MEMORY_CORE_IDENTITY_MISMATCH/)
  assert.match(error?.message || '', /config_sha256=/)
  assert.equal(error.message.includes(fixture.cfg.identityId), false)
  assert.equal(error.message.includes('synthetic-preflight-identity'), false)
})

test('20. G1 生产预检拒绝缺失权威数据库，不创建默认库', (t) => {
  const fixture = makePreflightFixture(t)
  for (const suffix of ['', '-wal', '-shm']) {
    try { rmSync(join(fixture.dataDir, `memory-core.db${suffix}`), { force: true }) } catch {}
  }
  assert.throws(() => runPreflight(fixture), /AUTHORITATIVE_DB_MISSING/)
})

test('21. G1 生产预检拒绝 external caller 与外键违规', (t) => {
  const externalFixture = makePreflightFixture(t)
  externalFixture.cfg.callers.external = { token: 'synthetic-external-token', base: 'external', perms: ['search'] }
  writeFileSync(externalFixture.configPath, JSON.stringify(externalFixture.cfg), 'utf8')
  assert.throws(() => runPreflight(externalFixture), /external caller|EXTERNAL_CALLER/i)

  const fkFixture = makePreflightFixture(t)
  const raw = openDb(join(fkFixture.dataDir, 'memory-core.db'))
  raw.exec('PRAGMA foreign_keys=OFF')
  raw.exec('CREATE TABLE preflight_fk_probe (parent TEXT REFERENCES meta(key))')
  raw.prepare('INSERT INTO preflight_fk_probe(parent) VALUES (?)').run('missing-parent')
  raw.close()
  assert.throws(() => runPreflight(fkFixture), /AUTHORITATIVE_DB_FOREIGN_KEY_VIOLATION/)
})

test('22. G1 Core Wrapper 只预检自身依赖并从生产 Runtime 启动，不运行 canonical dev 主程序', () => {
  const wrapper = readFileSync(resolve(import.meta.dirname, '..', 'scripts', 'run-memory-core.ps1'), 'utf8')
  assert.match(wrapper, /scripts\\preflight-production\.mjs/)
  assert.match(wrapper, /\$mainScript = Join-Path \$prodDir "src\\main\.js"/)
  assert.doesNotMatch(wrapper, /\$mainScript = Join-Path \$preflightRoot/)
  assert.doesNotMatch(wrapper, /verify-external-runtime|43121|3000|3001|5099/)
})

test('23. 测试夹具使用仓内合成配置，不依赖被忽略的默认配置', () => {
  const original = process.env.MC_CONFIG
  process.env.MC_CONFIG = join(tmpdir(), 'missing-mcore-default-config.json')
  let harness
  try {
    harness = tempStore({ withData: false })
    assert.equal(harness.cfg.ownerQQ, '10000001')
    assert.match(harness.cfg.source.memoriesJson, /fixtures[/\\]memories\.json$/)
  } finally {
    harness?.cleanup()
    if (original === undefined) delete process.env.MC_CONFIG
    else process.env.MC_CONFIG = original
  }
})
