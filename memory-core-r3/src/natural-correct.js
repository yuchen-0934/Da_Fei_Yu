// M7 / AUTO-MEM-001 主人自然语言纠偏与墓碑设立机制（Natural Language Correction & Tombstones）
// 规则：
// 1. 识别主人自然语言否定/纠偏意图（如「你记错了」「那是开玩笑的」「不要记这个」「把刚才的忘了」）；
// 2. 结合最近 3 轮召回记忆缓存定位目标记忆；
// 3. P2/P3 允许自然语言撤销，并建立 tombstone 防止死灰复燃；
// 4. P0/P1 受到确定性保护，拒绝隐式自然语言抹除，需显式指引；
// 5. 记录墓碑与撤销审计。
//
// R3-A / B-06 修复要点：
// - 权限唯一权威是 AuthContext.isOwnerPrivate；HTTP 链路严禁信任 body.callerId / chat / requester 标量；
// - 召回窗口键统一为 private:<ownerQQ>（可信 requester）或 group:<groupId> / 历史字符串键，绝不产生 '[object Object]'；
// - DB 兜底查询严格限定本主人在最近 10 分钟内写入的 active PRIVATE_OWNER 记忆，且失败时不得静默降级；
// - 一切失败（无目标 / 已失活 / 受保护 / SQL 异常）都显式返回 ok:false + 语义 action + http 码，绝不伪报成功。

import crypto from 'node:crypto'
import { tx, recordAnomaly } from './db.js'
import { recordSyncEvent } from './sync-ledger.js'
import { getIdentity } from './identity.js'
import { requireIdentityId } from './runtime-config.js'

// 内存中维护最近 3 轮对话召回记忆的滑动窗口：chatId -> [{ id, slot_key, content, normalized_value, retention_class, ts }]
const recallHistory = new Map()

/**
 * 记录某次对话/检索中被召回并提供给上下文的记忆。
 * @param {string|number|object} chatIdOrRequester - 历史调用为字符串 chatId/QQ；R3 链路传入可信 requester 对象
 * @param {Array<object>} memories - 召回结果（搜索命中对象或 memories 行）
 */
export function recordRecalledMemories(chatIdOrRequester, memories = []) {
  if (!chatIdOrRequester || !Array.isArray(memories) || !memories.length) return
  let cid = 'unknown'
  if (typeof chatIdOrRequester === 'string') {
    // 历史兼容：字符串键原样保留（如直接以 OWNER_QQ / chatId 记录的调用方）
    cid = chatIdOrRequester
  } else if (typeof chatIdOrRequester === 'number') {
    cid = String(chatIdOrRequester)
  } else if (typeof chatIdOrRequester === 'object') {
    if (chatIdOrRequester.groupId) {
      cid = `group:${chatIdOrRequester.groupId}`
    } else if (chatIdOrRequester.chatId) {
      cid = String(chatIdOrRequester.chatId)
    } else if (chatIdOrRequester.userId) {
      cid = `private:${chatIdOrRequester.userId}`
    }
  }
  const current = recallHistory.get(cid) || []

  const now = Date.now()
  const newItems = memories.map((m) => ({
    id: m.id,
    slot_key: m.slot_key || null,
    // memories 表没有 content 列，统一回退到 text 字段
    content: m.content || m.text || '',
    normalized_value: m.normalized_value || null,
    retention_class: m.retention_class || 'P2',
    ts: now,
  }))

  // 保留最近 3 轮召回（最多 30 条）
  const merged = [...newItems, ...current].slice(0, 30)
  recallHistory.set(cid, merged)
}

/** 清理过期的召回缓存（超过 2 小时） */
export function pruneRecallHistory() {
  const now = Date.now()
  for (const [cid, list] of recallHistory.entries()) {
    const fresh = list.filter((item) => now - item.ts < 2 * 3600 * 1000)
    if (!fresh.length) {
      recallHistory.delete(cid)
    } else {
      recallHistory.set(cid, fresh)
    }
  }
}

/** 清空召回缓存（测试/诊断用：模拟无任何历史召回窗口的冷启动状态） */
export function clearRecallHistory() {
  recallHistory.clear()
}

/** 自然语言纠偏关键词匹配规则 */
const CORRECTION_PATTERNS = [
  /你记错了/i,
  /那不是我/i,
  /那是开玩笑的/i,
  /不要记这个/i,
  /别记这个/i,
  /把刚才的忘了/i,
  /刚才那个不算/i,
  /刚才说错了/i,
  /我(其实)?不(喜欢|爱)吃.+了?/i,
  /我(其实)?不(喜欢|玩).+了?/i,
  /把.+删了(吧)?/i,
  /记错了/i,
]

/** 检测文本是否包含自然语言纠偏意图 */
export function detectCorrectionIntent(text) {
  if (!text || typeof text !== 'string') return false
  const trimmed = text.trim()
  return CORRECTION_PATTERNS.some((p) => p.test(trimmed))
}

