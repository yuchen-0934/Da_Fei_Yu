// M7 / AUTO-MEM-001 Token 双重预算与熔断控制器（Token Budget Enforcement）
// 规则：
// 1. 调用次数 + Token 消耗双重硬上限（默认：5次/小时，30次/天，20000 tokens/小时，100000 tokens/天）；
// 2. 请求前原子预留，请求后依据实际 usage 对账；
// 3. 达到上限触发熔断，拒绝后台提取与自主反思；
// 4. 与内分泌状态联动（高压时收紧预算）；
// 5. 持久化到 token_budget_ledger 和 token_audit_log。

import crypto from 'node:crypto'
import { tx } from './db.js'

export const DEFAULT_BUDGET_CONFIG = {
  max_calls_per_hour: 5,
  max_calls_per_day: 30,
  max_input_tokens_per_call: 2000,
  max_output_tokens_per_call: 1000,
  max_tokens_per_hour: 20000,
  max_tokens_per_day: 100000,
  max_batch_messages: 15,
  max_concurrency: 1,
  max_retries: 2,
}

/** 获取当前小时和天的周期 key (如 "2026-11-16-11", "2026-11-16") */
export function getPeriodKeys(ts = Date.now()) {
  const d = new Date(ts)
  const yyyy = d.getUTCFullYear()
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  const hh = String(d.getUTCHours()).padStart(2, '0')

  return {
    hourKey: `${yyyy}-${mm}-${dd}T${hh}`,
    dayKey: `${yyyy}-${mm}-${dd}`,
  }
}

/**
 * 检查并原子预留预算
 * @param {object} params
 * @param {import('better-sqlite3').Database} params.db
 * @param {string} params.taskType - 如 'extract', 'reflection', 'manual'
 * @param {string} [params.model]
 * @param {number} [params.estimatedInputTokens=1000]
 * @param {number} [params.estimatedOutputTokens=500]
 * @param {object} [params.config] - 自定义预算配置
 * @param {object} [params.endocrineState] - 内分泌状态 (如 { resource_stress: 0.8 })
 * @returns {{ ok: boolean, requestId?: string, reason?: string, currentUsage?: object }}
 */
