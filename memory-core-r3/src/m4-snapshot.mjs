// M4 切换前快照：一次命令同时保全「旧管线的 memories.json」与「核心库」两份真源 + 清单（哈希/计数/时间）。
// 这是 M4 回滚流程的锚点：切换后无论发生什么，都能回到这一刻的双侧状态。
// 用法：node --no-warnings src/m4-snapshot.mjs [--label 切换前] [--config <path>]
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync, statSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { loadConfig } from './config.js'
import { assertArgvSafe, assertProductionFree } from './runtime-safety.js'

const sha256 = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')

export function m4Snapshot({ cfg, label = '' }) {
  const coreDb = resolve(cfg.dataDirAbs, 'memory-core.db')
  const legacyJson = cfg.source?.memoriesJson
  assertProductionFree('m4-snapshot', [cfg.dataDirAbs, legacyJson])
  if (!existsSync(coreDb)) throw new Error(`核心库不存在：${coreDb}`)
  if (existsSync(`${coreDb}-journal`)) throw new Error(`AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT: 核心库检测到回滚日志 (${coreDb}-journal)`)
  if (!legacyJson || !existsSync(legacyJson)) throw new Error(`旧版 memories.json 不存在：${legacyJson}`)

  const ts = new Date().toISOString().replace(/[:.]/g, '-')
  const dir = resolve(cfg.dataDirAbs, 'm4-snapshots', ts)
  mkdirSync(dir, { recursive: true })

  // 核心库：VACUUM INTO 一致性快照
  const coreCopy = join(dir, 'memory-core.db')
  const db = new DatabaseSync(coreDb)
  try { db.exec(`VACUUM INTO '${coreCopy.replace(/'/g, "''")}'`) } finally { db.close() }

  // 旧版：原样复制（保真，不用 VACUUM）
  const legacyCopy = join(dir, 'memories.json')
  copyFileSync(legacyJson, legacyCopy)

  // 计数与清单
  const coreDb2 = new DatabaseSync(coreCopy)
  const counts = {
    memories: coreDb2.prepare('SELECT COUNT(*) n FROM memories').get().n,
    episodes: coreDb2.prepare('SELECT COUNT(*) n FROM episodes').get().n,
    proposals: coreDb2.prepare('SELECT COUNT(*) n FROM proposals').get().n,
    audit: coreDb2.prepare('SELECT COUNT(*) n FROM audit_log').get().n,
  }
  coreDb2.close()
  let legacyItems = null
  try { legacyItems = JSON.parse(readFileSync(legacyCopy, 'utf8').replace(/^﻿/, '')).items?.length ?? null } catch {}

  const manifest = {
    ts: Date.now(),
    iso: new Date().toISOString(),
    label,
    core: { path: coreCopy, sha256: sha256(coreCopy), size: statSync(coreCopy).size, counts },
    legacy: { path: legacyCopy, sha256: sha256(legacyCopy), size: statSync(legacyCopy).size, items: legacyItems },
    note: 'M4 切换前快照。回滚锚点：恢复 legacy → 走 export-legacy（路径 A）或本快照（路径 B）。',
  }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  return { dir, manifest }
}

// CLI
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const li = args.indexOf('--label')
  assertArgvSafe(args)
  const cfg = loadConfig(args.includes('--config') ? args[args.indexOf('--config') + 1] : undefined)
  try {
    const { dir, manifest } = m4Snapshot({ cfg, label: li >= 0 ? args[li + 1] : '' })
    console.log('[m4-snapshot] 完成：', dir)
    console.log(JSON.stringify(manifest, null, 2))
  } catch (e) {
    console.error('[m4-snapshot] 失败：', e.message)
    process.exit(1)
  }
}