/**
 * 执行自然语言纠偏处理。
 * 返回契约：成功 { ok:true, handled:true, action:'REVOKED_WITH_TOMBSTONE', memoryId, tombstoneId }
 * 失败一律为 { ok:false, handled:<bool>, action, http, ... }，HTTP 层按 http 字段回写状态码。
 * @param {object} params
 * @param {import('node:sqlite').DatabaseSync} params.db
 * @param {string} [params.callerId] - 说话人 QQ（仅历史直接调用兜底，权威来自 authCtx）
 * @param {string} params.ownerId - 主人 QQ
 * @param {string} [params.chatId] - 会话 ID（历史兼容）
 * @param {string} params.text - 主人输入文本
 * @param {boolean} [params.isPrivate=true] - 历史直接调用：是否私聊
 * @param {object} [params.authCtx=null] - 统一身份权威 AuthContext（HTTP 链路唯一可信来源）
 */
export function handleNaturalCorrection({
  db,
  callerId,
  ownerId,
  identityId = '',
  chatId,
  text,
  isPrivate = true,
  authCtx = null,
} = {}) {
  if (!db || !text) {
    return { ok: false, handled: false, action: 'INVALID_INPUT', http: 400, reason: '缺少数据库或纠偏文本' }
  }

  try {
    // ---------- 1. 权限唯一权威：AuthContext.isOwnerPrivate ----------
    let revokedBy = ''
    if (authCtx) {
      if (!authCtx.isOwnerPrivate) {
        return { ok: false, handled: false, action: 'FORBIDDEN', http: 403, reason: '非主人私聊无权进行记忆纠偏' }
      }
      revokedBy = String(authCtx.trustedRequester?.userId || callerId || ownerId || '')
    } else {
      // 历史直接调用兼容路径：必须显式 master 本人 + 私聊；绝不信任任意 callerId 标量蒙混
      if (callerId == null || ownerId == null || String(callerId) !== String(ownerId) || !isPrivate) {
        return { ok: false, handled: false, action: 'FORBIDDEN', http: 403, reason: '非主人无权进行记忆纠偏' }
      }
      revokedBy = String(callerId)
    }
    if (!revokedBy || revokedBy === 'undefined' || revokedBy === 'null') {
      revokedBy = ownerId != null ? String(ownerId) : ''
    }

    if (!detectCorrectionIntent(text)) {
      return { handled: false }
    }

    // ---------- 2. 目标定位：可信会话键 → 历史键 → 受限 DB 兜底 ----------
    const effectiveChatId = authCtx?.trustedRequester?.userId
      ? `private:${authCtx.trustedRequester.userId}`
      : (chatId || (ownerId ? `private:${ownerId}` : null))

    const recallKeys = []
    const pushKey = (k) => {
      if (k == null) return
      const key = String(k)
      if (!recallKeys.includes(key)) recallKeys.push(key)
    }
    pushKey(effectiveChatId)
    pushKey(ownerId) // 历史直接调用：recordRecalledMemories(OWNER_QQ, ...) 使用裸 ownerId 键
    pushKey(chatId) // 历史直接调用：recordRecalledMemories(chatId, ...)
    if (ownerId != null) pushKey(`private:${ownerId}`) // 兼容早期显式 private:<owner> 键

    let recentRecalls = []
    for (const key of recallKeys) {
      const list = recallHistory.get(key)
      if (list && list.length) {
        recentRecalls = list
        break
      }
    }

    let candidate = null
    if (recentRecalls.length > 0) {
      candidate = recentRecalls[0] // 最顶层即最近一条
    } else {
      // 仅在主人自身可见的近期写入范围内兜底，严禁跨可见性/跨用户随便挑一条
      try {
        const tenMinsAgo = Date.now() - 10 * 60 * 1000
        candidate = db.prepare(`
          SELECT id, slot_key, text, normalized_value, retention_class
          FROM memories
          WHERE status = 'active' AND visibility = 'PRIVATE_OWNER' AND created_at >= ?
          ORDER BY created_at DESC
          LIMIT 1
        `).get(tenMinsAgo) || null
      } catch (e) {
        // 严禁静默忽略 SQL 异常：记录异常并显式失败
        console.error('[natural-correct] 召回窗口为空且数据库兜底查询失败，按纠偏失败处理：', e?.message || e)
        recordAnomaly(db, {
          anomaly_type: 'NATURAL_CORRECTION_DB_FALLBACK_ERROR',
          severity: 'ERROR',
          detail_json: { error: String(e?.message || e), text: String(text).slice(0, 120) },
        })
        return { ok: false, handled: false, action: 'CORRECTION_FAILED', http: 500, error: String(e?.message || e) }
      }
    }

    if (!candidate) {
      return {
        ok: false,
        handled: true,
        action: 'NO_TARGET_FOUND',
        http: 404,
        reason: '检测到纠偏意图，但在最近对话窗口内未定位到具体的近期记忆目标',
      }
    }

    const memId = candidate.id
    // 以数据库当前状态为准（窗口缓存可能已过期）
    const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(memId)
    if (!row || row.status !== 'active') {
      return {
        ok: false,
        handled: true,
        action: 'ALREADY_INACTIVE',
        http: 409,
        memoryId: memId,
        reason: '目标记忆不存在或已是非活跃状态',
      }
    }

    // ---------- 3. 确定性保护：仅 P0 核心公理/不可变人格锚点绝对禁止口语纠偏 ----------
    // P0（不可变人格锚点 / 核心公理）：保持严格只读，任何口语纠偏仍返回 409 PROTECTED_BLOCKED。
    // 非 P0（含主人审批入库的 P1 / protection_status='GRANTED' / 普通 PRIVATE_OWNER 记忆）：
    // 当且仅当请求来自已验证的主人私聊（authCtx.isOwnerPrivate === true 或兼容链路经校验的主人私聊）时，
    // 允许走正常自然语言纠偏事务（旧行标记 superseded + tombstone=1 + revoked_by=可信主人QQ，写入 sync_events，推进 memoryRevision）。
    const isP0 = String(row.retention_class || '').toUpperCase() === 'P0'
    if (isP0) {
      return {
        ok: false,
        handled: true,
        action: 'PROTECTED_BLOCKED',
        http: 409,
        memoryId: memId,
        reason: `该记忆属于受保护核心事实 [P0]（${row.text || ''}），禁止通过口语模糊撤销。如需修改请使用明确指令或提供新事实覆盖。`,
      }
    }

    // ---------- 4. 撤销事务：superseded + tombstone + sync_events + audit ----------
    const tombstoneId = `tomb_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`
    const now = Date.now()
    const slotKey = row.slot_key || candidate.slot_key || ''
    const normalizedValue = row.normalized_value || candidate.normalized_value || row.text || ''
    const reason = `主人自然语言纠偏撤销：${text.slice(0, 100)}`

    tx(db, () => {
      // 4.1 将原记忆标记为已废弃并置 tombstone 标志
      db.prepare(`
        UPDATE memories SET
          status = 'superseded',
          tombstone = 1,
          superseded_by = 'natural_correction',
          updated_at = ?
        WHERE id = ?
      `).run(now, memId)

      // 4.2 插入墓碑表（revoked_by 必须是可信主人身份，绝不能是 'undefined'）
      db.prepare(`
        INSERT INTO tombstones (id, target_type, target_id, slot_key, normalized_value, reason, revoked_by, created_at)
        VALUES (?, 'memory', ?, ?, ?, ?, ?, ?)
      `).run(tombstoneId, memId, slotKey, normalizedValue, reason, revokedBy, now)

      // 4.3 记录 sync_events 账本，确保自然语言纠偏后 memoryRevision 正常推进，旧上下文失效
      recordSyncEvent(db, {
        eventType: 'MEMORY_STATUS_UPDATE',
        sourceNode: requireIdentityId(identityId || getIdentity(db)?.identity_id),
        payload: {
          status: 'forgotten',
          tombstoneId,
          tombstone: {
            id: tombstoneId,
            target_type: 'memory',
            target_id: memId,
            slot_key: slotKey,
            normalized_value: normalizedValue,
            reason,
            revoked_by: revokedBy,
            created_at: now,
          },
          memoryId: memId,
          reason: `natural_correction:${text.slice(0, 100)}`,
          revokedBy,
        },
        timestamp: now,
      })

      // 4.4 审计留痕（可追溯谁在何时撤销了哪条记忆）
      db.prepare(`
        INSERT INTO audit_log (at, caller, action, target, decision, source_class, namespace, detail_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(now, revokedBy || '-', 'memory.correct', memId, 'allow', 'owner_dm', '', JSON.stringify({
        tombstoneId,
        memoryId: memId,
        reason,
      }))

      // 4.5 事务内后置校验：状态不对即抛错回滚，拒绝“已提交但没生效”的伪成功
      const post = db.prepare('SELECT status, tombstone FROM memories WHERE id = ?').get(memId)
      if (!post || post.status !== 'superseded' || Number(post.tombstone) !== 1) {
        throw new Error('纠偏事务后置校验失败：目标记忆未被正确置为 superseded / tombstone')
      }
    })

    return {
      ok: true,
      handled: true,
      action: 'REVOKED_WITH_TOMBSTONE',
      memoryId: memId,
      tombstoneId,
      reason: `成功撤销记忆 [${memId}]「${row.text || ''}」并设立墓碑，防止后续死灰复燃`,
    }
  } catch (e) {
    // Fail-closed：任何未预期异常都显式失败，绝不 catch-and-return success
    console.error('[natural-correct] 自然语言纠偏执行失败（fail-closed）：', e?.stack || e)
    recordAnomaly(db, {
      anomaly_type: 'NATURAL_CORRECTION_FAILED',
      severity: 'ERROR',
      detail_json: {
        error: String(e?.message || e),
        text: String(text).slice(0, 120),
        callerId: callerId == null ? null : String(callerId),
      },
    })
    return { ok: false, handled: false, action: 'CORRECTION_FAILED', http: 500, error: String(e?.message || e) }
  }
}
