// 生产 → 影子库 增量同步（M2 的幂等增量版，解决「影子库漂移」——_archive/audit/mem-audit/05 复审 §3.2）。
// 方向：只读生产 memories.json + chatlog → 单向写入 memory-core（影子）。
//   · 只新增/更新，**不删除**影子侧数据（影子只增不减，删除属 M4 之后的审核流程）；
//   · 按 id 对账：新增条目 → 插入（origin='legacy-sync'）；已有条目字段变化 → 更新；
//   · profiles/insights/styles 以生产为准覆盖对账；
//   · 生产源全程只读；幂等——重复跑无变化时零写入（audit 记一笔 synced）。
// 用法：node --no-warnings src/sync-prod.mjs [--config <path>] [--dry-run]
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from './config.js'
import { openDb, tx, setMeta } from './db.js'
import { evidenceIdFor } from './evidence-id.js'
import { refOf } from './extract.js'
import { deriveNamespace } from './migrate.js'
import { assertArgvSafe, assertProductionFree, runGuarded } from './runtime-safety.js'
import { acquireInstanceLock } from './instance-lock.js'

/** 对账生产 items 与影子库：新增/更新（不删）。 */
export function syncItems(db, srcItems, cfg, { dryRun = false } = {}) {
  const now = Date.now()
  const stats = { inserted: 0, updated: 0, unchanged: 0, skipped: 0, archivedMissing: 0 }
  const seqMax = db.prepare('SELECT COALESCE(MAX(seq),0) AS m FROM (SELECT seq FROM memories UNION ALL SELECT seq FROM episodes)').get().m
  let seq = seqMax
  for (const it of srcItems) {
    const id = String(it.id || '')
    if (!id) { stats.skipped++; continue }
    const kind = (it.source === 'event' || it.source === 'diary') ? 'episode' : 'fact'
    const tbl = kind === 'episode' ? 'episodes' : 'memories'
    const existing = db.prepare(`SELECT * FROM ${tbl} WHERE id = ?`).get(id)
    const want = {
      text: String(it.text || ''), namespace: deriveNamespace(it, cfg),
      about: String(it.about || ''), aboutName: String(it.aboutName || ''),
      tags_json: JSON.stringify(Array.isArray(it.tags) ? it.tags : []),
      importance: Math.max(0, Math.min(1, Number(it.importance) || 0.5)),
      source: String(it.source || ''), chat_id: String(it.chatId || ''),
      occurred_at: Number(it.at) || 0,
      hits: Number(it.hits) || 0, hit_days: Number(it.hitDays) || 0, last_hit: Number(it.lastHit) || 0,
    }
    if (!existing) {
      if (dryRun) { stats.inserted++; continue }
      const status = it.invalidAt ? 'superseded' : 'active'
      db.prepare(`INSERT INTO ${tbl}(id, seq, text, kind, namespace, about, about_name, tags_json, importance,
                   source, origin, chat_id, occurred_at, extracted_at, status, superseded_by, history_json,
                   evidence_json, proposed_by, hits, hit_days, last_hit, created_at, updated_at)
                  VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, ++seq, want.text, kind, want.namespace, want.about, want.aboutName, want.tags_json, want.importance,
          want.source, 'legacy-sync', want.chat_id, want.occurred_at, now, status,
          it.supersededBy ? String(it.supersededBy) : null,
          JSON.stringify(Array.isArray(it.history) ? it.history : []), '[]', 'sync-prod',
          want.hits, want.hit_days, want.last_hit, now, now)
      stats.inserted++
      continue
    }
    const changed = existing.text !== want.text || existing.namespace !== want.namespace
      || existing.about !== want.about || existing.about_name !== want.aboutName
      || existing.tags_json !== want.tags_json || existing.importance !== want.importance
      || existing.source !== want.source || existing.chat_id !== want.chat_id
      || (existing.occurred_at || 0) !== want.occurred_at
      || (existing.hits || 0) !== want.hits || (existing.hit_days || 0) !== want.hit_days
      || (existing.last_hit || 0) !== want.last_hit
    if (!changed) { stats.unchanged++; continue }
    if (dryRun) { stats.updated++; continue }
    db.prepare(`UPDATE ${tbl} SET text=?, namespace=?, about=?, about_name=?, tags_json=?, importance=?,
                 source=?, chat_id=?, occurred_at=?, hits=?, hit_days=?, last_hit=?, updated_at=? WHERE id=?`)
      .run(want.text, want.namespace, want.about, want.aboutName, want.tags_json, want.importance,
        want.source, want.chat_id, want.occurred_at, want.hits, want.hit_days, want.last_hit, now, id)
    stats.updated++
  }
  // 镜像对账（生产为准）：origin=legacy* 的镜像行若已从生产消失 → 影子侧归档（软删，
  // 不物理删除——影子保留历史，但不再被召回；与生产 active 集合对齐）。
  // 只处理镜像行：影子原生行（core/update/legacy-sync 新增）不受生产删减影响。
  const prodIds = new Set(srcItems.map((it) => String(it.id || '')))
  const mirrorRows = db.prepare(
    "SELECT id, 'memories' AS tbl FROM memories WHERE origin LIKE 'legacy%' AND status='active' " +
    "UNION ALL SELECT id, 'episodes' FROM episodes WHERE origin LIKE 'legacy%' AND status='active'"
  ).all()
  for (const r of mirrorRows) {
    if (prodIds.has(r.id)) continue
    if (dryRun) { stats.archivedMissing++; continue }
    db.prepare(`UPDATE ${r.tbl} SET status='archived', updated_at=? WHERE id=?`).run(now, r.id)
    stats.archivedMissing++
  }
  return stats
}

/** profiles/insights/styles：以生产为准覆盖对账（影子侧无独有条目，覆盖=对账）。 */
export function syncSideTables(db, src, { dryRun = false } = {}) {
  const stats = { profiles: 0, insights: 0, styles: 0, unchanged: 0 }
  const profRows = db.prepare('SELECT id, profile_text, display_name, profile_at FROM persons').all()
  const profMap = new Map(profRows.map((r) => [r.id, r]))
  for (const [qq, p] of Object.entries(src.profiles || {})) {
    const text = String(p?.text || ''), name = String(p?.name || ''), at = Number(p?.at) || 0
    const cur = profMap.get(String(qq))
    if (cur && cur.profile_text === text && cur.display_name === name && (cur.profile_at || 0) === at) { stats.unchanged++; continue }
    if (dryRun) { stats.profiles++; continue }
    db.prepare(`INSERT INTO persons(id, display_name, aliases_json, profile_text, profile_at, created_at, updated_at)
                VALUES(?,?,?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name, profile_text=excluded.profile_text, profile_at=excluded.profile_at, updated_at=excluded.updated_at`)
      .run(String(qq), name, '[]', text, at, Date.now(), Date.now())
    stats.profiles++
  }
  for (const [key, list] of Object.entries(src.insights || {})) {
    const want = (Array.isArray(list) ? list : [])
      .map((x) => ({ id: String(x?.id || ''), text: String(x?.text || ''), at: Number(x?.at) || 0 }))
      .filter((x) => x.text)
    const curRows = db.prepare('SELECT id, text, at FROM insights WHERE person_key = ? ORDER BY ord').all(key)
    const curSig = JSON.stringify(curRows.map((r) => [r.id, r.text, r.at]))
    const wantSig = JSON.stringify(want.map((x) => [x.id, x.text, x.at]))
    if (curSig === wantSig) { stats.unchanged++; continue }
    if (dryRun) { stats.insights++; continue }
    tx(db, () => {
      db.prepare('DELETE FROM insights WHERE person_key = ?').run(key)
      want.forEach((x, i) => db.prepare('INSERT INTO insights(person_key, ord, id, text, at, display_name) VALUES(?,?,?,?,?,?)')
        .run(key, i, x.id, x.text, x.at, String(src.insightNames?.[key] || '')))
    })
    stats.insights++
  }
  for (const [key, list] of Object.entries(src.styles || {})) {
    const want = (Array.isArray(list) ? list : []).map((t) => String(t || '').trim()).filter(Boolean)
    const curTexts = db.prepare('SELECT text FROM styles WHERE person_key = ? ORDER BY ord').all(key).map((r) => r.text)
    if (JSON.stringify(curTexts) === JSON.stringify(want)) { stats.unchanged++; continue }
    if (dryRun) { stats.styles++; continue }
    tx(db, () => {
      db.prepare('DELETE FROM styles WHERE person_key = ?').run(key)
      want.forEach((t, i) => db.prepare('INSERT INTO styles(person_key, ord, text) VALUES(?,?,?)').run(key, i, t))
    })
    stats.styles++
  }
  return stats
}

/** chatlog 增量 → 证据库（append-only，幂等主键 ref+全文）。 */
export function syncEvidence(db, chatlogDirs, { dryRun = false } = {}) {
  const stats = { inserted: 0, unchanged: 0, badLines: 0 }
  for (const { dir, dirLabel } of chatlogDirs) {
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()) {
      const rawLines = readFileSync(join(dir, name), 'utf8').split(/\r?\n/)
      rawLines.forEach((rawLine, i) => {
        if (!rawLine.trim()) return
        let row
        try { row = JSON.parse(rawLine) } catch { stats.badLines++; return }
        const ref = refOf(dirLabel, name, i)
        const text = String(row.text || '').slice(0, 500)
        const id = evidenceIdFor(ref, text)
        if (db.prepare('SELECT 1 AS x FROM evidence WHERE id = ?').get(id)) { stats.unchanged++; return }
        if (dryRun) { stats.inserted++; return }
        db.prepare('INSERT OR IGNORE INTO evidence(id, kind, ref, chat_id, speaker, text, occurred_at, captured_at) VALUES(?,?,?,?,?,?,?,?)')
          .run(id, 'chatline', ref, String(row.chatId || ''), String(row.who || ''), text, Number(row.t) || Date.now(), Date.now())
        stats.inserted++
      })
    }
  }
  return stats
}

/** 一轮完整增量同步。 */
export function syncProd({ cfg, dbPath, dryRun = false, log = console.log }) {
  const srcPath = cfg.source?.memoriesJson
  if (!srcPath || !existsSync(srcPath)) throw new Error(`生产记忆库不存在：${srcPath}`)
  // R3 永久研发隔离：影子库目标 / 数据目录 / 旧记忆源均不得指向生产（Fail-Closed）
  assertProductionFree('sync-prod', [dbPath, cfg?.dataDirAbs, srcPath])

  const targetDbCanonical = resolve(dbPath)
  const journalPath = `${targetDbCanonical}-journal`
  if (existsSync(journalPath)) {
    throw new Error(`AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT: 检测到 SQLite 回滚日志 (${journalPath})，拒绝增量同步`)
  }

  const releaseLock = acquireInstanceLock(resolve(dbPath, '..'))
  try {
    if (existsSync(journalPath)) {
      throw new Error(`AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT: 检测到 SQLite 回滚日志 (${journalPath})，拒绝增量同步`)
    }
    const src = JSON.parse(readFileSync(srcPath, 'utf8').replace(/^﻿/, ''))
    const db = openDb(dbPath)
    try {
      const items = syncItems(db, Array.isArray(src.items) ? src.items : [], cfg, { dryRun })
      const side = syncSideTables(db, src, { dryRun })
      const evDirs = [
        ...(cfg.source?.chatlogDir ? [{ dir: cfg.source.chatlogDir, dirLabel: 'chatlog' }] : []),
        ...(cfg.extract?.chatlogArchiveDir ? [{ dir: cfg.extract.chatlogArchiveDir, dirLabel: 'chatlog-archive' }] : []),
      ]
      const ev = syncEvidence(db, evDirs, { dryRun })
      const summary = { at: Date.now(), dryRun, rev: src.rev ?? null, items, side, evidence: ev }
      if (!dryRun) {
        setMeta(db, 'legacy_sync_at', String(summary.at))
        setMeta(db, 'legacy_sync_rev', String(summary.rev))
        db.prepare(`INSERT INTO audit_log(at, caller, action, target, decision, source_class, namespace, detail_json)
                    VALUES(?,?,?,?,?,?,?,?)`)
          .run(summary.at, 'sync-prod', 'sync', srcPath, 'synced', 'admin', '', JSON.stringify(summary))
      }
      if (log) log(`[sync-prod] ${dryRun ? '干跑' : '完成'}：新增 ${items.inserted} 更新 ${items.updated} 未变 ${items.unchanged} 生产已删→影子归档 ${items.archivedMissing}｜档案 ${side.profiles} 经验 ${side.insights} 说话 ${side.styles}｜证据 ${ev.inserted}（坏行 ${ev.badLines}）`)
      return summary
    } finally { db.close() }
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
    const dbPath = resolve(cfg.dataDirAbs, 'memory-core.db')
    try {
      const s = syncProd({ cfg, dbPath, dryRun: args.includes('--dry-run') })
      console.log(JSON.stringify(s, null, 2))
    } catch (e) {
      if (e && e.code === 'PROD_PATH_FORBIDDEN') throw e
      console.error('[sync-prod] 失败：', e.message)
      process.exit(1)
    }
  })
}
