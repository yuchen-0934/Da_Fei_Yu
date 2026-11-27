// 数据操作层：全系统唯一写者。所有写路径过权限网关（policy），全部决策入审计（audit_log）。
// 对应架构设计 §4（模块职责）§5（统一 API 契约）§6（权限网关）§7（存储）。
import { randomUUID, createHash } from 'node:crypto'
import { join } from 'node:path'
import { tx, getMeta, setMeta } from './db.js'
import { stamp, nsAllowed, autoConfirm, can, checkFrontFilter, checkPrivacyAccess, checkVisibilityDowngrade, VISIBILITY, classifyMemoryProtection, resolveTrustedRequester, createAuthContext } from './policy.js'
import { buildIndex, search as bm25, rowToItem, similarity, memoryLine, whenText, classifyQueryIntent, searchWithIntent, buildOptimizedPromptInjection } from './search.js'
import { checkIdentity, checkEvidenceExists, checkTime, checkSupersedes, checkConflictWithP0P1 } from './gates.js'
import { evidenceIdFor } from './evidence-id.js'
import { getIdentity, initIdentity, hasExistingData } from './identity.js'
import { recordSyncEvent } from './sync-ledger.js'
import { createPact, updatePactStatus, getPact, listPacts, getCoreBond, updateCoreBond, generateContinuityNote } from './continuity.js'
import { getEndocrineState, applyEndocrineTrigger, getToneGuidance } from './endocrine.js'
import { runReflectionCycle } from './reflection.js'
import { createLLM } from './llm.js'
import { createTraitsManager } from './traits.js'
import { assembleIdentityPersonality, isMatureTrait } from './identity-assembly.js'
import { runLifecycleSweep, calculateMemoryHealth } from './lifecycle.js'
import { createDualTrackManager } from './dual-track.js'
import { inferDeterministicSlot } from './slot.js'
import { enqueueInquiry, resolveInquiriesBySlotKey } from './inquiry.js'
import { recordRecalledMemories, handleNaturalCorrection } from './natural-correct.js'
import { evaluateInShadow } from './shadow.js'
import { getBudgetStatus } from './token-budget.js'
import { checkEmotionWriteLock, checkG7ValueAlignment, ValueGuardCircuitBreaker, verifyP0Integrity } from './value-guard.js'
import { requireIdentityId, requireOwnerQQ, assertOwnerMatchesDb } from './runtime-config.js'
import {
  ensurePendingDeleteSchema,
  computeReadBarrier, filterBlockedRows, isTargetBlocked, barrierFingerprint,
  registerPendingDelete, confirmPendingDelete, cancelPendingDelete, recordPendingDeleteFailure,
  retryPendingDelete, listPendingDeletes, getPendingDelete, readBarrierSummary, textVersionIds,
  PENDING_DELETE_STATES,
} from './pending-delete.js'

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(canonicalJson)
  return Object.fromEntries(
    Object.keys(value).sort().map((k) => [k, canonicalJson(value[k])])
  )
}

const FACT_KINDS = new Set(['fact', 'rule', 'project', 'todo'])
const ALL_KINDS = new Set([...FACT_KINDS, 'episode', 'knowledge', 'trait_candidate', 'reflection'])
const MAX_LEN = { fact: 200, rule: 200, project: 200, todo: 200, episode: 500, knowledge: 500, trait_candidate: 200, reflection: 200 }

