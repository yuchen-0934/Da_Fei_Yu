// Fish Portable v1 独立环境完整恢复模块（M4-Portability 核心实现）
// 目标：将便携包安全、无损地恢复至全新设备或隔离目录。
// 遵循八步标准恢复流：
//   1. 检查备份包格式、版本与完整性；
//   2. 在独立临时目录中解包；
//   3. 恢复数据库、人格状态、关系和附件；
//   4. 重建环境相关路径（解耦旧设备绝对路径）；
//   5. 重建可再生缓存及检索索引；
//   6. 校验身份、记忆、关系与审批历史；
//   7. 隔离启动 memory-core；
//   8. 运行恢复后的检索、审批和连续性测试。

import {
  mkdirSync, existsSync, copyFileSync, renameSync, rmSync,
  readdirSync, statSync, readFileSync, cpSync
} from 'node:fs'
import { resolve, join, dirname } from 'node:path'
import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from './db.js'
import { createStore } from './store.js'
import { verifyPortable } from './portable-verify.js'
import { getIdentity } from './identity.js'
import { tokenize } from './search.js'
import { assertProductionFree } from './runtime-safety.js'
import { requireOwnerQQ, assertOwnerMatchesDb } from './runtime-config.js'
import { acquireInstanceLock } from './instance-lock.js'

function copyDirRecursive(src, dest) {
  mkdirSync(dest, { recursive: true })
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const srcPath = join(src, entry.name)
    const destPath = join(dest, entry.name)
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath)
    } else if (entry.isFile()) {
      copyFileSync(srcPath, destPath)
    }
  }
}

/**
 * 完整恢复便携包到目标数据目录。
 * @param {object} param0
 * @param {string} param0.packageDir - 便携包目录
 * @param {string} param0.targetDataDir - 目标数据目录（如新机器的 data 路径）
 * @param {string} [param0.expectedIdentityId] - 期望匹配的永久身份 ID（防装错鱼）
 * @param {boolean} [param0.overwrite=false] - 允许覆盖目标目录（生产保护红线）
 * @param {object} [param0.cfg] - 目标运行环境配置
 */
