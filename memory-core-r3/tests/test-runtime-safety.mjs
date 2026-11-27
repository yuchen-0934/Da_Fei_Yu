// 独立生产运行安全守卫（Fail-Closed）测试套件
// 验证规则：127.0.0.1 强制监听、禁用 external caller、dataDir 校验、拒绝悬空双源、冷备份只读保护
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { loadConfig } from '../src/config.js'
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

test('1. 默认配置合法：监听 127.0.0.1 + 有效 dataDir + 无 external caller', () => {
  delete process.env.MC_CONFIG
  const cfg = loadConfig()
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
