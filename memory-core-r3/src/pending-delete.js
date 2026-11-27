// AURABOT-M1-REMEDIATION-005 / P0-B：全局 Pending Delete 隐私屏障
//
// 设计目标（对应任务书 §四）：
//   1. 删除请求优先登记：主人发出合法遗忘请求后，**先独立持久化删除意图**，
//      不依赖任何无关提案是否成功；eventId 稳定、状态显式；
//   2. Core 全局读取屏障：只要存在 pending-delete 或未完成墓碑，读取层统一阻断；
//   3. Quarantine 不得解除隐私屏障：失败只记录原因，state 永远是 pending，
//      直到匹配的墓碑持久化确认（confirmed）或主人显式授权取消（cancelled）；
//   4. 屏障随账本同步（PENDING_DELETE / PENDING_DELETE_CANCELLED 事件），副本同样生效。
//
// 状态机：
//   pending ──(墓碑持久化确认)──> confirmed
//   pending ──(主人显式授权取消)──> cancelled
//   pending ──(投递失败/重试耗尽)──> pending（attempts++ / degraded=1，屏障不解除）
//
// 读取屏障来源：
//   - pending_deletes.state = 'pending' 的目标（记忆/情景/person）
//   - tombstones 中已登记但目标行尚未闭合的墓碑（未完成墓碑）
//   - 目标行的同 slot_key + normalized_value 重复项（同一条语义记忆的其他副本）
import { createHash } from 'node:crypto'

export const PENDING_DELETE_STATES = Object.freeze({
  PENDING: 'pending',
  CONFIRMED: 'confirmed',
  CANCELLED: 'cancelled',
})

/** 兼容：老库（在本次 Schema 变更前创建）可能没有该表，先幂等建表。 */
export function ensurePendingDeleteSchema(db) {
  try {
    db.exec(`
CREATE TABLE IF NOT EXISTS pending_deletes (
  event_id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL DEFAULT 'memory',
  target_id TEXT NOT NULL,
  slot_key TEXT NOT NULL DEFAULT '',
  normalized_value TEXT NOT NULL DEFAULT '',
  requester TEXT NOT NULL DEFAULT '',
  origin_node TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  degraded INTEGER NOT NULL DEFAULT 0,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  tombstone_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  cancelled_at INTEGER,
  cancelled_by TEXT NOT NULL DEFAULT '',
  cancel_reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_pending_deletes_state ON pending_deletes(state);
CREATE INDEX IF NOT EXISTS idx_pending_deletes_target ON pending_deletes(target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_pending_deletes_slot ON pending_deletes(slot_key, normalized_value);
`)
  } catch { /* 老环境或只读句柄：由调用方 fail-closed 处理 */ }
}