export function checkAndReserveBudget({
  db,
  taskType,
  model = 'default',
  estimatedInputTokens = 1000,
  estimatedOutputTokens = 500,
  config = {},
  endocrineState = null,
}) {
  if (!db) return { ok: false, reason: '数据库未就绪' }

  const cfg = { ...DEFAULT_BUDGET_CONFIG, ...config }

  // 联动内分泌：若 resource_stress > 0.7，预算上限折半
  let stressMultiplier = 1.0
  if (endocrineState && typeof endocrineState.resource_stress === 'number') {
    if (endocrineState.resource_stress > 0.8) {
      stressMultiplier = 0.5
    } else if (endocrineState.resource_stress > 0.6) {
      stressMultiplier = 0.75
    }
  }

  const effectiveMaxCallsHour = Math.max(1, Math.floor(cfg.max_calls_per_hour * stressMultiplier))
  const effectiveMaxCallsDay = Math.max(2, Math.floor(cfg.max_calls_per_day * stressMultiplier))
  const effectiveMaxTokensHour = Math.max(1000, Math.floor(cfg.max_tokens_per_hour * stressMultiplier))
  const effectiveMaxTokensDay = Math.max(5000, Math.floor(cfg.max_tokens_per_day * stressMultiplier))

  const now = Date.now()
  const { hourKey, dayKey } = getPeriodKeys(now)
  const estTotal = estimatedInputTokens + estimatedOutputTokens

  return tx(db, () => {
    // 读取或初始化小时和天账本
    const hourRow = db.prepare('SELECT * FROM token_budget_ledger WHERE period_key = ?').get(hourKey) || {
      calls_count: 0,
      total_tokens: 0,
      prompt_tokens: 0,
      completion_tokens: 0,
    }
    const dayRow = db.prepare('SELECT * FROM token_budget_ledger WHERE period_key = ?').get(dayKey) || {
      calls_count: 0,
      total_tokens: 0,
      prompt_tokens: 0,
      completion_tokens: 0,
    }

    // 检查小时限制
    if (hourRow.calls_count >= effectiveMaxCallsHour) {
      return {
        ok: false,
        reason: `触发小时调用次数上限（当前 ${hourRow.calls_count}/${effectiveMaxCallsHour} 次）`,
        hourUsage: hourRow,
        dayUsage: dayRow,
      }
    }
    if (hourRow.total_tokens + estTotal > effectiveMaxTokensHour) {
      return {
        ok: false,
        reason: `触发小时 Token 上限（当前 ${hourRow.total_tokens} + 预估 ${estTotal} > ${effectiveMaxTokensHour}）`,
        hourUsage: hourRow,
        dayUsage: dayRow,
      }
    }

    // 检查天限制
    if (dayRow.calls_count >= effectiveMaxCallsDay) {
      return {
        ok: false,
        reason: `触发每日调用次数上限（当前 ${dayRow.calls_count}/${effectiveMaxCallsDay} 次）`,
        hourUsage: hourRow,
        dayUsage: dayRow,
      }
    }
    if (dayRow.total_tokens + estTotal > effectiveMaxTokensDay) {
      return {
        ok: false,
        reason: `触发每日 Token 上限（当前 ${dayRow.total_tokens} + 预估 ${estTotal} > ${effectiveMaxTokensDay}）`,
        hourUsage: hourRow,
        dayUsage: dayRow,
      }
    }

    // 预留额度
    const requestId = `req_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`

    // 更新账本（预留增加调用次数和预估 tokens）
    db.prepare(`
      INSERT INTO token_budget_ledger (period_key, period_type, calls_count, prompt_tokens, completion_tokens, total_tokens, tokens_consumed, updated_at)
      VALUES (?, 'hour', 1, ?, ?, ?, ?, ?)
      ON CONFLICT(period_key) DO UPDATE SET
        calls_count = calls_count + 1,
        prompt_tokens = prompt_tokens + excluded.prompt_tokens,
        completion_tokens = completion_tokens + excluded.completion_tokens,
        total_tokens = total_tokens + excluded.total_tokens,
        tokens_consumed = tokens_consumed + excluded.total_tokens,
        updated_at = excluded.updated_at
    `).run(hourKey, estimatedInputTokens, estimatedOutputTokens, estTotal, estTotal, now)

    db.prepare(`
      INSERT INTO token_budget_ledger (period_key, period_type, calls_count, prompt_tokens, completion_tokens, total_tokens, tokens_consumed, updated_at)
      VALUES (?, 'day', 1, ?, ?, ?, ?, ?)
      ON CONFLICT(period_key) DO UPDATE SET
        calls_count = calls_count + 1,
        prompt_tokens = prompt_tokens + excluded.prompt_tokens,
        completion_tokens = completion_tokens + excluded.completion_tokens,
        total_tokens = total_tokens + excluded.total_tokens,
        tokens_consumed = tokens_consumed + excluded.total_tokens,
        updated_at = excluded.updated_at
    `).run(dayKey, estimatedInputTokens, estimatedOutputTokens, estTotal, estTotal, now)

    // 插入审计日志
    db.prepare(`
      INSERT INTO token_audit_log (
        request_id, task_type, trigger_type, model,
        estimated_prompt_tokens, estimated_completion_tokens,
        actual_prompt_tokens, actual_completion_tokens, total_tokens,
        status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, 'reserved', ?)
    `).run(requestId, taskType, taskType, model, estimatedInputTokens, estimatedOutputTokens, estTotal, now)

    return {
      ok: true,
      requestId,
      reservedTokens: estTotal,
      hourUsage: { ...hourRow, calls_count: hourRow.calls_count + 1, total_tokens: hourRow.total_tokens + estTotal },
      dayUsage: { ...dayRow, calls_count: dayRow.calls_count + 1, total_tokens: dayRow.total_tokens + estTotal },
    }
  })
}

/**
 * 实际用量对账与核销
 * @param {object} params
 * @param {import('better-sqlite3').Database} params.db
 * @param {string} params.requestId
 * @param {number} [params.actualPromptTokens]
 * @param {number} [params.actualCompletionTokens]
 * @param {boolean} [params.success=true]
 * @param {string} [params.error]
 */
