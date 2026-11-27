// M2 迁移工具：memories.json（items/profiles/insights/styles）+ chatlog → memory-core SQLite。
// 纪律：
//   - 生产源文件全程只读（绝不写回）；
//   - 幂等：已迁移则拒绝（--force 才清空重来）；
//   - 溯源：origin='legacy'，meta 记 migrated_from 与源指纹（条目数+rev）；
//   - seq = 原 items 数组顺序 → 保证与原版 BM25 检索的排序逐位一致（对拍前提）。
// 用法：node --no-warnings src/migrate.js [--force] [--config <file>] [--db <path>]
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { resolve, join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from './config.js'
import { openDb, tx, getMeta, setMeta } from './db.js'
import { evidenceIdFor } from './evidence-id.js'
import { refOf } from './extract.js'
import { assertArgvSafe, assertProductionFree, runGuarded } from './runtime-safety.js'
import { acquireInstanceLock } from './instance-lock.js'

export function migrate({ cfg, dbPath, force = false, log = console.log }) {
  const srcPath = cfg.source?.memoriesJson
  // R3 永久研发隔离：迁移目标库 / 数据目录 / 旧记忆源均不得指向生产（Fail-Closed，无环境变量旁路）
  assertProductionFree('migrate', [dbPath, cfg?.dataDirAbs, srcPath])
  if (!srcPath || !existsSync(srcPath)) throw new Error(`源文件不存在：${srcPath}`)

  const targetCanonicalDb = resolve(dbPath)
  const journalPath = `${targetCanonicalDb}-journal`
  if (existsSync(journalPath)) {
    throw new Error(`AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT: 检测到未提交的 SQLite 回滚日志 (${journalPath})，拒绝迁移`)
  }

  const releaseLock = acquireInstanceLock(dirname(targetCanonicalDb))
  try {
    if (existsSync(journalPath)) {
      throw new Error(`AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT: 检测到未提交的 SQLite 回滚日志 (${journalPath})，拒绝迁移`)
    }
    const raw = readFileSync(srcPath, 'utf8')
    const src = JSON.parse(raw.replace(/^﻿/, ''))
    const items = Array.isArray(src.items) ? src.items : []
    const db = openDb(dbPath)
    try {

  const already = getMeta(db, 'migrated_from')
  if (already && !force) {
    db.close()
    throw new Error(`已迁移过（from=${already}，items=${getMeta(db, 'migrated_items')}）。如需重来加 --force`)
  }
  if (already && force) {
    for (const t of ['memories', 'episodes', 'persons', 'proposals', 'audit_log', 'evidence', 'relations', 'insights', 'styles', 'recall_log', 'meta']) {
      db.exec(`DELETE FROM ${t}`)
    }
    log(`--force：已清空旧数据`)
  }

  const now = Date.now()
  const fingerprint = createHash('sha256').update(raw).digest('hex').slice(0, 16)
  const summary = { source: srcPath, fingerprint, items: 0, memories: 0, episodes: 0, persons: 0, insights: 0, styles: 0, evidence: 0 }

  tx(db, () => {
    // 1) items → memories（事实类）/ episodes（event/diary 情景类），保持原数组顺序
    let seq = 0
    for (const it of items) {
      const source = String(it.source || '')
      const kind = (source === 'event' || source === 'diary') ? 'episode' : 'fact'
      const tbl = kind === 'episode' ? 'episodes' : 'memories'
      const ns = deriveNamespace(it, cfg)
      const status = it.invalidAt ? 'superseded' : 'active'
      db.prepare(`INSERT INTO ${tbl}(id, seq, text, kind, namespace, about, about_name, tags_json, importance,
                   source, origin, chat_id, occurred_at, extracted_at, expires_at, status, superseded_by,
                   history_json, evidence_json, proposed_by, hits, hit_days, last_hit, created_at, updated_at)
                  VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(
          String(it.id || randomUUID().slice(0, 8)), ++seq, String(it.text || ''), kind, ns,
          String(it.about || ''), String(it.aboutName || ''), JSON.stringify(Array.isArray(it.tags) ? it.tags : []),
          Math.max(0, Math.min(1, Number(it.importance) || 0.5)), source, 'legacy', String(it.chatId || ''),
          Number(it.at) || now, now, null, status, it.supersededBy ? String(it.supersededBy) : null,
          JSON.stringify(Array.isArray(it.history) ? it.history : []), '[]', 'migration',
          Number(it.hits) || 0, Number(it.hitDays) || 0, Number(it.lastHit) || 0, now, now,
        )
      summary.items++
      if (tbl === 'memories') summary.memories++; else summary.episodes++
    }

    // 2) profiles → persons（人物实体收敛，设计 §4 身份与来源管理）
    for (const [qq, p] of Object.entries(src.profiles || {})) {
      db.prepare(`INSERT INTO persons(id, display_name, aliases_json, profile_text, profile_at, created_at, updated_at)
                  VALUES(?,?,?,?,?,?,?)`)
        .run(String(qq), String(p?.name || ''), '[]', String(p?.text || ''), Number(p?.at) || now, now, now)
      summary.persons++
    }

    // 3) insights / styles → 表（personKey 结构原样迁入）
    for (const [key, list] of Object.entries(src.insights || {})) {
      const name = String(src.insightNames?.[key] || '')
      let ord = 0
      for (const x of Array.isArray(list) ? list : []) {
        const text = typeof x === 'string' ? x : String(x?.text || '')
        if (!text) continue
        db.prepare('INSERT INTO insights(person_key, ord, id, text, at, display_name) VALUES(?,?,?,?,?,?)')
          .run(key, ord++, String(x?.id || ''), text, Number(x?.at) || now, name)
        summary.insights++
      }
    }
    for (const [key, list] of Object.entries(src.styles || {})) {
      let ord = 0
      for (const t of Array.isArray(list) ? list : []) {
        const text = String(t || '').trim()
        if (!text) continue
        db.prepare('INSERT INTO styles(person_key, ord, text) VALUES(?,?,?)').run(key, ord++, text)
        summary.styles++
      }
    }

    // 4) chatlog → 证据库（append-only；M2「证据库开始接 chatlog」）
    // M3 修复：① 行号用**原始下标**（不过滤空行），与 extract.refOf 对齐，杜绝 ref 错位；
    //          ② 幂等主键与 /v1/event 同口径 evidenceIdFor(ref, 全文)——同一行两条入库路径只留一份。
    const clDir = cfg.source?.chatlogDir
    if (clDir && existsSync(clDir)) {
      for (const name of readdirSync(clDir).filter((f) => f.endsWith('.jsonl')).sort()) {
        const rawLines = readFileSync(join(clDir, name), 'utf8').split(/\r?\n/)
        rawLines.forEach((rawLine, i) => {
          if (!rawLine.trim()) return
          let row
          try { row = JSON.parse(rawLine) } catch { return }
          const ref = refOf('chatlog', name, i) // 原始行号（1 基）
          const text = String(row.text || '').slice(0, 500)
          const id = evidenceIdFor(ref, text)
          const r = db.prepare('INSERT OR IGNORE INTO evidence(id, kind, ref, chat_id, speaker, text, occurred_at, captured_at) VALUES(?,?,?,?,?,?,?,?)')
            .run(id, 'chatline', ref, String(row.chatId || ''), String(row.who || ''), text, Number(row.t) || now, now)
          if (r.changes) summary.evidence++
        })
      }
    }

    // 5) 溯源 meta + 生产水位快照（便于对账）
    setMeta(db, 'migrated_from', srcPath)
    setMeta(db, 'migrated_at', String(now))
    setMeta(db, 'migrated_items', String(summary.items))
    setMeta(db, 'source_rev', String(src.rev ?? ''))
    setMeta(db, 'source_fingerprint', fingerprint)
    db.prepare(`INSERT INTO audit_log(at, caller, action, target, decision, source_class, namespace, detail_json)
                VALUES(?,?,?,?,?,?,?,?)`)
      .run(now, 'migration', 'migrate', srcPath, 'migrated', 'admin', '', JSON.stringify(summary))
  })

    db.close()
    return summary
  } finally {
    try { db?.close() } catch {}
  }
} finally {
  releaseLock()
}
}

/** 迁移命名空间规则：与 policy.stamp 的 channel 推导一致（设计 §6.2 盖章口径）。 */
export function deriveNamespace(it, cfg) {
  const chatId = String(it.chatId || '')
  if (chatId.startsWith('group:')) return chatId // group:<gid>
  if (chatId.startsWith('private:')) {
    const uid = chatId.slice('private:'.length)
    return uid === String(cfg.ownerQQ) ? 'owner' : `person:${uid}`
  }
  const source = String(it.source || '')
  if (source === 'event' || source === 'diary') return 'self' // 行为流水/她自己的见闻
  if (it.about) return String(it.about) === String(cfg.ownerQQ) ? 'owner' : `person:${it.about}`
  return 'owner'
}

// CLI
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  runGuarded(() => {
    // R3 永久研发隔离：CLI 显式生产路径 / 生产端口一律拒绝
    assertArgvSafe(args)
    const cfgIdx = args.indexOf('--config')
    const dbIdx = args.indexOf('--db')
    const cfg = loadConfig(cfgIdx >= 0 ? args[cfgIdx + 1] : undefined)
    const dbPath = dbIdx >= 0 ? resolve(args[dbIdx + 1]) : resolve(cfg.dataDirAbs, 'memory-core.db')
    try {
      const s = migrate({ cfg, dbPath, force: args.includes('--force') })
      console.log('[migrate] 完成：', JSON.stringify(s, null, 2))
    } catch (e) {
      if (e && e.code === 'PROD_PATH_FORBIDDEN') throw e
      console.error('[migrate] 失败：', e.message)
      process.exit(1)
    }
  })
}
