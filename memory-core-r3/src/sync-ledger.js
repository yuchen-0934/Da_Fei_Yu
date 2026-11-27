// M5-A: 增量事件账本与可靠同步核心模块
// 遵循单写者与强一致性原则：
//   1. 每次权威数据变更与 sync_events 记录在同一个 SQLite 事务内完成（原子性）；
//   2. 事件序号 sequence 严格连续单调递增（1, 2, 3... 无空洞）；
//   3. 重复应用事件具有幂等性，不产生重复或污染数据；
//   4. 副本通过游标拉取事件，严格检测缺口（GAP_DETECTED）、乱序与版本不兼容；
//   5. 缺口无法安全修复时，明确标识 needsFullSnapshot: true，回退至 Fish Portable 全量快照恢复。

import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { tx, getMeta } from './db.js'
import { requireIdentityId } from './runtime-config.js'
import {
  ensurePendingDeleteSchema,
  registerPendingDelete,
  cancelPendingDelete,
  confirmPendingDelete,
  getPendingDelete,
  applyPendingDeleteFailure,
  applyPendingDeleteRetry,
  PENDING_DELETE_STATES,
} from './pending-delete.js'

export const SYNC_SCHEMA_VERSION = 1

/**
 * 获取当前账本最新（最大）事件序列号。
 * 若无事件则返回 0。
 */
export function getLatestSequence(db) {
  const row = db.prepare('SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM sync_events').get()
  return Number(row?.max_seq || 0)
}

/**
 * 在当前事务内记录一条增量同步事件。
 * 必须在包含权威数据修改的同一事务内调用，保证原子性。
 * @param {DatabaseSync} db
 * @param {object} opts
 * @param {string} opts.eventType
 * @param {string} opts.sourceNode
 * @param {object} opts.payload
 * @param {number} [opts.timestamp]
 * @returns {object} 写入的事件对象
 */
export function recordSyncEvent(db, { eventType, sourceNode, payload, timestamp = Date.now() }) {
  const finalSourceNode = requireIdentityId(sourceNode || getMeta(db, 'identity_id'))
  const nextSeq = getLatestSequence(db) + 1
  const eventId = `${finalSourceNode}_${nextSeq}_${randomUUID().slice(0, 8)}`
  const payloadJson = typeof payload === 'string' ? payload : JSON.stringify(payload)

  const inserted = db.prepare(`
    INSERT INTO sync_events(event_id, sequence, schema_version, event_type, source_node, payload_json, timestamp)
    VALUES(?, ?, ?, ?, ?, ?, ?)
  `).run(eventId, nextSeq, SYNC_SCHEMA_VERSION, eventType, finalSourceNode, payloadJson, timestamp)
  if (inserted.changes !== 1) throw new Error('同步账本事件未写入')

  return {
    event_id: eventId,
    sequence: nextSeq,
    schema_version: SYNC_SCHEMA_VERSION,
    event_type: eventType,
    source_node: finalSourceNode,
    payload: typeof payload === 'string' ? JSON.parse(payload) : payload,
    timestamp,
  }
}

/**
 * 从指定游标拉取未同步事件。
 * @param {DatabaseSync} db
 * @param {object} opts
 * @param {number} [opts.fromSeq=0] 从该序列号之后开始拉取（不含 fromSeq）
 * @param {number} [opts.limit=100] 最大拉取条数
 */
export function pullSyncEvents(db, { fromSeq = 0, limit = 100 } = {}) {
  const lim = Math.max(1, Math.min(500, Number(limit) || 100))
  const seq = Math.max(0, Number(fromSeq) || 0)

  const rows = db.prepare(`
    SELECT event_id, sequence, schema_version, event_type, source_node, payload_json, timestamp
    FROM sync_events
    WHERE sequence > ?
    ORDER BY sequence ASC
    LIMIT ?
  `).all(seq, lim)

  const events = rows.map((r) => ({
    event_id: r.event_id,
    sequence: Number(r.sequence),
    schema_version: Number(r.schema_version),
    event_type: r.event_type,
    source_node: r.source_node,
    payload: JSON.parse(r.payload_json),
    timestamp: Number(r.timestamp),
  }))

  const maxSeq = getLatestSequence(db)
  const lastEventSeq = events.length ? events[events.length - 1].sequence : seq
  const hasMore = lastEventSeq < maxSeq

  return {
    events,
    count: events.length,
    fromSeq: seq,
    lastSeq: lastEventSeq,
    currentMaxSeq: maxSeq,
    hasMore,
  }
}

