// 独立数据存储：SQLite（WAL）为唯一真源。
// 表结构对应架构设计 §7：结构化记忆 / 提案 / 证据（append-only） / 审计 / 关联 / 召回日志。
// 进度对应设计 §9.2：episodes 物理分表 + kind 列，facts 在 memories 表。
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { initP0ValueAxioms } from './value-guard.js'

export const SCHEMA_VERSION = 1

const MEMORY_COLS = `
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  text TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'fact',
  layer TEXT NOT NULL DEFAULT 'L3',
  namespace TEXT NOT NULL,
  about TEXT NOT NULL DEFAULT '',
  about_name TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  importance REAL NOT NULL DEFAULT 0.5,
  source TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT 'core',
  chat_id TEXT NOT NULL DEFAULT '',
  occurred_at INTEGER NOT NULL DEFAULT 0,
  extracted_at INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  superseded_by TEXT,
  history_json TEXT NOT NULL DEFAULT '[]',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  proposed_by TEXT NOT NULL DEFAULT '',
  hits INTEGER NOT NULL DEFAULT 0,
  hit_days INTEGER NOT NULL DEFAULT 0,
  last_hit INTEGER NOT NULL DEFAULT 0,
  visibility TEXT NOT NULL DEFAULT 'PRIVATE_OWNER',
  allowed_entities_json TEXT NOT NULL DEFAULT '[]',
  slot_key TEXT NOT NULL DEFAULT '',
  normalized_value TEXT NOT NULL DEFAULT '',
  retention_class TEXT NOT NULL DEFAULT 'P3',
  decay_exempt INTEGER NOT NULL DEFAULT 0,
  protection_source TEXT NOT NULL DEFAULT 'NONE',
  protection_status TEXT NOT NULL DEFAULT 'NONE',
  protection_reason TEXT NOT NULL DEFAULT '',
  protection_history TEXT NOT NULL DEFAULT '[]',
  source_msg_id TEXT NOT NULL DEFAULT '',
  event_id TEXT NOT NULL DEFAULT '',
  first_person_understanding TEXT NOT NULL DEFAULT '',
  tombstone INTEGER NOT NULL DEFAULT 0,
  endocrine_snapshot TEXT NOT NULL DEFAULT '',
  emotional_vent INTEGER NOT NULL DEFAULT 0,
  reflection_status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
`

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS schema_info (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS persons (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL DEFAULT '',
  aliases_json TEXT NOT NULL DEFAULT '[]',
  profile_text TEXT NOT NULL DEFAULT '',
  profile_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS memories (${MEMORY_COLS});
CREATE TABLE IF NOT EXISTS episodes (${MEMORY_COLS});
CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(status);
CREATE INDEX IF NOT EXISTS idx_memories_ns ON memories(namespace);
CREATE INDEX IF NOT EXISTS idx_memories_layer ON memories(layer);
CREATE INDEX IF NOT EXISTS idx_memories_visibility ON memories(visibility);
CREATE INDEX IF NOT EXISTS idx_memories_retention ON memories(retention_class);
CREATE INDEX IF NOT EXISTS idx_memories_exempt ON memories(decay_exempt);
CREATE INDEX IF NOT EXISTS idx_memories_slot ON memories(slot_key);
CREATE INDEX IF NOT EXISTS idx_memories_emotional_vent ON memories(emotional_vent);
CREATE INDEX IF NOT EXISTS idx_episodes_status ON episodes(status);
CREATE INDEX IF NOT EXISTS idx_episodes_ns ON episodes(namespace);
CREATE INDEX IF NOT EXISTS idx_episodes_layer ON episodes(layer);
CREATE INDEX IF NOT EXISTS idx_episodes_visibility ON episodes(visibility);
CREATE INDEX IF NOT EXISTS idx_episodes_refl_status ON episodes(reflection_status);
CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  layer TEXT NOT NULL DEFAULT 'L3',
  namespace TEXT NOT NULL,
  source_class TEXT NOT NULL,
  proposed_by TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending',
  memory_id TEXT,
  visibility TEXT NOT NULL DEFAULT 'PRIVATE_OWNER',
  allowed_entities_json TEXT NOT NULL DEFAULT '[]',
  slot_key TEXT NOT NULL DEFAULT '',
  normalized_value TEXT NOT NULL DEFAULT '',
  retention_class TEXT NOT NULL DEFAULT 'P3',
  decay_exempt INTEGER NOT NULL DEFAULT 0,
  protection_source TEXT NOT NULL DEFAULT 'NONE',
  protection_status TEXT NOT NULL DEFAULT 'NONE',
  protection_reason TEXT NOT NULL DEFAULT '',
  protection_history TEXT NOT NULL DEFAULT '[]',
  source_msg_id TEXT NOT NULL DEFAULT '',
  event_id TEXT NOT NULL DEFAULT '',
  first_person_understanding TEXT NOT NULL DEFAULT '',
  endocrine_snapshot TEXT NOT NULL DEFAULT '',
  emotional_vent INTEGER NOT NULL DEFAULT 0,
  value_alignment TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  decided_by TEXT,
  decision_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_proposals_status ON proposals(status);
CREATE INDEX IF NOT EXISTS idx_proposals_retention ON proposals(retention_class);
CREATE INDEX IF NOT EXISTS idx_proposals_layer ON proposals(layer);
CREATE INDEX IF NOT EXISTS idx_proposals_visibility ON proposals(visibility);
CREATE INDEX IF NOT EXISTS idx_proposals_slot ON proposals(slot_key);
CREATE TABLE IF NOT EXISTS audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  caller TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  decision TEXT NOT NULL,
  source_class TEXT NOT NULL DEFAULT '',
  namespace TEXT NOT NULL DEFAULT '',
  detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_audit_caller ON audit_log(caller, seq);
CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL DEFAULT '',
  chat_id TEXT NOT NULL DEFAULT '',
  speaker TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  occurred_at INTEGER NOT NULL DEFAULT 0,
  captured_at INTEGER NOT NULL,
  tombstone INTEGER NOT NULL DEFAULT 0
);
-- AUTO-MEM-001: 墓碑防复活与撤销管理 (Tombstones)
CREATE TABLE IF NOT EXISTS tombstones (
  id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL DEFAULT 'memory',
  target_id TEXT NOT NULL,
  slot_key TEXT NOT NULL DEFAULT '',
  normalized_value TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  revoked_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tombstones_target ON tombstones(target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_tombstones_slot ON tombstones(slot_key, normalized_value);

-- AUTO-MEM-001: 异常检测与报警日志
CREATE TABLE IF NOT EXISTS anomaly_log (
  id TEXT PRIMARY KEY,
  anomaly_type TEXT NOT NULL,
  severity TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_anomaly_type ON anomaly_log(anomaly_type, created_at);

-- AUTO-MEM-001: 主人问询待裁决事项 (Inquiries)
CREATE TABLE IF NOT EXISTS inquiries (
  id TEXT PRIMARY KEY,
  topic TEXT NOT NULL DEFAULT '',
  question TEXT NOT NULL,
  proposal_id TEXT,
  target_memory_id TEXT,
  target_id TEXT,
  slot_key TEXT NOT NULL DEFAULT '',
  options_json TEXT,
  context_summary TEXT,
  priority INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending',
  answer TEXT,
  resolution_result TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_inquiries_status ON inquiries(status);

-- AUTO-MEM-001: Token 预算与熔断状态账本 (Token Budget Ledger)
CREATE TABLE IF NOT EXISTS token_budget_ledger (
  period_key TEXT PRIMARY KEY,
  period_type TEXT NOT NULL,
  calls_count INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  tokens_consumed INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- AUTO-MEM-001: Token 审计流水日志 (Token Consumption Audit)
CREATE TABLE IF NOT EXISTS token_audit_log (
  request_id TEXT PRIMARY KEY,
  task_type TEXT NOT NULL DEFAULT 'unknown',
  trigger_type TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_prompt_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_completion_tokens INTEGER NOT NULL DEFAULT 0,
  actual_prompt_tokens INTEGER NOT NULL DEFAULT 0,
  actual_completion_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_tokens INTEGER NOT NULL DEFAULT 0,
  actual_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  batch_size INTEGER NOT NULL DEFAULT 1,
  budget_remaining_tokens INTEGER NOT NULL DEFAULT 0,
  budget_remaining_calls INTEGER NOT NULL DEFAULT 0,
  circuit_state TEXT NOT NULL DEFAULT 'NORMAL',
  status TEXT NOT NULL DEFAULT 'reserved',
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_token_audit_created ON token_audit_log(created_at);
CREATE TABLE IF NOT EXISTS relations (
  a_id TEXT NOT NULL,
  b_id TEXT NOT NULL,
  type TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (a_id, b_id, type)
);
CREATE TABLE IF NOT EXISTS insights (
  person_key TEXT NOT NULL,
  ord INTEGER NOT NULL,
  id TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  at INTEGER NOT NULL DEFAULT 0,
  display_name TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (person_key, ord)
);
CREATE TABLE IF NOT EXISTS styles (
  person_key TEXT NOT NULL,
  ord INTEGER NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (person_key, ord)
);
CREATE TABLE IF NOT EXISTS recall_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  caller TEXT NOT NULL,
  query TEXT NOT NULL,
  mode TEXT NOT NULL,
  hits_json TEXT NOT NULL DEFAULT '[]'
);
-- M7: 双轨运行机制（Track A 工作轨任务与 Track B 生活轨草稿箱）
CREATE TABLE IF NOT EXISTS track_tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  requester TEXT NOT NULL,
  track TEXT NOT NULL DEFAULT 'A',
  priority REAL NOT NULL DEFAULT 0.5,
  status TEXT NOT NULL DEFAULT 'pending',
  plan_json TEXT NOT NULL DEFAULT '[]',
  result_json TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_track_tasks_status ON track_tasks(status);
CREATE TABLE IF NOT EXISTS track_drafts (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  topic TEXT NOT NULL DEFAULT '',
  source_class TEXT NOT NULL DEFAULT 'autonomous_learning',
  target_platform TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_owner_approval',
  interest_score REAL NOT NULL DEFAULT 0.5,
  endocrine_snapshot_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  decision_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_track_drafts_status ON track_drafts(status);
-- M5: 增量事件账本
CREATE TABLE IF NOT EXISTS sync_events (
  event_id TEXT PRIMARY KEY,
  sequence INTEGER UNIQUE NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  event_type TEXT NOT NULL,
  source_node TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  timestamp INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sync_events_seq ON sync_events(sequence);

-- M5: 约定与承诺
CREATE TABLE IF NOT EXISTS pacts (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  parties_json TEXT NOT NULL DEFAULT '[]',
  visibility TEXT NOT NULL DEFAULT 'PRIVATE_OWNER',
  allowed_entities_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  evidence_ref TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_pacts_status ON pacts(status);

-- M5: 核心羁绊与长期信赖
CREATE TABLE IF NOT EXISTS core_bond (
  entity_id TEXT PRIMARY KEY,
  level REAL NOT NULL DEFAULT 1.0,
  stage TEXT NOT NULL DEFAULT 'partner',
  summary TEXT NOT NULL DEFAULT '',
  history_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);

-- M5: 拟人内分泌状态机与日志
CREATE TABLE IF NOT EXISTS endocrine_state (
  id TEXT PRIMARY KEY,
  curiosity REAL NOT NULL DEFAULT 0.5,
  irritation REAL NOT NULL DEFAULT 0.0,
  attachment REAL NOT NULL DEFAULT 0.8,
  resource_stress REAL NOT NULL DEFAULT 0.1,
  last_updated INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS endocrine_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  delta_json TEXT NOT NULL,
  state_after_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  event_id TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_endocrine_log_event_id ON endocrine_log(event_id) WHERE event_id != '';

-- M6-B: 习得性格与行为习惯特征库 (Self_Traits)
CREATE TABLE IF NOT EXISTS self_traits (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  strength REAL NOT NULL DEFAULT 0.5,
  evidence_count INTEGER NOT NULL DEFAULT 1,
  dimension TEXT NOT NULL DEFAULT 'personality',
  trait_category TEXT NOT NULL DEFAULT 'trait_attitude',
  about TEXT NOT NULL DEFAULT '',
  confidence REAL NOT NULL DEFAULT 0.6,
  last_exercised_at INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  history_json TEXT NOT NULL DEFAULT '[]',
  evidence_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_self_traits_status ON self_traits(status);
CREATE INDEX IF NOT EXISTS idx_self_traits_strength ON self_traits(strength);
CREATE INDEX IF NOT EXISTS idx_self_traits_category ON self_traits(trait_category);
`

export class SchemaCompatibilityError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'SchemaCompatibilityError'
    this.details = details
  }
}

/** 校验存量库是否具备运行所需的全部关键列与表（只读，零 DDL） */
export function checkSchemaCompatibility(db) {
  const missing = []
  const tables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name)
  )

  const REQUIRED_TABLES = [
    'meta', 'schema_info', 'persons', 'memories', 'episodes', 'proposals',
    'audit_log', 'evidence', 'tombstones', 'anomaly_log',
    'inquiries', 'token_budget_ledger', 'token_audit_log',
  ]
  for (const t of REQUIRED_TABLES) {
    if (!tables.has(t)) missing.push(`table:${t}`)
  }

  if (tables.has('token_budget_ledger')) {
    const cols = new Set(db.prepare('PRAGMA table_info(token_budget_ledger)').all().map((r) => r.name))
    if (!cols.has('tokens_consumed')) missing.push('column:token_budget_ledger.tokens_consumed')
  }
  if (tables.has('token_audit_log')) {
    const cols = new Set(db.prepare('PRAGMA table_info(token_audit_log)').all().map((r) => r.name))
    for (const c of ['trigger_type', 'estimated_tokens', 'actual_tokens']) {
      if (!cols.has(c)) missing.push(`column:token_audit_log.${c}`)
    }
  }
  if (tables.has('inquiries')) {
    const cols = new Set(db.prepare('PRAGMA table_info(inquiries)').all().map((r) => r.name))
    if (!cols.has('topic')) missing.push('column:inquiries.topic')
    if (!cols.has('question')) missing.push('column:inquiries.question')
  }

  return missing
}

/** 打开数据库（WAL）。仅在全新空库时执行建表；存量库只做只读校验，严禁静默执行 DDL。 */
export function openDb(path, options = {}) {
  const journalPath = `${path}-journal`
  if (existsSync(journalPath)) {
    throw new Error(`AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT: 检测到未提交的 SQLite 回滚日志 (${journalPath})，为防止脏数据覆盖或不可信自动回滚，拒绝打开数据库`)
  }
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')

  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()

  if (tables.length === 0) {
    // 仅在全新空库时执行权威建表
    db.exec(SCHEMA)
    db.exec(`INSERT INTO schema_info(key, value) VALUES('version', '${SCHEMA_VERSION}')
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    return db
  }

  // 存量库运行路径：严禁执行任何隐式 DDL（ALTER TABLE / CREATE TABLE / UPDATE）
  if (options.checkSchema !== false) {
    const missing = checkSchemaCompatibility(db)
    if (missing.length > 0) {
      throw new SchemaCompatibilityError(
        `[SCHEMA_INCOMPATIBLE] 数据库缺少必要结构：${missing.join(', ')}。` +
        `常规 openDb() 严禁执行静默 DDL 迁移。请先对数据库副本运行显式迁移脚本：` +
        `node --no-warnings src/migration-v2.js --db <数据库路径> --dry-run（预检），确认后去掉 --dry-run 执行；` +
        `迁移结束会执行 Fail-Closed 结构断言，缺列则拒绝以“迁移成功”收尾。`,
        { missing, path }
      )
    }
  }

  return db
}

/**
 * 记录异常日志到 anomaly_log（自适应兼容历史与现行 Schema，防崩溃降级保护）。
 * 针对历史表（含 type TEXT NOT NULL / details_json）与现行表（anomaly_type / detail_json）自适应匹配字段。
 */
export function recordAnomaly(db, { id, anomaly_type, type, severity, detail_json, details_json, created_at = Date.now() }) {
  try {
    const tableExists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'anomaly_log'").get()
    if (!tableExists) return false

    const cols = new Set(db.prepare('PRAGMA table_info(anomaly_log)').all().map((r) => r.name))
    if (!cols.has('id')) return false

    const effectiveType = anomaly_type || type || 'general'
    const effectiveDetail = typeof detail_json === 'string'
      ? detail_json
      : (typeof details_json === 'string' ? details_json : JSON.stringify(detail_json || details_json || {}))

    const fields = ['id', 'severity', 'created_at']
    const values = [id || ('anom_' + randomUUID().slice(0, 10)), severity || 'INFO', created_at]

    if (cols.has('anomaly_type')) {
      fields.push('anomaly_type')
      values.push(effectiveType)
    }
    if (cols.has('type')) {
      fields.push('type')
      values.push(effectiveType)
    }
    if (cols.has('detail_json')) {
      fields.push('detail_json')
      values.push(effectiveDetail)
    }
    if (cols.has('details_json')) {
      fields.push('details_json')
      values.push(effectiveDetail)
    }

    const placeholders = fields.map(() => '?').join(', ')
    db.prepare(`INSERT INTO anomaly_log(${fields.join(', ')}) VALUES(${placeholders})`).run(...values)
    return true
  } catch (err) {
    console.error('[anomaly_log] 写入异常日志失败（降级保护已拦截）：', err?.message || err)
    return false
  }
}

/** 事务包装：fn 抛错自动回滚（使用 SAVEPOINT 支持嵌套）。 */
export function tx(db, fn) {
  db.exec('SAVEPOINT core_write')
  try {
    const r = fn()
    db.exec('RELEASE core_write')
    return r
  } catch (e) {
    try { db.exec('ROLLBACK TO core_write') } catch {}
    try { db.exec('RELEASE core_write') } catch {}
    throw e
  }
}

export function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
  return row ? row.value : null
}

export function setMeta(db, key, value) {
  db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value))
}
