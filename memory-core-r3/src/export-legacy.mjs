// M4 回滚工具：核心库 → 旧版 memories.json 格式导出（回滚路径 A「事件重放」的实现）。
// 语义：核心库是切换后唯一真源且保留全部历史（superseded 链、history、审计），
// 把它整体导出成旧插件能读的 memories.json，即可让旧管线无缝接管——不需要逐事件重放。
// 用法：node --no-warnings src/export-legacy.mjs [--out <path>] [--config <path>]
//   默认输出到 stdout 之外的文件：data/export/memories-<ts>.json；--out - 表示写 stdout。
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from './config.js'
import { openDb, getMeta } from './db.js'

/** 核心行 → 旧版 item 字段（旧插件 memory.js 的 load() 可直接读）。 */
export function rowToLegacyItem(r) {
  const dead = r.status === 'superseded' || r.status === 'archived' || r.status === 'forgotten'
  const item = {
    id: r.id,
    text: r.text,
    about: r.about || '',
    aboutName: r.about_name || '',
    tags: JSON.parse(r.tags_json || '[]'),
    importance: r.importance,
    source: legacySource(r),
    chatId: r.chat_id || '',
    at: r.occurred_at || r.extracted_at || 0,
    hits: r.hits || 0,
    hitDays: r.hit_days || 0,
    lastHit: r.last_hit || 0,
  }
  if (dead) item.invalidAt = r.updated_at || Date.now() // 旧语义：标过时的时间戳（180 天后真删）
  if (r.superseded_by) item.supersededBy = r.superseded_by
  const hist = JSON.parse(r.history_json || '[]')
  if (hist.length) item.history = hist.map((h) => (typeof h === 'string' ? h : h.text)).filter(Boolean).slice(0, 3)
  return item
}

/** 旧版 source 枚举：tool|auto|event|diary|panel|import|wechat；新来源映射到最接近的语义。 */
function legacySource(r) {
  const s = String(r.source || '')
  if (['tool', 'auto', 'event', 'diary', 'panel', 'import', 'wechat'].includes(s)) return s // 迁移条目原样
  if (r.origin === 'update') return 'tool'
  return 'auto' // 核心新条目（extract/propose 产物）→ auto：旧系统视为可遗忘类
}

/** 导出整个核心库 → 旧版 memories.json 对象。 */
export function exportLegacy({ dbPath }) {
  const db = openDb(dbPath)
  try {
    const rows = db.prepare(`SELECT * FROM (
        SELECT *, 'memories' AS tbl FROM memories
        UNION ALL SELECT *, 'episodes' AS tbl FROM episodes
      ) ORDER BY seq`).all()
    const items = rows.map(rowToLegacyItem)
    const profiles = {}
    for (const p of db.prepare('SELECT * FROM persons').all()) {
      profiles[p.id] = { text: p.profile_text || '', name: p.display_name || '', at: p.profile_at || 0 }
    }
    const insights = {}
    const insightNames = {}
    for (const r of db.prepare('SELECT * FROM insights ORDER BY person_key, ord').all()) {
      ;(insights[r.person_key] ||= []).push({ id: r.id, text: r.text, at: r.at })
      if (r.display_name) insightNames[r.person_key] = r.display_name
    }
    const styles = {}
    for (const r of db.prepare('SELECT * FROM styles ORDER BY person_key, ord').all()) {
      ;(styles[r.person_key] ||= []).push(r.text)
    }
    return {
      items,
      profiles,
      insights,
      insightNames,
      styles,
      processed: {}, // 回滚后旧管线只重处理 chatlog 目录里现存的天；已删档的天由导出内容覆盖
      runs: {},
      rev: items.length,
      _exportMeta: {
        exportedAt: Date.now(),
        source: dbPath,
        schemaVersion: Number(db.prepare("SELECT value FROM schema_info WHERE key='version'").get()?.value || 1),
        migratedFrom: getMeta(db, 'migrated_from') || null,
        note: 'memory-core 导出（M4 回滚路径 A）。旧管线接管前请先核对 item 计数与抽样内容。',
      },
    }
  } finally { db.close() }
}

// CLI
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null }
  const cfg = loadConfig(flag('--config') || undefined)
  const dbPath = resolve(cfg.dataDirAbs, 'memory-core.db')
  if (!existsSync(dbPath)) { console.error(`[export] 库不存在：${dbPath}`); process.exit(1) }
  const data = exportLegacy({ dbPath })
  const out = flag('--out')
  const json = JSON.stringify(data, null, 2)
  if (out === '-') { process.stdout.write(json + '\n') }
  else {
    const dir = resolve(cfg.dataDirAbs, 'export')
    mkdirSync(dir, { recursive: true })
    const path = out ? resolve(out) : join(dir, `memories-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
    writeFileSync(path, json, 'utf8')
    console.log(`[export] 完成：${path}`)
    console.log(`[export] items=${data.items.length} profiles=${Object.keys(data.profiles).length} insights=${Object.values(data.insights).reduce((a, l) => a + l.length, 0)} styles=${Object.values(data.styles).reduce((a, l) => a + l.length, 0)}`)
  }
}