/**
 * 校验账本连续性与完整性。
 * 检查序号是否有空洞、重复或非正序。
 */
export function verifyLedgerIntegrity(db) {
  const rows = db.prepare('SELECT sequence FROM sync_events ORDER BY sequence ASC').all()
  if (!rows.length) {
    return { ok: true, totalEvents: 0, minSeq: 0, maxSeq: 0, missingSequences: [] }
  }

  const minSeq = Number(rows[0].sequence)
  const maxSeq = Number(rows[rows.length - 1].sequence)
  const missingSequences = []

  let expected = 1
  for (const r of rows) {
    const seq = Number(r.sequence)
    while (expected < seq) {
      missingSequences.push(expected)
      expected++
    }
    expected = seq + 1
  }

  return {
    ok: missingSequences.length === 0 && minSeq === 1,
    totalEvents: rows.length,
    minSeq,
    maxSeq,
    missingSequences,
  }
}

/**
 * 只读副本应用一批增量事件。
 * 严格执行：
 *   1. 序号严格连续检查：若 event.sequence > currentSeq + 1，抛出 GAP_DETECTED；
 *   2. 幂等性：若 event.sequence <= currentSeq，核验是否已应用并跳过；
 *   3. 事务性应用：每批或逐条事件在事务内应用数据变更并存入副本 sync_events；
 *   4. 单主防护：校验 source_node 是否为授权主节点。
 * @param {DatabaseSync} replicaDb 只读副本数据库句柄
 * @param {Array<object>} events 待应用的事件数组
 * @param {object} [opts]
 * @param {string} [opts.expectedSourceNode] 期望的主节点身份
 * @returns {object} { ok, appliedCount, currentSeq, error, needsFullSnapshot }
 */
export function applySyncEvents(replicaDb, events, { expectedSourceNode = null } = {}) {
  // 0. 老副本兜底：PENDING_DELETE 系列事件依赖 pending_deletes 表（幂等建表）。
  ensurePendingDeleteSchema(replicaDb)

  if (!Array.isArray(events) || !events.length) {
    return { ok: true, appliedCount: 0, currentSeq: getLatestSequence(replicaDb) }
  }

  let appliedCount = 0

  for (const event of events) {
    const currentSeq = getLatestSequence(replicaDb)
    const eventSeq = Number(event.sequence)

    // 1. 幂等检查：已经同步过的事件
    if (eventSeq <= currentSeq) {
      const existing = replicaDb.prepare(`
        SELECT event_id, schema_version, event_type, source_node, payload_json, timestamp
        FROM sync_events WHERE sequence = ?
      `).get(eventSeq)
      if (existing && existing.event_id === event.event_id
        && existing.schema_version === Number(event.schema_version)
        && existing.event_type === event.event_type
        && existing.source_node === event.source_node
        && existing.timestamp === Number(event.timestamp)
        && isDeepStrictEqual(JSON.parse(existing.payload_json), event.payload)) {
        continue
      }
      return {
        ok: false,
        error: 'SEQUENCE_CONFLICT',
        message: `副本当前序列为 ${currentSeq}，但未找到历史事件 seq=${eventSeq}`,
        needsFullSnapshot: true,
      }
    }

    // 2. 连续性检查：必须恰好为 currentSeq + 1
    if (eventSeq !== currentSeq + 1) {
      return {
        ok: false,
        error: 'GAP_DETECTED',
        message: `检测到事件空洞：当前副本序列为 ${currentSeq}，接收到的下一事件序号为 ${eventSeq}`,
        expectedSeq: currentSeq + 1,
        receivedSeq: eventSeq,
        needsFullSnapshot: true,
      }
    }

    // 3. 版本兼容性检查
    if (Number(event.schema_version) !== SYNC_SCHEMA_VERSION) {
      return {
        ok: false,
        error: 'INCOMPATIBLE_SCHEMA_VERSION',
        message: `不支持的事件 schema_version: ${event.schema_version}（当前期望 ${SYNC_SCHEMA_VERSION}）`,
        needsFullSnapshot: true,
      }
    }

    // 4. 来源主节点鉴权
    if (expectedSourceNode && event.source_node !== expectedSourceNode) {
      return {
        ok: false,
        error: 'UNAUTHORIZED_SOURCE_NODE',
        message: `事件来源节点 ${event.source_node} 未经授权（期望 ${expectedSourceNode}）`,
        needsFullSnapshot: false,
      }
    }

    // 5. 在事务内原子应用事件载荷与账本落库。
    //    载荷应用失败必须整体回滚（不写该事件 sync_events、不留下半应用状态），
    //    并向调用方明确返回 APPLY_EVENT_FAILED（不是 ok:true，也不计入 appliedCount）。
    try {
      tx(replicaDb, () => {
        applySingleEventPayload(replicaDb, event)

        // 记入副本的 sync_events
        const payloadJson = typeof event.payload === 'string' ? event.payload : JSON.stringify(event.payload)
        const inserted = replicaDb.prepare(`
          INSERT INTO sync_events(event_id, sequence, schema_version, event_type, source_node, payload_json, timestamp)
          VALUES(?, ?, ?, ?, ?, ?, ?)
        `).run(
          event.event_id,
          eventSeq,
          event.schema_version,
          event.event_type,
          event.source_node,
          payloadJson,
          event.timestamp
        )
        if (inserted.changes !== 1) throw new Error('副本同步账本事件未写入')
      })
    } catch (err) {
      return {
        ok: false,
        error: 'APPLY_EVENT_FAILED',
        failedSequence: eventSeq,
        message: String(err?.message || err),
        appliedCount,
        needsFullSnapshot: false,
      }
    }

    appliedCount++
  }

  return {
    ok: true,
    appliedCount,
    currentSeq: getLatestSequence(replicaDb),
  }
}

