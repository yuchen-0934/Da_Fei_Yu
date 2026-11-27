// 备份与恢复（设计 §7.4）：VACUUM INTO 生成一致性快照（WAL 下也安全），7 天轮转。
// 用法：
//   node --no-warnings src/backup.js            # 打快照 + 轮转
//   node --no-warnings src/backup.js --restore <snapshot.db>   # 恢复（会先给当前库打一个 pre-restore 快照）
// 恢复语义：把快照复制为 memory-core.db（服务须已停止），启动后计数应回到快照值。
import { readdirSync, existsSync, statSync, copyFileSync, renameSync, rmSync, mkdirSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { loadConfig } from './config.js'
import { assertArgvSafe, assertProductionFree, runGuarded } from './runtime-safety.js'
import { acquireInstanceLock } from './instance-lock.js'

const KEEP_DAYS = 7

export function backup({ cfg, now = Date.now() }) {
  const dbPath = resolve(cfg.dataDirAbs, 'memory-core.db')
  // R3 永久研发隔离：快照源库/目标目录不得指向生产（Fail-Closed）
  assertProductionFree('backup', [dbPath, cfg?.dataDirAbs])
  if (!existsSync(dbPath)) throw new Error(`数据库不存在：${dbPath}`)
  if (existsSync(`${dbPath}-journal`)) {
    throw new Error(`AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT: 检测到 SQLite 回滚日志 (${dbPath}-journal)，拒绝执行热备份`)
  }
  const dir = resolve(cfg.dataDirAbs, 'backups')
  mkdirSync(dir, { recursive: true })
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-')
  const target = join(dir, `memory-core-${stamp}.db`)
  const db = new DatabaseSync(dbPath) // 第二连接（WAL 允许），VACUUM INTO 只读源库
  try {
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`) // 一致性快照（含 WAL 内容）
  } finally { db.close() }
  rotate(dir, now)
  return { path: target, size: statSync(target).size }
}

export function rotate(dir, now = Date.now()) {
  if (!existsSync(dir)) return []
  const removed = []
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.db')) continue
    const p = join(dir, f)
    const age = now - statSync(p).mtimeMs
    if (age > KEEP_DAYS * 86400_000) { rmSync(p, { force: true }); removed.push(f) }
  }
  return removed
}

export function restore({ cfg, snapshot }) {
  const dbPath = resolve(cfg.dataDirAbs, 'memory-core.db')
  if (!existsSync(snapshot)) throw new Error(`快照不存在：${snapshot}`)
  // R3 永久研发隔离：恢复源快照/目标库不得指向生产（Fail-Closed）
  assertProductionFree('backup.restore', [dbPath, cfg?.dataDirAbs, snapshot])
  if (existsSync(`${dbPath}-journal`)) {
    throw new Error(`AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT: 目标库检测到 SQLite 回滚日志 (${dbPath}-journal)，拒绝恢复`)
  }
  if (existsSync(`${snapshot}-journal`)) {
    throw new Error(`AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT: 快照检测到 SQLite 回滚日志 (${snapshot}-journal)，拒绝恢复`)
  }

  const releaseLock = acquireInstanceLock(cfg.dataDirAbs)
  try {
    if (existsSync(`${dbPath}-journal`)) {
      throw new Error(`AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT: 目标库检测到 SQLite 回滚日志 (${dbPath}-journal)，拒绝恢复`)
    }
    // M6：恢复前先校验快照完整性——坏快照恢复出来的库比不恢复更糟
    {
      const chk = new DatabaseSync(snapshot)
      try {
        const row = chk.prepare('PRAGMA integrity_check').get()
        const val = row ? String(Object.values(row)[0]) : ''
        if (!/ok/i.test(val)) throw new Error(`快照完整性校验未通过（${val}），拒绝恢复`)
      } finally { chk.close() }
    }
    // M6：恢复前对当前库留档用 VACUUM INTO（含 WAL 中未 checkpoint 的已提交数据）；
    // 主库损坏导致 VACUUM 失败时退回复制留档（尽力而为，不二次破坏）
    let pre = null
    if (existsSync(dbPath)) {
      const dir = resolve(cfg.dataDirAbs, 'backups')
      mkdirSync(dir, { recursive: true })
      pre = join(dir, `pre-restore-${new Date().toISOString().replace(/[:.]/g, '-')}.db`)
      try {
        const db = new DatabaseSync(dbPath)
        try { db.exec(`VACUUM INTO '${pre.replace(/'/g, "''")}'`) } finally { db.close() }
      } catch (e) {
        try { copyFileSync(dbPath, pre) } catch { pre = null }
        console.error(`[backup] 主库 VACUUM 留档失败（${e.message}），已退回复制留档（不含 WAL）`)
      }
    }
    // 旧库的 -wal/-shm 是它的事务日志，必须一并清掉，否则新库会混入旧 WAL
    for (const suffix of ['-wal', '-shm']) {
      const p = dbPath + suffix
      if (existsSync(p)) rmSync(p, { force: true })
    }
    const tmp = dbPath + '.restore-tmp'
    copyFileSync(snapshot, tmp)
    renameSync(tmp, dbPath)
    return { restored: snapshot, preRestoreBackup: pre }
  } finally {
    releaseLock()
  }
}

// CLI
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  runGuarded(() => {
    // R3 永久研发隔离：CLI 显式生产路径 / 生产端口一律拒绝
    assertArgvSafe(args)
    const cfg = loadConfig(args.includes('--config') ? args[args.indexOf('--config') + 1] : undefined)
    try {
      if (args.includes('--restore')) {
        const snap = args[args.indexOf('--restore') + 1]
        console.log('[backup] 恢复：', JSON.stringify(restore({ cfg, snapshot: resolve(snap) }), null, 2))
        console.log('[backup] 请确认服务已停止，再 npm start 验证 /health 计数')
      } else {
        const r = backup({ cfg })
        console.log('[backup] 快照完成：', r.path, `${(r.size / 1024).toFixed(1)} KB`)
      }
    } catch (e) {
      if (e && e.code === 'PROD_PATH_FORBIDDEN') throw e
      console.error('[backup] 失败：', e.message)
      process.exit(1)
    }
  })
}
