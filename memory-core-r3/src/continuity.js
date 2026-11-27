// M5-B: 连续性记忆模块（Continuity Memory）
// 核心目标：大肥鱼跨会话启动时，能够低成本恢复必要的近期经历、未竟约定与核心关系状态。
// 包含四要素：
//   1. Continuity Note：~300 Token 的即时唤醒纸条（暂态，不作为 L3 权威真源）；
//   2. Recent Events：近期重要经历与事件，确定性过滤自动化噪音流水；
//   3. Pending Pacts：跨会话的承诺与待办约定（pending / completed / cancelled）；
//   4. Core Bond：主人与大肥鱼的长期核心信赖，严格抵御陌生人、公域与临时情绪篡改。

import { randomUUID } from 'node:crypto'
import { tx, recordAnomaly } from './db.js'
import { recordSyncEvent } from './sync-ledger.js'
import { getIdentity } from './identity.js'
import { computeReadBarrier, filterBlockedRows, isTargetBlocked } from './pending-delete.js'
import { checkPrivacyAccess, isWhitelistedFriend, resolveTrustedRequester } from './policy.js'
import { getToneGuidance } from './endocrine.js'
import { getMaturityPolicy, isMatureTrait } from './identity-assembly.js'
import { isTraitVisible } from './traits.js'
import { getPiggybackInquiryForContinuity, formatInquiryForContinuity } from './inquiry.js'
import { requireIdentityId, requireOwnerQQ } from './runtime-config.js'

// ============================================================================
// 1. 约定与承诺（Pending Pacts）
// ============================================================================

export const PACT_STATUSES = new Set(['pending', 'completed', 'cancelled'])

/**
 * 创建新约定。
 */
export function createPact(db, {
  id = `pact_${randomUUID().slice(0, 8)}`,
  title,
  content,
  parties = [],
  evidenceRef = '',
  meta = {},
  visibility = 'PRIVATE_OWNER',
  allowedEntities = null,
  now = Date.now(),
  sourceNode = '',
}) {
  const t = String(title || '').trim()
  const c = String(content || '').trim()
  if (!t || !c) throw new Error('创建约定失败：title 与 content 不能为空')
  if (!Array.isArray(parties) || parties.length === 0) throw new Error('创建约定失败：必须显式提供 parties')
  const finalSourceNode = requireIdentityId(sourceNode || getIdentity(db)?.identity_id)

  const partiesList = Array.isArray(parties) ? parties.map(String) : [String(parties)]
  const partiesJson = JSON.stringify(partiesList)
  const allowedList = allowedEntities ? (Array.isArray(allowedEntities) ? allowedEntities.map(String) : [String(allowedEntities)]) : partiesList
  const allowedEntitiesJson = JSON.stringify(allowedList)
  const metaJson = JSON.stringify(meta || {})

  let pactRow = null
  tx(db, () => {
    db.prepare(`
      INSERT INTO pacts(id, title, content, status, parties_json, visibility, allowed_entities_json, created_at, updated_at, completed_at, evidence_ref, meta_json)
      VALUES(?, ?, ?, 'pending', ?, ?, ?, ?, ?, NULL, ?, ?)
    `).run(id, t, c, partiesJson, visibility, allowedEntitiesJson, now, now, String(evidenceRef || ''), metaJson)

    pactRow = {
      id,
      title: t,
      content: c,
      status: 'pending',
      parties_json: partiesJson,
      visibility,
      allowed_entities_json: allowedEntitiesJson,
      created_at: now,
      updated_at: now,
      completed_at: null,
      evidence_ref: evidenceRef,
      meta_json: metaJson,
    }

    recordSyncEvent(db, {
      eventType: 'PACT_UPSERT',
      sourceNode: finalSourceNode,
      payload: pactRow,
      timestamp: now,
    })
  })

  return pactRow
}

/**
 * 更新约定状态（pending -> completed / cancelled）。
 */