export function reconcileBudget({
  db,
  requestId,
  actualPromptTokens = 0,
  actualCompletionTokens = 0,
  success = true,
  error = null,
}) {
  if (!db || !requestId) return

  const now = Date.now()
  const { hourKey, dayKey } = getPeriodKeys(now)

  tx(db, () => {
    const auditRow = db.prepare('SELECT * FROM token_audit_log WHERE request_id = ?').get(requestId)
    if (!auditRow) return

    const estPrompt = auditRow.estimated_prompt_tokens || 0
    const estComp = auditRow.estimated_completion_tokens || 0
    const estTotal = estPrompt + estComp

    let actPrompt = Number(actualPromptTokens) || 0
    let actComp = Number(actualCompletionTokens) || 0

    // 如果未提供实际 usage 且调用成功，采用保守预估；如果调用失败，实际为 0
    if (success && actPrompt === 0 && actComp === 0) {
      actPrompt = estPrompt
      actComp = estComp
    } else if (!success && actPrompt === 0 && actComp === 0) {
      actPrompt = 0
      actComp = 0
    }

    const actTotal = actPrompt + actComp
    const diffTotal = actTotal - estTotal
    const diffPrompt = actPrompt - estPrompt
    const diffComp = actComp - estComp

    // 差额多退少补调整账本
    if (diffTotal !== 0 || diffPrompt !== 0 || diffComp !== 0) {
      db.prepare(`
        UPDATE token_budget_ledger SET
          prompt_tokens = MAX(0, prompt_tokens + ?),
          completion_tokens = MAX(0, completion_tokens + ?),
          total_tokens = MAX(0, total_tokens + ?),
          updated_at = ?
        WHERE period_key = ?
      `).run(diffPrompt, diffComp, diffTotal, now, hourKey)

      db.prepare(`
        UPDATE token_budget_ledger SET
          prompt_tokens = MAX(0, prompt_tokens + ?),
          completion_tokens = MAX(0, completion_tokens + ?),
          total_tokens = MAX(0, total_tokens + ?),
          updated_at = ?
        WHERE period_key = ?
      `).run(diffPrompt, diffComp, diffTotal, now, dayKey)
    }

    // 更新审计日志
    db.prepare(`
      UPDATE token_audit_log SET
        actual_prompt_tokens = ?,
        actual_completion_tokens = ?,
        total_tokens = ?,
        status = ?,
        completed_at = ?
      WHERE request_id = ?
    `).run(actPrompt, actComp, actTotal, success ? 'completed' : 'failed', now, requestId)
  })
}

/** 查询当前预算与熔断状态 */
export function getBudgetStatus(db, config = {}, endocrineState = null) {
  if (!db) return { ok: false, reason: '数据库未就绪' }
  const cfg = { ...DEFAULT_BUDGET_CONFIG, ...config }
  const { hourKey, dayKey } = getPeriodKeys()

  let stressMultiplier = 1.0
  if (endocrineState && typeof endocrineState.resource_stress === 'number') {
    if (endocrineState.resource_stress > 0.8) stressMultiplier = 0.5
    else if (endocrineState.resource_stress > 0.6) stressMultiplier = 0.75
  }

  const effectiveMaxCallsHour = Math.max(1, Math.floor(cfg.max_calls_per_hour * stressMultiplier))
  const effectiveMaxCallsDay = Math.max(2, Math.floor(cfg.max_calls_per_day * stressMultiplier))
  const effectiveMaxTokensHour = Math.max(1000, Math.floor(cfg.max_tokens_per_hour * stressMultiplier))
  const effectiveMaxTokensDay = Math.max(5000, Math.floor(cfg.max_tokens_per_day * stressMultiplier))

  const hourRow = db.prepare('SELECT * FROM token_budget_ledger WHERE period_key = ?').get(hourKey) || {
    calls_count: 0,
    total_tokens: 0,
  }
  const dayRow = db.prepare('SELECT * FROM token_budget_ledger WHERE period_key = ?').get(dayKey) || {
    calls_count: 0,
    total_tokens: 0,
  }

  const isHourThrottled = hourRow.calls_count >= effectiveMaxCallsHour || hourRow.total_tokens >= effectiveMaxTokensHour
  const isDayThrottled = dayRow.calls_count >= effectiveMaxCallsDay || dayRow.total_tokens >= effectiveMaxTokensDay

  return {
    isCircuitBroken: isHourThrottled || isDayThrottled,
    hour: {
      period: hourKey,
      calls: hourRow.calls_count,
      maxCalls: effectiveMaxCallsHour,
      tokens: hourRow.total_tokens,
      maxTokens: effectiveMaxTokensHour,
      throttled: isHourThrottled,
    },
    day: {
      period: dayKey,
      calls: dayRow.calls_count,
      maxCalls: effectiveMaxCallsDay,
      tokens: dayRow.total_tokens,
      maxTokens: effectiveMaxTokensDay,
      throttled: isDayThrottled,
    },
    stressMultiplier,
  }
}