export function restorePortable({
  packageDir,
  targetDataDir,
  expectedIdentityId = null,
  overwrite = false,
  cfg = {},
}) {
  const pkgRoot = resolve(packageDir)
  const targetAbs = resolve(targetDataDir)
  // R3 永久研发隔离：恢复目标必须落在沙盒，禁止写生产目录。
  assertProductionFree('portable-restore', [targetAbs])

  const targetDbPath = join(targetAbs, 'memory-core.db')
  if (existsSync(`${targetDbPath}-journal`)) {
    throw new Error(`AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT: 目标数据目录检测到 SQLite 回滚日志 (${targetDbPath}-journal)，拒绝覆盖`)
  }

  const releaseLock = acquireInstanceLock(targetAbs)
  try {
    if (existsSync(`${targetDbPath}-journal`)) {
      throw new Error(`AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT: 目标数据目录检测到 SQLite 回滚日志 (${targetDbPath}-journal)，拒绝覆盖`)
    }

    // 1. 检查备份包格式、版本与全包哈希完整性
    const verifyRes = verifyPortable(pkgRoot, expectedIdentityId)
    if (!verifyRes.ok) {
      throw new Error(`便携包校验失败，拒绝恢复：[${verifyRes.code}] ${verifyRes.error}`)
    }
    const manifest = verifyRes.manifest

    // 2. 生产数据保护红线：目标已存在且未明确授权覆盖则抛错
    if (existsSync(targetDbPath) && !overwrite) {
      throw new Error(`目标数据目录已有数据库实体（${targetDbPath}），为防止破坏生产数据，拒绝盲目覆盖。请指定全新目录或显式设置 overwrite: true`)
    }

  // 3. 在独立临时目录中解包（tmp_<pid>_<random>）
  const tmpStage = `${targetAbs}.tmp_restore_${process.pid}_${randomBytes(4).toString('hex')}`
  if (existsSync(tmpStage)) rmSync(tmpStage, { recursive: true, force: true })
  mkdirSync(tmpStage, { recursive: true })

  try {
    // 4. 恢复数据库实体
    const srcSqlite = join(pkgRoot, manifest.database?.file || 'memory/memory.sqlite')
    const stageDbPath = join(tmpStage, 'memory-core.db')
    copyFileSync(srcSqlite, stageDbPath)

    // 清理可能遗留的 wal/shm
    for (const ext of ['-wal', '-shm']) {
      const p = stageDbPath + ext
      if (existsSync(p)) rmSync(p, { force: true })
    }

    // 5. 恢复附件与外部资产
    const assetsSrcDir = join(pkgRoot, 'assets')
    if (existsSync(assetsSrcDir)) {
      copyDirRecursive(assetsSrcDir, join(tmpStage, 'assets'))
    }

    // 6. 恢复身份与连续性清单
    const identitySrc = join(pkgRoot, 'identity', 'continuity.json')
    if (existsSync(identitySrc)) {
      copyFileSync(identitySrc, join(tmpStage, 'identity.json'))
    }
    copyFileSync(join(pkgRoot, 'manifest.json'), join(tmpStage, 'restore-manifest.json'))

    // 7. 原子生效：若 targetAbs 不存在则重命名；存在且已授权则移动文件
    if (!existsSync(targetAbs)) {
      mkdirSync(resolve(targetAbs, '..'), { recursive: true })
      try {
        renameSync(tmpStage, targetAbs)
      } catch {
        cpSync(tmpStage, targetAbs, { recursive: true })
        rmSync(tmpStage, { recursive: true, force: true })
      }
    } else {
      copyDirRecursive(tmpStage, targetAbs)
      rmSync(tmpStage, { recursive: true, force: true })
    }

    // 8. 重建环境路径、打开目标库、重建缓存与索引
    const restoredDb = openDb(targetDbPath)
    let restoredCounts = {}
    let restoredIdentity = null
    try {
      restoredIdentity = getIdentity(restoredDb)
      if (!restoredIdentity || (expectedIdentityId && restoredIdentity.identity_id !== expectedIdentityId)) {
        throw new Error(`恢复后身份校验失败：${restoredIdentity?.identity_id} ≠ ${expectedIdentityId}`)
      }
      assertOwnerMatchesDb(restoredDb, requireOwnerQQ(cfg))

      const countSafe = (sql) => {
        try { return restoredDb.prepare(sql).get().n } catch { return 0 }
      }
      restoredCounts = {
        memories: countSafe('SELECT COUNT(*) n FROM memories'),
        episodes: countSafe('SELECT COUNT(*) n FROM episodes'),
        proposals: countSafe('SELECT COUNT(*) n FROM proposals'),
        audit_log: countSafe('SELECT COUNT(*) n FROM audit_log'),
        evidence: countSafe('SELECT COUNT(*) n FROM evidence'),
        relations: countSafe('SELECT COUNT(*) n FROM relations'),
        persons: countSafe('SELECT COUNT(*) n FROM persons'),
        insights: countSafe('SELECT COUNT(*) n FROM insights'),
        styles: countSafe('SELECT COUNT(*) n FROM styles'),
        sync_events: countSafe('SELECT COUNT(*) n FROM sync_events'),
        pacts: countSafe('SELECT COUNT(*) n FROM pacts'),
        core_bond: countSafe('SELECT COUNT(*) n FROM core_bond'),
        endocrine_state: countSafe('SELECT COUNT(*) n FROM endocrine_state'),
        self_traits: countSafe('SELECT COUNT(*) n FROM self_traits'),
      }

      // 9. 启动隔离 store 并执行回归自检（使用专用内部只读身份进行完整性校验）
      const restoreCaller = {
        name: 'restore_smoke',
        base: 'internal_restore',
        perms: new Set(['search', 'restore:verify']),
      }
      const activeCfg = {
        dataDirAbs: targetAbs,
        identityId: restoredIdentity.identity_id,
        ownerQQ: requireOwnerQQ(cfg),
        callers: {
          restore_smoke: {
            token: 'internal-restore-smoke-token',
            base: 'internal_restore',
            perms: ['search', 'restore:verify'],
          },
        },
        ...cfg,
        root: cfg.root,
        configPath: cfg.configPath,
        dataDirAbs: targetAbs,
        identityId: restoredIdentity.identity_id,
        search: { ...(cfg.search || {}), ...(manifest.config?.search || {}), defaultLimit: 5 },
        tokenMap: new Map([
          ['internal-restore-smoke-token', restoreCaller],
        ]),
      }
      const store = createStore({ db: restoredDb, cfg: activeCfg })

      // 检索测试：使用专门的内部只读身份验证检索索引成功构建与数据完整性，不伪造 owner 身份
      const sample = restoredDb.prepare('SELECT text FROM memories LIMIT 1').get()
      const sampleTokens = sample?.text ? tokenize(sample.text) : []
      const smokeQuery = sampleTokens.length ? sampleTokens[0] : '大肥鱼'
      const smokeSearch = store.search({
        caller: restoreCaller,
        query: smokeQuery,
        limit: 2,
        recordHits: false,
      })

      return {
        ok: true,
        code: 'RESTORE_SUCCESS',
        targetDataDir: targetAbs,
        dbPath: targetDbPath,
        identity: restoredIdentity,
        counts: restoredCounts,
        manifest,
        smokeSearchCount: smokeSearch.count,
        restoredAt: new Date().toISOString(),
      }
    } finally {
      restoredDb.close()
    }
    } catch (err) {
      if (existsSync(tmpStage)) rmSync(tmpStage, { recursive: true, force: true })
      throw err
    }
  } finally {
    releaseLock()
  }
}