function bumpEpoch(db, now) {
  try {
    const cur = Number(db.prepare("SELECT value FROM meta WHERE key='pending_delete_epoch'").get()?.value || 0)
    db.prepare("INSERT INTO meta(key, value) VALUES('pending_delete_epoch', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(String(cur + 1))
  } catch {}
  try { db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(String(now), 'pending_delete_updated_at') } catch {}
}

export function pendingDeleteEpoch(db) {
  try {
    const metaEpoch = db.prepare("SELECT value FROM meta WHERE key='pending_delete_epoch'").get()?.value || '0'
    const pending = db.prepare("SELECT COUNT(*) n, COALESCE(MAX(updated_at),0) u FROM pending_deletes WHERE state = 'pending'").get()
    const tombs = db.prepare('SELECT COUNT(*) n FROM tombstones').get()
    return `${metaEpoch}:${pending?.n || 0}:${pending?.u || 0}:${tombs?.n || 0}`
  } catch {
    return 'n/a'
  }
}

/**
 * 登记删除意图（幂等）。这是“删除请求优先登记”的落地点：
 * 调用方（Core API 或插件）在发出正式遗忘之前先调用它，屏障立即生效。
 */
export function registerPendingDelete(db, {
  eventId = '',
  targetType = 'memory',
  targetId = '',
  slotKey = '',
  normalizedValue = '',
  requester = '',
  originNode = '',
  reason = '',
  evidence = [],
  now = Date.now(),
  state = PENDING_DELETE_STATES.PENDING,
} = {}) {
  if (!eventId) return { ok: false, error: 'MISSING_EVENT_ID' }
  if (!targetId) return { ok: false, error: 'MISSING_TARGET_ID' }
  const type = ['memory', 'episode', 'person'].includes(String(targetType)) ? String(targetType) : 'memory'
  const existing = db.prepare('SELECT * FROM pending_deletes WHERE event_id = ?').get(eventId)
  if (existing) {
    if (String(existing.target_id) !== String(targetId) || String(existing.target_type) !== type) {
      return { ok: false, error: 'EVENT_ID_CONFLICT', eventId, existing: mapRow(existing) }
    }
    // 已存在：**不做任何写入**（纯幂等）。
    // 重要：pending_deletes 参与权威状态摘要，任何原地更新都必须伴随账本事件，
    // 否则会造成“摘要漂移 → 系统被误封锁”。重复登记不改变语义，因此不写。
    return { ok: true, eventId, state: existing.state, duplicate: true, created: false, record: mapRow(existing) }
  }
  db.prepare(`INSERT INTO pending_deletes(
      event_id, target_type, target_id, slot_key, normalized_value, requester, origin_node,
      reason, state, attempts, last_error, degraded, evidence_json, tombstone_id,
      created_at, updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,0,'',0,?,?,?,?)`).run(
    String(eventId), type, String(targetId), String(slotKey || ''), String(normalizedValue || ''),
    String(requester || ''), String(originNode || ''), String(reason || ''), String(state),
    JSON.stringify(Array.isArray(evidence) ? evidence : []), '', now, now,
  )
  bumpEpoch(db, now)
  return { ok: true, eventId, state, duplicate: false, created: true, record: mapRow(db.prepare('SELECT * FROM pending_deletes WHERE event_id = ?').get(eventId)) }
}

/** 墓碑持久化确认：只有这一步才能把删除请求标记为完成（屏障解除的唯一正常路径）。 */
export function confirmPendingDelete(db, { eventId = '', targetType = '', targetId = '', tombstoneId = '', now = Date.now() } = {}) {
  const rows = eventId
    ? db.prepare('SELECT * FROM pending_deletes WHERE event_id = ?').all(eventId)
    : db.prepare('SELECT * FROM pending_deletes WHERE state = ? AND target_type = ? AND target_id = ?')
      .all(PENDING_DELETE_STATES.PENDING, String(targetType || 'memory'), String(targetId))
  if (!rows.length) return { ok: true, confirmed: 0, records: [] }
  const confirmed = []
  for (const row of rows) {
    if (row.state === PENDING_DELETE_STATES.CONFIRMED) { confirmed.push(mapRow(row)); continue }
    if (row.state === PENDING_DELETE_STATES.CANCELLED) continue // 已显式取消，不因迟到墓碑复活屏障
    db.prepare(`UPDATE pending_deletes SET state = ?, confirmed_at = ?, updated_at = ?, tombstone_id = ?, last_error = ''
      WHERE event_id = ?`).run(PENDING_DELETE_STATES.CONFIRMED, now, now, String(tombstoneId || row.tombstone_id || ''), row.event_id)
    confirmed.push(mapRow(db.prepare('SELECT * FROM pending_deletes WHERE event_id = ?').get(row.event_id)))
  }
  if (confirmed.length) bumpEpoch(db, now)
  return { ok: true, confirmed: confirmed.length, records: confirmed }
}

/** 主人显式取消（独立授权流程；普通失败路径不得调用）。 */
export function cancelPendingDelete(db, { eventId = '', by = '', reason = '', now = Date.now() } = {}) {
  if (!eventId) return { ok: false, error: 'MISSING_EVENT_ID' }
  const row = db.prepare('SELECT * FROM pending_deletes WHERE event_id = ?').get(eventId)
  if (!row) return { ok: false, error: 'NOT_FOUND' }
  if (row.state === PENDING_DELETE_STATES.CONFIRMED) return { ok: false, error: 'ALREADY_CONFIRMED', record: mapRow(row) }
  if (row.state === PENDING_DELETE_STATES.CANCELLED) return { ok: true, cancelled: true, duplicate: true, record: mapRow(row) }
  db.prepare(`UPDATE pending_deletes SET state = ?, cancelled_at = ?, updated_at = ?, cancelled_by = ?, cancel_reason = ?
    WHERE event_id = ?`).run(PENDING_DELETE_STATES.CANCELLED, now, now, String(by || ''), String(reason || ''), eventId)
  bumpEpoch(db, now)
  return { ok: true, cancelled: true, duplicate: false, record: mapRow(db.prepare('SELECT * FROM pending_deletes WHERE event_id = ?').get(eventId)) }
}

/**
 * 记录投递失败。注意：**不改变 state**，屏障继续生效；
 * 只有持久化墓碑确认才允许转 confirmed。这是“Quarantine 不得解除隐私屏障”的代码落点。
 * 返回结果包含绝对列值，供账本事件在副本上精确复现（保证摘要一致）。
 */
export function recordPendingDeleteFailure(db, { eventId = '', error = '', quarantined = false, now = Date.now() } = {}) {
  if (!eventId) return { ok: false, error: 'MISSING_EVENT_ID' }
  const row = db.prepare('SELECT * FROM pending_deletes WHERE event_id = ?').get(eventId)
  if (!row) return { ok: false, error: 'NOT_FOUND' }
  if (row.state !== PENDING_DELETE_STATES.PENDING) return { ok: true, ignored: true, state: row.state, record: mapRow(row) }
  const attempts = Number(row.attempts) + 1
  const degraded = quarantined ? 1 : Number(row.degraded) || 0
  db.prepare('UPDATE pending_deletes SET attempts = ?, last_error = ?, degraded = ?, updated_at = ? WHERE event_id = ?')
    .run(attempts, String(error || '').slice(0, 200), degraded, now, eventId)
  bumpEpoch(db, now)
  return {
    ok: true,
    record: mapRow(db.prepare('SELECT * FROM pending_deletes WHERE event_id = ?').get(eventId)),
    applied: { eventId, attempts, lastError: String(error || '').slice(0, 200), degraded, updatedAt: now },
  }
}

/**
 * 人工恢复/后续重试：清零 attempts 与 degraded，state 保持 pending。
 *
 * 指定 eventId 时同时返回该事件的**真实归属状态**（found/state/tombstoneId），
 * 让调用方能够区分「已确认删除」「已取消」「从未存在」，而不是把 reset=0
 * 一律当成“已完成”。未指定 eventId 时保持原有批量行为。
 */
export function retryPendingDelete(db, { eventId = '', now = Date.now() } = {}) {
  if (eventId) {
    const row = db.prepare('SELECT * FROM pending_deletes WHERE event_id = ?').get(String(eventId))
    if (!row) {
      return { ok: true, reset: 0, found: false, state: null, applied: [], eventIds: [] }
    }
    const state = String(row.state || '')
    if (state === PENDING_DELETE_STATES.PENDING) {
      db.prepare("UPDATE pending_deletes SET attempts = 0, degraded = 0, last_error = '', updated_at = ? WHERE event_id = ?").run(now, row.event_id)
      bumpEpoch(db, now)
    }
    return {
      ok: true,
      reset: state === PENDING_DELETE_STATES.PENDING ? 1 : 0,
      found: true,
      state,
      eventId: row.event_id,
      targetId: row.target_id,
      targetType: row.target_type,
      tombstoneId: row.tombstone_id || '',
      confirmedAt: row.confirmed_at || null,
      cancelledAt: row.cancelled_at || null,
      applied: state === PENDING_DELETE_STATES.PENDING
        ? [{ eventId: row.event_id, updatedAt: now }]
        : [],
      eventIds: state === PENDING_DELETE_STATES.PENDING ? [row.event_id] : [],
    }
  }
  const rows = db.prepare("SELECT * FROM pending_deletes WHERE state = 'pending' AND degraded = 1").all()
  for (const row of rows) {
    db.prepare("UPDATE pending_deletes SET attempts = 0, degraded = 0, last_error = '', updated_at = ? WHERE event_id = ?").run(now, row.event_id)
  }
  if (rows.length) bumpEpoch(db, now)
  return {
    ok: true,
    reset: rows.length,
    found: null,
    eventIds: rows.map((r) => r.event_id),
    applied: rows.map((r) => ({ eventId: r.event_id, updatedAt: now })),
  }
}

/**
 * 把“投递失败/人工重试”的绝对列值应用到副本（供 sync-ledger 使用）。
 * 保证副本 pending_deletes 与主库逐列一致，从而摘要一致。
 */
export function applyPendingDeleteFailure(db, applied = {}) {
  if (!applied?.eventId) return
  try {
    db.prepare('UPDATE pending_deletes SET attempts = ?, last_error = ?, degraded = ?, updated_at = ? WHERE event_id = ?')
      .run(Number(applied.attempts) || 0, String(applied.lastError || '').slice(0, 200), Number(applied.degraded) || 0, Number(applied.updatedAt) || Date.now(), applied.eventId)
  } catch {}
}

export function applyPendingDeleteRetry(db, applied = {}) {
  if (!applied?.eventId) return
  try {
    db.prepare("UPDATE pending_deletes SET attempts = 0, degraded = 0, last_error = '', updated_at = ? WHERE event_id = ?")
      .run(Number(applied.updatedAt) || Date.now(), applied.eventId)
  } catch {}
}

export function listPendingDeletes(db, { state = PENDING_DELETE_STATES.PENDING, limit = 200 } = {}) {
  const lim = Math.max(1, Math.min(500, Number(limit) || 200))
  const rows = state === 'all'
    ? db.prepare('SELECT * FROM pending_deletes ORDER BY created_at DESC LIMIT ?').all(lim)
    : db.prepare('SELECT * FROM pending_deletes WHERE state = ? ORDER BY created_at DESC LIMIT ?').all(String(state), lim)
  return rows.map(mapRow)
}

export function getPendingDelete(db, eventId) {
  const row = db.prepare('SELECT * FROM pending_deletes WHERE event_id = ?').get(String(eventId))
  return row ? mapRow(row) : null
}

export function mapRow(row) {
  if (!row) return null
  let evidence = []
  try { evidence = JSON.parse(row.evidence_json || '[]') } catch {}
  return {
    eventId: row.event_id,
    targetType: row.target_type,
    targetId: row.target_id,
    slotKey: row.slot_key || '',
    normalizedValue: row.normalized_value || '',
    requester: row.requester || '',
    originNode: row.origin_node || '',
    reason: row.reason || '',
    state: row.state,
    attempts: Number(row.attempts) || 0,
    lastError: row.last_error || '',
    degraded: Number(row.degraded) === 1,
    evidence,
    tombstoneId: row.tombstone_id || '',
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    confirmedAt: row.confirmed_at == null ? null : Number(row.confirmed_at),
    cancelledAt: row.cancelled_at == null ? null : Number(row.cancelled_at),
    cancelledBy: row.cancelled_by || '',
    cancelReason: row.cancel_reason || '',
  }
}

// ---------------------------------------------------------------------------
// 读取屏障
// ---------------------------------------------------------------------------

const barrierCache = new WeakMap()

// Only text edits are versions of the same memory. A merge or a proposal that
// supersedes an older memory remains a separate identity with provenance.
export function textVersionIds(db, table, ids) {
  const prefix = table === 'episodes' ? 'episode/' : 'memory/'
  return db.prepare(`WITH RECURSIVE edit_edges(older_id, newer_id) AS (
    SELECT older.id, newer.id FROM ${table} newer JOIN ${table} older ON (
      older.superseded_by = newer.id OR (older.superseded_by IS NULL AND older.id = substr(
        CASE WHEN json_valid(newer.evidence_json) THEN json_extract(newer.evidence_json, '$[#-1].ref') END, ?
      ) AND substr(CASE WHEN json_valid(newer.evidence_json) THEN json_extract(newer.evidence_json, '$[#-1].ref') END,
        1, ?) = ?)
    ) WHERE newer.origin = 'update' AND newer.namespace = older.namespace AND newer.seq > older.seq
  ), versions(id) AS (
    SELECT value FROM json_each(?)
    UNION
    SELECT e.newer_id FROM versions v JOIN edit_edges e ON e.older_id = v.id
    UNION
    SELECT e.older_id FROM versions v JOIN edit_edges e ON e.newer_id = v.id
  ) SELECT id FROM versions`).all(prefix.length + 1, prefix.length, prefix, JSON.stringify(ids)).map(({ id }) => id)
}

/**
 * 计算当前读取屏障。返回结构故意用 Set，供 O(1) 判定。
 * 来源：pending 目标的 id / slot 对 + 全部已登记墓碑（未完成或已完成都block——
 * 墓碑是“已确认遗忘”，本来就不该被读到，属纵深防御）。
 */
export function computeReadBarrier(db) {
  const epoch = pendingDeleteEpoch(db)
  const cached = barrierCache.get(db)
  if (cached && cached.epoch === epoch) return withSourceChecks(db, cached.barrier)

  const ids = new Set()
  const persons = new Set()
  const slots = new Set()
  const eventIds = new Set()
  try {
    for (const row of db.prepare("SELECT * FROM pending_deletes WHERE state = 'pending'").all()) {
      eventIds.add(row.event_id)
      const t = String(row.target_type || 'memory')
      if (t === 'person') persons.add(String(row.target_id))
      else ids.add(String(row.target_id))
      if (row.slot_key) slots.add(`${row.slot_key}\u0000${row.normalized_value || ''}`)
    }
  } catch {}
  try {
    for (const row of db.prepare('SELECT target_type, target_id, slot_key, normalized_value FROM tombstones').all()) {
      const t = String(row.target_type || 'memory')
      if (t === 'person') persons.add(String(row.target_id))
      else ids.add(String(row.target_id))
      if (row.slot_key) slots.add(`${row.slot_key}\u0000${row.normalized_value || ''}`)
    }
  } catch {}
  const barrier = {
    epoch,
    ids,
    persons,
    slots,
    eventIds,
    active: ids.size > 0 || persons.size > 0 || eventIds.size > 0,
  }
  barrierCache.set(db, { epoch, barrier })
  return withSourceChecks(db, barrier)
}

/** 某个目标是否被屏障阻断 */
export function isTargetBlocked(barrier, { id, targetType = 'memory', slotKey = '', normalizedValue = '' } = {}) {
  if (!barrier) return false
  if (id != null && id !== '') {
    if (targetType === 'person') { if (barrier.persons.has(String(id))) return true }
    else if (barrier.ids.has(String(id))) return true
  }
  if (slotKey) {
    if (barrier.slots.has(`${slotKey}\u0000${normalizedValue || ''}`)) return true
    // 兼容：同 slot_key 但 normalized_value 缺失的旧墓碑
    if (barrier.slots.has(`${slotKey}\u0000`)) return true
  }
  return false
}

const SOURCE_REF = /^(memory|episode)(?:[/:](.*))?$/
const SOURCE_STATUSES = new Set(['active', 'archived', 'superseded', 'decaying'])

// Each read gets its own memo because lineage can change without a forget event.
function withSourceChecks(db, barrier) {
  if (barrier.ids.size) {
    const seeds = [...barrier.ids]
    barrier = { ...barrier, ids: new Set([
      ...textVersionIds(db, 'memories', seeds), ...textVersionIds(db, 'episodes', seeds),
    ]) }
  }
  const memo = new Map()
  const readers = new Map()
  let relations
  let evidenceRef

  function sourceVisible(ref, explicitType = null) {
    const match = typeof ref === 'string' && SOURCE_REF.exec(ref)
    const type = match ? match[1] : explicitType
    const id = match ? match[2] : ref
    if (typeof id !== 'string' || !id.trim() || (explicitType && type !== explicitType)) return false
    const key = JSON.stringify([type, id])
    if (memo.has(key)) return memo.get(key)
    memo.set(key, false) // Dependencies that point back to this source are invalid.
    try {
      const tables = type === 'memory' ? ['memories'] : type === 'episode' ? ['episodes'] : ['memories', 'episodes']
      const matches = tables.flatMap((table) => {
        if (!readers.has(table)) readers.set(table, db.prepare(
          `SELECT id, status, tombstone, slot_key, normalized_value, evidence_json FROM ${table} WHERE id = ?`
        ))
        const row = readers.get(table).get(id)
        return row ? [row] : []
      })
      const valid = matches.length === 1 && SOURCE_STATUSES.has(matches[0].status) && rowVisible(matches[0])
      memo.set(key, valid)
      return valid
    } catch {
      return false
    }
  }

  function rowVisible(row, targetType = 'memory') {
    if (row.status === 'forgotten' || Number(row.tombstone) === 1
      || isTargetBlocked(barrier, { id: row.id, targetType, slotKey: row.slot_key, normalizedValue: row.normalized_value })) return false
    try {
      const evidence = JSON.parse(row.evidence_json ?? '[]')
      if (!Array.isArray(evidence)) return false
      for (const entry of evidence) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
        const type = ['memory', 'episode'].includes(entry.kind) ? entry.kind : null
        let ref = entry.ref
        if (ref != null && typeof ref !== 'string') return false
        if (!type && entry.id && !SOURCE_REF.test(ref || '')) {
          evidenceRef ??= db.prepare('SELECT ref FROM evidence WHERE id = ?')
          ref = evidenceRef.get(String(entry.id))?.ref || ref
        }
        if ((type || SOURCE_REF.test(ref || '')) && !sourceVisible(ref ?? entry.id, type)) return false
      }
      if (!row.id) return true
      relations ??= db.prepare("SELECT a_id FROM relations WHERE b_id = ? AND type = 'supersedes'")
      return relations.all(row.id).every(({ a_id }) => sourceVisible(a_id))
    } catch {
      return false
    }
  }

  return { ...barrier, sourceVisible, rowVisible }
}