export function updatePactStatus(db, {
  id,
  status,
  reason = '',
  now = Date.now(),
  sourceNode = '',
}) {
  const finalSourceNode = requireIdentityId(sourceNode || getIdentity(db)?.identity_id)
  if (!PACT_STATUSES.has(status)) {
    throw new Error(`非法约定状态：${status}（仅限 pending|completed|cancelled）`)
  }

  const existing = getPact(db, id)
  if (!existing) throw new Error(`未找到指定约定：${id}`)

  const completedAt = status === 'completed' ? now : (status === 'pending' ? null : existing.completed_at)
  let updatedRow = null

  tx(db, () => {
    db.prepare(`
      UPDATE pacts
      SET status = ?, updated_at = ?, completed_at = ?
      WHERE id = ?
    `).run(status, now, completedAt, id)

    updatedRow = {
      ...existing,
      status,
      updated_at: now,
      completed_at: completedAt,
    }

    recordSyncEvent(db, {
      eventType: 'PACT_UPSERT',
      sourceNode: finalSourceNode,
      payload: updatedRow,
      timestamp: now,
    })
  })

  return updatedRow
}

/**
 * 获取单个约定。
 */
export function getPact(db, id) {
  const row = db.prepare('SELECT * FROM pacts WHERE id = ?').get(id)
  if (!row) return null
  return {
    ...row,
    parties: JSON.parse(row.parties_json || '[]'),
    meta: JSON.parse(row.meta_json || '{}'),
  }
}

/**
 * 列表查询约定。
 */
export function listPacts(db, { status = null, party = null, requester = null, cfg = null, caller = null } = {}) {
  const effReq = resolveTrustedRequester(caller, requester, cfg)
  let sql = 'SELECT * FROM pacts WHERE 1=1'
  const params = []

  if (status) {
    sql += ' AND status = ?'
    params.push(status)
  }

  sql += ' ORDER BY created_at DESC'
  const rows = db.prepare(sql).all(...params)
  const barrier = computeReadBarrier(db)

  return rows
    .map((r) => ({
      ...r,
      parties: JSON.parse(r.parties_json || '[]'),
      allowedEntities: JSON.parse(r.allowed_entities_json || '[]'),
      meta: JSON.parse(r.meta_json || '{}'),
      visibility: r.visibility || 'PRIVATE_OWNER',
    }))
    .filter((p) => {
      if (party && !p.parties.includes(String(party))) return false
      if (isTargetBlocked(barrier, { id: p.evidence_ref })
        || (/^(memory|episode)[/:]/.test(p.evidence_ref) && !barrier.sourceVisible(p.evidence_ref))) return false
      if (!checkPrivacyAccess(p, effReq, cfg, caller)) return false
      return true
    })
}

// ============================================================================
// 2. 核心羁绊（Core Bond）
// ============================================================================

/**
 * 获取核心羁绊状态；若尚未建立则返回默认基线。
 */
export function getCoreBond(db, entityId = '') {
  const id = String(entityId || '').trim()
  if (!id) throw new Error('[CORE_BOND_ENTITY_REQUIRED] 必须显式提供 entityId')
  const row = db.prepare('SELECT * FROM core_bond WHERE entity_id = ?').get(id)
  if (row) {
    return {
      entity_id: row.entity_id,
      level: Number(row.level),
      stage: row.stage,
      summary: row.summary,
      history: JSON.parse(row.history_json || '[]'),
      updated_at: Number(row.updated_at),
    }
  }

  return {
    entity_id: id,
    level: 1.0,
    stage: 'partner',
    summary: '大肥鱼与主人的核心信赖基石',
    history: [],
    updated_at: 0,
  }
}

/**
 * 更新核心羁绊。
 * 护栏：只有白名单主人（10000001）才能拥有并维护 Core Bond；拒绝陌生人或非白名单篡改。
 */