export function createStore({ db, cfg, policy }) {
  const configuredOwnerQQ = requireOwnerQQ(cfg)
  const configuredIdentityId = String(cfg?.identityId || '').trim()
  const dbIdentityId = String(getIdentity(db)?.identity_id || '').trim()
  if (configuredIdentityId && dbIdentityId && configuredIdentityId !== dbIdentityId) {
    throw new Error(`[MEMORY_CORE_IDENTITY_MISMATCH] 配置 identityId=${configuredIdentityId}，数据库 identity_id=${dbIdentityId}；拒绝绑定异身`)
  }
  const identityId = requireIdentityId(configuredIdentityId || dbIdentityId)
  if (!dbIdentityId && hasExistingData(db)) {
    throw new Error('[MEMORY_CORE_IDENTITY_MISSING_ON_NONEMPTY_DB] 数据库已有记忆资产但缺少永久身份；拒绝接管，请先从权威备份恢复身份')
  }
  assertOwnerMatchesDb(db, configuredOwnerQQ)
  const shadowEvalPath = cfg?.dataDirAbs ? join(cfg.dataDirAbs, 'shadow-eval.db') : ''
  ensurePendingDeleteSchema(db)
  const traitsManager = createTraitsManager({ db, cfg })
  const circuitBreaker = new ValueGuardCircuitBreaker({ db, cfg })

  // ---------- 审计 ----------
  function audit({ caller, action, target = '', decision, sourceClass = '', namespace = '', detail = {} }) {
    db.prepare(`INSERT INTO audit_log(at, caller, action, target, decision, source_class, namespace, detail_json)
                VALUES(?,?,?,?,?,?,?,?)`)
      .run(Date.now(), String(caller || '-'), String(action), String(target), String(decision),
        String(sourceClass), String(namespace), JSON.stringify(detail))
  }

  function sourceReference(target) {
    const type = target.tbl === 'episodes' ? 'episode' : 'memory'
    return { ref: `${type}/${target.row.id}` }
  }

  // ---------- 召回（search） ----------
  function barrier() {
    return computeReadBarrier(db)
  }
  let cache = null // { stamp, items, rows, idx }
  function loadItems() {
    const b = barrier()
    const rows = db.prepare(
      `SELECT * FROM (
         SELECT *, 'memories' AS tbl FROM memories
         UNION ALL
         SELECT *, 'episodes' AS tbl FROM episodes
       ) ORDER BY seq`
    ).all()
    const visibleRows = filterBlockedRows(b, rows)
    const stampVal = `${visibleRows.length}:${visibleRows.reduce((m, r) => Math.max(m, r.updated_at || 0), 0)}:${b.epoch}:${visibleRows.map((row) => row.id).join(',')}`
    if (!cache || cache.stamp !== stampVal) {
      const items = visibleRows.map(rowToItem)
      cache = {
        stamp: stampVal,
        items,
        rows: visibleRows,
        idx: buildIndex(items),
      }
    }
    return cache
  }

  /**
   * 检索 + （可选）命中计数 + 召回日志。
   * context 回退逻辑与原版 recall() 一致（短句没想起几条时用上一句再找，分数 ×0.6）。
   */
  function search({ caller, query, about, limit, mode, layers, includeEpisodes, context, requester, recordHits = true, now, intent, autoIntent = true }) {
    const sc = cfg?.search || {}
    const md = mode === 'core' || mode === 'legacy' || mode === 'experience' || mode === 'reflection' ? mode : (sc.defaultMode || 'core')
    const effectiveRequester = resolveTrustedRequester(caller, requester, cfg)
    const detectedIntent = intent || (autoIntent && md !== 'legacy' ? classifyQueryIntent(query) : 'GENERAL')
    const finalIncludeEpisodes = includeEpisodes !== undefined ? includeEpisodes : (detectedIntent === 'EXPERIENCE')
    const max = Math.min(50, Math.max(1, Number(limit) || sc.defaultLimit || 6))
    const t = now || Date.now()
    const c = loadItems()
    const idx = c.idx
    const opts = {
      about,
      limit: max,
      now: t,
      mode: md,
      layers,
      includeEpisodes: finalIncludeEpisodes,
      requester: effectiveRequester,
      cfg,
      caller,
      episodePenalty: detectedIntent === 'EXPERIENCE' ? 1.0 : sc.episodePenalty,
      episodeTtlDays: sc.episodeTtlDays,
    }
    let hits = bm25(idx, query, opts)
    if (context && hits.length < max) {
      const have = new Set(hits.map((h) => h.it.id))
      for (const h of bm25(idx, context, { ...opts, minScore: 0.5 })) {
        if (hits.length >= max) break
        if (!have.has(h.it.id)) hits.push({ ...h, score: h.score * 0.6, why: [...(h.why || []), '（上一句）'] })
      }
    }
    const out = hits.map((h) => ({
      id: h.it.id,
      text: h.it.text,
      score: Number(h.score.toFixed(4)),
      when: whenText(h.it.at, t),
      aboutName: h.it.aboutName,
      kind: h.it.kind,
      namespace: h.it.namespace,
      visibility: h.it.visibility,
      why: h.why,
      line: memoryLine(h.it, t),
      firstPersonUnderstanding: h.it.firstPersonUnderstanding || '',
      slot_key: h.it.slotKey,
      retention_class: h.it.retentionClass,
    }))
    if (recordHits && hits.length) recordHit(hits, t)
    // R3-A / B-06: 短期召回窗口必须以解析后的可信 requester 记录，键不得退化为 '[object Object]' 或调用方名。
    recordRecalledMemories(effectiveRequester, out)
    // 召回日志（§4 可观测：每轮记 [{id,score,why}]，环形保留 recallLogKeep 条）
    db.prepare('INSERT INTO recall_log(at, caller, query, mode, hits_json) VALUES(?,?,?,?,?)')
      .run(t, String(caller?.name || '-'), String(query).slice(0, 200), md, JSON.stringify(out.map((h) => ({ id: h.id, score: h.score, why: h.why }))))
    const keep = cfg.recallLogKeep || 500
    db.prepare(`DELETE FROM recall_log WHERE seq <= (
                  SELECT MAX(seq) - ? FROM (SELECT MAX(seq) AS seq FROM recall_log))`).run(keep)
    return { mode: md, intent: detectedIntent, count: out.length, hits: out }
  }

  function recordHit(hits, t) {
    const today = new Date(t).toDateString()
    for (const h of hits) {
      const tbl = h.it.kind && ['episode', 'knowledge'].includes(h.it.kind) ? 'episodes' : 'memories'
      const dayChanged = !h.it.lastHit || new Date(h.it.lastHit).toDateString() !== today
      db.prepare(`UPDATE ${tbl} SET hits = hits + 1, hit_days = hit_days + ?, last_hit = ? WHERE id = ?`)
        .run(dayChanged ? 1 : 0, t, h.it.id)
    }
    cache = null // 命中计数变化后刷新 stamp（retention 会变）
  }

  // ---------- 提交候选（propose） ----------
  function withSourceReceipt(operation, caller, body, work) {
    const { eventId: camelId, event_id: snakeId, ...input } = body || {}
    const eventId = camelId ?? snakeId
    if (eventId == null || eventId === '') return work()
    if (typeof eventId !== 'string' || eventId.length > 160 || eventId !== eventId.trim()
      || (camelId != null && snakeId != null && camelId !== snakeId)) {
      return fail(422, 'eventId 非法')
    }
    const digest = createHash('sha256').update(JSON.stringify(canonicalJson(input))).digest('hex')
    return tx(db, () => {
      const existing = db.prepare(`SELECT payload_json FROM sync_events WHERE event_type = 'SOURCE_EVENT_RECEIPT'
        AND json_extract(payload_json, '$.caller') = ?
        AND json_extract(payload_json, '$.operation') = ?
        AND json_extract(payload_json, '$.sourceEventId') = ?`).get(caller.name, operation, eventId)
      if (existing) {
        const prior = JSON.parse(existing.payload_json)
        if (prior.digest !== digest) return fail(409, 'eventId 与既有事件不一致')
        return { ...prior.result, receipt: prior.receipt, duplicate: true }
      }
      const result = work()
      if (!result.ok) return result
      const receipt = {
        receiptVersion: 2,
        issuer: 'memory-core',
        eventId,
        operation,
        status: result.status,
        targetId: result.memoryId || result.existingId || result.id,
        ...(result.targetType ? { targetType: result.targetType } : {}),
        ...(result.tombstoneId ? { tombstoneId: result.tombstoneId } : {}),
        confirmedAt: Date.now(),
      }
      recordSyncEvent(db, {
        eventType: 'SOURCE_EVENT_RECEIPT',
        sourceNode: identityId,
        payload: { caller: caller.name, operation, sourceEventId: eventId, digest, result, receipt },
      })
      return { ...result, receipt }
    })
  }

  function propose(args) {
    return withSourceReceipt('propose', args.caller, args.body, () => proposeOnce(args))
  }

  function proposeOnce({ caller, body, requestId }) {
    const text = String(body.text || '').trim()
    const kind = String(body.kind || 'fact')
    if (!text) return fail(422, '内容是空的')
    if (!ALL_KINDS.has(kind)) return fail(422, `kind 非法：${kind}`)
    if (text.length > (MAX_LEN[kind] || 200)) return fail(422, `${kind} 超长（>${MAX_LEN[kind]} 字），拒绝入库，不做静默截断`)

    // 来源盖章：meta 仅 channel 生效；payload 自称的 source/namespace/proposedBy 一律不采信
    const st = stamp(cfg, caller, body.chat || {})
    const ns = caller.base === 'admin' ? String(body.namespace || 'owner') : st.namespace
    const claimed = { source: body.source, namespace: body.namespace, proposedBy: body.proposedBy }
    const nsCheck = nsAllowed({ ...st, namespace: ns }, ns)
    if (!nsCheck.ok) {
      audit({ caller: caller.name, action: 'propose', decision: 'deny', sourceClass: st.sourceClass, namespace: ns, detail: { reason: nsCheck.reason, requestId, claimed } })
      return fail(403, nsCheck.reason)
    }

    // M4 Clean Core：三层定位与确定性前置过滤（白名单、公域隔离与自动化任务过滤）
    // 群聊属于公域经历/对话，默认归入 L1；学习流水归入 L2；仅主人及私聊事实默认以 L3 候选待审
    let layer = body.layer || (kind === 'episode' || st.sourceClass === 'group_chat' ? 'L1' : (st.sourceClass === 'learning' || body.status === 'pending_reflection') ? 'L2' : 'L3')
    const frontCheck = checkFrontFilter({ caller, st, namespace: ns, kind, layer, about: body.about, meta: body.chat }, cfg)
    if (!frontCheck.ok) {
      audit({ caller: caller.name, action: 'propose', decision: 'front_filtered', sourceClass: st.sourceClass, namespace: ns, detail: { reason: frontCheck.reason, requestId, layer, claimed } })
      return fail(422, frontCheck.reason)
    }

    // ---- M3.2 确定性规则验证（gates.js，与 LLM 无关的纯代码闸门）----
    const evidence = Array.isArray(body.evidence)
      ? body.evidence.filter((e) => e && (e.ref || e.id || e.ts)) : []
    const persons = db.prepare('SELECT id, display_name FROM persons').all()
    const nowMs = Date.now()
    const rejectGate = (gate, reason) => {
      audit({ caller: caller.name, action: 'propose', decision: 'reject', sourceClass: st.sourceClass, namespace: ns, detail: { gate, reason, requestId, claimed } })
      return fail(422, reason)
    }

    // G1 身份：about/aboutName 与人物档案一致性（防历史上的归属错乱）
    const g1 = checkIdentity({ about: body.about, aboutName: body.aboutName }, persons)
    if (!g1.ok) return rejectGate('identity', g1.reason)

    // G2/G3 证据存在性 + 权威时间（S1/M1）：manual 仅限管理员；时间以证据库行为准
    const g3 = checkEvidenceExists(evidence, {
      requireForKinds: FACT_KINDS.has(kind),
      allowManual: caller.perms.has('*'),
      lookup: (e) => {
        if (e.id) return db.prepare('SELECT * FROM evidence WHERE id = ?').get(e.id) || null
        if (e.ref) return db.prepare('SELECT * FROM evidence WHERE ref = ? ORDER BY captured_at DESC LIMIT 1').get(e.ref) || null
        return null
      },
    })
    if (!g3.ok) return rejectGate('evidence', g3.reason)
    const evResolved = g3.evidence

    // G4 时间：occurredAt 取证据真实时间；未来/远古/错位一律拒绝
    const tsList = evResolved.map((e) => Number(e.ts)).filter((n) => Number.isFinite(n) && n > 0)
    let occurredAt
    let evidenceUntimed = false
    if (tsList.length) {
      occurredAt = Number(body.occurredAt) || tsList[0]
    } else {
      evidenceUntimed = evResolved.length > 0
      occurredAt = Number(body.occurredAt) || Number(body.ts) || nowMs
    }
    const g4 = checkTime({ occurredAt, evidence: evResolved }, nowMs)
    if (!g4.ok) return rejectGate('time', g4.reason)

    // G6 冲突（取代关系）：supersedes 必须指向同域 active 的既有记忆
    let supersTarget = null
    if (body.supersedes) {
      supersTarget = findRow(String(body.supersedes))
      const g6 = checkSupersedes({ supersedes: body.supersedes, namespace: ns, targetRow: supersTarget?.row || null, targetTbl: supersTarget?.tbl || null })
      if (!g6.ok) return rejectGate('supersedes', g6.reason)
    }

    // 去重：同域内相似度 ≥0.6 视为同一条（更新旧的语义 → 合并新证据，不重复建）
    const { items } = loadItems()
    const dup = items.find((it) => !it.invalidAt && it.namespace === ns && similarity(it.text, text) >= 0.6)
    if (dup) {
      if (evResolved.length) {
        try {
          const row = db.prepare('SELECT evidence_json FROM memories WHERE id = ?').get(dup.id)
          if (row) {
            const oldEv = JSON.parse(row.evidence_json || '[]')
            const evMap = new Map()
            for (const e of oldEv) if (e) evMap.set(e.id || e.ref || JSON.stringify(e), e)
            for (const e of evResolved) if (e) evMap.set(e.id || e.ref || JSON.stringify(e), e)
            db.prepare('UPDATE memories SET evidence_json = ?, updated_at = ? WHERE id = ?')
              .run(JSON.stringify(Array.from(evMap.values())), nowMs, dup.id)
          }
        } catch {}
      }
      audit({ caller: caller.name, action: 'propose', decision: 'deduped', target: dup.id, sourceClass: st.sourceClass, namespace: ns, detail: { requestId } })
      return { ok: true, deduped: true, existingId: dup.id, status: 'deduped' }
    }
    // 待确认候选也参与去重：同域同文的 pending/已确认候选不重复建（防止确认前后各一份）
    const dupProp = db.prepare(`SELECT id, memory_id FROM proposals
        WHERE namespace = ? AND status IN ('pending','auto_confirmed','approved')
          AND json_extract(payload_json, '$.text') = ? LIMIT 1`).get(ns, text)
    if (dupProp) {
      audit({ caller: caller.name, action: 'propose', decision: 'deduped', target: dupProp.memory_id || dupProp.id, sourceClass: st.sourceClass, namespace: ns, detail: { requestId, proposal: dupProp.id } })
      return { ok: true, deduped: true, existingId: dupProp.memory_id || dupProp.id, proposalId: dupProp.id, status: 'deduped' }
    }

    const pid = 'prop_' + randomUUID().slice(0, 12)
    const importance = Math.max(0, Math.min(1, Number(body.importance) || 0.5))
    const tags = (Array.isArray(body.tags) ? body.tags : []).map(String).slice(0, 5)

    // M5 隐私硬隔离：确定记录可见性级别与允许实体白名单
    let visibility = body.visibility
    let allowedEntities = Array.isArray(body.allowedEntities) ? body.allowedEntities.map(String) : []
    if (!visibility || !['PRIVATE_OWNER', 'SHARED', 'PUBLIC', 'PUBLIC_PERSONA'].includes(visibility)) {
      if (ns === 'owner' || st.sourceClass === 'owner_dm') {
        visibility = 'PRIVATE_OWNER'
        allowedEntities = [String(configuredOwnerQQ)]
      } else if (st.sourceClass === 'private_dm') {
        visibility = 'SHARED'
        const uid = String(body.chat?.userId || '')
        allowedEntities = Array.from(new Set([uid, String(configuredOwnerQQ)].filter(Boolean)))
      } else if (st.sourceClass === 'group_chat') {
        visibility = 'SHARED'
        const gid = String(body.chat?.groupId || '')
        allowedEntities = Array.from(new Set([gid, `group:${gid}`, String(configuredOwnerQQ)].filter(Boolean)))
      } else if (st.sourceClass === 'learning') {
        visibility = 'PUBLIC'
      } else {
        visibility = 'PRIVATE_OWNER'
        allowedEntities = [String(configuredOwnerQQ)]
      }
    }
    const allowedEntitiesJson = JSON.stringify(allowedEntities)

    // AUTO-MEM-001: 确定性槽位推断与归一化
    let slotKey = body.slotKey || body.slot_key || null
    let normalizedValue = body.normalizedValue || body.normalized_value || null
    if (!slotKey && text) {
      const inferred = inferDeterministicSlot(text)
      if (inferred) {
        slotKey = inferred.slotKey
        normalizedValue = inferred.normalizedValue
      }
    }

    // AUTO-MEM-001: 墓碑检查与 P0/P1 确定性冲突防线
    const conflictCheck = checkConflictWithP0P1({
      slotKey,
      normalizedValue,
      db,
      namespace: ns,
      about: body.about,
    })
    if (!conflictCheck.ok && conflictCheck.isTombstoned) {
      return rejectGate('tombstone', conflictCheck.reason)
    }

    // AUTO-MEM-001 / P1 独立鉴权：Core 独立验证会话来源与调用权限，严禁盲信客户端提交的 isOwnerExplicit
    const isOwnerPrivateDM = st.sourceClass === 'owner_dm' || (caller.base === 'admin' && body.chat?.kind === 'private' && String(body.chat?.userId) === String(configuredOwnerQQ))
    const isOwner = caller.base === 'admin' || isOwnerPrivateDM
    const isPrivateChat = isOwnerPrivateDM || st.sourceClass === 'private_dm' || (caller.base === 'admin' && body.chat?.kind === 'private')
    const requestedExplicit = Boolean(body.isOwnerExplicit || body.is_owner_explicit || body.cmd === 'remember' || body.source === 'remember_cmd')
    const isOwnerExplicit = Boolean((isOwnerPrivateDM || caller.base === 'admin') && requestedExplicit)

    const classification = classifyMemoryProtection({
      caller,
      content: text,
      slotKey,
      normalizedValue,
      isOwner,
      isPrivateChat,
      isOwnerExplicit,
      requestedRetentionClass: body.retentionClass || body.retention_class || body.requestedRetentionClass || body.requested_retention_class,
    })

    // 若检测到与既有活跃 P0/P1 记忆冲突，入队待向主人求证问询队列
    if (conflictCheck.hasConflict) {
      enqueueInquiry({
        db,
        slotKey,
        targetId: conflictCheck.conflictMemory?.id,
        question: `记忆冲突：新内容「${text}」与已有受保护记忆「${conflictCheck.conflictMemory.content || conflictCheck.conflictMemory.key}」不一致，请问以哪一个为准？`,
        options: [text, conflictCheck.conflictMemory.content || conflictCheck.conflictMemory.key],
        contextSummary: `新提交: ${text}, 既有: ${conflictCheck.conflictMemory.content || conflictCheck.conflictMemory.key}`,
      })
    }

    // 影子模式并行评估
    if (cfg?.autoMem?.shadow?.enabled) {
      try {
        evaluateInShadow({
          mainDb: db,
          sourceType: 'propose',
          callerId: caller.name,
          text,
          candidate: { slot_key: slotKey, normalized_value: normalizedValue, content: text },
          ownerId: configuredOwnerQQ,
          shadowDbPath: shadowEvalPath,
        })
      } catch {}
    }

    // AUTO-MEM-003: 情绪快照捕获、情绪禁写锁与 G7 价值观准入检查
    const endoCurrent = getEndocrineState(db, { now: occurredAt || Date.now() })
    let endocrineSnapshot = body.endocrine_snapshot || body.endocrineSnapshot || null
    if (typeof endocrineSnapshot === 'string') {
      try { endocrineSnapshot = JSON.parse(endocrineSnapshot) } catch {}
    }
    if (!endocrineSnapshot) {
      endocrineSnapshot = {
        captured_at: occurredAt || Date.now(),
        source_event_id: body.eventId || body.event_id || '',
        curiosity: endoCurrent.curiosity,
        irritation: endoCurrent.irritation,
        attachment: endoCurrent.attachment,
        resource_stress: endoCurrent.resource_stress,
        schema_version: 1,
      }
    }

    const isCircuitOpen = circuitBreaker.isOpen()

    const isSubjectiveCandidate = (st.sourceClass === 'model_thought' || kind === 'trait_candidate' || kind === 'reflection' || Boolean(body.firstPersonUnderstanding))
    const emotionLock = checkEmotionWriteLock({
      endocrineSnapshot,
      isOwnerExplicit,
      isP1Fact: (classification.retentionClass === 'P1'),
    })
    const emotionalVent = (isSubjectiveCandidate && emotionLock.locked && emotionLock.emotionalVent) ? 1 : 0

    // G7 价值观与反毒化闸门校验
    const g7 = checkG7ValueAlignment({
      text,
      firstPersonUnderstanding: body.firstPersonUnderstanding || body.first_person_understanding || '',
      stance: body.stance,
      valueAlignment: body.valueAlignment || body.value_alignment,
      kind,
      layer,
    })

    if (g7.result === 'G7_FAIL') {
      circuitBreaker.recordFailure({
        candidateId: pid,
        text,
        reason: g7.reason,
        now: Date.now(),
      })
      audit({ caller: caller.name, action: 'propose', target: pid, decision: 'deny', sourceClass: st.sourceClass, namespace: ns, detail: { gate: 'G7_VALUE_ALIGNMENT', reason: g7.reason } })
      return rejectGate('G7_VALUE_ALIGNMENT', g7.reason)
    }

    const payload = {
      text, kind, layer, namespace: ns, about: String(body.about || ''), aboutName: String(body.aboutName || ''),
      tags, importance, occurredAt, chatId: String(body.chatId || (body.chat?.kind === 'group' ? `group:${body.chat.groupId}` : body.chat?.kind === 'private' ? `private:${body.chat.userId}` : '')),
      evidence: evResolved, evidenceUntimed, claimed, requestId,
      supersedes: supersTarget ? String(body.supersedes) : null,
      visibility, allowedEntities, allowedEntitiesJson,
      slotKey, normalizedValue,
      retentionClass: classification.retentionClass,
      decayExempt: classification.decayExempt,
      protectionSource: classification.protectionSource,
      protectionStatus: classification.protectionStatus,
      protectionReason: classification.protectionReason,
      firstPersonUnderstanding: body.firstPersonUnderstanding || body.first_person_understanding || null,
      sourceMsgId: body.sourceMsgId || body.source_msg_id || null,
      eventId: body.eventId || body.event_id || null,
      endocrineSnapshot,
      endocrine_snapshot: JSON.stringify(endocrineSnapshot),
      emotionalVent,
      emotional_vent: emotionalVent,
      valueAlignment: g7.valueAlignment || 'HEALTHY_QUIRKY',
      value_alignment: g7.valueAlignment || 'HEALTHY_QUIRKY',
    }

    // 规则引擎 (AUTO-MEM-001 / AUTO-MEM-003):
    // 1. 若有冲突、处于熔断状态、触发情绪禁写锁或 G7 未完全放行，禁止自动确认；
    // 2. 如果是 L3：
    //    - 只有当主人私聊显式指令 (/remember) 写入 P1 核心槽位 (ownerRememberP1Auto)
    //    - 或配置启用了 Tier 1 自主沉淀
    //    才允许 auto = true；普通 L3 事实一律 pending 留待主人审核！
    // 3. 如果是 L1/L2：走 autoConfirm 规则引擎。
    let auto = false
    if (!conflictCheck.hasConflict && !isCircuitOpen && (!isSubjectiveCandidate || !emotionLock.locked) && g7.result === 'G7_PASS') {
      if (layer === 'L3') {
        const canP1Auto = Boolean(cfg?.autoMem?.ownerRememberP1Auto && isOwner && isPrivateChat && isOwnerExplicit && classification.retentionClass === 'P1')
        const canTier1Auto = Boolean(cfg?.autoMem?.tier1?.enabled && (st.sourceClass === 'model_thought' || kind === 'trait_candidate' || kind === 'habit'))
        auto = canP1Auto || canTier1Auto
      } else {
        auto = autoConfirm(caller, st, kind, true, {
          isOwner,
          isPrivateChat,
          isOwnerExplicit,
          slotKey,
          retentionClass: classification.retentionClass,
          hasConflict: conflictCheck.hasConflict,
          config: cfg?.autoMem,
          layer,
          circuitBroken: isCircuitOpen,
          emotionLocked: isSubjectiveCandidate && emotionLock.locked,
          g7Result: g7.result,
        })
      }
    }

    const now = Date.now()
    let memoryId = null
    let status = 'pending'
    tx(db, () => {
      if (isSubjectiveCandidate && emotionLock.locked) {
        // AUTO-MEM-003: 情绪禁写锁降级：不允许自动晋升至 L2/L3 或强化 self_traits，降级保留原始 L1 Episode
        layer = 'L1'
        payload.layer = 'L1'
        payload.emotionalVent = 1
        payload.emotional_vent = 1
        memoryId = insertRow({
          ...payload,
          layer: 'L1',
          origin: 'core',
          source: st.sourceClass,
          proposedBy: caller.name,
          status: 'active',
          emotionalVent: 1,
          reflectionStatus: 'emotional_vent_skip',
        }, now)
        status = 'downgraded_l1_vent'
      } else if (auto) {
        if (conflictCheck.mergeable && conflictCheck.existingMemory) {
          memoryId = conflictCheck.existingMemory.id
          const existingRow = db.prepare('SELECT * FROM memories WHERE id = ?').get(memoryId)
          const oldEv = JSON.parse(existingRow?.evidence_json || '[]')
          const evMap = new Map()
          for (const e of oldEv) if (e) evMap.set(e.id || e.ref || JSON.stringify(e), e)
          for (const e of evResolved) if (e) evMap.set(e.id || e.ref || JSON.stringify(e), e)
          const merged = Array.from(evMap.values())
          db.prepare('UPDATE memories SET evidence_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(merged), now, memoryId)
          status = 'auto_confirmed'
        } else {
          memoryId = insertRow({
            ...payload, origin: 'core', source: st.sourceClass, proposedBy: caller.name, status: 'active',
            evidence: supersTarget ? [...payload.evidence, sourceReference(supersTarget)] : payload.evidence,
          }, now)
          status = 'auto_confirmed'
          if (supersTarget) applySupersede(supersTarget, memoryId, now, caller.name, 'auto-supersede')
        }
      }
      db.prepare(`INSERT INTO proposals(
        id, kind, layer, namespace, source_class, proposed_by, payload_json, evidence_json,
        status, memory_id, visibility, allowed_entities_json,
        slot_key, normalized_value, retention_class, decay_exempt,
        protection_source, protection_status, protection_reason, first_person_understanding,
        endocrine_snapshot, emotional_vent, value_alignment,
        created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(
          pid, kind, layer, ns, st.sourceClass, caller.name, JSON.stringify(payload), JSON.stringify(evidence),
          status, memoryId, visibility, allowedEntitiesJson,
          slotKey || '', normalizedValue || '', classification.retentionClass || 'P2', classification.decayExempt || 0,
          classification.protectionSource || 'NONE', classification.protectionStatus || 'NONE', classification.protectionReason || '',
          payload.firstPersonUnderstanding || '',
          payload.endocrine_snapshot || '', payload.emotionalVent || 0, payload.valueAlignment || 'HEALTHY_QUIRKY',
          now
        )
      try {
        recordSyncEvent(db, {
          eventType: 'PROPOSAL_NEW',
          sourceNode: identityId,
          payload: {
            id: pid, kind, layer, namespace: ns, source_class: st.sourceClass, proposed_by: caller.name,
            payload_json: JSON.stringify(payload), evidence_json: JSON.stringify(evidence),
            status, memory_id: memoryId, visibility, allowed_entities_json: allowedEntitiesJson,
            slot_key: slotKey, normalized_value: normalizedValue, retention_class: classification.retentionClass,
            decay_exempt: classification.decayExempt, protection_source: classification.protectionSource,
            protection_status: classification.protectionStatus, protection_reason: classification.protectionReason,
            first_person_understanding: payload.firstPersonUnderstanding,
            created_at: now,
          },
          timestamp: now,
        })
      } catch {}
      audit({ caller: caller.name, action: 'propose', target: memoryId || pid, decision: status, sourceClass: st.sourceClass, namespace: ns, detail: { requestId, auto, layer, visibility, evidenceUntimed, supersedes: payload.supersedes, slotKey, retentionClass: classification.retentionClass } })
    })
    return { ok: true, id: pid, status, memoryId }
  }

  function insertRow(p, now, previousVersion = null) {
    const id = randomUUID().slice(0, 8)
    const seq = nextSeq()
    const tbl = p.kind === 'episode' || p.kind === 'knowledge' ? 'episodes' : 'memories'
    const defaultLayer = tbl === 'episodes' ? 'L1' : 'L3'
    const layer = p.layer || defaultLayer
    const visibility = p.visibility || 'PRIVATE_OWNER'
    const allowedEntitiesJson = p.allowedEntitiesJson || JSON.stringify(p.allowedEntities || [])

    if (tbl === 'memories') {
      const slotKey = p.slotKey || p.slot_key || ''
      const normVal = p.normalizedValue || p.normalized_value || ''
      const retClass = p.retentionClass || p.retention_class || 'P2'
      const decayExempt = p.decayExempt ?? p.decay_exempt ?? (retClass === 'P0' || (retClass === 'P1' && (p.protectionStatus === 'GRANTED' || p.protection_status === 'GRANTED')) ? 1 : 0)
      const protSource = p.protectionSource || p.protection_source || 'NONE'
      const protStatus = p.protectionStatus || p.protection_status || 'NONE'
      const protReason = p.protectionReason || p.protection_reason || ''
      const protHist = typeof p.protectionHistory === 'string' ? p.protectionHistory : JSON.stringify(p.protectionHistory || [])
      const srcMsgId = p.sourceMsgId || p.source_msg_id || ''
      const evtId = p.eventId || p.event_id || ''
      const fpUnder = p.firstPersonUnderstanding || p.first_person_understanding || ''
      const tomb = p.tombstone ?? 0

      db.prepare(`INSERT INTO memories(
        id, seq, text, kind, layer, namespace, about, about_name, tags_json, importance,
        source, origin, chat_id, occurred_at, extracted_at, expires_at, status, history_json,
        evidence_json, proposed_by, visibility, allowed_entities_json,
        slot_key, normalized_value, retention_class, decay_exempt,
        protection_source, protection_status, protection_reason, protection_history,
        source_msg_id, event_id, first_person_understanding, tombstone,
        endocrine_snapshot, emotional_vent,
        created_at, updated_at
      ) VALUES(
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?,
        ?, ?
      )`).run(
        id, seq, p.text, p.kind, layer, p.namespace, p.about, p.aboutName, JSON.stringify(p.tags || []),
        p.importance, p.source || '', p.origin || 'core', p.chatId || '', p.occurredAt || now, now,
        p.expiresAt ?? null, p.status || 'active', JSON.stringify(p.history || []),
        JSON.stringify(p.evidence || []), p.proposedBy || '', visibility, allowedEntitiesJson,
        slotKey, normVal, retClass, decayExempt,
        protSource, protStatus, protReason, protHist,
        srcMsgId, evtId, fpUnder, tomb,
        p.endocrine_snapshot || (typeof p.endocrineSnapshot === 'string' ? p.endocrineSnapshot : JSON.stringify(p.endocrineSnapshot || '')) || '',
        p.emotionalVent ?? p.emotional_vent ?? 0,
        now, now
      )
    } else {
      db.prepare(`INSERT INTO episodes(
        id, seq, text, kind, layer, namespace, about, about_name, tags_json, importance,
        source, origin, chat_id, occurred_at, extracted_at, expires_at, status, history_json,
        evidence_json, proposed_by, visibility, allowed_entities_json,
        endocrine_snapshot, emotional_vent, reflection_status,
        created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        id, seq, p.text, p.kind, layer, p.namespace, p.about, p.aboutName, JSON.stringify(p.tags || []),
        p.importance, p.source || '', p.origin || 'core', p.chatId || '', p.occurredAt || now, now,
        p.expiresAt ?? null, p.status || 'active', JSON.stringify(p.history || []),
        JSON.stringify(p.evidence || []), p.proposedBy || '', visibility, allowedEntitiesJson,
        p.endocrine_snapshot || (typeof p.endocrineSnapshot === 'string' ? p.endocrineSnapshot : JSON.stringify(p.endocrineSnapshot || '')) || '',
        p.emotionalVent ?? p.emotional_vent ?? 0,
        p.reflectionStatus || p.reflection_status || 'pending',
        now, now
      )
    }
    try {
      recordSyncEvent(db, {
        eventType: 'MEMORY_UPSERT',
        sourceNode: identityId,
        payload: {
          table: tbl,
          ...(previousVersion ? { previousVersion } : {}),
          row: {
            id, seq, text: p.text, kind: p.kind, layer, namespace: p.namespace,
            about: p.about, about_name: p.aboutName, tags_json: JSON.stringify(p.tags || []),
            importance: p.importance, source: p.source || '', origin: p.origin || 'core',
            chat_id: p.chatId || '', occurred_at: p.occurredAt || now, extracted_at: now,
            expires_at: p.expiresAt ?? null, status: p.status || 'active',
            history_json: JSON.stringify(p.history || []),
            evidence_json: JSON.stringify(p.evidence || []),
            proposed_by: p.proposedBy || '', hits: 0, hit_days: 0, last_hit: 0,
            visibility, allowed_entities_json: allowedEntitiesJson,
            created_at: now, updated_at: now,
          },
        },
        timestamp: now,
      })
    } catch (err) {
      if (previousVersion) throw err
    }
    return id
  }

  function nextSeq() {
    const a = db.prepare('SELECT COALESCE(MAX(seq),0) AS m FROM memories').get().m
    const b = db.prepare('SELECT COALESCE(MAX(seq),0) AS m FROM episodes').get().m
    return Math.max(a, b) + 1
  }

  /** 取代：旧条 → superseded + superseded_by 指向新条 + relations 留链（设计 §4 更新与冲突）。 */
  function applySupersede(target, newId, now, by, reason) {
    const hist = [...JSON.parse(target.row.history_json || '[]'), { text: target.row.text, at: now, by, reason }].slice(-3)
    db.prepare(`UPDATE ${target.tbl} SET status = 'superseded', superseded_by = ?, history_json = ?, updated_at = ? WHERE id = ?`)
      .run(newId, JSON.stringify(hist), now, target.row.id)
    db.prepare('INSERT OR REPLACE INTO relations(a_id, b_id, type, created_at) VALUES(?,?,?,?)')
      .run(target.row.id, newId, 'supersedes', now)
    try {
      recordSyncEvent(db, {
        eventType: 'MEMORY_STATUS_UPDATE',
        sourceNode: identityId,
        payload: { table: target.tbl, id: target.row.id, status: 'superseded', updated_at: now },
        timestamp: now,
      })
      recordSyncEvent(db, {
        eventType: 'RELATION_SET',
        sourceNode: identityId,
        payload: { a_id: target.row.id, b_id: newId, type: 'supersedes', created_at: now },
        timestamp: now,
      })
    } catch {}
  }

  // ---------- 审核裁决（confirm）：M4 四元裁决（APPROVE_NEW / MERGE_EVIDENCE / KEEP_EPISODE_ONLY / REJECT）与兼容通道 ----------
  function confirm({ caller, body }) {
    // 纵深防御：API 层已查权限，这里再查一道——直接拿 store 对象也绕不过审核权
    if (!can(caller, 'confirm:approve')) {
      audit({ caller: caller.name, action: 'confirm', target: String(body.id || ''), decision: 'deny', detail: { reason: '缺少 confirm:approve' } })
      return fail(403, '缺少 confirm:approve 权限（候选不能绕过审核入库）')
    }
    const pid = String(body.id || '')
    const decision = String(body.decision || '')
    const validDecisions = ['approve', 'reject', 'modify', 'merge', 'APPROVE_NEW', 'MERGE_EVIDENCE', 'KEEP_EPISODE_ONLY', 'REJECT']
    if (!pid || !validDecisions.includes(decision)) {
      return fail(422, '需要 id 与有效 decision (APPROVE_NEW|MERGE_EVIDENCE|KEEP_EPISODE_ONLY|REJECT 或 legacy approve|reject|modify|merge)')
    }
    const p = db.prepare('SELECT * FROM proposals WHERE id = ?').get(pid)
    if (!p) return fail(404, '候选不存在')
    if (p.status !== 'pending' && p.status !== 'expired') return fail(409, `候选已是 ${p.status}，不能重复裁决`)
    const payload = JSON.parse(p.payload_json)
    const now = Date.now()

    // 1. REJECT / reject：拒绝并记录原因
    if (decision === 'reject' || decision === 'REJECT') {
      tx(db, () => {
        db.prepare('UPDATE proposals SET status = ?, decided_at = ?, decided_by = ?, decision_reason = ? WHERE id = ?')
          .run('rejected', now, caller.name, String(body.reason || ''), pid)
        try {
          recordSyncEvent(db, {
            eventType: 'PROPOSAL_DECIDED',
            sourceNode: identityId,
            payload: { id: pid, status: 'rejected', decided_at: now, decided_by: caller.name, decision_reason: String(body.reason || '') },
            timestamp: now,
          })
        } catch {}
        audit({ caller: caller.name, action: 'confirm', target: pid, decision: 'rejected', sourceClass: p.source_class, namespace: p.namespace, detail: { proposal: pid, reason: body.reason || '' } })
      })
      return { ok: true, id: pid, status: 'rejected' }
    }

    // 2. KEEP_EPISODE_ONLY：只保留经历，不提升为长期人物画像/认知
    if (decision === 'KEEP_EPISODE_ONLY') {
      let epId = null
      tx(db, () => {
        epId = insertRow({
          ...payload,
          kind: 'episode',
          layer: 'L1',
          origin: 'core',
          source: p.source_class,
          proposedBy: p.proposed_by,
          status: 'active',
        }, now)
        db.prepare('UPDATE proposals SET status = ?, memory_id = ?, decided_at = ?, decided_by = ?, decision_reason = ? WHERE id = ?')
          .run('kept_episode_only', epId, now, caller.name, String(body.reason || ''), pid)
        try {
          recordSyncEvent(db, {
            eventType: 'PROPOSAL_DECIDED',
            sourceNode: identityId,
            payload: { id: pid, status: 'kept_episode_only', memory_id: epId, decided_at: now, decided_by: caller.name, decision_reason: String(body.reason || '') },
            timestamp: now,
          })
        } catch {}
        audit({
          caller: caller.name, action: 'confirm', target: epId, decision: 'kept_episode_only',
          sourceClass: p.source_class, namespace: p.namespace,
          detail: {
            proposal: pid, reason: body.reason || '', layer: 'L1',
            chatId: payload.chatId, occurredAt: payload.occurredAt,
          },
        })
      })
      cache = null
      return { ok: true, id: pid, status: 'kept_episode_only', memoryId: epId, episodeId: epId }
    }

    // 3. MERGE_EVIDENCE：保留原 Memory UUID，追加新证据，不创建重复记忆节点
    if (decision === 'MERGE_EVIDENCE') {
      const targetUuid = String(body.target_uuid || body.into || '')
      if (!targetUuid) return fail(422, 'MERGE_EVIDENCE 需要 target_uuid（目标记忆 UUID）')
      const target = findRow(targetUuid)
      if (!target) return fail(404, `MERGE_EVIDENCE 目标记忆 ${targetUuid} 不存在`)
      if (target.row.status !== 'active') return fail(422, `目标记忆状态为 ${target.row.status}，不可合并证据`)

      // 合并证据，去重去空
      const existingEv = JSON.parse(target.row.evidence_json || '[]')
      const newEv = Array.isArray(payload.evidence) ? payload.evidence : []
      const evMap = new Map()
      for (const e of existingEv) if (e) evMap.set(e.id || e.ref || JSON.stringify(e), e)
      for (const e of newEv) if (e) evMap.set(e.id || e.ref || JSON.stringify(e), e)
      const mergedEv = Array.from(evMap.values())

      tx(db, () => {
        db.prepare(`UPDATE ${target.tbl} SET evidence_json = ?, updated_at = ? WHERE id = ?`)
          .run(JSON.stringify(mergedEv), now, targetUuid)
        db.prepare('INSERT OR REPLACE INTO relations(a_id, b_id, type, created_at) VALUES(?,?,?,?)')
          .run(targetUuid, pid, 'evidence_merged', now)
        db.prepare('UPDATE proposals SET status = ?, memory_id = ?, decided_at = ?, decided_by = ?, decision_reason = ? WHERE id = ?')
          .run('merged_evidence', targetUuid, now, caller.name, String(body.reason || ''), pid)
        try {
          const updatedRow = db.prepare(`SELECT * FROM ${target.tbl} WHERE id = ?`).get(targetUuid)
          recordSyncEvent(db, {
            eventType: 'MEMORY_UPSERT',
            sourceNode: identityId,
            payload: { table: target.tbl, row: updatedRow },
            timestamp: now,
          })
          recordSyncEvent(db, {
            eventType: 'RELATION_SET',
            sourceNode: identityId,
            payload: { a_id: targetUuid, b_id: pid, type: 'evidence_merged', created_at: now },
            timestamp: now,
          })
          recordSyncEvent(db, {
            eventType: 'PROPOSAL_DECIDED',
            sourceNode: identityId,
            payload: { id: pid, status: 'merged_evidence', memory_id: targetUuid, decided_at: now, decided_by: caller.name, decision_reason: String(body.reason || '') },
            timestamp: now,
          })
        } catch {}
        audit({
          caller: caller.name, action: 'confirm', target: targetUuid, decision: 'merged_evidence',
          sourceClass: p.source_class, namespace: p.namespace,
          detail: {
            proposal: pid, target_uuid: targetUuid,
            newEvidenceCount: newEv.length, totalEvidenceCount: mergedEv.length,
            reason: body.reason || '',
          },
        })
      })
      cache = null
      return { ok: true, id: pid, status: 'merged_evidence', memoryId: targetUuid }
    }

    // 4. APPROVE_NEW / approve / modify / legacy merge
    let text = payload.text
    const maxLen = MAX_LEN[payload.kind] || 200
    if (decision === 'modify') {
      text = String(body.text || '').trim()
      if (!text) return fail(422, 'modify 需要新正文 body.text')
      if (text.length > maxLen) return fail(422, `修改后超长（>${maxLen} 字）`)
    }
    let mergeTarget = null
    if (decision === 'merge') {
      const into = String(body.into || '')
      if (!into) return fail(422, 'merge 需要 body.into（目标记忆 id）')
      mergeTarget = findRow(into)
      if (!mergeTarget) return fail(404, 'merge 目标不存在')
      if (mergeTarget.row.status !== 'active') return fail(422, `merge 目标状态为 ${mergeTarget.row.status}`)
      if (mergeTarget.row.namespace !== payload.namespace) return fail(422, `只能合并同域记忆（目标 ${mergeTarget.row.namespace} ≠ ${payload.namespace}）`)
      const base = mergeTarget.row.text
      text = base.includes(text) ? base : `${base}；${text}`
      if (text.length > maxLen) return fail(422, `合并后超长（>${maxLen} 字），请改用 modify 或分条`)
    }
    // approve/modify 可能携带取代关系：落行前复核目标仍可取代（P1：merge 忽略 supersedes，取代目标是 merge 的 into）
    let supers = null
    if (payload.supersedes && decision !== 'merge') {
      supers = findRow(String(payload.supersedes))
      if (!supers) return fail(422, 'supersedes 目标已不存在')
      if (supers.row.status !== 'active') return fail(409, `supersedes 目标状态 ${supers.row.status}，不能再次取代`)
      if (supers.row.namespace !== payload.namespace) return fail(422, 'supersedes 目标不同域')
    }

    const isApprove = decision === 'APPROVE_NEW' || decision === 'approve'
    const status = isApprove ? 'approved' : decision === 'modify' ? 'modified' : 'merged'
    const history = text !== payload.text ? [{ text: payload.text, at: now, by: caller.name, reason: decision }] : []
    const layer = payload.layer || 'L3'
    let memoryId = null
    tx(db, () => {
      memoryId = insertRow({
        ...payload, text, layer, history, origin: 'core', source: p.source_class, proposedBy: p.proposed_by, status: 'active',
        evidence: [...(payload.evidence || []), ...((supers || mergeTarget) ? [sourceReference(supers || mergeTarget)] : [])],
        slotKey: p.slot_key || payload.slotKey,
        normalizedValue: p.normalized_value || payload.normalizedValue,
        retentionClass: p.retention_class || payload.retentionClass || 'P2',
        decayExempt: p.decay_exempt ?? payload.decayExempt ?? (p.retention_class === 'P0' || p.retention_class === 'P1' ? 1 : 0),
        protectionSource: 'OWNER',
        protectionStatus: (p.retention_class === 'P0' || p.retention_class === 'P1' || payload.retentionClass === 'P0' || payload.retentionClass === 'P1') ? 'GRANTED' : (p.protection_status || payload.protectionStatus || 'NONE'),
        protectionReason: body.reason || p.protection_reason || '主人明确审批入库',
        firstPersonUnderstanding: p.first_person_understanding || payload.firstPersonUnderstanding,
      }, now)
      if (decision === 'merge') applySupersede(mergeTarget, memoryId, now, caller.name, 'merge')
      else if (supers) applySupersede(supers, memoryId, now, caller.name, `confirm:${decision}`)
      db.prepare('UPDATE proposals SET status = ?, memory_id = ?, decided_at = ?, decided_by = ?, decision_reason = ? WHERE id = ?')
        .run(status, memoryId, now, caller.name, String(body.reason || ''), pid)

      if (p.slot_key) {
        try {
          resolveInquiriesBySlotKey(db, p.slot_key, `主人已审核批准提案 ${pid}`)
        } catch {}
      }
      if (isApprove && (p.kind === 'trait_candidate' || payload.kind === 'trait_candidate')) {
        try {
          traitsManager.upsertTrait({
            name: payload.name || (payload.aboutName && payload.aboutName !== '大肥鱼' ? payload.aboutName : null) || payload.text.slice(0, 30),
            description: payload.text,
            dimension: payload.dimension || 'personality',
            about: payload.about || '',
            strengthDelta: 0.1,
            evidenceId: memoryId,
            now,
          })
        } catch {}
      }
      try {
        recordSyncEvent(db, {
          eventType: 'PROPOSAL_DECIDED',
          sourceNode: identityId,
          payload: { id: pid, status, memory_id: memoryId, decided_at: now, decided_by: caller.name, decision_reason: String(body.reason || '') },
          timestamp: now,
        })
      } catch {}
      audit({
        caller: caller.name, action: 'confirm', target: memoryId, decision: status,
        sourceClass: p.source_class, namespace: p.namespace,
        detail: {
          proposal: pid, reason: body.reason || '', layer,
          ...(text !== payload.text ? { original: payload.text } : {}),
          ...(mergeTarget ? { mergeInto: mergeTarget.row.id } : {}),
          ...(supers ? { supersedes: supers.row.id } : {}),
          ...(decision === 'merge' && payload.supersedes ? { supersedesIgnored: payload.supersedes } : {}),
        },
      })
    })
    cache = null
    return { ok: true, id: pid, status, memoryId }
  }

  // ---------- 更新（update）：改文本=取代流（旧条 superseded），改元数据=原地 ----------
  function update(args) {
    return tx(db, () => updateOnce(args))
  }

  function updateOnce({ caller, body, authCtx = null }) {
    if (!can(caller, 'update')) {
      audit({ caller: caller.name, action: 'update', target: String(body.id || ''), decision: 'deny', detail: { reason: '缺少 update 权限' } })
      return fail(403, '缺少 update 权限')
    }
    const effectiveAuthCtx = authCtx || createAuthContext({ caller, rawRequester: body.requester || body.chat, cfg })
    const id = String(body.id || '')
    const patch = body.patch || {}
    const reason = String(body.reason || '').trim()
    const t = findRow(id)
    if (!t) return fail(404, '记忆不存在')
    // P0 核心公理保护：禁止普通更新修改或降级 P0
    if (t.row.retention_class === 'P0') {
      audit({ caller: caller.name, action: 'update', target: id, decision: 'deny', detail: { reason: 'P0 出厂核心价值观公理受最高级别保护，禁止修改' } })
      return fail(403, 'P0 出厂核心价值观公理受最高级别保护，禁止修改或降级')
    }
    // S2/P2 状态护栏：非 active（superseded/archived/forgotten）不可改写——否则已遗忘内容可经取代流「复活」
    if (t.row.status !== 'active' || db.prepare('SELECT 1 FROM tombstones WHERE target_id = ?').get(id)) {
      audit({ caller: caller.name, action: 'update', target: id, decision: 'deny', detail: { reason: `状态 ${t.row.status} 不可改写` } })
      return fail(409, `目标状态 ${t.row.status}，不能改写（非 active 记忆不可复活/再改）`)
    }
    const st = stamp(cfg, caller, body.chat || {})
    const nsCheck = nsAllowed(st, t.row.namespace)
    if (!nsCheck.ok) {
      audit({ caller: caller.name, action: 'update', target: id, decision: 'deny', sourceClass: st.sourceClass, namespace: t.row.namespace, detail: { reason: nsCheck.reason } })
      return fail(403, nsCheck.reason)
    }
    // M7 身份闸：patch.about/aboutName 与 propose 同一道 G1 + 格式校验
    const wantAbout = patch.about !== undefined ? String(patch.about) : String(t.row.about || '')
    const wantName = patch.aboutName !== undefined ? String(patch.aboutName) : String(t.row.about_name || '')
    const g1 = checkIdentity({ about: wantAbout, aboutName: wantName }, db.prepare('SELECT id, display_name FROM persons').all())
    if (!g1.ok) {
      audit({ caller: caller.name, action: 'update', target: id, decision: 'deny', sourceClass: st.sourceClass, namespace: t.row.namespace, detail: { gate: 'identity', reason: g1.reason } })
      return fail(422, g1.reason)
    }
    const now = Date.now()
    const textChanged = patch.text !== undefined && String(patch.text).trim() && String(patch.text).trim() !== t.row.text
    if (textChanged && !reason) return fail(422, '改文本必须声明 reason，并形成取代关系（设计 §4）')
    if (textChanged) {
      const newText = String(patch.text).trim()
      const max = MAX_LEN[t.row.kind] || 200
      if (newText.length > max) return fail(422, `超长（>${max} 字）`)
      const oldHistory = JSON.parse(t.row.history_json || '[]')
      const history = [...oldHistory, { text: t.row.text, at: now, by: caller.name, reason }].slice(-3)
      let newId = null
      tx(db, () => {
        newId = insertRow({
          text: newText, kind: t.row.kind, namespace: t.row.namespace, about: t.row.about, aboutName: t.row.about_name,
          tags: JSON.parse(t.row.tags_json || '[]'), importance: t.row.importance, source: t.row.source,
          origin: 'update', chatId: t.row.chat_id, occurredAt: t.row.occurred_at,
          evidence: [...JSON.parse(t.row.evidence_json || '[]'), sourceReference(t)],
          proposedBy: caller.name, history, status: 'active',
          visibility: t.row.visibility || 'PRIVATE_OWNER',
          allowedEntities: JSON.parse(t.row.allowed_entities_json || '[]'),
        }, now, { id, history_json: JSON.stringify(history) })
        db.prepare(`UPDATE ${t.tbl} SET status = 'superseded', superseded_by = ?, history_json = ?, updated_at = ? WHERE id = ?`)
          .run(newId, JSON.stringify(history), now, id)
        db.prepare('INSERT INTO relations(a_id, b_id, type, created_at) VALUES(?,?,?,?)').run(id, newId, 'supersedes', now)
        audit({ caller: caller.name, action: 'update', target: id, decision: 'superseded', sourceClass: st.sourceClass, namespace: t.row.namespace, detail: { newId, reason } })
      })
      cache = null
      return { ok: true, superseded: id, created: newId }
    }
    // 元数据原地更新（tags / importance / aboutName / expiresAt / about / visibility / allowedEntities）
    const sets = []
    const vals = []
    if (patch.tags !== undefined) { sets.push('tags_json = ?'); vals.push(JSON.stringify((patch.tags || []).map(String).slice(0, 5))) }
    if (patch.importance !== undefined) { sets.push('importance = ?'); vals.push(Math.max(0, Math.min(1, Number(patch.importance) || 0.5))) }
    if (patch.aboutName !== undefined) { sets.push('about_name = ?'); vals.push(String(patch.aboutName)) }
    if (patch.about !== undefined) { sets.push('about = ?'); vals.push(String(patch.about)) }
    if (patch.expiresAt !== undefined) { sets.push('expires_at = ?'); vals.push(patch.expiresAt ?? null) }
    if (patch.visibility !== undefined) {
      const downCheck = checkVisibilityDowngrade(t.row.visibility || 'PRIVATE_OWNER', patch.visibility, effectiveAuthCtx, cfg)
      if (!downCheck.ok) return fail(403, downCheck.reason)
      sets.push('visibility = ?'); vals.push(String(patch.visibility))
    }
    if (patch.allowedEntities !== undefined) {
      sets.push('allowed_entities_json = ?')
      vals.push(JSON.stringify(Array.isArray(patch.allowedEntities) ? patch.allowedEntities.map(String) : []))
    }
    if (!sets.length) return fail(422, 'patch 为空')
    sets.push('updated_at = ?'); vals.push(now, id)
    tx(db, () => {
      db.prepare(`UPDATE ${t.tbl} SET ${sets.join(', ')} WHERE id = ?`).run(...vals)
      const updatedRow = db.prepare(`SELECT * FROM ${t.tbl} WHERE id = ?`).get(id)
      recordSyncEvent(db, {
        eventType: 'MEMORY_UPSERT',
        sourceNode: identityId,
        payload: { table: t.tbl, row: updatedRow },
        timestamp: now,
      })
      audit({ caller: caller.name, action: 'update', target: id, decision: 'updated', sourceClass: st.sourceClass, namespace: t.row.namespace, detail: { patch: Object.keys(patch), reason } })
    })
    cache = null
    return { ok: true, updated: id }
  }

  // ---------- 归档（archive） ----------
  function archive({ caller, body }) {
    if (!can(caller, 'archive')) {
      audit({ caller: caller.name, action: 'archive', target: String(body.id || ''), decision: 'deny', detail: { reason: '缺少 archive 权限' } })
      return fail(403, '缺少 archive 权限')
    }
    const id = String(body.id || '')
    const t = findRow(id)
    if (!t) return fail(404, '记忆不存在')
    // P0 核心公理保护：禁止归档 P0
    if (t.row.retention_class === 'P0') {
      audit({ caller: caller.name, action: 'archive', target: id, decision: 'deny', detail: { reason: 'P0 出厂核心价值观公理受最高级别保护，禁止归档' } })
      return fail(403, 'P0 出厂核心价值观公理受最高级别保护，禁止归档')
    }
    if (t.row.status !== 'active') {
      audit({ caller: caller.name, action: 'archive', target: id, decision: 'deny', detail: { reason: `状态 ${t.row.status} 不可归档` } })
      return fail(409, `目标状态 ${t.row.status}，不能归档（保护取代链与终态语义）`)
    }
    const st = stamp(cfg, caller, body.chat || {})
    const nsCheck = nsAllowed(st, t.row.namespace)
    if (!nsCheck.ok) {
      audit({ caller: caller.name, action: 'archive', target: id, decision: 'deny', sourceClass: st.sourceClass, namespace: t.row.namespace, detail: { reason: nsCheck.reason } })
      return fail(403, nsCheck.reason)
    }
    const now = Date.now()
    tx(db, () => {
      db.prepare(`UPDATE ${t.tbl} SET status = 'archived', updated_at = ? WHERE id = ?`).run(now, id)
      try {
        recordSyncEvent(db, {
          eventType: 'MEMORY_STATUS_UPDATE',
          sourceNode: identityId,
          payload: { table: t.tbl, id, status: 'archived', updated_at: now },
          timestamp: now,
        })
      } catch {}
      audit({ caller: caller.name, action: 'archive', target: id, decision: 'archived', sourceClass: st.sourceClass, namespace: t.row.namespace, detail: { reason: body.reason || '' } })
    })
    cache = null
    return { ok: true, archived: id }
  }

  /** F-03: 受权恢复归档记忆（仅允许 archived -> active，永远禁止复活 tombstone） */
  function unarchive({ caller, body = {} }) {
    if (!can(caller, 'archive') && !can(caller, 'unarchive')) {
      audit({ caller: caller.name, action: 'unarchive', target: String(body.id || ''), decision: 'deny', detail: { reason: '缺少 archive/unarchive 权限' } })
      return fail(403, '缺少 archive/unarchive 权限')
    }
    const id = String(body.id || '').trim()
    if (!id) return fail(422, '缺少记忆 id')
    const t = findRow(id)
    if (!t) return fail(404, '记忆不存在')
    const targetType = t.tbl === 'episodes' ? 'episode' : 'memory'
    const hasTomb = db.prepare('SELECT id FROM tombstones WHERE target_id = ? OR (target_type = ? AND target_id = ?) LIMIT 1').get(id, targetType, id)
    if (hasTomb || Number(t.row.tombstone) === 1 || t.row.status === 'forgotten') {
      audit({ caller: caller.name, action: 'unarchive', target: id, decision: 'deny', detail: { reason: '墓碑记忆禁止复活' } })
      return fail(403, '墓碑或已遗忘记忆禁止通过恢复接口复活')
    }
    if (t.row.status !== 'archived') {
      audit({ caller: caller.name, action: 'unarchive', target: id, decision: 'deny', detail: { reason: `状态 ${t.row.status} 不可恢复` } })
      return fail(409, `目标状态 ${t.row.status}，仅允许 archived → active`)
    }
    const st = stamp(cfg, caller, body.chat || {})
    const nsCheck = nsAllowed(st, t.row.namespace)
    if (!nsCheck.ok) {
      audit({ caller: caller.name, action: 'unarchive', target: id, decision: 'deny', sourceClass: st.sourceClass, namespace: t.row.namespace, detail: { reason: nsCheck.reason } })
      return fail(403, nsCheck.reason)
    }
    const now = Date.now()
    tx(db, () => {
      db.prepare(`UPDATE ${t.tbl} SET status = 'active', updated_at = ? WHERE id = ? AND status = 'archived'`).run(now, id)
      recordSyncEvent(db, {
        eventType: 'MEMORY_STATUS_UPDATE',
        sourceNode: identityId,
        payload: { table: t.tbl, id, status: 'active', unarchive: true, updated_at: now },
        timestamp: now,
      })
      audit({ caller: caller.name, action: 'unarchive', target: id, decision: 'unarchived', sourceClass: st.sourceClass, namespace: t.row.namespace, detail: { reason: body.reason || '' } })
    })
    cache = null
    return { ok: true, id, status: 'active' }
  }

  // ---------- 遗忘（forget）：申请与批准分离（模型只能申请） ----------
  function forget(args) {
    return withSourceReceipt('forget', args.caller, args.body, () => forgetOnce(args))
  }

  /**
   * M1-005 / P0-B：删除意图优先持久化（与批准分离）。
   * 立即建立读取屏障；在 Core 主人批准/拒绝前，任何召回、上下文、关联记忆均视其为已删除。
   * 幂等：同 eventId 重复登记返回既有状态；不同 eventId 指向同一目标则各自登记（后到者可被先到的确认）。
   */
  function registerForgetIntent({ caller, body = {}, authCtx = null } = {}) {
    if (!can(caller, 'forget:apply')) return fail(403, '缺少 forget:apply 权限')
    const effectiveAuthCtx = authCtx || createAuthContext({ caller, rawRequester: body.chat || body.requester, cfg })
    const eventId = String(body.eventId || body.event_id || '').trim()
    if (!eventId) return fail(422, '缺少 eventId（删除事件必须有稳定 eventId）')
    if (eventId.length > 160) return fail(422, 'eventId 超长')
    const id = String(body.id || body.targetId || '').trim()
    if (!id) return fail(422, '缺少要遗忘的记忆 id')
    const t = findRow(id)
    if (!t) {
      audit({ caller: caller.name, action: 'forget', target: id, decision: 'reject', detail: { reason: '记忆不存在', eventId, stage: 'intent' } })
      return fail(404, '记忆不存在')
    }
    if (t.row.retention_class === 'P0') {
      audit({ caller: caller.name, action: 'forget', target: id, decision: 'deny', detail: { reason: 'P0 出厂核心价值观公理受最高级别保护，禁止遗忘', eventId, stage: 'intent' } })
      return fail(403, 'P0 出厂核心价值观公理受最高级别保护，禁止遗忘')
    }
    // R3-B 3 / B-07: Forget 屏障必须核验目标记录 ID、namespace、visibility、调用者身份与实际操作权限
    // 非主人不得对 PRIVATE_OWNER 建立全局读屏障，不能借助 forget:apply 等渠道隐藏主人的私密记忆
    const versions = findTextVersions(t)
    const current = versions.at(-1)
    const vis = current.visibility || 'PRIVATE_OWNER'
    const ns = t.row.namespace || ''
    if (vis === 'PRIVATE_OWNER' || (t.row.visibility || 'PRIVATE_OWNER') === 'PRIVATE_OWNER' || ns === 'owner') {
      if (!effectiveAuthCtx.isOwnerPrivate) {
        audit({ caller: caller.name, action: 'forget', target: id, decision: 'deny', detail: { reason: '非主人私聊无权对私密/主人记忆登记遗忘屏障', eventId, stage: 'intent' } })
        return fail(403, '非主人私聊无权对主人私密记忆登记遗忘屏障')
      }
    }
    const targetType = t.tbl === 'episodes' ? 'episode' : 'memory'
    const existing = getPendingDelete(db, eventId)
    if (existing && (existing.targetId !== id || existing.targetType !== targetType)) {
      audit({ caller: caller.name, action: 'forget', target: id, decision: 'deny', detail: { reason: 'eventId 与既有删除意图不一致', eventId, stage: 'intent' } })
      return fail(409, 'eventId 已被另一个删除目标占用')
    }
    if (!existing && current.status === 'forgotten') return fail(409, '目标已遗忘')
    if (versions.some((row) => row.retention_class === 'P0')) return fail(403, 'P0 出厂核心价值观公理受最高级别保护，禁止遗忘')
    const now = Date.now()
    const res = tx(db, () => {
      const r = registerPendingDelete(db, {
        eventId,
        targetType,
        targetId: id,
        slotKey: t.row.slot_key || '',
        normalizedValue: t.row.normalized_value || '',
        requester: String(caller.name || ''),
        originNode: identityId,
        reason: String(body.reason || ''),
        evidence: [{ requestedRevision: { seq: t.row.seq, updatedAt: t.row.updated_at } }],
        now,
      })
      if (!r.ok) return r
      if (r.created) {
        recordSyncEvent(db, {
          eventType: 'PENDING_DELETE',
          sourceNode: identityId,
          payload: { row: r.record },
          timestamp: now,
        })
      }
      audit({
        caller: caller.name, action: 'forget', target: id, decision: r.created ? 'intent_registered' : 'intent_duplicate',
        sourceClass: caller.base || '', namespace: t.row.namespace,
        detail: { reason: String(body.reason || ''), eventId, stage: 'intent', barrier: true, targetType },
      })
      return { ok: true, accepted: true, eventId, id, targetType, state: r.state, created: r.created, duplicate: !r.created }
    })
    cache = null
    return res
  }

  /** 主人显式取消删除（独立授权流程；不接受普通失败路径自动调用）。 */
  function cancelForget({ caller, body = {}, authCtx = null } = {}) {
    const eventId = String(body.eventId || body.event_id || '').trim()
    if (!eventId) return fail(422, '缺少 eventId')
    if (!can(caller, 'forget:cancel') && !can(caller, '*')) return fail(403, '缺少 forget:cancel 权限（只有主人可取消删除）')
    const effectiveAuthCtx = authCtx || createAuthContext({ caller, rawRequester: body.chat || body.requester, cfg })
    if (!effectiveAuthCtx.isOwnerPrivate) {
      return fail(403, '取消删除只接受主人私聊')
    }
    const reason = String(body.reason || '')
    const now = Date.now()
    const res = tx(db, () => {
      const r = cancelPendingDelete(db, { eventId, by: String(caller.name || 'owner'), reason, now })
      if (!r.ok) {
        audit({ caller: caller.name, action: 'forget', target: eventId, decision: 'deny', detail: { reason: r.error, eventId, stage: 'cancel' } })
        return r.error === 'NOT_FOUND' ? fail(404, '删除意图不存在') : fail(409, r.error)
      }
      if (!r.duplicate) {
        recordSyncEvent(db, {
          eventType: 'PENDING_DELETE_CANCELLED',
          sourceNode: identityId,
          payload: { eventId, cancelledBy: String(caller.name || 'owner'), cancelledAt: now, reason },
          timestamp: now,
        })
      }
      audit({
        caller: caller.name, action: 'forget', target: r.record?.targetId || eventId, decision: 'cancelled',
        detail: { reason, eventId, stage: 'cancel', duplicate: Boolean(r.duplicate) },
      })
      return { ok: true, cancelled: true, duplicate: Boolean(r.duplicate), eventId, targetId: r.record?.targetId || null }
    })
    cache = null
    return res
  }

  /** 删除投递失败登记（不解除屏障；仅记录原因，供主人告警与人工恢复）。 */
  function reportForgetFailure({ caller, body = {} } = {}) {
    if (!can(caller, 'forget:apply')) return fail(403, '缺少 forget:apply 权限')
    const eventId = String(body.eventId || body.event_id || '').trim()
    if (!eventId) return fail(422, '缺少 eventId')
    const r = tx(db, () => {
      const res = recordPendingDeleteFailure(db, {
        eventId,
        error: String(body.error || body.reason || ''),
        quarantined: Boolean(body.quarantined),
        now: Number(body.at) || Date.now(),
      })
      if (res.ok && !res.ignored && res.applied) {
        recordSyncEvent(db, {
          eventType: 'FORGET_DELIVERY_FAILURE',
          sourceNode: identityId,
          payload: res.applied,
          timestamp: res.applied.updatedAt,
        })
      }
      audit({
        caller: caller?.name || 'system', action: 'forget', target: eventId,
        decision: res.ok ? (body.quarantined ? 'delivery_quarantined' : 'delivery_failed') : 'delivery_report_rejected',
        detail: { reason: String(body.error || ''), eventId, stage: 'delivery', barrierHeld: true, record: res.record || null },
      })
      return res
    })
    cache = null
    return { ok: r.ok !== false, reset: r.reset, record: r.record, ignored: r.ignored, barrierHeld: true }
  }

  function forgetOnce({ caller, body }) {
    const action = String(body.action || 'apply')
    const auditEventId = String(body.eventId || body.event_id || '')
    const id = String(body.id || '')
    if (action === 'approve') return tx(db, () => approveForget(caller, body, id, auditEventId))
    const t = findRow(id)
    if (!t) {
      audit({ caller: caller.name, action: 'forget', target: id, decision: 'reject', detail: { reason: '记忆不存在', eventId: auditEventId } })
      return fail(404, '记忆不存在')
    }
    // P0 核心公理保护：禁止遗忘 P0
    if (t.row.retention_class === 'P0') {
      audit({ caller: caller.name, action: 'forget', target: id, decision: 'deny', detail: { reason: 'P0 出厂核心价值观公理受最高级别保护，禁止遗忘', eventId: auditEventId } })
      return fail(403, 'P0 出厂核心价值观公理受最高级别保护，禁止遗忘')
    }
    const targetType = t.tbl === 'episodes' ? 'episode' : 'memory'
    const current = findTextVersions(t).at(-1)
    if (current.status !== 'active') {
      audit({ caller: caller.name, action: 'forget', target: id, decision: 'deny', detail: { reason: `状态 ${current.status} 不可遗忘`, eventId: auditEventId } })
      return fail(409, `目标状态 ${current.status}，不能进遗忘流`)
    }
    const st = stamp(cfg, caller, body.chat || {})
    if (action === 'apply') {
      if (!can(caller, 'forget:apply')) return fail(403, '缺少 forget:apply 权限')
      const nsCheck = nsAllowed(st, t.row.namespace)
      if (!nsCheck.ok) {
        audit({ caller: caller.name, action: 'forget', target: id, decision: 'deny', sourceClass: st.sourceClass, namespace: t.row.namespace, detail: { reason: nsCheck.reason, eventId: auditEventId } })
        return fail(403, nsCheck.reason)
      }
      const intentId = auditEventId || `forget-req:${t.tbl}:${id}:${Date.now()}`
      const now = Date.now()
      const reg = registerPendingDelete(db, {
        eventId: intentId,
        targetType,
        targetId: id,
        slotKey: t.row.slot_key || '',
        normalizedValue: t.row.normalized_value || '',
        requester: String(caller.name || ''),
        originNode: identityId,
        reason: String(body.reason || ''),
        evidence: [{ requestedRevision: { seq: t.row.seq, updatedAt: t.row.updated_at } }],
        now,
      })
      if (reg.created) {
        recordSyncEvent(db, {
          eventType: 'PENDING_DELETE',
          sourceNode: identityId,
          payload: { row: reg.record },
          timestamp: now,
        })
      }
      cache = null
      audit({ caller: caller.name, action: 'forget', target: id, decision: 'forget_requested', sourceClass: st.sourceClass, namespace: t.row.namespace, detail: { reason: body.reason || '', eventId: auditEventId, pendingEventId: intentId, stage: 'apply', barrier: true } })
      return { ok: true, id, status: 'requested', pendingDeleteEventId: intentId, barrier: true }
    }
    return fail(422, 'action 需为 apply|approve')
  }

  function approveForget(caller, body, id, eventId) {
    if (!can(caller, 'forget:approve')) return fail(403, '缺少 forget:approve 权限（申请与批准分离）')
    const target = findRow(id)
    if (!target) {
      audit({ caller: caller.name, action: 'forget', target: id, decision: 'reject', detail: { reason: '记忆不存在', eventId } })
      return fail(404, '记忆不存在')
    }
    const { tbl } = target
    const targetType = tbl === 'episodes' ? 'episode' : 'memory'
    const versions = findTextVersions(target)
    if (versions.some((row) => row.retention_class === 'P0')) {
      audit({ caller: caller.name, action: 'forget', target: id, decision: 'deny', detail: { reason: 'P0 出厂核心价值观公理受最高级别保护，禁止遗忘', eventId } })
      return fail(403, 'P0 出厂核心价值观公理受最高级别保护，禁止遗忘')
    }
    const intent = eventId && getPendingDelete(db, eventId)
    if (intent && (intent.state === PENDING_DELETE_STATES.CANCELLED || intent.targetType !== targetType
      || !versions.some((row) => row.id === intent.targetId))) {
      return fail(409, '删除意图已取消或目标不匹配')
    }
    const current = versions.at(-1)
    const lookupTomb = db.prepare('SELECT id FROM tombstones WHERE target_type = ? AND target_id = ?')
    const pending = db.prepare("SELECT 1 FROM pending_deletes WHERE state = 'pending' AND target_type = ? AND target_id = ?")
    if (versions.every((row) => row.status === 'forgotten' && lookupTomb.get(targetType, row.id) && !pending.get(targetType, row.id))) {
      return { ok: true, id, targetType, status: 'forgotten', tombstoneId: lookupTomb.get(targetType, id).id, duplicate: true }
    }
    const hasMatchingPending = eventId ? intent?.state === PENDING_DELETE_STATES.PENDING
      : versions.some((row) => pending.get(targetType, row.id))
    const canForgetArchived = (row) => row.status === 'archived' && hasMatchingPending
    const currentEligible = ['active', 'forgotten'].includes(current.status) || canForgetArchived(current)
    if (!currentEligible
      || versions.slice(0, -1).some((row) => !['superseded', 'forgotten'].includes(row.status) && !canForgetArchived(row))) {
      return fail(409, `目标版本链状态不可遗忘（当前 ${current.status}）`)
    }
    const now = Date.now()
    const reason = String(body.reason || '')
    const updates = versions.map((row) => {
      const tombstone = {
        id: lookupTomb.get(targetType, row.id)?.id || `forget:${tbl}:${row.id}`,
        target_type: targetType, target_id: row.id,
        slot_key: row.slot_key || '', normalized_value: row.normalized_value || '',
        reason, revoked_by: caller.name, created_at: now,
      }
      const updated = db.prepare(`UPDATE ${tbl} SET status = 'forgotten', updated_at = ? WHERE id = ?`).run(now, row.id)
      if (updated.changes !== 1) throw new Error('遗忘版本状态未写入')
      db.prepare(`INSERT OR IGNORE INTO tombstones
        (id, target_type, target_id, slot_key, normalized_value, reason, revoked_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(tombstone.id, targetType, row.id, tombstone.slot_key,
        tombstone.normalized_value, reason, caller.name, now)
      if (lookupTomb.get(targetType, row.id)?.id !== tombstone.id) throw new Error('遗忘版本墓碑未写入')
      const conf = confirmPendingDelete(db, { targetType, targetId: row.id, tombstoneId: tombstone.id, now })
      if (pending.get(targetType, row.id)) throw new Error('遗忘意图未确认')
      return { table: tbl, id: row.id, status: 'forgotten', updated_at: now, tombstoneId: tombstone.id, tombstone,
        pending_delete_confirm: conf.records.map(({ eventId, confirmedAt }) => ({ eventId, confirmedAt })) }
    })
    const approved = updates.find((update) => update.id === id)
    recordSyncEvent(db, {
      eventType: 'MEMORY_STATUS_UPDATE', sourceNode: identityId, timestamp: now,
      payload: updates.length > 1 ? { ...approved, versions: updates.filter((update) => update.id !== id) } : approved,
    })
    audit({ caller: caller.name, action: 'forget', target: id, decision: 'forgotten', namespace: target.row.namespace,
      detail: { reason, eventId, tombstoneId: approved.tombstoneId, logicalId: versions[0].id, currentId: current.id,
        currentRevision: { seq: current.seq, updatedAt: current.updated_at },
        confirmedEventIds: updates.flatMap((update) => update.pending_delete_confirm.map((confirm) => confirm.eventId)) } })
    cache = null
    return { ok: true, id, targetType, status: 'forgotten', tombstoneId: approved.tombstoneId }
  }

  /** 只读删除核验：不 reset、不修复、不推进状态。 */
  function getForgetStatus({ eventId = '' } = {}) {
    const id = String(eventId || '').trim()
    if (!id) return fail(422, '缺少 eventId')
    const pending = getPendingDelete(db, id)
    if (!pending) {
      return { ok: true, found: false, eventId: id, pending: null, tombstone: null, memoryStatus: null, verified: false }
    }
    let tombstone = null
    if (pending.tombstoneId) {
      tombstone = db.prepare('SELECT * FROM tombstones WHERE id = ? AND target_type = ? AND target_id = ? LIMIT 1')
        .get(pending.tombstoneId, pending.targetType, pending.targetId) || null
    } else if (pending.state === 'confirmed') {
      tombstone = db.prepare('SELECT * FROM tombstones WHERE target_type = ? AND target_id = ? ORDER BY created_at DESC LIMIT 1')
        .get(pending.targetType, pending.targetId) || null
    }
    const tbl = pending.targetType === 'episode' ? 'episodes' : (pending.targetType === 'memory' ? 'memories' : null)
    const memory = tbl ? db.prepare(`SELECT id, status FROM ${tbl} WHERE id = ?`).get(pending.targetId) : null
    const memoryStatus = memory?.status || null
    const verified = pending.state === 'confirmed' && Boolean(tombstone) && Boolean(memory) && ['forgotten', 'deleted', 'revoked', 'purged'].includes(memoryStatus)
    return { ok: true, found: true, eventId: id, pending, tombstone, memoryStatus, verified }
  }

  // ---------- 事件（§5.3）：先落证据库（append-only），单向阀 ----------
  function appendEvent({ caller, body }) {
    const event = String(body.event || '').trim()
    if (!event) return fail(422, '缺少 event 类型')
    const ts = Number(body.ts) || Date.now()
    const text = String(body.payload?.text || body.text || '').slice(0, 500)
    const ref = String(body.evidenceRef || body.ref || '')
    const chatId = body.chat?.kind === 'group' ? `group:${body.chat.groupId}`
      : body.chat?.kind === 'private' ? `private:${body.chat.userId}` : String(body.chatId || '')
    // M2/M3/M5：幂等主键 = f(ref, 全文)——同文重发幂等；更正内容（同 ref 不同文）留新版本不静默丢
    const id = evidenceIdFor(ref, text)
    const now = Date.now()
    const r = db.prepare('INSERT OR IGNORE INTO evidence(id, kind, ref, chat_id, speaker, text, occurred_at, captured_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(id, event, ref, chatId, String(body.payload?.who || body.speaker || ''), text, ts, now)
    if (r.changes > 0) {
      try {
        recordSyncEvent(db, {
          eventType: 'EVIDENCE_NEW',
          sourceNode: identityId,
          payload: { id, kind: event, ref, chat_id: chatId, speaker: String(body.payload?.who || body.speaker || ''), text, occurred_at: ts, captured_at: now },
          timestamp: now,
        })
      } catch {}
    }
    const duplicate = r.changes === 0
    audit({ caller: caller.name, action: 'event', target: id, decision: duplicate ? 'duplicate' : 'stored', detail: { event, ref } })
    return { ok: true, evidenceId: id, duplicate }
  }

  // ---------- 审计查询（audit） ----------
  function auditList({ caller, query }) {
    const all = caller.perms.has('*') || caller.perms.has('audit:all')
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 50))
    const before = Number(query.before) || Number.MAX_SAFE_INTEGER
    const rows = all
      ? db.prepare('SELECT * FROM audit_log WHERE seq < ? ORDER BY seq DESC LIMIT ?').all(before, limit)
      : db.prepare('SELECT * FROM audit_log WHERE seq < ? AND caller = ? ORDER BY seq DESC LIMIT ?').all(before, caller.name, limit)
    return { ok: true, scope: all ? 'all' : 'self', count: rows.length, entries: rows.map(mapAudit) }
  }

  // ---------- 上下文包（常驻旁路数据：档案/经验/说话方式） ----------
  function contextPack({ requester = null, caller = null } = {}) {
    const effectiveRequester = resolveTrustedRequester(caller, requester, cfg)
    const b = barrier()
    const persons = db.prepare("SELECT id, display_name, profile_text, profile_at FROM persons WHERE profile_text != '' ORDER BY id").all()
      .filter((p) => !isTargetBlocked(b, { id: p.id, targetType: 'person' }))
    const ownerQQ = String(configuredOwnerQQ)
    const reqUser = effectiveRequester?.userId ? String(effectiveRequester.userId) : null
    const reqKind = String(effectiveRequester?.kind || '').toLowerCase()
    const isOwnerPrivate = Boolean(reqUser && reqUser === ownerQQ && reqKind === 'private' && !effectiveRequester?.groupId)

    // 隐私防线：仅主人合法私聊上下文才允许获得主人专属画像、相处经验与说话方式风格 (R-07)
    const filteredPersons = persons.filter((p) => {
      if (String(p.id) === ownerQQ) {
        return isOwnerPrivate
      }
      return true
    })

    const insights = {}
    for (const r of db.prepare('SELECT person_key, id, text, at FROM insights ORDER BY person_key, ord').all()) {
      if (!b.rowVisible(r) || isTargetBlocked(b, { id: r.person_key.replace(/^person:/, ''), targetType: 'person' })) continue
      if (r.person_key === `person:${ownerQQ}` && !isOwnerPrivate) {
        continue
      }
      ;(insights[r.person_key] ||= []).push({ text: r.text, at: r.at })
    }
    const styles = {}
    for (const r of db.prepare('SELECT person_key, text FROM styles ORDER BY person_key, ord').all()) {
      if (isTargetBlocked(b, { id: r.person_key.replace(/^person:/, ''), targetType: 'person' })) continue
      if (r.person_key === `person:${ownerQQ}` && !isOwnerPrivate) {
        continue
      }
      ;(styles[r.person_key] ||= []).push(r.text)
    }
    const allActiveTraits = traitsManager.getActiveTraits({ limit: 20, about: isOwnerPrivate ? ownerQQ : '' })
    const activeTraits = allActiveTraits.slice(0, 4)
    const formattedTraits = traitsManager.formatTraitsForPrompt(
      allActiveTraits.filter((trait) => isMatureTrait(trait, cfg)).slice(0, 4)
    )
    const endocrine = getEndocrineState(db)
    const dynamicMoodHint = getToneGuidance(endocrine)
    // AURABOT-IDENTITY-ASSEMBLY-001：只读投影，不复制 P0、不写回人格数据。
    const identity = assembleIdentityPersonality({
      db,
      cfg,
      requester: effectiveRequester,
      activeTraits: allActiveTraits,
    })
    return {
      ok: true,
      profiles: filteredPersons.map((p) => ({ qq: p.id, name: p.display_name, text: p.profile_text, at: p.profile_at })),
      insights,
      styles,
      selfTraits: activeTraits,
      formattedTraits,
      dynamicMoodHint,
      identityBlock: identity.identityBlock,
      personalityBlock: identity.personalityBlock,
      personalityPrecedence: identity.personalityPrecedence,
      identityMeta: identity.identityMeta,
    }
  }

  // ---------- 健康检查 ----------
  function memoryRevision() {
    const base = db.prepare(`SELECT event_id FROM sync_events
      WHERE event_type = 'MEMORY_DELETE' OR (event_type = 'MEMORY_STATUS_UPDATE'
        AND (json_extract(payload_json, '$.status') = 'forgotten'
          OR json_extract(payload_json, '$.tombstoneId') IS NOT NULL
          OR json_type(payload_json, '$.tombstone') = 'object'))
        OR event_type IN ('PENDING_DELETE', 'PENDING_DELETE_CANCELLED')
      ORDER BY sequence DESC LIMIT 1`).get()?.event_id || 'initial'
    return `${base}#b${barrierFingerprint(db)}`
  }

  function health() {
    const count = (sql) => db.prepare(sql).get().n
    const schemaVersion = Number(db.prepare("SELECT value FROM schema_info WHERE key='version'").get()?.value || 1)
    const identity = getIdentity(db)
    // 健康必须反映真实状态：身份缺失或 P0 公理损坏不得伪装 ok
    let p0
    try { p0 = verifyP0Integrity(db, configuredOwnerQQ) } catch (error) { p0 = { ok: false, missing: [`verify_error:${error.message}`] } }
    return {
      status: identity && p0.ok ? 'ok' : 'degraded',
      pid: process.pid, // forensics: watchdog logs pid each round; on death we know which instance died
      schemaVersion,
      identity,
      p0Integrity: { ok: p0.ok, missing: p0.missing || [] },
      migrated: Boolean(getMeta(db, 'migrated_from')),
      counts: {
        memories: count("SELECT COUNT(*) n FROM memories WHERE status='active'"),
        episodes: count("SELECT COUNT(*) n FROM episodes WHERE status='active'"),
        proposalsPending: count("SELECT COUNT(*) n FROM proposals WHERE status='pending'"),
        persons: count('SELECT COUNT(*) n FROM persons'),
        evidence: count('SELECT COUNT(*) n FROM evidence'),
        audit: count('SELECT COUNT(*) n FROM audit_log'),
      },
      uptimeSec: Math.round(process.uptime()),
    }
  }

  // ---------- M5 连续性与心智 API ----------
  function getContinuityNote({ caller, requester, now }) {
    const endocrine = getEndocrineState(db, { now: now || Date.now() })
    return generateContinuityNote(db, {
      ownerQQ: configuredOwnerQQ,
      identityId: identityId,
      endocrine,
      requester,
      cfg,
      caller,
      now,
    })
  }

  function getPactsList({ caller, status, party, requester }) {
    const list = listPacts(db, { status, party, requester, cfg, caller })
    return { ok: true, count: list.length, pacts: list }
  }

  function createPactEntry({ caller, body }) {
    const p = createPact(db, {
      title: body.title,
      content: body.content,
      parties: body.parties,
      evidenceRef: body.evidenceRef,
      meta: body.meta,
      visibility: body.visibility,
      allowedEntities: body.allowedEntities,
      sourceNode: identityId,
    })
    audit({ caller: caller.name, action: 'pacts:create', target: p.id, decision: 'created' })
    return { ok: true, pact: p }
  }

  function updatePactStatusEntry({ caller, body }) {
    const p = updatePactStatus(db, {
      id: body.id,
      status: body.status,
      reason: body.reason,
      sourceNode: identityId,
    })
    audit({ caller: caller.name, action: 'pacts:status', target: p.id, decision: body.status, detail: { reason: body.reason } })
    return { ok: true, pact: p }
  }

  function getBondState({ caller, entityId, requester }) {
    const ownerQQ = String(configuredOwnerQQ)
    const effReq = resolveTrustedRequester(caller, requester, cfg)
    const reqUser = effReq?.userId ? String(effReq.userId) : null
    const reqKind = String(effReq?.kind || '').toLowerCase()
    const isOwnerPrivate = Boolean(reqUser && reqUser === ownerQQ && reqKind === 'private' && !effReq?.groupId)
    const eId = String(entityId || ownerQQ)

    // 隐私隔离：仅主人私聊能读取核心伴侣信赖详情 (R-10: 管理权限不能自动继承主人私聊权限)
    if (eId === ownerQQ && !isOwnerPrivate) {
      return { ok: true, entity_id: eId, level: 0.5, stage: 'acquaintance', summary: '非主人无权查看核心信赖' }
    }
    const bond = getCoreBond(db, eId)
    return { ok: true, ...bond }
  }

  function updateBondState({ caller, body }) {
    // 权限检查：仅主人或系统管理员能修改 Core Bond
    const ownerQQ = String(configuredOwnerQQ)
    const isOwner = (body.requester?.userId && String(body.requester.userId) === ownerQQ) || caller?.perms?.has('*')
    if (!isOwner) {
      audit({ caller: caller.name, action: 'bond:update', decision: 'deny', detail: { reason: '仅主人或系统管理员可修改 Core Bond' } })
      return fail(403, '仅主人或系统管理员可修改 Core Bond')
    }
    const res = updateCoreBond(db, body.entityId || ownerQQ, {
      deltaLevel: Number(body.deltaLevel) || 0,
      stage: body.stage,
      summary: body.summary,
      reason: body.reason,
      sourceNode: identityId,
    })
    audit({ caller: caller.name, action: 'bond:update', decision: 'updated', detail: { newLevel: res.level, stage: res.stage } })
    return { ok: true, ...res }
  }

  function getEndocrine({ caller }) {
    const state = getEndocrineState(db, { persistDecay: true })
    return { ok: true, ...state }
  }

  function triggerEndocrine({ caller, body }) {
    const eventType = String(body.eventType || body.event || 'POSITIVE_INTERACTION')
    const eventId = String(body.eventId || body.event_id || '').trim()
    const res = applyEndocrineTrigger(db, eventType, {
      eventId,
      deltas: body.delta || body.deltas,
      reason: body.reason,
      sourceNode: identityId,
    })
    audit({ caller: caller.name, action: 'endocrine:trigger', decision: res.duplicate ? 'duplicate' : 'applied', detail: { eventType, eventId, reason: body.reason } })
    return { ok: true, ...res }
  }

  // M6-A: 记忆反思与认知沉淀支持
  async function triggerReflection({ caller, body }) {
    let llm = body?.llm
    if (!llm) {
      try {
        llm = createLLM(cfg)
      } catch (err) {
        if (err.code === 'NO_LLM_KEY') {
          // 未配置环境变量 MC_LLM_API_KEY 时安全降级为 stub（干跑模式），避免定时任务 500 异常
          llm = { kind: 'stub', ask: async () => '[]' }
        } else {
          throw err
        }
      }
    }
    const res = await runReflectionCycle({
      db,
      store: { propose },
      cfg,
      llm,
      caller,
      options: body || {}
    })
    audit({ caller: caller.name, action: 'reflection:trigger', decision: 'executed', detail: { processed: res.processedEpisodes, generated: res.candidatesGenerated, llmKind: llm.kind } })
    return res
  }

  function getReflectionPool({ caller, query = {}, requester = null, authCtx = null }) {
    const status = query.status || 'pending'
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 50))
    let sql = "SELECT * FROM proposals WHERE source_class = 'model_thought' AND status = ?"
    const params = [status]
    if (query.kind && !['private', 'group'].includes(query.kind)) {
      sql += ' AND kind = ?'
      params.push(query.kind)
    }
    sql += ' ORDER BY created_at DESC LIMIT ?'
    params.push(limit)
    const rows = db.prepare(sql).all(...params)

    // R3-B 2 / B-03: 隐私隔离过滤：只有合法主人私聊可访问 PRIVATE_OWNER 反思正文，Admin 与群聊一律禁止冒充
    const effectiveAuthCtx = authCtx || createAuthContext({ caller, rawRequester: requester || query, cfg })
    const isOwnerPrivate = Boolean(effectiveAuthCtx.isOwnerPrivate)
    const filtered = rows.filter(r => {
      if (r.visibility === 'PRIVATE_OWNER' && !isOwnerPrivate) return false
      return true
    }).map(r => ({
      id: r.id,
      kind: r.kind,
      layer: r.layer,
      namespace: r.namespace,
      status: r.status,
      visibility: r.visibility,
      payload: JSON.parse(r.payload_json || '{}'),
      createdAt: r.created_at
    }))

    return { ok: true, count: filtered.length, pool: filtered }
  }

  function getProposalsList({ caller, query = {}, requester = null, authCtx = null }) {
    const status = query.status || 'pending'
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 20))
    let sql = "SELECT * FROM proposals WHERE 1=1"
    const params = []
    if (status !== 'all') {
      sql += ' AND status = ?'
      params.push(status)
    }
    if (query.kind && !['private', 'group'].includes(query.kind)) {
      sql += ' AND kind = ?'
      params.push(query.kind)
    }
    sql += ' ORDER BY created_at DESC LIMIT ?'
    params.push(limit)
    const rows = db.prepare(sql).all(...params)

    const effectiveAuthCtx = authCtx || createAuthContext({ caller, rawRequester: requester, cfg })
    const isOwnerPrivate = Boolean(effectiveAuthCtx.isOwnerPrivate)
    const filtered = rows.filter(r => {
      if (r.visibility === 'PRIVATE_OWNER' && !isOwnerPrivate) return false
      return true
    }).map(r => {
      let payload = {}
      try { payload = JSON.parse(r.payload_json || '{}') } catch {}
      return {
        id: r.id,
        kind: r.kind,
        layer: r.layer,
        namespace: r.namespace,
        status: r.status,
        visibility: r.visibility,
        text: payload.text || '',
        about: payload.about || '',
        aboutName: payload.aboutName || '',
        dimension: payload.dimension || '',
        importance: payload.importance ?? 0.5,
        tags: payload.tags || [],
        createdAt: r.created_at
      }
    })

    return { ok: true, count: filtered.length, proposals: filtered }
  }

  function getProposalDetail({ caller, id, requester = null, authCtx = null }) {
    if (!id) return fail(422, '需要 proposal id')
    const row = db.prepare('SELECT * FROM proposals WHERE id = ?').get(id)
    if (!row) return fail(404, '提案不存在')

    const effectiveAuthCtx = authCtx || createAuthContext({ caller, rawRequester: requester, cfg })
    const isOwnerPrivate = Boolean(effectiveAuthCtx.isOwnerPrivate)
    if (row.visibility === 'PRIVATE_OWNER' && !isOwnerPrivate) {
      return fail(403, '无权查看该私有提案详情')
    }

    let payload = {}
    let evidence = []
    try { payload = JSON.parse(row.payload_json || '{}') } catch {}
    try { evidence = JSON.parse(row.evidence_json || '[]') } catch {}

    const linkedEvidence = []
    for (const ev of evidence) {
      const epMatch = String(ev.ref || '').match(/^episode\/(.+)$/)
      if (epMatch) {
        const epRow = db.prepare('SELECT id, seq, text, occurred_at, chat_id, source, visibility, allowed_entities_json FROM episodes WHERE id = ?').get(epMatch[1])
        if (epRow) {
          // R3-B 2 / B-09: 关联 Episode 必须逐条核验实际 visibility 与 allowed_entities，绝不再仅依 chat_id 前缀推测
          if (!checkPrivacyAccess(epRow, effectiveAuthCtx, cfg, caller)) {
            continue
          }
          linkedEvidence.push(epRow)
        }
      }
    }

    return {
      ok: true,
      proposal: {
        id: row.id,
        kind: row.kind,
        layer: row.layer,
        namespace: row.namespace,
        sourceClass: row.source_class,
        proposedBy: row.proposed_by,
        status: row.status,
        visibility: row.visibility,
        allowedEntities: JSON.parse(row.allowed_entities_json || '[]'),
        memoryId: row.memory_id,
        createdAt: row.created_at,
        decidedAt: row.decided_at,
        decidedBy: row.decided_by,
        decisionReason: row.decision_reason,
        payload,
        evidence,
        linkedEpisodes: linkedEvidence,
      }
    }
  }

  // ---------- 工具 ----------
  function findRow(id) {
    let row = db.prepare('SELECT * FROM memories WHERE id = ?').get(id)
    if (row) return { tbl: 'memories', row }
    row = db.prepare('SELECT * FROM episodes WHERE id = ?').get(id)
    if (row) return { tbl: 'episodes', row }
    return null
  }

  function findTextVersions({ tbl, row }) {
    const ids = textVersionIds(db, tbl, [row.id])
    return db.prepare(`SELECT * FROM ${tbl} WHERE id IN (SELECT value FROM json_each(?)) ORDER BY seq`)
      .all(JSON.stringify(ids))
  }

  function fail(http, error) { return { ok: false, http, error } }
  function mapAudit(r) {
    return { seq: r.seq, at: r.at, caller: r.caller, action: r.action, target: r.target, decision: r.decision, sourceClass: r.source_class, namespace: r.namespace, detail: JSON.parse(r.detail_json || '{}') }
  }

  function markMigrated(from, count) {
    setMeta(db, 'migrated_from', from)
    setMeta(db, 'migrated_at', String(Date.now()))
    setMeta(db, 'migrated_items', String(count))
  }

  const dualTrackManager = createDualTrackManager({
    db,
    cfg,
    store: {
      search,
      health,
      appendEvent,
      propose,
      findRow: (id) => findRow(id),
      getTraits: ({ requester = null, caller = null, ...opts } = {}) => {
      const effReq = resolveTrustedRequester(caller, requester, cfg)
      const ownerQQ = String(configuredOwnerQQ)
      const reqUser = effReq?.userId ? String(effReq.userId) : null
      const isOwnerPrivate = Boolean(reqUser && reqUser === ownerQQ && effReq?.kind === 'private' && !effReq?.groupId)
      const traits = traitsManager.getActiveTraits(opts)
      return traits.filter(t => {
        if ((t.about === ownerQQ || t.dimension === 'relationship' || t.name.includes('老爹') || t.name.includes('主人')) && !isOwnerPrivate) {
          return false
        }
        return true
      })
    },
    },
  })

  return {
    audit, search, propose, confirm, update, archive, unarchive, forget, appendEvent, auditList, contextPack, health, memoryRevision, markMigrated,
    // M1-005 / P0-B：删除意图与隐私屏障
    registerForgetIntent, cancelForget, reportForgetFailure, getForgetStatus,
    listPendingForgets: (opts = {}) => ({ ok: true, count: listPendingDeletes(db, opts).length, pending: listPendingDeletes(db, opts) }),
    retryPendingForget: ({ caller, ...opts } = {}) => {
      if (!can(caller, 'confirm:approve')) return fail(403, '缺少 confirm:approve 权限')
      return tx(db, () => {
        const r = retryPendingDelete(db, opts)
        for (const applied of r.applied || []) {
          recordSyncEvent(db, {
            eventType: 'FORGET_RETRY',
            sourceNode: identityId,
            payload: applied,
            timestamp: applied.updatedAt,
          })
        }
        cache = null
        return r
      })
    },
    forgetBarrierState: () => ({ ok: true, ...readBarrierSummary(db) }),
    getContinuityNote, getPactsList, createPactEntry, updatePactStatusEntry, getBondState, updateBondState, getEndocrine, triggerEndocrine,
    triggerReflection, getReflectionPool, getProposalsList, getProposalDetail,
    runLifecycleSweep: (opts = {}) => runLifecycleSweep({ db, cfg, ...opts }),
    getMemoryHealth: (id, now, authCtx = null) => {
      const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(id) ||
                  db.prepare('SELECT * FROM episodes WHERE id = ?').get(id)
      if (!row) return null
      // R3-C / B-10: 对私密记忆进行可见性核验，外部或未授权身份拒绝作为元数据 oracle
      if (authCtx && !checkPrivacyAccess(row, authCtx, cfg)) {
        return { forbidden: true }
      }
      return calculateMemoryHealth(row, now)
    },
    getTraits: ({ requester = null, caller = null, ...opts } = {}) => {
      const effReq = resolveTrustedRequester(caller, requester, cfg)
      const ownerQQ = String(configuredOwnerQQ)
      const reqUser = effReq?.userId ? String(effReq.userId) : null
      const isOwnerPrivate = Boolean(reqUser && reqUser === ownerQQ && effReq?.kind === 'private' && !effReq?.groupId)
      const traits = traitsManager.getActiveTraits(opts)
      return traits.filter(t => {
        if ((t.about === ownerQQ || t.dimension === 'relationship' || t.name.includes('老爹') || t.name.includes('主人')) && !isOwnerPrivate) {
          return false
        }
        return true
      })
    },
    upsertTrait: (opts) => traitsManager.upsertTrait(opts),
    reviseTrait: (opts) => traitsManager.reviseTrait(opts),
    decayTraits: (opts) => traitsManager.applyDecay(opts),
    ensureAnchorTraits: (opts) => traitsManager.ensureAnchorTraits(opts),
    formatTraitsForPrompt: (traits) => traitsManager.formatTraitsForPrompt(traits),
    classifyIntent: classifyQueryIntent,
    buildPromptInjection: buildOptimizedPromptInjection,
    getIdentity: () => getIdentity(db), initIdentity: (opts) => initIdentity(db, opts), invalidate: () => { cache = null },
    dualTrack: dualTrackManager,
    correctMemory: (params) => handleNaturalCorrection({ db, ownerId: configuredOwnerQQ, identityId, ...params }),
    getBudgetStatus: () => getBudgetStatus(db, cfg?.autoMem?.tokenBudget, getEndocrineState(db)),
    circuitBreaker,
    evaluateInShadow: (params) => evaluateInShadow({ mainDb: db, ownerId: configuredOwnerQQ, shadowDbPath: shadowEvalPath, ...params }),
    enqueueInquiry: (params) => enqueueInquiry({ db, ...params }),
  }
}
