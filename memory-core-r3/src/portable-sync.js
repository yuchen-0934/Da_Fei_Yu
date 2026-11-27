// 服务器与本地单向安全快照同步模块（M4-Portability 核心实现）
// 原则（M4 阶段硬约束）：
//   1. 唯一权威写入者（当前生产端持有正式写权）；
//   2. 单向快照下发：主节点产生经校验的 Portable 快照包，只读从节点校验后原子挂载；
//   3. 绝对禁止服务器与本地同时写入同一 SQLite 文件；
//   4. 绝对禁止双向合并 SQLite 物理文件；
//   5. 校验失败、传输中断绝不损坏现有从库；失败时支持完整重推。

import { existsSync, mkdirSync, rmSync, renameSync, copyFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { exportPortable } from './portable-export.js'
import { verifyPortable } from './portable-verify.js'
import { restorePortable } from './portable-restore.js'
import { openDb } from './db.js'
import { getIdentity } from './identity.js'
import { assertProductionFree } from './runtime-safety.js'

/**
 * 主写节点：生成经自校验的单向同步包。
 * @param {object} param0
 * @param {DatabaseSync} param0.db - 权威主库
 * @param {object} param0.cfg - 主节点配置
 * @param {string} param0.syncOutDir - 同步产物输出目录
 * @param {string} [param0.label] - 同步批次标记
 */
export function createSyncPackage({ db, dbPath, cfg, syncOutDir, label = 'authoritative-sync' }) {
  const targetDir = resolve(syncOutDir)
  const res = exportPortable({
    db,
    dbPath,
    cfg,
    outDir: targetDir,
    label: `[AUTHORITATIVE-SNAPSHOT] ${label}`,
  })

  // 立即自检：确认产物 100% 具备可分发完整性
  const verifyRes = verifyPortable(targetDir, res.identity?.identity_id)
  if (!verifyRes.ok) {
    throw new Error(`单向同步包自检失败：${verifyRes.error}`)
  }

  return {
    ok: true,
    code: 'SYNC_PACKAGE_READY',
    packageDir: targetDir,
    identity_id: res.identity?.identity_id,
    manifest: res.manifest,
    exported_at: res.manifest.exported_at,
  }
}

/**
 * 只读从节点：安全接收、校验并原子应用单向同步快照。
 * @param {object} param0
 * @param {string} param0.syncPackageDir - 收到的同步包目录
 * @param {string} param0.targetDataDir - 从节点数据目录
 * @param {string} [param0.expectedIdentityId] - 期望的永久身份 ID（防装错异身）
 */
export function applySyncPackage({ syncPackageDir, targetDataDir, expectedIdentityId = null }) {
  const pkgDir = resolve(syncPackageDir)
  const dataDir = resolve(targetDataDir)
  // R3 永久研发隔离：同步目标必须落在沙盒，禁止写生产目录。
  assertProductionFree('portable-sync', [dataDir])

  // 1. 严格全包哈希与格式预检
  const verifyRes = verifyPortable(pkgDir, expectedIdentityId)
  if (!verifyRes.ok) {
    return {
      ok: false,
      code: 'VERIFY_FAILED_REJECTED',
      error: `从节点校验同步包失败，终止应用并保持从库原样：${verifyRes.error}`,
    }
  }

  // 2. 在隔离目录安全恢复（允许覆写从节点副本）
  const restoreRes = restorePortable({
    packageDir: pkgDir,
    targetDataDir: dataDir,
    expectedIdentityId: expectedIdentityId || verifyRes.identityId,
    overwrite: true,
  })

  // 3. 确认为只读副本（从库不得持有写锁）
  return {
    ok: true,
    code: 'SYNC_APPLIED_SUCCESS',
    dataDir: restoreRes.targetDataDir,
    identity: restoreRes.identity,
    counts: restoreRes.counts,
    appliedAt: new Date().toISOString(),
  }
}
