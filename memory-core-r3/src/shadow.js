// M7 / AUTO-MEM-001 影子模式评估器（Shadow Mode Evaluator）
// 规则：
// 1. 在影子模式开启时并行运行自主记忆策略；
// 2. 独立写入 shadow-eval 数据库，绝不修改主数据库状态；
// 3. 绝不向 sync-ledger 写入事件（禁止云端同步污染）；
// 4. 统计评估指标（模拟通过率、冲突率、Token 消耗、分类分布）。

import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import crypto from 'node:crypto'
import { classifyMemoryProtection } from './policy.js'
import { checkConflictWithP0P1 } from './gates.js'
import { inferDeterministicSlot } from './slot.js'

let shadowDb = null
let shadowDbActivePath = ''

export function initShadowDb(dbPath) {
  const p = String(dbPath || '').trim()
  if (!p) throw new Error('[SHADOW_DB_PATH_REQUIRED] 影子评估库必须显式指定路径；禁止回退 cwd 相对路径')
  const abs = path.resolve(p)
  if (shadowDb && shadowDbActivePath === abs) return shadowDb
  if (shadowDb) closeShadowDb()
  shadowDb = new DatabaseSync(abs)
  shadowDbActivePath = abs
  shadowDb.exec('PRAGMA journal_mode = WAL;')
  shadowDb.exec(`
    CREATE TABLE IF NOT EXISTS shadow_eval_log (
      eval_id TEXT PRIMARY KEY,
      source_type TEXT NOT NULL,
      caller_id TEXT,
      input_text TEXT,
      inferred_slot TEXT,
      retention_class TEXT,
      protection_status TEXT,
      would_auto_confirm INTEGER DEFAULT 0,
      conflict_detected INTEGER DEFAULT 0,
      conflict_reason TEXT,
      estimated_tokens INTEGER DEFAULT 0,
      latency_ms INTEGER DEFAULT 0,
      eval_result TEXT,
      created_at INTEGER NOT NULL
    );
  `)
  return shadowDb
}

export function closeShadowDb() {
  if (shadowDb) {
    try {
      shadowDb.close()
    } catch {
      // 忽略
    }
    shadowDb = null
    shadowDbActivePath = ''
  }
}

/**
 * 运行影子评估
 * @param {object} params
 * @param {import('better-sqlite3').Database} params.mainDb - 只读用于查询冲突
 * @param {string} params.sourceType - 'remember_cmd', 'chat_extract', 'reflection'
 * @param {string} params.callerId
 * @param {string} params.text
 * @param {object} [params.candidate]
 * @param {string} [params.ownerId]
 * @param {string} [params.shadowDbPath]
 * @returns {object} 评估结果
 */
export function evaluateInShadow({
  mainDb,
  sourceType,
  callerId,
  text,
  candidate = null,
  ownerId,
  shadowDbPath,
}) {
  if (!ownerId || !String(ownerId).trim()) {
    throw new Error('evaluateInShadow 需要显式传入 ownerId（禁止硬编码默认值）')
  }
  if (!shadowDbPath || !String(shadowDbPath).trim()) {
    throw new Error('[SHADOW_DB_PATH_REQUIRED] evaluateInShadow 需要显式传入 shadowDbPath（禁止 cwd 猜测）')
  }
  const startTime = Date.now()
  const sDb = initShadowDb(shadowDbPath)

  const isOwner = String(callerId) === String(ownerId)

  // 1. 推断 Slot 与归一化值
  let slotKey = candidate?.slot_key || null
  let normalizedValue = candidate?.normalized_value || null
  let content = candidate?.content || text || ''

  if (!slotKey && text) {
    const inferred = inferDeterministicSlot(text)
    if (inferred) {
      slotKey = inferred.slotKey
      normalizedValue = inferred.normalizedValue
    }
  }

  // 2. 判定分级保护与保留类
  const classification = classifyMemoryProtection({
    caller: callerId,
    content,
    slotKey,
    normalizedValue,
    isOwner,
    isPrivateChat: true,
    isOwnerExplicit: true,
  })

  // 3. 检查冲突
  let conflictResult = { ok: true, hasConflict: false }
  if (mainDb && slotKey) {
    conflictResult = checkConflictWithP0P1({
      slotKey,
      normalizedValue,
      db: mainDb,
      about: callerId,
    })
  }

  // 4. 判定是否会被自动入库 (would_auto_confirm)
  let wouldAutoConfirm = false
  if (!conflictResult.hasConflict && classification.retentionClass) {
    if (classification.retentionClass === 'P1' && isOwner) {
      wouldAutoConfirm = true
    } else if (classification.retentionClass === 'P2' || classification.retentionClass === 'P3') {
      wouldAutoConfirm = true
    }
  }

  const latencyMs = Date.now() - startTime
  const evalId = `shd_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`

  const logEntry = {
    evalId,
    sourceType,
    callerId,
    inputText: String(text || '').slice(0, 500),
    inferredSlot: slotKey,
    retentionClass: classification.retentionClass,
    protectionStatus: classification.protectionStatus,
    wouldAutoConfirm: wouldAutoConfirm ? 1 : 0,
    conflictDetected: conflictResult.hasConflict ? 1 : 0,
    conflictReason: conflictResult.reason || null,
    latencyMs,
    createdAt: Date.now(),
  }

  sDb.prepare(`
    INSERT INTO shadow_eval_log (
      eval_id, source_type, caller_id, input_text,
      inferred_slot, retention_class, protection_status,
      would_auto_confirm, conflict_detected, conflict_reason,
      latency_ms, created_at
    ) VALUES (
      ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?
    )
  `).run(
    logEntry.evalId,
    logEntry.sourceType,
    logEntry.callerId,
    logEntry.inputText,
    logEntry.inferredSlot,
    logEntry.retentionClass,
    logEntry.protectionStatus,
    logEntry.wouldAutoConfirm,
    logEntry.conflictDetected,
    logEntry.conflictReason,
    logEntry.latencyMs,
    logEntry.createdAt
  )

  return {
    ...logEntry,
    classification,
    conflictResult,
  }
}