export function updateCoreBond(db, entityId, {
  deltaLevel = 0,
  stage = null,
  summary = null,
  reason = '',
  now = Date.now(),
  sourceNode = '',
  ownerQQ = '',
}) {
  const finalOwnerQQ = requireOwnerQQ({ ownerQQ })
  const finalSourceNode = requireIdentityId(sourceNode || getIdentity(db)?.identity_id)
  const eId = String(entityId)
  if (eId !== finalOwnerQQ) {
    throw new Error(`权限护栏拦截：核心羁绊仅限主人（${finalOwnerQQ}），拒绝为 ${eId} 建立或篡改核心羁绊`)
  }

  const cur = getCoreBond(db, eId)
  const newLevel = Math.max(0.0, Math.min(1.0, Number((cur.level + deltaLevel).toFixed(2))))
  const newStage = stage || cur.stage
  const newSummary = summary !== null ? String(summary) : cur.summary

  const historyEntry = {
    at: now,
    delta: deltaLevel,
    oldLevel: cur.level,
    newLevel,
    stage: newStage,
    reason: String(reason || '常规关系演进'),
  }
  const history = [...cur.history, historyEntry].slice(-20)
  const historyJson = JSON.stringify(history)

  let resultRow = null
  tx(db, () => {
    db.prepare(`
      INSERT INTO core_bond(entity_id, level, stage, summary, history_json, updated_at)
      VALUES(?, ?, ?, ?, ?, ?)
      ON CONFLICT(entity_id) DO UPDATE SET
        level = excluded.level,
        stage = excluded.stage,
        summary = excluded.summary,
        history_json = excluded.history_json,
        updated_at = excluded.updated_at
    `).run(eId, newLevel, newStage, newSummary, historyJson, now)

    resultRow = {
      entity_id: eId,
      level: newLevel,
      stage: newStage,
      summary: newSummary,
      history_json: historyJson,
      updated_at: now,
    }

    recordSyncEvent(db, {
      eventType: 'CORE_BOND_SET',
      sourceNode: finalSourceNode,
      payload: resultRow,
      timestamp: now,
    })
  })

  return {
    ...resultRow,
    history,
  }
}

// ============================================================================
// 3. 近期重要经历（Recent Events）
// ============================================================================

const NOISE_FILTER_REGEX = /(bilibili|douyin|tiktok|heartbeat|feed_ticker|video_stream|刷视频|流水|自动爬取)/i

/**
 * 查询近期重要经历，排除无意义的自动化流水。
 */
export function getRecentEvents(db, { limit = 5, since = 0, excludeAutomated = true, requester = null, cfg = null, caller = null } = {}) {
  const lim = Math.max(1, Math.min(20, Number(limit) || 5))
  // 从 episodes 表（L1 经历）与 evidence 表联合读取
  const rows = db.prepare(`
    SELECT id, text, kind, layer, source, chat_id, occurred_at, created_at, evidence_json, visibility, allowed_entities_json, status, tombstone, slot_key, normalized_value
    FROM episodes
    WHERE status = 'active' AND occurred_at >= ?
    ORDER BY occurred_at DESC, created_at DESC
    LIMIT ?
  `).all(Number(since) || 0, lim * 4)

  const filtered = []
  for (const r of filterBlockedRows(computeReadBarrier(db), rows, { targetType: 'episode' })) {
    if (excludeAutomated) {
      if (NOISE_FILTER_REGEX.test(r.text) || NOISE_FILTER_REGEX.test(r.source)) {
        continue
      }
    }
    const item = {
      id: r.id,
      text: r.text,
      kind: r.kind,
      layer: r.layer,
      source: r.source,
      chat_id: r.chat_id,
      occurred_at: r.occurred_at,
      evidence_json: r.evidence_json,
      visibility: r.visibility || 'PRIVATE_OWNER',
      allowedEntities: JSON.parse(r.allowed_entities_json || '[]'),
    }
    const effReq = resolveTrustedRequester(caller, requester, cfg)
    if (!checkPrivacyAccess(item, effReq, cfg, caller)) {
      continue
    }
    filtered.push(item)
    if (filtered.length >= lim) break
  }

  return filtered
}

// ============================================================================
// 4. 连续性纸条（Continuity Note，~300 Token 唤醒摘要）
// ============================================================================

/**
 * 组装连续性唤醒纸条（跨会话启动注入上下文）。
 * 明确约束：
 *   - 严格控制在 300 Token 以内（约 150-250 汉字）；
 *   - 属于动态派生的唤醒便签，禁止视为权威 L3 记忆真源；
 *   - 包含：数字身份与羁绊状态、当前内分泌情绪、未履行的约定、近期重要经历。
 */
