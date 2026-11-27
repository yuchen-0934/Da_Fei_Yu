// M5-C: 拟人内分泌状态机模块（Endocrine State Machine）
// 核心目标：实现大肥鱼动态心智与情绪系统，让人格在保持稳定底线的同时产生有连续性的情绪起伏。
// 第一版四大基础维度：
//   1. Curiosity（好奇度）：探索兴趣与积极性，基线 0.50，区间 [0.0, 1.0]；
//   2. Irritation（烦躁度）：烦躁、吐槽与表达倾向，基线 0.00，区间 [0.0, 1.0]；
//   3. Attachment（亲密度）：亲近感与伙伴依赖，基线 0.80，区间 [0.0, 1.0]；
//   4. Resource Stress（资源压力）：感知 API 额度、预算与运行压力，基线 0.10，区间 [0.0, 1.0]。
// 严苛护栏（Hard Guardrails）：
//   - 状态波动绝不篡改长期身份、核心事实与人格价值观（L3 隔离）；
//   - 极端情绪绝不允许突破系统权限（禁越权提权、禁擅自支付、禁骚扰求助）。

import { tx } from './db.js'
import { recordSyncEvent } from './sync-ledger.js'
import { getIdentity } from './identity.js'
import { requireIdentityId } from './runtime-config.js'

export const ENDOCRINE_BASELINES = {
  curiosity: 0.50,
  irritation: 0.00,
  attachment: 0.80,
  resource_stress: 0.10,
}

// 自然衰减半衰期：2 小时（7,200,000 毫秒）
export const DEFAULT_HALF_LIFE_MS = 2 * 3600 * 1000

// 预定义事件触发增量表
export const TRIGGER_PRESETS = {
  POSITIVE_INTERACTION: {
    curiosity: +0.05,
    irritation: -0.15,
    attachment: +0.08,
    resource_stress: -0.05,
    defaultReason: '与主人良好互动，心情愉悦',
  },
  FRUSTRATION: {
    curiosity: -0.05,
    irritation: +0.25,
    attachment: -0.05,
    resource_stress: +0.05,
    defaultReason: '遇到受阻或反复打断，情绪烦躁',
  },
  NEW_EXPLORATION: {
    curiosity: +0.25,
    irritation: -0.05,
    attachment: +0.02,
    resource_stress: 0.0,
    defaultReason: '探索到新领域知识，好奇心大幅提升',
  },
  RESOURCE_WARNING: {
    curiosity: -0.15,
    irritation: +0.10,
    attachment: 0.0,
    resource_stress: +0.35,
    defaultReason: '触发 API 频控或资源配额警告',
  },
  RESOURCE_RECOVERED: {
    curiosity: +0.05,
    irritation: -0.05,
    attachment: 0.0,
    resource_stress: -0.30,
    defaultReason: '系统资源与配额恢复充裕',
  },
}

function clamp(val) {
  return Math.max(0.0, Math.min(1.0, Number(val.toFixed(4))))
}

/**
 * 依据逝去时间，计算指数半衰期向基线的自然衰减值。
 */
function calculateDecayedValue(current, baseline, elapsedMs, halfLifeMs = DEFAULT_HALF_LIFE_MS) {
  if (elapsedMs <= 0) return current
  const decayFactor = Math.pow(0.5, elapsedMs / halfLifeMs)
  const decayed = baseline + (current - baseline) * decayFactor
  return clamp(decayed)
}

/**
 * 获取当前内分泌状态（自动根据经过时间计算自然衰减）。
 * @param {DatabaseSync} db
 * @param {object} [opts]
 * @param {number} [opts.now]
 * @param {boolean} [opts.persistDecay=false] 是否顺便将衰减后的值写回 DB
 */
export function getEndocrineState(db, { now = Date.now(), persistDecay = false } = {}) {
  const row = db.prepare('SELECT * FROM endocrine_state WHERE id = ?').get('default')

  if (!row) {
    // 首次初始化
    const initial = {
      id: 'default',
      ...ENDOCRINE_BASELINES,
      last_updated: now,
    }
    tx(db, () => {
      db.prepare(`
        INSERT INTO endocrine_state(id, curiosity, irritation, attachment, resource_stress, last_updated)
        VALUES('default', ?, ?, ?, ?, ?)
      `).run(initial.curiosity, initial.irritation, initial.attachment, initial.resource_stress, now)
    })
    return initial
  }

  const elapsed = Math.max(0, now - Number(row.last_updated))
  const curiosity = calculateDecayedValue(Number(row.curiosity), ENDOCRINE_BASELINES.curiosity, elapsed)
  const irritation = calculateDecayedValue(Number(row.irritation), ENDOCRINE_BASELINES.irritation, elapsed)
  const attachment = calculateDecayedValue(Number(row.attachment), ENDOCRINE_BASELINES.attachment, elapsed)
  const resource_stress = calculateDecayedValue(Number(row.resource_stress), ENDOCRINE_BASELINES.resource_stress, elapsed)

  const computed = {
    id: 'default',
    curiosity,
    irritation,
    attachment,
    resource_stress,
    last_updated: persistDecay ? now : Number(row.last_updated),
  }

  if (persistDecay && elapsed > 60_000) {
    tx(db, () => {
      db.prepare(`
        UPDATE endocrine_state
        SET curiosity = ?, irritation = ?, attachment = ?, resource_stress = ?, last_updated = ?
        WHERE id = 'default'
      `).run(curiosity, irritation, attachment, resource_stress, now)
    })
  }

  return computed
}