/**
 * 过滤任意行集合（memories / episodes 通用）。
 * 行需带 id/status/tombstone（可选 slot_key/normalized_value）。
 */
export function filterBlockedRows(barrier, rows, { targetType = null } = {}) {
  if (!barrier) return rows
  return rows.filter((row) => barrier.rowVisible(row,
    targetType || (row.tbl === 'episodes' || row.kind === 'episode' ? 'episode' : 'memory')))
}

/** 供 /health 与审计使用的可序列化摘要 */
export function readBarrierSummary(db) {
  const b = computeReadBarrier(db)
  const pending = listPendingDeletes(db, { state: PENDING_DELETE_STATES.PENDING })
  return {
    active: b.active,
    epoch: b.epoch,
    blockedIds: b.ids.size,
    blockedPersons: b.persons.size,
    blockedSlots: b.slots.size,
    pendingCount: pending.length,
    degradedCount: pending.filter((p) => p.degraded).length,
    pending: pending.slice(0, 20),
  }
}

/** 屏障指纹（用于 memoryRevision / 缓存失效） */
export function barrierFingerprint(db) {
  const b = computeReadBarrier(db)
  if (b.eventIds.size === 0 && b.ids.size === 0) return '0'
  return createHash('sha256')
    .update([...b.eventIds].sort().join(','))
    .update('|')
    .update([...b.ids].sort().join(','))
    .digest('hex')
    .slice(0, 16)
}
