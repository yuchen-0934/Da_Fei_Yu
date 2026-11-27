// M7 / AUTO-MEM-001 主人搭便车问询模块（Piggyback Inquiries）
// 核心原则：
// 1. 后台任务绝不主动调用 QQ 发送接口，绝不打扰主人；
// 2. 存入 inquiries 表队列；
// 3. 仅在主人主动发起的私聊中，通过 Continuity Note 搭便车带出（最多 1 条）；
// 4. 禁止群聊曝光，避免问卷式轰炸。

import crypto from 'node:crypto'

/**
 * 创建一条待向主人核实的问询项
 * @param {object} params
 * @param {import('better-sqlite3').Database} params.db
 * @param {string} [params.slotKey]
 * @param {string} [params.targetId] - 冲突或待核实的记忆/提案 ID
 * @param {string} params.question - 问题描述
 * @param {string[]} [params.options] - 可选答案项
 * @param {string} [params.contextSummary] - 背景上下文摘要
 * @returns {object} inquiry row
 */
export function enqueueInquiry({ db, slotKey = null, targetId = null, question, options = [], contextSummary = '' }) {
  if (!db || !question) return null

  // 检查是否已有相同 slotKey 处于 pending 状态，避免重复提问
  if (slotKey) {
    const existing = db.prepare(`
      SELECT * FROM inquiries WHERE slot_key = ? AND status = 'pending' LIMIT 1
    `).get(slotKey)
    if (existing) return existing
  }

  const id = `inq_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`
  const now = Date.now()
  const optionsJson = Array.isArray(options) && options.length ? JSON.stringify(options) : null

  db.prepare(`
    INSERT INTO inquiries (id, topic, slot_key, target_id, target_memory_id, question, options_json, context_summary, status, created_at)
    VALUES (?, 'conflict', ?, ?, ?, ?, ?, ?, 'pending', ?)
  `).run(id, slotKey, targetId, targetId, question, optionsJson, contextSummary, now)

  return db.prepare('SELECT * FROM inquiries WHERE id = ?').get(id)
}

/**
 * 获取用于 Continuity Note 搭便车带出的问询项（严格限制最多 1 条，且仅限主人私聊）
 * @param {object} params
 * @param {import('better-sqlite3').Database} params.db
 * @param {string} params.callerId - 说话人 QQ
 * @param {string} params.ownerId - 主人 QQ
 * @param {boolean} params.isPrivate - 是否私聊
 * @returns {object|null}
 */
export function getPiggybackInquiryForContinuity({ db, callerId, ownerId, isPrivate }) {
  if (!db || !isPrivate) return null
  if (String(callerId) !== String(ownerId)) return null

  // 清理超期问询（超过 7 天自动标记为 expired）
  const sevenDaysAgo = Date.now() - 7 * 86400 * 1000
  try {
    db.prepare(`
      UPDATE inquiries SET status = 'expired', resolved_at = ?
      WHERE status = 'pending' AND created_at < ?
    `).run(Date.now(), sevenDaysAgo)
  } catch {
    // 忽略异常
  }

  // 严格按时间最早取出最多 1 条 pending 问询
  const row = db.prepare(`
    SELECT id, slot_key, target_id, target_memory_id, question, options_json, context_summary, created_at
    FROM inquiries
    WHERE status = 'pending'
    ORDER BY created_at ASC
    LIMIT 1
  `).get()

  return row || null
}

/**
 * 格式化搭便车问询注入 Continuity Note 的文本
 * @param {object|null} inquiry
 * @returns {string}
 */
export function formatInquiryForContinuity(inquiry) {
  if (!inquiry || !inquiry.question) return ''
  let text = `\n【待向主人确认事项】\n大肥鱼在整理记忆时有一处疑问需要主人指引：${inquiry.question}`
  if (inquiry.options_json) {
    try {
      const opts = JSON.parse(inquiry.options_json)
      if (Array.isArray(opts) && opts.length) {
        text += `（参考选项：${opts.join(' / ')}）`
      }
    } catch {
      // 忽略解析错误
    }
  }
  text += '\n（在本次私聊中若氛围自然可随口向主人求证，若主人话题紧凑则不要刻意打断）\n'
  return text
}

/**
 * 标记问询项已解决
 * @param {import('better-sqlite3').Database} db
 * @param {string} inquiryId
 * @param {string} resolutionResult
 */
export function resolveInquiry(db, inquiryId, resolutionResult = 'resolved') {
  if (!db || !inquiryId) return
  const now = Date.now()
  db.prepare(`
    UPDATE inquiries SET status = 'resolved', resolved_at = ?, resolution_result = ?
    WHERE id = ?
  `).run(now, String(resolutionResult), inquiryId)
}

/**
 * 按 slotKey 批量解决待核实问询（当主人审批了该 slot 对应的记忆时）
 */
export function resolveInquiriesBySlotKey(db, slotKey, resolutionResult = 'resolved_by_approval') {
  if (!db || !slotKey) return
  const now = Date.now()
  db.prepare(`
    UPDATE inquiries SET status = 'resolved', resolved_at = ?, resolution_result = ?
    WHERE slot_key = ? AND status = 'pending'
  `).run(now, String(resolutionResult), slotKey)
}