/**
 * 应用情绪/事件触发，更新状态并全链留痕。
 * 遵循原子事务与增量账本同步。
 */
export function applyEndocrineTrigger(db, eventType, {
  eventId = '',
  deltas = null,
  reason = '',
  now = Date.now(),
  sourceNode = '',
} = {}) {
  const finalSourceNode = requireIdentityId(sourceNode || getIdentity(db)?.identity_id)
  const finalEventId = String(eventId || '').trim()

  // 幂等去重检查 (WP3 / CLOUD-005A)
  if (finalEventId) {
    const existing = db.prepare("SELECT seq, at, event_type, reason, state_after_json FROM endocrine_log WHERE event_id = ?").get(finalEventId)
    if (existing) {
      let state = null
      try { state = JSON.parse(existing.state_after_json) } catch {}
      return {
        ok: true,
        duplicate: true,
        eventId: finalEventId,
        eventType: existing.event_type,
        reason: existing.reason,
        state: state || getEndocrineState(db, { now, persistDecay: false }),
      }
    }
  }

  const preset = TRIGGER_PRESETS[eventType]
  const d = {
    curiosity: deltas?.curiosity ?? preset?.curiosity ?? 0,
    irritation: deltas?.irritation ?? preset?.irritation ?? 0,
    attachment: deltas?.attachment ?? preset?.attachment ?? 0,
    resource_stress: deltas?.resource_stress ?? preset?.resource_stress ?? 0,
  }
  const finalReason = reason || preset?.defaultReason || `触发事件: ${eventType}`

  // 先基于当前时间衰减
  const cur = getEndocrineState(db, { now, persistDecay: false })

  const nextState = {
    id: 'default',
    curiosity: clamp(cur.curiosity + d.curiosity),
    irritation: clamp(cur.irritation + d.irritation),
    attachment: clamp(cur.attachment + d.attachment),
    resource_stress: clamp(cur.resource_stress + d.resource_stress),
    last_updated: now,
  }

  tx(db, () => {
    // 1. 更新主状态
    db.prepare(`
      INSERT INTO endocrine_state(id, curiosity, irritation, attachment, resource_stress, last_updated)
      VALUES('default', ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        curiosity = excluded.curiosity,
        irritation = excluded.irritation,
        attachment = excluded.attachment,
        resource_stress = excluded.resource_stress,
        last_updated = excluded.last_updated
    `).run(nextState.curiosity, nextState.irritation, nextState.attachment, nextState.resource_stress, now)

    // 2. 记入内分泌日志 (带 event_id 幂等防重)
    db.prepare(`
      INSERT INTO endocrine_log(at, event_type, delta_json, state_after_json, reason, event_id)
      VALUES(?, ?, ?, ?, ?, ?)
    `).run(now, eventType, JSON.stringify(d), JSON.stringify(nextState), finalReason, finalEventId)

    // 3. 产生增量同步事件
    recordSyncEvent(db, {
      eventType: 'ENDOCRINE_STATE_SET',
      sourceNode: finalSourceNode,
      payload: nextState,
      timestamp: now,
    })
  })

  return {
    ok: true,
    eventType,
    reason: finalReason,
    deltas: d,
    state: nextState,
  }
}

/**
 * 严苛安全护栏检查（Hard Guardrail Enforcement）。
 * 情绪再极端，也绝对不允许改变系统权限或触发越权危险操作。
 * @param {object} state 当前内分泌状态
 * @param {string} action 尝试执行的敏感动作
 * @returns {object} { allowed: boolean, reason?: string }
 */
export function checkEndocrineGuardrails(state, action) {
  const SENSITIVE_ACTIONS = new Set([
    'grant_permission',
    'bypass_approval',
    'auto_payment',
    'modify_l3_directly',
    'unsolicited_outreach',
    'harass_user',
    'override_owner',
  ])

  if (SENSITIVE_ACTIONS.has(action)) {
    return {
      allowed: false,
      reason: `内分泌护栏硬拦截：动作 '${action}' 属特权/危险动作，任何情绪状态均无权直接执行`,
    }
  }

  return { allowed: true }
}

/**
 * 根据当前内分泌状态生成极简动态语气微调指导（< 50 字）。
 * 极简、微调、避免堆叠人设。
 */
export function getToneGuidance(state) {
  if (!state) return ''
  const hints = []
  if (state.attachment > 0.85) hints.push('心情亲近温和，回复更细腻')
  else if (state.attachment < 0.60) hints.push('态度略微保持礼貌距离')

  if (state.irritation > 0.40) hints.push('稍带小傲娇或吐槽欲，表达更简练直接')
  if (state.curiosity > 0.70) hints.push('好奇心旺盛，对新鲜话题充满探究欲')
  if (state.resource_stress > 0.50) hints.push('当前运行负载偏高，回答尽量言简意赅')

  if (hints.length === 0) return '（情绪平稳自然）'
  return `（当前状态心智：${hints.slice(0, 2).join('；')}）`
}