/**
 * 根据 event_type 执行具体的表级原子更新。
 * 注意：该函数在 applySyncEvents 的事务内被调用，抛错即整体回滚该事件。
 * 导出供单测直接验证载荷语义（不改变内部使用方式）。
 */
export function applySingleEventPayload(db, event) {
  const { event_type, payload } = event

  switch (event_type) {
    case 'MEMORY_UPSERT': {
      const tbl = payload.table || (payload.kind === 'episode' ? 'episodes' : 'memories')
      const row = payload.row
      if (!['memories', 'episodes'].includes(tbl) || typeof row?.id !== 'string' || !row.id.trim()) {
        throw new Error('无效的记忆更新目标')
      }
      // 防复活（AUTO-MEM-001）：目标已存在墓碑（或副本行已是遗忘终态）→ 旧 upsert 一律忽略数据写入，
      // 但事件仍按幂等语义记入副本账本（applied 计数与 sync_events 保持一致）。
      const rowState = db.prepare(`SELECT status, tombstone, seq, namespace, text, updated_at, superseded_by FROM ${tbl} WHERE id = ?`)
      const findTomb = db.prepare('SELECT id FROM tombstones WHERE target_id = ? LIMIT 1')
      const existingRow = rowState.get(String(row.id))
      const tomb = findTomb.get(String(row.id))
      if (tomb || (existingRow && (existingRow.status === 'forgotten' || Number(existingRow.tombstone) === 1))) break
      if (row.status === 'forgotten') throw new Error('遗忘终态必须由审批墓碑事件提交')
      if (existingRow && (['superseded', 'archived'].includes(existingRow.status) || existingRow.superseded_by
        || (row.status || 'active') !== existingRow.status || row.updated_at < existingRow.updated_at
        || row.seq !== existingRow.seq || row.namespace !== existingRow.namespace)) {
        throw new Error('记忆更新与副本版本或生命周期冲突')
      }
      let previous = payload.previousVersion
      let legacyOldText
      if (!previous && !existingRow && row.origin === 'update') {
        // The old emitter stored the predecessor as the final typed evidence ref,
        // and appended its text and edit time to both versions' shared history.
        const ref = JSON.parse(row.evidence_json || '[]').at(-1)?.ref
        const lastEdit = JSON.parse(row.history_json || '[]').at(-1)
        const prefix = tbl === 'episodes' ? 'episode/' : 'memory/'
        if (typeof ref !== 'string' || !ref.startsWith(prefix) || !ref.slice(prefix.length).trim()
          || typeof lastEdit?.text !== 'string' || !Number.isFinite(row.updated_at) || lastEdit.at !== row.updated_at) {
          throw new Error('旧格式改写缺少可验证的前版来源')
        }
        previous = { id: ref.slice(prefix.length), history_json: row.history_json }
        legacyOldText = lastEdit.text
      }
      if (previous) {
        const prior = rowState.get(previous.id)
        if (findTomb.get(previous.id) || prior?.status === 'forgotten' || Number(prior?.tombstone) === 1) {
          if (legacyOldText !== undefined) throw new Error('旧格式改写的前版已经遗忘')
          break
        }
        if (existingRow || prior?.status !== 'active' || prior.superseded_by || row.origin !== 'update' || row.status !== 'active'
          || !Number.isFinite(row.seq) || row.seq <= prior.seq || row.namespace !== prior.namespace
          || typeof previous.history_json !== 'string'
          || (legacyOldText !== undefined && (legacyOldText !== prior.text || row.updated_at < prior.updated_at))) {
          throw new Error('改写事件与副本当前版本不一致')
        }
      }
      const changed = db.prepare(`
        INSERT INTO ${tbl}(
          id, seq, text, kind, layer, namespace, about, about_name, tags_json, importance,
          source, origin, chat_id, occurred_at, extracted_at, expires_at, status, superseded_by,
          history_json, evidence_json, proposed_by, hits, hit_days, last_hit, created_at, updated_at,
          visibility, allowed_entities_json
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          text = excluded.text,
          kind = excluded.kind,
          layer = excluded.layer,
          namespace = excluded.namespace,
          about = excluded.about,
          about_name = excluded.about_name,
          tags_json = excluded.tags_json,
          importance = excluded.importance,
          status = excluded.status,
          superseded_by = excluded.superseded_by,
          history_json = excluded.history_json,
          evidence_json = excluded.evidence_json,
          hits = excluded.hits,
          hit_days = excluded.hit_days,
          last_hit = excluded.last_hit,
          updated_at = excluded.updated_at,
          visibility = COALESCE(?, ${tbl}.visibility),
          allowed_entities_json = COALESCE(?, ${tbl}.allowed_entities_json)
      `).run(
        row.id, row.seq, row.text, row.kind || 'fact', row.layer || 'L3', row.namespace || 'owner',
        row.about || '', row.about_name || '', row.tags_json || '[]', row.importance ?? 0.5,
        row.source || '', row.origin || 'core', row.chat_id || '', row.occurred_at || 0,
        row.extracted_at || 0, row.expires_at || null, row.status || 'active', row.superseded_by || null,
        row.history_json || '[]', row.evidence_json || '[]', row.proposed_by || '',
        row.hits || 0, row.hit_days || 0, row.last_hit || 0, row.created_at || Date.now(), row.updated_at || Date.now(),
        row.visibility || 'PRIVATE_OWNER', row.allowed_entities_json || '[]', row.visibility ?? null, row.allowed_entities_json ?? null
      )
      if (changed.changes !== 1) throw new Error('副本记忆版本未写入')
      if (previous) {
        const superseded = db.prepare(`UPDATE ${tbl} SET status = 'superseded', superseded_by = ?, history_json = ?, updated_at = ? WHERE id = ?`)
          .run(row.id, previous.history_json, row.updated_at, previous.id)
        const linked = db.prepare("INSERT INTO relations(a_id, b_id, type, created_at) VALUES(?, ?, 'supersedes', ?)")
          .run(previous.id, row.id, row.updated_at)
        if (superseded.changes !== 1 || linked.changes !== 1) throw new Error('副本记忆取代关系未写入')
      }
      break
    }

    case 'MEMORY_STATUS_UPDATE': {
      const tbl = payload.table || (payload.kind === 'episode' ? 'episodes' : 'memories')
      const now = Number(payload.updated_at) || Date.now()
      if (payload.status !== 'forgotten') {
        if (!['memories', 'episodes'].includes(tbl)) throw new Error('无效的记忆状态目标')
        const current = db.prepare(`SELECT status, superseded_by FROM ${tbl} WHERE id = ?`).get(payload.id)
        const allowUnarchive = Boolean(payload.unarchive && payload.status === 'active' && current?.status === 'archived' && !current?.superseded_by)
        if (current && current.status !== 'forgotten' && current.status !== payload.status && !allowUnarchive
          && (current.superseded_by || ['archived', 'superseded'].includes(current.status))) {
          throw new Error('记忆状态更新与副本版本或生命周期冲突')
        }
        db.prepare(`UPDATE ${tbl} SET status = ?, updated_at = ? WHERE id = ? AND status != 'forgotten'
          AND NOT EXISTS (SELECT 1 FROM tombstones WHERE target_id = ${tbl}.id)`)
          .run(payload.status, now, payload.id)
        break
      }

      // 遗忘审批和自然纠偏都由主库签发完整墓碑，后者使用 memoryId。
      const targetId = payload.id ?? payload.memoryId
      const targetType = tbl === 'episodes' ? 'episode' : 'memory'
      const tomb = payload.tombstone
      if (!['memories', 'episodes'].includes(tbl) || typeof targetId !== 'string' || !targetId.trim()
        || (payload.memoryId !== undefined && payload.memoryId !== targetId)
        || typeof tomb?.id !== 'string' || !tomb.id.trim()
        || (payload.tombstoneId !== undefined && payload.tombstoneId !== tomb.id)
        || tomb.target_type !== targetType || tomb.target_id !== targetId
        || typeof tomb.revoked_by !== 'string' || !tomb.revoked_by.trim()
        || !Number.isFinite(tomb.created_at) || tomb.created_at <= 0) {
        throw new Error('forgotten 事件缺少与目标一致的审批墓碑')
      }
      const confirms = payload.pending_delete_confirm ?? []
      if (!Array.isArray(confirms)) throw new Error('非法遗忘确认列表')
      for (const confirm of confirms) {
        const eventId = typeof confirm === 'string' ? confirm : confirm?.eventId
        const pending = eventId && getPendingDelete(db, eventId)
        if (!pending || pending.targetId !== targetId || pending.targetType !== targetType
          || pending.state === PENDING_DELETE_STATES.CANCELLED) {
          throw new Error('遗忘确认指向不匹配的删除意图')
        }
      }

      const updated = db.prepare(`UPDATE ${tbl} SET status = 'forgotten', updated_at = ? WHERE id = ?`)
        .run(Number(payload.updated_at) || tomb.created_at, targetId)
      if (updated.changes !== 1) throw new Error('遗忘目标在副本不存在')
      db.prepare(`
        INSERT OR IGNORE INTO tombstones(
          id, target_type, target_id, slot_key, normalized_value, reason, revoked_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(tomb.id, targetType, targetId, tomb.slot_key || '', tomb.normalized_value || '',
        tomb.reason || '', tomb.revoked_by, tomb.created_at)
      const saved = db.prepare('SELECT target_type, target_id FROM tombstones WHERE id = ?').get(tomb.id)
      if (saved?.target_type !== targetType || saved.target_id !== targetId) throw new Error('墓碑未写入或 ID 与现有目标冲突')
      confirmPendingDelete(db, { targetType, targetId, tombstoneId: tomb.id, now: tomb.created_at })
      if (db.prepare("SELECT 1 FROM pending_deletes WHERE state = 'pending' AND target_type = ? AND target_id = ?").get(targetType, targetId)) {
        throw new Error('副本遗忘意图未确认')
      }
      if (payload.versions !== undefined) {
        if (!Array.isArray(payload.versions)) throw new Error('非法遗忘版本列表')
        const seen = new Set([targetId])
        for (const version of payload.versions) {
          if (version?.table !== tbl || version.status !== 'forgotten' || seen.has(version.id) || version.versions !== undefined) {
            throw new Error('非法遗忘版本')
          }
          seen.add(version.id)
          applySingleEventPayload(db, { event_type, payload: version })
        }
      }
      break
    }

    // M1-005 / P0-B：删除意图随账本同步到副本，副本立即建立同等读取屏障。
    case 'PENDING_DELETE': {
      const raw = (payload && (payload.row || payload)) || {}
      const eventId = String(raw.eventId || raw.event_id || '')
      const targetId = String(raw.targetId || raw.target_id || '')
      if (!eventId || !targetId) {
        throw new Error(`PENDING_DELETE 载荷缺少必填字段（eventId=${eventId || '(空)'}, targetId=${targetId || '(空)'}）`)
      }
      if ('state' in raw && raw.state !== PENDING_DELETE_STATES.PENDING) {
        throw new Error('PENDING_DELETE 只允许登记 pending 状态')
      }
      const res = registerPendingDelete(db, {
        eventId,
        targetType: raw.targetType || raw.target_type || 'memory',
        targetId,
        slotKey: raw.slotKey || raw.slot_key || '',
        normalizedValue: raw.normalizedValue || raw.normalized_value || '',
        requester: raw.requester || '',
        originNode: raw.originNode || raw.origin_node || '',
        reason: raw.reason || '',
        evidence: Array.isArray(raw.evidence) ? raw.evidence : [],
        now: Number(raw.createdAt || raw.created_at) || Date.now(),
        state: PENDING_DELETE_STATES.PENDING,
      })
      if (!res.ok) throw new Error(`PENDING_DELETE 登记失败：${res.error}`)
      break
    }

    // 主人显式取消：副本屏障解除。已 confirmed / 不存在属于幂等场景，不阻断账本推进。
    case 'PENDING_DELETE_CANCELLED': {
      const eventId = String((payload && (payload.eventId || payload.event_id)) || '')
      if (!eventId) throw new Error('PENDING_DELETE_CANCELLED 载荷缺少 eventId')
      const res = cancelPendingDelete(db, {
        eventId,
        by: String((payload && (payload.cancelledBy || payload.cancelled_by)) || ''),
        reason: String((payload && payload.reason) || ''),
        now: Number(payload && (payload.cancelledAt || payload.cancelled_at)) || Date.now(),
      })
      if (!res.ok && res.error !== 'NOT_FOUND' && res.error !== 'ALREADY_CONFIRMED') {
        throw new Error(`PENDING_DELETE_CANCELLED 应用失败：${res.error}`)
      }
      break
    }

    // 投递失败 / 人工重试：按主库绝对列值复现，屏障保持 pending。
    case 'FORGET_DELIVERY_FAILURE': {
      applyPendingDeleteFailure(db, payload)
      break
    }

    case 'FORGET_RETRY': {
      applyPendingDeleteRetry(db, payload)
      break
    }

    case 'MEMORY_DELETE': {
      const tbl = payload.table || (payload.kind === 'episode' ? 'episodes' : 'memories')
      db.prepare(`DELETE FROM ${tbl} WHERE id = ?`).run(payload.id)
      break
    }

    case 'PROPOSAL_NEW': {
      const p = payload
      db.prepare(`
        INSERT INTO proposals(
          id, kind, layer, namespace, source_class, proposed_by, payload_json, evidence_json,
          status, memory_id, created_at, decided_at, decided_by, decision_reason
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          memory_id = excluded.memory_id,
          decided_at = excluded.decided_at,
          decided_by = excluded.decided_by,
          decision_reason = excluded.decision_reason
      `).run(
        p.id, p.kind, p.layer || 'L3', p.namespace, p.source_class, p.proposed_by,
        p.payload_json, p.evidence_json || '[]', p.status || 'pending', p.memory_id || null,
        p.created_at, p.decided_at || null, p.decided_by || null, p.decision_reason || null
      )
      break
    }

    case 'PROPOSAL_DECIDED': {
      db.prepare(`
        UPDATE proposals
        SET status = ?, memory_id = ?, decided_at = ?, decided_by = ?, decision_reason = ?
        WHERE id = ?
      `).run(payload.status, payload.memory_id || null, payload.decided_at, payload.decided_by, payload.decision_reason || null, payload.id)
      break
    }

    case 'EVIDENCE_NEW': {
      const ev = payload
      db.prepare(`
        INSERT INTO evidence(id, kind, ref, chat_id, speaker, text, occurred_at, captured_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          text = excluded.text,
          occurred_at = excluded.occurred_at,
          captured_at = excluded.captured_at
      `).run(ev.id, ev.kind, ev.ref || '', ev.chat_id || '', ev.speaker || '', ev.text || '', ev.occurred_at || 0, ev.captured_at || Date.now())
      break
    }

    case 'RELATION_SET': {
      const rel = payload
      db.prepare(`
        INSERT OR REPLACE INTO relations(a_id, b_id, type, created_at)
        VALUES(?, ?, ?, ?)
      `).run(rel.a_id, rel.b_id, rel.type, rel.created_at || Date.now())
      break
    }

    case 'PERSON_SET': {
      const per = payload
      db.prepare(`
        INSERT INTO persons(id, display_name, aliases_json, profile_text, profile_at, created_at, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          display_name = excluded.display_name,
          aliases_json = excluded.aliases_json,
          profile_text = excluded.profile_text,
          profile_at = excluded.profile_at,
          updated_at = excluded.updated_at
      `).run(
        per.id, per.display_name || '', per.aliases_json || '[]',
        per.profile_text || '', per.profile_at || 0,
        per.created_at || Date.now(), per.updated_at || Date.now()
      )
      break
    }

    case 'PACT_UPSERT': {
      const pact = payload
      db.prepare(`
        INSERT INTO pacts(id, title, content, status, parties_json, created_at, updated_at, completed_at, evidence_ref, meta_json)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          content = excluded.content,
          status = excluded.status,
          parties_json = excluded.parties_json,
          updated_at = excluded.updated_at,
          completed_at = excluded.completed_at,
          evidence_ref = excluded.evidence_ref,
          meta_json = excluded.meta_json
      `).run(
        pact.id, pact.title, pact.content, pact.status || 'pending',
        pact.parties_json || '[]', pact.created_at || Date.now(),
        pact.updated_at || Date.now(), pact.completed_at || null,
        pact.evidence_ref || '', pact.meta_json || '{}'
      )
      break
    }

    case 'CORE_BOND_SET': {
      const b = payload
      db.prepare(`
        INSERT INTO core_bond(entity_id, level, stage, summary, history_json, updated_at)
        VALUES(?, ?, ?, ?, ?, ?)
        ON CONFLICT(entity_id) DO UPDATE SET
          level = excluded.level,
          stage = excluded.stage,
          summary = excluded.summary,
          history_json = excluded.history_json,
          updated_at = excluded.updated_at
      `).run(b.entity_id, b.level, b.stage || 'partner', b.summary || '', b.history_json || '[]', b.updated_at || Date.now())
      break
    }

    case 'ENDOCRINE_STATE_SET': {
      const e = payload
      db.prepare(`
        INSERT INTO endocrine_state(id, curiosity, irritation, attachment, resource_stress, last_updated)
        VALUES(?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          curiosity = excluded.curiosity,
          irritation = excluded.irritation,
          attachment = excluded.attachment,
          resource_stress = excluded.resource_stress,
          last_updated = excluded.last_updated
      `).run(
        e.id || 'default', Number(e.curiosity), Number(e.irritation),
        Number(e.attachment), Number(e.resource_stress), Number(e.last_updated || Date.now())
      )
      break
    }

    case 'META_SET': {
      db.prepare(`
        INSERT INTO meta(key, value) VALUES(?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(payload.key, String(payload.value))
      break
    }

    case 'TRAIT_UPSERT': {
      const trait = payload
      db.prepare(`
        INSERT INTO self_traits(
          id, name, description, strength, evidence_count, dimension, about,
          confidence, last_exercised_at, status, history_json, evidence_ids_json,
          created_at, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          description = excluded.description,
          strength = excluded.strength,
          evidence_count = excluded.evidence_count,
          dimension = excluded.dimension,
          about = excluded.about,
          confidence = excluded.confidence,
          last_exercised_at = excluded.last_exercised_at,
          status = excluded.status,
          history_json = excluded.history_json,
          evidence_ids_json = excluded.evidence_ids_json,
          updated_at = excluded.updated_at
      `).run(
        trait.id, trait.name, trait.description || trait.name,
        trait.strength ?? 0.5, trait.evidence_count ?? 1,
        trait.dimension || 'personality', trait.about || '',
        trait.confidence ?? 0.7, trait.last_exercised_at || 0,
        trait.status || 'active',
        trait.history_json || '[]', trait.evidence_ids_json || '[]',
        trait.created_at || Date.now(), trait.updated_at || Date.now()
      )
      break
    }

    default:
      // 未知事件类型，安全忽略或根据需要抛错
      break
  }
}