export function generateContinuityNote(db, {
  ownerQQ = '',
  identityId = '',
  endocrine = null,
  requester = null,
  cfg = null,
  caller = null,
  now = Date.now(),
} = {}) {
  const finalOwnerQQ = requireOwnerQQ({ ownerQQ })
  const identity = getIdentity(db)
  if (!identity) throw new Error('[MEMORY_CORE_IDENTITY_REQUIRED] 数据库缺少永久数字身份，拒绝生成身份便签')
  const configuredIdentityId = String(identityId || '').trim()
  if (configuredIdentityId && configuredIdentityId !== identity.identity_id) {
    throw new Error(`[MEMORY_CORE_IDENTITY_MISMATCH] 配置 identityId=${configuredIdentityId}，数据库 identity_id=${identity.identity_id}`)
  }
  const effReq = resolveTrustedRequester(caller, requester, cfg)
  const reqUserId = effReq?.userId ? String(effReq.userId) : ''
  const chatKind = String(effReq?.kind || (effReq?.groupId ? 'group' : 'private')).toLowerCase()
  const isGroup = chatKind === 'group' || Boolean(effReq?.groupId)
  const isPrivate = !isGroup
  const isOwnerPrivate = Boolean(reqUserId && reqUserId === finalOwnerQQ && isPrivate)
  const isFriend = reqUserId && isWhitelistedFriend(cfg, reqUserId)
  const bond = getCoreBond(db, finalOwnerQQ)
  const barrier = computeReadBarrier(db)

  // 1. 身份与信赖行（隐私隔离：仅对主人私聊展示完整伴侣信赖度与演进阶段；群聊公域与熟人/陌生人绝对不泄露主仆信赖与伴侣状态）
  const lines = []
  if (isOwnerPrivate) {
    lines.push(`【大肥鱼状态唤醒便签】身份: ${identity.name} (${identity.identity_id}) | 主人: ${finalOwnerQQ} (信赖: ${(bond.level * 100).toFixed(0)}%, 阶段: ${bond.stage})`)
  } else if (isFriend) {
    // 身份字段一律取自解析后的 effReq，绝不直接回显未经鉴权的 raw requester（B-13）
    lines.push(`【大肥鱼状态唤醒便签】身份: ${identity.name} (${identity.identity_id}) | 熟人通道: ${effReq.userId}`)
  } else {
    lines.push(`【大肥鱼状态唤醒便签】身份: ${identity.name} (${identity.identity_id})`)
  }

  // 2. 内分泌即时情绪
  if (endocrine) {
    const tone = getToneGuidance(endocrine)
    lines.push(`【即时心智】好奇: ${endocrine.curiosity.toFixed(2)} | 亲近: ${endocrine.attachment.toFixed(2)} | 烦躁: ${endocrine.irritation.toFixed(2)} | 资源压力: ${endocrine.resource_stress.toFixed(2)}${tone ? ` ${tone}` : ''}`)
  }

  // 3. 待履行的约定（Pending Pacts）：过滤 requester 权限
  const pendingPacts = listPacts(db, {
    status: 'pending',
    party: isOwnerPrivate ? finalOwnerQQ : (reqUserId || null),
    requester,
    cfg,
    caller,
  }).slice(0, 3)

  if (pendingPacts.length > 0) {
    const pactStrs = pendingPacts.map((p) => `「${p.title}」(${p.content.slice(0, 20)})`).join('；')
    lines.push(`【未兑现约定】${pactStrs}`)
  } else {
    lines.push(`【未兑现约定】当前无挂起约定`)
  }

  // 4. 近期经历（已过滤自动化流水并隔离非主人隐私经历）
  const recentEvents = getRecentEvents(db, { limit: 2, excludeAutomated: true, requester, cfg, caller })
  if (recentEvents.length > 0) {
    const evStrs = recentEvents.map((e) => `• ${e.text.slice(0, 25)}`).join(' ')
    lines.push(`【近期经历】${evStrs}`)
  }

  // 5. 习得性格与行为习惯特征（Self_Traits）：只注入已成熟特质（M6-B + Identity Assembly）
  //    未成熟特质不得通过连续性便签绕开 L3 默认表现；P0/L1 由 identityBlock 单独负责。
  try {
    const aboutFilter = isOwnerPrivate ? finalOwnerQQ : ''
    const policy = getMaturityPolicy(cfg)
    const candidates = db.prepare(
      "SELECT * FROM self_traits WHERE status = 'active' AND (about = ? OR about = '') AND strength >= ? AND evidence_count >= ? AND COALESCE(confidence, 1) >= ? ORDER BY strength DESC, evidence_count DESC LIMIT 8"
    ).all(aboutFilter, policy.minStrength, policy.minEvidence, policy.minConfidence)
    const traits = candidates.filter((trait) => isMatureTrait(trait, cfg) && isTraitVisible(trait, barrier)).slice(0, 3)
    if (traits.length > 0) {
      const traitStrs = traits.map(t => t.description || t.name).join('；')
      lines.push(`【习得特质】${traitStrs}`)
    }
  } catch {}

  // 6. 待审批认知提案与草稿（R7: 严格限定在主人私聊上下文，绝不向公域或非主人泄露）
  if (isOwnerPrivate) {
    try {
      const pCount = db.prepare("SELECT COUNT(*) as c FROM proposals WHERE status = 'pending'").get().c
      const expiringSoon = db.prepare("SELECT COUNT(*) as c FROM proposals WHERE status = 'pending' AND created_at < ?").get(now - 12 * 86400000).c
      const expiredCount = db.prepare("SELECT COUNT(*) as c FROM proposals WHERE status = 'expired'").get().c
      if (pCount > 0) {
        let pLine = `【认知提案】待审批提案: ${pCount} 条`
        if (expiringSoon > 0) {
          pLine += `（⚠️其中 ${expiringSoon} 条即将在 48 小时内过期！）`
        }
        pLine += '（输入 /proposals 查看）'
        lines.push(pLine)
      } else if (expiredCount > 0) {
        lines.push(`【认知提案】当前有 ${expiredCount} 条提案已超出14天过期（输入 /proposals expired 仍可补裁）`)
      }

      // M7 生活轨草稿箱待审提醒（仅限主人私聊）
      try {
        const draftCount = db.prepare("SELECT COUNT(*) as c FROM track_drafts WHERE status = 'pending_owner_approval'").get().c
        if (draftCount > 0) {
          lines.push(`【生活轨草稿】待审草稿: ${draftCount} 篇（输入 /drafts 查看）`)
        }
      } catch {}
    } catch {}
  }

  // 7. 自主认知摘要 (R6: 严格遵循权限隔离，支持 namespace、about 和 requester 过滤，墓碑防复活)
  // 修复 B-13:
  //   a) 统一使用真实 text 列（移除 content 死列）；
  //   b) 身份/群聊判定只采信 resolveTrustedRequester 解析后的 effReq，绝不使用 raw requester；
  //   c) SHARED 授权校验改为 JSON 实体的精确匹配（quote/jtoken 边界，禁止 LIKE '%%' 通配泄露）；
  //   d) 读取失败不再静默吞掉：写 anomaly_log + 返回显式 degraded 状态，且绝不输出伪造的【自主认知】行。
  let degraded = false
  const degradedSections = []
  const errors = []
  try {
    const autoReasons = "AND (protection_source = 'AI_AUTONOMOUS' OR retention_class IN ('P2', 'P3'))"
    // SHARED 记录的显式实体匹配：allowed_entities_json 数组中必须精确包含该实体标识，
    // 使用 SQLite JSON1 的 json_each 做等值比较（json_valid 兜底历史脏数据），
    // 严禁拼接 LIKE '%%' 之类的通配符（空 groupId/userId 会退化为全表泄露）。
    const sharedEntityMatch = (entityId, extraAlias = null) => {
      const values = extraAlias ? [entityId, extraAlias] : [entityId]
      return `(visibility = 'SHARED' AND json_valid(allowed_entities_json) AND EXISTS (` +
        `SELECT 1 FROM json_each(memories.allowed_entities_json) je WHERE je.value IN (${values.map(() => '?').join(', ')})))`
    }

    let autoMemSql = `
      SELECT id, text, slot_key, normalized_value, evidence_json, retention_class, visibility, allowed_entities_json, namespace, about
      FROM memories
      WHERE status = 'active'
        AND (tombstone IS NULL OR tombstone = 0)
        ${autoReasons}
    `
    const params = []
    if (isGroup) {
      // 群聊公域：严禁注入 PRIVATE_OWNER 记忆，只能注入 PUBLIC、PUBLIC_PERSONA
      // 或 allowed_entities_json 明确包含该（已鉴权）groupId 的 SHARED。
      const groupId = effReq?.groupId ? String(effReq.groupId).trim() : ''
      autoMemSql += ` AND (visibility = 'PUBLIC' OR visibility = 'PUBLIC_PERSONA'`
      if (groupId) {
        autoMemSql += ` OR ${sharedEntityMatch(groupId, `group:${groupId}`)}`
        params.push(groupId, `group:${groupId}`)
      }
      autoMemSql += `)`
    } else if (!isOwnerPrivate) {
      // 非主人私聊：绝不获取主人专属认知 (about = 'owner' / about = ownerQQ 均被排除)
      autoMemSql += ` AND COALESCE(about, '') != ? AND COALESCE(about, '') != 'owner'`
      params.push(String(finalOwnerQQ))
      autoMemSql += ` AND (visibility = 'PUBLIC' OR visibility = 'PUBLIC_PERSONA'`
      if (reqUserId) {
        autoMemSql += ` OR ${sharedEntityMatch(reqUserId, `person:${reqUserId}`)}`
        params.push(reqUserId, `person:${reqUserId}`)
      }
      autoMemSql += `)`
    }
    autoMemSql += ` ORDER BY (CASE WHEN protection_source = 'AI_AUTONOMOUS' THEN 0 ELSE 1 END), created_at DESC, id DESC`
    const autoMemories = []
    for (const memory of db.prepare(autoMemSql).iterate(...params)) {
      if (!barrier.rowVisible(memory)) continue
      autoMemories.push(memory)
      if (autoMemories.length === 2) break
    }
    if (autoMemories.length > 0) {
      const autoStrs = autoMemories.map((m) => `「${(m.text || '').slice(0, 25)}」`).join('；')
      lines.push(`【自主认知】近期感悟: ${autoStrs}`)
    }
  } catch (err) {
    const message = String(err?.message || err)
    degraded = true
    degradedSections.push('auto_cognition')
    errors.push({
      section: 'auto_cognition',
      code: 'AUTO_COGNITION_READ_FAILED',
      message,
    })
    console.error('[continuity] auto-cognition read failed:', err)
    // 自保护：异常日志自身写失败也不得再次破坏连续性便签主干
    try {
      recordAnomaly(db, {
        anomaly_type: 'CONTINUITY_AUTO_COGNITION_READ_FAILED',
        severity: 'WARN',
        detail_json: {
          message,
          scope: isGroup ? 'group' : (isOwnerPrivate ? 'owner_private' : 'private'),
          groupId: isGroup && effReq?.groupId ? String(effReq.groupId) : null,
          userId: isGroup ? null : (reqUserId || null),
        },
        created_at: now,
      })
    } catch (anomalyErr) {
      console.error('[continuity] record auto-cognition anomaly failed:', anomalyErr?.message || anomalyErr)
    }
  }

  // 8. AUTO-MEM-001 / R7: 主人搭便车问询项（严格最多 1 条，仅限主人私聊随口带出，绝不向群聊或非主人带出）
  if (isOwnerPrivate) {
    try {
      const alertRaw = getMeta(db, 'value_guard_alert')
      if (alertRaw) {
        const alert = JSON.parse(alertRaw)
        if (alert && alert.summary) {
          lines.push(`【三观防护提醒】${alert.summary}`)
        }
      }
    } catch {}

    try {
      const inquiry = getPiggybackInquiryForContinuity({
        db,
        callerId: reqUserId || finalOwnerQQ,
        ownerId: finalOwnerQQ,
        isPrivate: true,
      })
      if (inquiry && (!inquiry.target_memory_id || barrier.sourceVisible(inquiry.target_memory_id))
        && !isTargetBlocked(barrier, { slotKey: inquiry.slot_key })
        && !isTargetBlocked(barrier, { id: inquiry.target_id, targetType: 'person' })) {
        lines.push(formatInquiryForContinuity(inquiry))
      }
    } catch {}
  }

  const noteText = lines.join('\n')

  return {
    ok: true,
    isTransient: true,
    identity_id: identity.identity_id,
    ownerQQ: finalOwnerQQ,
    noteText,
    charCount: noteText.length,
    pactsCount: pendingPacts.length,
    eventsCount: recentEvents.length,
    generatedAt: now,
    // B-13: 显式降级状态（API 契约新增字段，ok 仍为 true——便签主干可用，缺失区块不得伪装完整）
    degraded,
    degradedSections,
    errors,
  }
}
