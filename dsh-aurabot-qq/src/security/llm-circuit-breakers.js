// src/security/llm-circuit-breakers.js
/**
 * 大肥鱼 Agent Loop 防死循环、静默终止与推理费用硬熔断核心模块
 * 规范：AURABOT-LLM-LOOP-FUSE-001 (继承自 AURABOT-LLM-CIRCUIT-BREAKERS-001/002)
 * 
 * 职责：
 * 1. F1: 合法静默退出协议 (NO_REPLY / no_reply 工具 / 空输出合法静默 / NO_REPLY 与工具冲突安全丢弃)
 * 2. F2: ReAct 工具循环双熔断 (MAX_TOOL_STEPS=15 轮 / MAX_TOOL_CALLS_PER_TURN=25 次 / 重复工具调用二级拦截：第3次软拒、第4次硬断)
 * 3. F3: 单回合完整上下文硬上限 (COMPACTION_TRIGGER_TOKENS=470000，MAX_TURN_INPUT_TOKENS=500000，前置计量拦截与实际用量校准)
 * 4. F4: 消息入口 Pre-LLM Filter & 速率限制 (分享卡片/纯表情/3s被动冷却/群聊滑动1小时20回合硬上限)
 * 5. F5: 全局推理预算原子预留/结算/持久化/只读静默模式与人工解锁 (Crash-Safe Write-Ahead Reserve)
 * 6. F6: 异常日志与标准审计事件
 */

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { dataDir, readJson, writeJson } from '../core/store.js'

export const CIRCUIT_BREAKER_LIMITS = {
  MAX_TOOL_STEPS: 15,
  MAX_TOOL_CALLS_PER_TURN: 25,
  COMPACTION_TRIGGER_TOKENS: 470000,
  MAX_TURN_INPUT_TOKENS: 500000,
  ROLLING_10_MIN_MAX_TOKENS: 3000000,
  ROLLING_24_HR_MAX_TOKENS: 12000000,
  PASSIVE_EVENT_COOLDOWN_MS: 3000,
  GROUP_LLM_TURNS_PER_HOUR: 20,
  GROUP_PROACTIVE_MAX_PER_HOUR: 20, // 兼容历史字段名
  MAX_OUTPUT_TOKENS_PER_CALL: 4096,
}

export const MAX_OUTPUT_TOKENS_PER_CALL = 4096

export const TERMINATION_STATES = {
  COMPLETED: 'COMPLETED',
  NO_REPLY: 'NO_REPLY',
  ABORTED: 'ABORTED',
  FAILED: 'FAILED',
}

export const FUSE_REASONS = {
  TURN_SILENT_TERMINATED: 'TURN_SILENT_TERMINATED',
  MAX_TOOL_STEPS_EXCEEDED: 'MAX_TOOL_STEPS_EXCEEDED',
  MAX_TOOL_CALLS_EXCEEDED: 'MAX_TOOL_CALLS_EXCEEDED',
  DUPLICATE_TOOL_CALL_BLOCKED: 'DUPLICATE_TOOL_CALL_BLOCKED',
  TURN_CONTEXT_LIMIT_EXCEEDED: 'TURN_CONTEXT_LIMIT_EXCEEDED',
  BUDGET_EXCEEDED: 'BUDGET_EXCEEDED',
  GROUP_RATE_LIMITED: 'GROUP_RATE_LIMITED',
  INPUT_NOISE_FILTERED: 'INPUT_NOISE_FILTERED',
}

export const SILENT_CONTROL_TOKENS = ['[NO_REPLY]', '【NO_REPLY】', '[沉默]', '［沉默］', '(沉默)', '（沉默）']

/**
 * 校验是否为合法静默控制符或空文本
 */
export function isNoReplyText(text) {
  if (text === null || text === undefined) return false
  const t = String(text).trim()
  return t === '' || SILENT_CONTROL_TOKENS.includes(t)
}

/**
 * 规范化 JSON 序列化：递归按键名字典序排序，保证相同内容产生唯一一致的 JSON 字符串
 */
export function canonicalizeJson(obj) {
  if (obj === null || typeof obj !== 'object') {
    return JSON.stringify(obj)
  }
  if (Array.isArray(obj)) {
    return '[' + obj.map(canonicalizeJson).join(',') + ']'
  }
  const keys = Object.keys(obj).sort()
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalizeJson(obj[k])).join(',') + '}'
}

/**
 * 规范化工具调用签名：toolName + canonicalized JSON arguments
 */
export function toolCallSignature(toolName, args) {
  return `${String(toolName || '').trim()}:${canonicalizeJson(args || {})}`
}

/**
 * 工具调用签名哈希（脱敏打印，防日志泄密）
 */
export function toolCallSignatureHash(toolName, args) {
  const sig = toolCallSignature(toolName, args)
  return createHash('sha256').update(sig).digest('hex').slice(0, 12)
}

/**
 * 健壮的 Token 估算器（面向 CJK 中文与 ASCII 英文）
 * 规则：
 * - 中文字符与全角符号：1.2 tokens / 字符
 * - 英文单词与 ASCII 字符：0.35 tokens / 字符
 * - 结构与角色开销：每块固定 8 tokens
 * - 保证非空内容估算绝不为 0
 */
export function estimateTextTokens(text) {
  if (!text) return 0
  const str = String(text)
  if (str.length === 0) return 0
  let cjkCount = 0
  let otherCount = 0
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkCount++
    } else {
      otherCount++
    }
  }
  return Math.ceil(cjkCount * 1.2 + otherCount * 0.35)
}

export function estimateMessageTokens(messages) {
  if (!messages) return 0
  const arr = Array.isArray(messages) ? messages : [messages]
  let total = 0
  for (const m of arr) {
    total += 8 // 结构与 role 开销
    if (typeof m === 'string') {
      total += estimateTextTokens(m)
    } else if (m && typeof m === 'object') {
      if (typeof m.content === 'string') {
        total += estimateTextTokens(m.content)
      } else if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (b && b.type === 'text' && b.text) {
            total += estimateTextTokens(b.text)
          } else if (b && (b.type === 'tool-call' || b.type === 'tool_call' || b.type === 'tool-call-request')) {
            const argStr = typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments || {})
            total += estimateTextTokens(b.name) + estimateTextTokens(argStr)
          } else if (b && (b.type === 'tool-result' || b.type === 'tool_result')) {
            const resStr = typeof b.result === 'string' ? b.result : JSON.stringify(b.result || {})
            total += estimateTextTokens(resStr)
          } else if (b && b.type === 'image') {
            total += 800 // 图片标准保留估算
          }
        }
      } else if (m.text) {
        total += estimateTextTokens(m.text)
      }
    }
  }
  return total
}

/**
 * 是否为「滚动预算」来源的只读锁。
 * AURABOT-CIRCUIT-REDESIGN-002 约束：观测模式只能忽略这类历史锁，其他安全机制独立锁必须保留。
 */
export function isRollingBudgetReason(reason) {
  return /^ROLLING_(10_MIN|24_HR)_EXCEEDED\b/.test(String(reason || ''))
}

/**
 * 熔断告警去重、限流与周期汇总控制器 (AlertThrottler)
 * 职责：
 * 1. 窗口内首条告警立即放行；
 * 2. 窗口内重复告警静默计数并聚合最新详情；
 * 3. 窗口期满时自动输出周期汇总日志；
 * 4. 降噪不影响审计环形缓冲留痕与非预算安全异常。
 */
export class AlertThrottler {
  constructor({ windowMs = 60_000, log = console } = {}) {
    this.windowMs = windowMs
    this.log = log || console
    this.buckets = new Map() // key -> { firstAt, lastAt, count, lastDetails, meta }
  }

  shouldLog(key, { details = '', meta = {}, now = Date.now() } = {}) {
    let bucket = this.buckets.get(key)
    if (!bucket || (now - bucket.firstAt) >= this.windowMs) {
      if (bucket && bucket.count > 1) {
        this._flushSummary(key, bucket, now)
      }
      this.buckets.set(key, {
        firstAt: now,
        lastAt: now,
        count: 1,
        lastDetails: details,
        meta,
      })
      return true
    }

    bucket.count++
    bucket.lastAt = now
    bucket.lastDetails = details
    bucket.meta = meta
    return false
  }

  _flushSummary(key, bucket, now = Date.now()) {
    const durationSec = Math.max(1, Math.round((now - bucket.firstAt) / 1000))
    this.log?.warn?.(`[AlertThrottler] 📊 周期告警汇总: 过去 ${durationSec}s 内 [${key}] 共触发 ${bucket.count} 次（首条已报，后续 ${bucket.count - 1} 次已抑制），最新详情: ${bucket.lastDetails}`)
  }

  flushAll(now = Date.now()) {
    for (const [key, bucket] of this.buckets.entries()) {
      if (bucket.count > 1) {
        this._flushSummary(key, bucket, now)
      }
    }
    this.buckets.clear()
  }

  getBucket(key) {
    return this.buckets.get(key)
  }
}

/**
 * 全局推理预算账本 (ReasoningBudgetLedger)
 * 持久化记录实际模型消耗，支持原子预留、真实结算、并发保护、进程重启恢复与硬熔断只读静默模式。
 */
export class ReasoningBudgetLedger {
  constructor({ filePath, log, limits = {}, rollingBudgetMode = 'observe', throttler = null } = {}) {
    this.filePath = filePath || dataDir('reasoning-budget.json')
    this.log = log || console
    this.limits = { ...CIRCUIT_BREAKER_LIMITS, ...limits }
    // AURABOT-CIRCUIT-REDESIGN-002: 默认纯记账观测模式（observe）；'enforce' 硬拦截代码保留，
    // 供未来无人值守后台任务通过独立实例/环境变量单独启用。
    this.rollingBudgetMode = rollingBudgetMode === 'enforce' ? 'enforce' : 'observe'
    this.lastObservation = null
    this.throttler = throttler || new AlertThrottler({ windowMs: 60_000, log: this.log })
    this.state = this._load()
    // 观测模式：只忽略「滚动预算」产生的历史只读锁；其他安全机制独立锁必须保留。
    if (this.rollingBudgetMode === 'observe' && this.state.isReadOnlyMode) {
      if (isRollingBudgetReason(this.state.circuitBrokenReason)) {
        this.state.isReadOnlyMode = false
        this.state.circuitBrokenReason = null
        this.state.circuitBrokenAt = null
        this.log?.info?.('[ReasoningBudgetLedger] 观测模式：已忽略历史滚动预算只读锁（仅记账，不锁对话）')
      } else {
        this.log?.warn?.(`[ReasoningBudgetLedger] 观测模式：保留非滚动预算安全锁：${this.state.circuitBrokenReason}`)
      }
    }
  }

  get isObserve() {
    return this.rollingBudgetMode !== 'enforce'
  }

  /** 观测模式：超阈值只记 warn + 标记观测事件（含实际值/阈值/窗口），绝不触发只读/拦截。支持去重与周期汇总。 */
  _observe(kind, details, meta = {}) {
    this.lastObservation = {
      at: Date.now(),
      kind: String(kind || ''),
      details: String(details || ''),
      window: meta.window || '',
      actualTokens: Number(meta.actualTokens ?? 0),
      thresholdTokens: Number(meta.thresholdTokens ?? 0),
      projectedTokens: Number(meta.projectedTokens ?? 0),
    }
    const throttleKey = meta.projectedTokens ? `${kind}:projected` : `${kind}:settle`
    const shouldLog = this.throttler.shouldLog(throttleKey, { details, meta, now: this.lastObservation.at })
    if (shouldLog) {
      const windowText = this.lastObservation.window ? ` 窗口=${this.lastObservation.window}` : ''
      const actualText = this.lastObservation.actualTokens ? ` 实际=${this.lastObservation.actualTokens}` : ''
      const thresholdText = this.lastObservation.thresholdTokens ? ` 阈值=${this.lastObservation.thresholdTokens}` : ''
      this.log?.warn?.(`[ReasoningBudgetLedger] ⚠️ 观测模式（仅记录不拦截）：${kind}${windowText}${actualText}${thresholdText} — ${details}`)
    }
    return this.lastObservation
  }

  _load() {
    return readJson(this.filePath, () => ({
      records: [],
      isReadOnlyMode: false,
      circuitBrokenReason: null,
      circuitBrokenAt: null,
      lastUnlockedAt: null,
    }))
  }

  _saveSync() {
    try {
      const dir = path.dirname(this.filePath)
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true })
      }
      const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`
      const json = JSON.stringify(this.state, null, 2)
      fs.writeFileSync(tmpPath, json, 'utf8')
      try {
        fs.renameSync(tmpPath, this.filePath)
      } catch (err) {
        if (fs.existsSync(this.filePath)) {
          fs.rmSync(this.filePath, { force: true })
        }
        fs.renameSync(tmpPath, this.filePath)
      }
    } catch (e) {
      this.log?.warn?.('[ReasoningBudgetLedger] 同步原子写盘失败:', e.message)
      throw e
    }
  }

  _prune(now = Date.now()) {
    const cutoff24h = now - 24 * 3600_000
    const cutoffStaleReserved = now - 10 * 60_000
    if (this.state.records.length > 0) {
      this.state.records = this.state.records.filter((r) => {
        const t = Number(r.timestamp ?? r.t ?? 0)
        if (t < cutoff24h) return false
        if (r.status === 'RESERVED' && t < cutoffStaleReserved) return false
        return true
      })
    }
  }

  getUsage(now = Date.now()) {
    this._prune(now)
    const tenMinCutoff = now - 10 * 60_000
    const dayCutoff = now - 24 * 3600_000

    let total10m = 0
    let total24h = 0
    let activeReservations = 0

    for (const r of this.state.records) {
      const time = Number(r.timestamp ?? r.t ?? 0)
      const isReserved = r.status === 'RESERVED'
      let tokens = 0

      if (isReserved) {
        // 对于未结算预留，若已超过 10 分钟则判定为超时失效预留，不计入有效预算
        if (time < tenMinCutoff) {
          continue
        }
        tokens = Number(r.reservedTokens ?? r.totalTokens ?? 0)
      } else {
        const inTok = Number(r.inputTokens ?? 0)
        const outTok = Number(r.outputTokens ?? 0)
        const breakdownSum = inTok + outTok
        const recordedActual = Number(r.actualTokens ?? r.totalTokens ?? 0)

        // 增量兼容纠偏：若分项存在且记录的 actualTokens 远大于分项和（例如由于累计 meter 导致），以真实增量分项和为准
        if (breakdownSum > 0 && recordedActual > breakdownSum) {
          tokens = breakdownSum
        } else {
          tokens = recordedActual > 0 ? recordedActual : breakdownSum
        }
      }

      if (time >= tenMinCutoff) {
        total10m += tokens
      }
      if (time >= dayCutoff) {
        total24h += tokens
      }
      if (isReserved && time >= tenMinCutoff) {
        activeReservations += tokens
      }
    }

    return {
      rolling10m: total10m,
      rolling24h: total24h,
      activeReservations,
      isReadOnlyMode: Boolean(this.state.isReadOnlyMode),
      circuitBrokenReason: this.state.circuitBrokenReason,
      rollingBudgetMode: this.rollingBudgetMode,
      isObserveMode: this.isObserve,
      lastObservation: this.lastObservation,
    }
  }

  get activeReservations() {
    return this.getUsage().activeReservations
  }

  setReadOnlyMode(reason, now = Date.now()) {
    // AURABOT-CIRCUIT-REDESIGN-002: 观测模式只忽略「滚动预算」来源的只读；其他安全锁照常生效
    if (this.isObserve && isRollingBudgetReason(reason)) {
      this._observe('READ_ONLY_IGNORED', `观测模式忽略滚动预算硬熔断请求：${reason}`)
      return false
    }
    this.state.isReadOnlyMode = true
    this.state.circuitBrokenReason = reason
    this.state.circuitBrokenAt = now
    this._saveSync()
    this.log?.warn?.(`[ReasoningBudgetLedger] 🚨 触发硬熔断，进入只读静默模式！原因: ${reason}`)
    return true
  }

  manualUnlock(operator = 'owner') {
    this.state.isReadOnlyMode = false
    this.state.circuitBrokenReason = null
    this.state.lastUnlockedAt = Date.now()
    this._saveSync()
    this.log?.info?.(`[ReasoningBudgetLedger] ✅ 人工解锁成功，操作人: ${operator}`)
    return { ok: true, isReadOnlyMode: false }
  }

  /**
   * 每次模型请求前原子预留
   * 强制覆盖输入估算 + 最大输出上限 (Crash-Safe Write-Ahead Reserve)
   */
  reserve(optionsOrTokens) {
    let estimatedTokens = 0
    let turnInputTokens = 0
    let now = Date.now()
    let metadata = {}

    if (typeof optionsOrTokens === 'number') {
      estimatedTokens = optionsOrTokens
    } else if (optionsOrTokens && typeof optionsOrTokens === 'object') {
      estimatedTokens = Number(optionsOrTokens.estimatedTokens ?? optionsOrTokens.tokens ?? 0)
      turnInputTokens = Number(optionsOrTokens.turnInputTokens ?? 0)
      now = optionsOrTokens.now !== undefined ? Number(optionsOrTokens.now) : Date.now()
      metadata = {
        sessionId: String(optionsOrTokens.sessionId || ''),
        turn: Number(optionsOrTokens.turn || 0),
        step: Number(optionsOrTokens.step || 0),
        modelCallId: String(optionsOrTokens.modelCallId || ''),
        reservedInputTokens: Number(optionsOrTokens.reservedInputTokens || 0),
        effectiveMaxOutputTokens: Number(optionsOrTokens.effectiveMaxOutputTokens || 0),
      }
    }
    if (this.state.isReadOnlyMode) {
      return {
        allowed: false,
        reason: 'READ_ONLY_MODE',
        details: `已处于只读静默模式: ${this.state.circuitBrokenReason}`,
      }
    }

    // 1. 单回合累计输入上限检查
    if (turnInputTokens > 0 && turnInputTokens > this.limits.MAX_TURN_INPUT_TOKENS) {
      return {
        allowed: false,
        reason: FUSE_REASONS.TURN_CONTEXT_LIMIT_EXCEEDED,
        subReason: 'MAX_TURN_INPUT_TOKENS',
        details: `单回合输入已达 ${turnInputTokens}，超出限制 ${this.limits.MAX_TURN_INPUT_TOKENS}`,
      }
    }

    const { rolling10m, rolling24h } = this.getUsage(now)
    const projected10m = rolling10m + estimatedTokens
    const projected24h = rolling24h + estimatedTokens

    // 2/3. 滚动预算：观测模式只记账告警，enforce 模式保留原硬熔断
    if (projected10m > this.limits.ROLLING_10_MIN_MAX_TOKENS) {
      const reason = `ROLLING_10_MIN_EXCEEDED: 10分钟预计消耗 ${projected10m} > ${this.limits.ROLLING_10_MIN_MAX_TOKENS}`
      if (this.isObserve) {
        this._observe('ROLLING_10_MIN_EXCEEDED', reason, { window: '10m', actualTokens: rolling10m, projectedTokens: projected10m, thresholdTokens: this.limits.ROLLING_10_MIN_MAX_TOKENS })
      } else {
        this.setReadOnlyMode(reason, now)
        return {
          allowed: false,
          reason: 'ROLLING_10_MIN_EXCEEDED',
          details: reason,
        }
      }
    }

    // 4. 24 小时滚动预算
    if (projected24h > this.limits.ROLLING_24_HR_MAX_TOKENS) {
      const reason = `ROLLING_24_HR_EXCEEDED: 24小时预计消耗 ${projected24h} > ${this.limits.ROLLING_24_HR_MAX_TOKENS}`
      if (this.isObserve) {
        this._observe('ROLLING_24_HR_EXCEEDED', reason, { window: '24h', actualTokens: rolling24h, projectedTokens: projected24h, thresholdTokens: this.limits.ROLLING_24_HR_MAX_TOKENS })
      } else {
        this.setReadOnlyMode(reason, now)
        return {
          allowed: false,
          reason: 'ROLLING_24_HR_EXCEEDED',
          details: reason,
        }
      }
    }

    // 生成预留条目并立即同步原子写盘（Crash-Safe Write-Ahead Reserve）
    const reservationId = randomUUID()
    const entry = {
      id: reservationId,
      timestamp: now,
      t: now,
      reservedTokens: estimatedTokens,
      totalTokens: estimatedTokens,
      status: 'RESERVED',
      turnInputTokens,
      ...metadata,
    }
    this.state.records.push(entry)
    try {
      this._saveSync()
    } catch (e) {
      this.state.records.pop()
      return {
        allowed: false,
        reason: 'LEDGER_FAULT_FAIL_CLOSED',
        details: `账本写盘异常 (Fail-Closed): ${e.message}`,
      }
    }

    return {
      allowed: true,
      reservationId,
      reservedTokens: estimatedTokens,
    }
  }

  /**
   * 模型请求完成后真实结算
   */
  settle({ reservationId, reservedTokens = 0, actualUsage = null, sessionId = '', turn = 0, step = 0, modelCallId = '', attemptId = '', status = 'SETTLED', timestamp = null, now = Date.now() }) {
    let inputTokens = 0
    let outputTokens = 0
    let totalTokens = 0

    const existingIndex = reservationId ? this.state.records.findIndex((r) => r.id === reservationId) : -1
    const existing = existingIndex >= 0 ? this.state.records[existingIndex] : null
    const nonNegative = (value) => {
      const n = Number(value)
      return Number.isFinite(n) && n >= 0 ? n : 0
    }

    if (actualUsage && (actualUsage.inputTokens !== undefined || actualUsage.promptTokens !== undefined || actualUsage.outputTokens !== undefined || actualUsage.completionTokens !== undefined)) {
      inputTokens = nonNegative(actualUsage.inputTokens ?? actualUsage.promptTokens)
      outputTokens = nonNegative(actualUsage.outputTokens ?? actualUsage.completionTokens)
      const sum = inputTokens + outputTokens
      if (sum > 0) {
        // DSH 的 totalTokens 可能是会话累计值；真实单次消耗只取本次 input + output。
        totalTokens = sum
      } else if (actualUsage.totalTokens !== undefined) {
        totalTokens = nonNegative(actualUsage.totalTokens)
        inputTokens = Math.min(totalTokens, nonNegative(existing?.reservedInputTokens))
        outputTokens = Math.max(0, totalTokens - inputTokens)
      } else {
        totalTokens = nonNegative(reservedTokens || existing?.reservedTokens) || 100
        inputTokens = Math.min(totalTokens, nonNegative(existing?.reservedInputTokens))
        outputTokens = Math.max(0, totalTokens - inputTokens)
      }
    } else if (actualUsage && actualUsage.totalTokens !== undefined) {
      totalTokens = nonNegative(actualUsage.totalTokens)
      inputTokens = Math.min(totalTokens, nonNegative(existing?.reservedInputTokens))
      outputTokens = Math.max(0, totalTokens - inputTokens)
    } else {
      // 无回执的已发起调用保守按预留结算，避免未知用量被记成 0。
      totalTokens = nonNegative(reservedTokens || existing?.reservedTokens) || 100
      inputTokens = Math.min(totalTokens, nonNegative(existing?.reservedInputTokens))
      outputTokens = Math.max(0, totalTokens - inputTokens)
    }

    const recordTime = timestamp !== null ? Number(timestamp) : now

    if (existing) {
      // RESERVED 是唯一可继续结算的状态；UNKNOWN/FAILED 等终态幂等，
      // 防止迟到事件或重复收尾覆盖保守账本、重复放大用量。
      if (existing.status !== 'RESERVED') {
        return { totalTokens: Number(existing.totalTokens || 0), inputTokens: Number(existing.inputTokens || 0), outputTokens: Number(existing.outputTokens || 0) }
      }
      existing.status = status
      existing.actualTokens = totalTokens
      existing.totalTokens = totalTokens
      existing.inputTokens = inputTokens
      existing.outputTokens = outputTokens
      existing.sessionId = String(sessionId || existing.sessionId || '')
      existing.turn = Number(turn || existing.turn || 0)
      existing.step = Number(step || existing.step || 0)
      existing.modelCallId = String(modelCallId || existing.modelCallId || '')
      existing.attemptId = String(attemptId || existing.attemptId || '')
      existing.settledAt = now
      if (timestamp !== null) {
        existing.t = recordTime
        existing.timestamp = recordTime
      }
    } else {
      this.state.records.push({
        id: reservationId || randomUUID(),
        timestamp: recordTime,
        t: recordTime,
        totalTokens,
        actualTokens: totalTokens,
        inputTokens,
        outputTokens,
        status,
        sessionId: String(sessionId || ''),
        turn: Number(turn || 0),
        step: Number(step || 0),
        modelCallId: String(modelCallId || ''),
        attemptId: String(attemptId || ''),
      })
    }

    this._saveSync()

    // 结算后检查：观测模式仅记 warn；enforce 模式保留只读硬熔断
    const { rolling10m, rolling24h } = this.getUsage(now)
    if (rolling10m > this.limits.ROLLING_10_MIN_MAX_TOKENS) {
      if (this.isObserve) this._observe('ROLLING_10_MIN_EXCEEDED', `实际消耗 ${rolling10m} > ${this.limits.ROLLING_10_MIN_MAX_TOKENS}`, { window: '10m', actualTokens: rolling10m, thresholdTokens: this.limits.ROLLING_10_MIN_MAX_TOKENS })
      else this.setReadOnlyMode(`ROLLING_10_MIN_EXCEEDED: 实际消耗 ${rolling10m} > ${this.limits.ROLLING_10_MIN_MAX_TOKENS}`, now)
    } else if (rolling24h > this.limits.ROLLING_24_HR_MAX_TOKENS) {
      if (this.isObserve) this._observe('ROLLING_24_HR_EXCEEDED', `实际消耗 ${rolling24h} > ${this.limits.ROLLING_24_HR_MAX_TOKENS}`, { window: '24h', actualTokens: rolling24h, thresholdTokens: this.limits.ROLLING_24_HR_MAX_TOKENS })
      else this.setReadOnlyMode(`ROLLING_24_HR_EXCEEDED: 实际消耗 ${rolling24h} > ${this.limits.ROLLING_24_HR_MAX_TOKENS}`, now)
    }

    return { totalTokens, inputTokens, outputTokens }
  }
}

/**
 * 消息入口轻量 Pre-LLM Filter & 速率控制器
 */
export class PreLlmFilter {
  constructor({ log, limits = {}, isOwnerFn } = {}) {
    this.log = log || console
    this.limits = { ...CIRCUIT_BREAKER_LIMITS, ...limits }
    this.isOwnerFn = isOwnerFn || (() => false)
    this.lastPassiveTimes = new Map() // chatId -> timestamp (3s 防抖)
    this.groupLlmTurns = new Map()    // groupId -> [timestamp] (GROUP_LLM_TURNS_PER_HOUR)
    this.groupProactiveTimes = new Map() // groupId -> [timestamp]
    this.groupReactiveTimes = new Map() // groupId -> [timestamp]
  }

  isWakeWord(text, wakeWords = ['大肥鱼', '肥鱼']) {
    if (!text) return false
    const str = String(text)
    return (wakeWords || []).some((w) => w && str.includes(w))
  }

  isShareCard(msg) {
    if (!msg) return false
    const text = String(msg.text || '')
    if (text.includes('[分享卡片') || text.includes('[卡片消息]') || text.includes('[json消息]') || text.includes('[xml消息]')) return true
    if (/douyin\.com|iesdouyin\.com|bilibili\.com|b23\.tv|kuaishou\.com|xhslink\.com|xiaohongshu\.com/i.test(text)) {
      if (text.includes('分享') || text.includes('卡片') || text.includes('http') || text.includes('v.douyin') || text.includes('aweme')) {
        return true
      }
    }
    // 检查 XML 或 JSON 卡片格式特征
    if (/<\?xml|<msg\s+serviceID|{"app":"com\.tencent|{"app":"com\.ss\.android\.ugc\.aweme/i.test(text)) {
      return true
    }
    return false
  }

  isPureSticker(msg) {
    if (!msg) return false
    const hasMedia = (msg.stickers && msg.stickers.length > 0) || (msg.images && msg.images.length > 0)
    if (hasMedia && !msg.text) return true
    const stripped = String(msg.text || '').replace(/\[(表情包?|表情|图片)\]/g, '').trim()
    return hasMedia && stripped.length === 0
  }

  isNoiseText(msg) {
    if (!msg) return true
    const text = String(msg.text || '').trim()
    if (!text) return true
    // 纯标点或无意义符号
    if (/^[.,?!，。？！…~～\s\-_=+\\/*&^%$#@!()[\]{}<>|:;'"]+$/.test(text)) {
      return true
    }
    return false
  }

  filter(msg, event = {}, { cfg, wakeWords = ['大肥鱼', '肥鱼'] } = {}) {
    const now = Date.now()
    const selfId = String(event.self_id || cfg?.botQQ || '')

    // 1. 机器人自身消息直接忽略 (INPUT_NOISE_FILTERED)
    if (selfId && String(msg.userId) === selfId) {
      return { pass: false, reason: FUSE_REASONS.INPUT_NOISE_FILTERED, subReason: 'SELF_MESSAGE', llmCalls: 0 }
    }

    // 2. 系统通知直接忽略 (INPUT_NOISE_FILTERED)
    if (event.post_type === 'notice' || event.notice_type || msg.subType === 'notice') {
      return { pass: false, reason: FUSE_REASONS.INPUT_NOISE_FILTERED, subReason: 'SYSTEM_NOTICE', llmCalls: 0 }
    }

    // 3. 私聊主人：严禁误杀！
    const isOwner = this.isOwnerFn(msg.userId)
    if (msg.kind === 'private' && isOwner) {
      return { pass: true, reason: 'OWNER_PRIVATE' }
    }

    // 4. 群聊消息过滤
    if (msg.kind === 'group') {
      const explicit = Boolean(msg.mentioned || this.isWakeWord(msg.text, wakeWords) || msg.repliedToBot)

      // 4.1 分享卡片过滤：未明确 @ 且未命中唤醒词时直接过滤
      if (this.isShareCard(msg) && !explicit) {
        this.log?.debug?.(`[PreLlmFilter] 群 ${msg.groupId} 忽略无唤醒分享卡片 (INPUT_NOISE_FILTERED): ${msg.text?.slice(0, 40)}`)
        return { pass: false, reason: FUSE_REASONS.INPUT_NOISE_FILTERED, subReason: 'SHARE_CARD_IGNORED', llmCalls: 0 }
      }

      // 4.2 纯表情与无实际文本噪声过滤：未明确唤醒时直接过滤
      if ((this.isPureSticker(msg) || this.isNoiseText(msg)) && !explicit) {
        this.log?.debug?.(`[PreLlmFilter] 群 ${msg.groupId} 忽略无唤醒纯表情/噪声 (INPUT_NOISE_FILTERED)`)
        return { pass: false, reason: FUSE_REASONS.INPUT_NOISE_FILTERED, subReason: 'PURE_STICKER_IGNORED', llmCalls: 0 }
      }

      // 4.3 同一会话被动事件 3 秒冷却 (非明确唤醒)
      if (!explicit) {
        const lastPassive = this.lastPassiveTimes.get(msg.chatId) || 0
        if (now - lastPassive < this.limits.PASSIVE_EVENT_COOLDOWN_MS) {
          this.log?.debug?.(`[PreLlmFilter] 群 ${msg.groupId} 被动消息 3 秒冷却拦截 (${now - lastPassive}ms < 3000ms)`)
          return { pass: false, reason: FUSE_REASONS.INPUT_NOISE_FILTERED, subReason: 'PASSIVE_COOLDOWN_THROTTLED', llmCalls: 0 }
        }
        this.lastPassiveTimes.set(msg.chatId, now)
      }

      // 4.4 群聊速率限制 (滑动 1 小时窗口最多 GROUP_LLM_TURNS_PER_HOUR = 20 个回合)
      const maxPerHour = this.limits.GROUP_LLM_TURNS_PER_HOUR || 20
      const turns = (this.groupLlmTurns.get(msg.groupId) || []).filter((t) => now - t < 3600_000)
      if (turns.length >= maxPerHour) {
        this.log?.warn?.(`[PreLlmFilter] 群 ${msg.groupId} 触发小时限额 (${turns.length}/${maxPerHour})，记录 GROUP_RATE_LIMITED`)
        return { pass: false, reason: FUSE_REASONS.GROUP_RATE_LIMITED, subReason: 'GROUP_RATE_LIMITED', llmCalls: 0 }
      }
    }

    return { pass: true, reason: 'ALLOWED' }
  }

  recordGroupLlmTurn(groupId, now = Date.now()) {
    if (!groupId) return
    const turns = (this.groupLlmTurns.get(groupId) || []).filter((t) => now - t < 3600_000)
    turns.push(now)
    this.groupLlmTurns.set(groupId, turns)
  }

  recordGroupMessage(groupId, isProactive = false, now = Date.now()) {
    this.recordGroupLlmTurn(groupId, now)
    if (isProactive) {
      const times = (this.groupProactiveTimes.get(groupId) || []).filter((t) => now - t < 3600_000)
      times.push(now)
      this.groupProactiveTimes.set(groupId, times)
    } else {
      const times = (this.groupReactiveTimes.get(groupId) || []).filter((t) => now - t < 3600_000)
      times.push(now)
      this.groupReactiveTimes.set(groupId, times)
    }
  }
}

/**
 * 单回合熔断与控制状态机 (LlmCircuitBreakersManager)
 */
export class LlmCircuitBreakersManager {
  constructor({ log, limits = {}, budgetLedger = null, isOwnerFn, rollingBudgetMode = 'observe', alertThrottler = null } = {}) {
    this.log = log || console
    this.limits = { ...CIRCUIT_BREAKER_LIMITS, ...limits }
    this.rollingBudgetMode = rollingBudgetMode === 'enforce' ? 'enforce' : 'observe'
    this.alertThrottler = alertThrottler || new AlertThrottler({ windowMs: 60_000, log: this.log })
    this.budgetLedger = budgetLedger || new ReasoningBudgetLedger({ log: this.log, limits: this.limits, rollingBudgetMode: this.rollingBudgetMode, throttler: this.alertThrottler })
    this.preLlmFilter = new PreLlmFilter({ log: this.log, limits: this.limits, isOwnerFn })
    this.sessionTurns = new Map() // sessionKey -> TurnState
    this.modelCalls = new Map() // modelCallId -> 尚未结算的真实模型调用
    this.auditLogs = [] // 统一审计日志环形缓冲
  }

  _key(sid) {
    const s = String(sid || '')
    return s.startsWith('session-') ? s.slice(8) : s
  }

  recordAuditLog({ sessionId, reason, tokenUsage = 0, requestId = '', details = '' } = {}) {
    const entry = {
      timestamp: Date.now(),
      sessionId: String(sessionId || ''),
      reason: String(reason || ''),
      tokenUsage: Number(tokenUsage || 0),
      requestId: String(requestId || ''),
      details: String(details || '').slice(0, 120),
    }
    // 审计环形缓冲 100% 完整录入，保证审计历史绝对不丢
    this.auditLogs.push(entry)
    while (this.auditLogs.length > 500) this.auditLogs.shift()

    // 预算超限事件限流降噪防刷屏，其他安全异常（重复工具、死循环等）即刻无阻断打印
    const isBudgetExceeded = entry.reason === FUSE_REASONS.BUDGET_EXCEEDED || isRollingBudgetReason(entry.reason)
    let shouldLog = true
    if (isBudgetExceeded) {
      shouldLog = this.alertThrottler.shouldLog(`AUDIT_${entry.reason}`, { details: entry.details })
    }
    if (shouldLog) {
      this.log?.info?.(`[CircuitBreaker:Audit] ${entry.reason} sid=${entry.sessionId} tokens=${entry.tokenUsage} ${entry.details}`)
    }
    return entry
  }

  getTurnState(sessionId) {
    const key = this._key(sessionId)
    let st = this.sessionTurns.get(key)
    if (!st) {
      st = {
        sessionId: key,
        turnNumber: 0,
        toolStepCount: 0,
        totalToolCallCount: 0,
        lastToolSignature: null,
        duplicateToolCount: 0,
        toolSignatureCounts: new Map(),
        turnInputTokens: 0,
        hasToolCallsInTurn: false,
        isNoReply: false,
        noReplyReason: null,
        suppressReply: false,
        abortReason: null,
        abortSubReason: null,
        turnTerminationState: null,
        currentReservationId: null,
        reservedTokens: 0,
      }
      this.sessionTurns.set(key, st)
    }
    return st
  }

  resetTurn(sessionId, turnNumber = 0) {
    const key = this._key(sessionId)
    const st = {
      sessionId: key,
      turnNumber,
      toolStepCount: 0,
      totalToolCallCount: 0,
      lastToolSignature: null,
      duplicateToolCount: 0,
      toolSignatureCounts: new Map(),
      turnInputTokens: 0,
      hasToolCallsInTurn: false,
      isNoReply: false,
      noReplyReason: null,
      suppressReply: false,
      abortReason: null,
      abortSubReason: null,
      turnTerminationState: null,
      currentReservationId: null,
      reservedTokens: 0,
    }
    this.sessionTurns.set(key, st)
    return st
  }

  clearTurn(sessionId) {
    const key = this._key(sessionId)
    return this.resetTurn(key)
  }

  _pendingCall({ sessionId, turn = null, step = null, modelCallId = '', attemptId = '' } = {}) {
    const sid = this._key(sessionId)
    if (modelCallId) return this.modelCalls.get(String(modelCallId)) || null
    if (attemptId) {
      for (const call of this.modelCalls.values()) {
        if (call.sessionId === sid && call.attemptId === String(attemptId)) return call
      }
      return null
    }
    let matched = null
    for (const call of this.modelCalls.values()) {
      if (call.sessionId !== sid) continue
      if (turn !== null && turn !== undefined && call.turn !== Number(turn)) continue
      if (step !== null && step !== undefined && call.step !== Number(step)) continue
      matched = call
    }
    return matched
  }

  /**
   * 一次实际模型调用只预留一次。输入必须来自同一个完整上下文计量口径；
   * maxTokens 使用请求最终生效值，不再被 4096 默认值截断。
   */
  reserveModelCall({ sessionId = '', inputTokens = 0, maxTokens = null, turn = 0, step = 0, modelCallId = '', agent = null } = {}) {
    const sid = this._key(sessionId)
    const pending = this._pendingCall({ sessionId: sid, turn, step })
    if (pending) {
      return {
        allowed: true,
        duplicate: true,
        reservationId: pending.reservationId,
        modelCallId: pending.modelCallId,
        estimatedInputTokens: pending.reservedInputTokens,
        reservedInputTokens: pending.reservedInputTokens,
        effectiveMaxOutputTokens: pending.effectiveMaxOutputTokens,
        reservedTokens: pending.reservedTokens,
      }
    }

    const measuredInput = Math.max(0, Math.floor(Number(inputTokens) || 0))
    const effectiveMaxOutputTokens = typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0
      ? Math.floor(maxTokens)
      : (this.limits.MAX_OUTPUT_TOKENS_PER_CALL || 4096)
    const totalToReserve = measuredInput + effectiveMaxOutputTokens
    const callId = String(modelCallId || randomUUID())
    const st = this.getTurnState(sid)
    st.turnInputTokens = measuredInput

    let reserve
    try {
      reserve = this.budgetLedger.reserve({
        estimatedTokens: totalToReserve,
        turnInputTokens: measuredInput,
        sessionId: sid,
        turn: Number(turn || 0),
        step: Number(step || 0),
        modelCallId: callId,
        reservedInputTokens: measuredInput,
        effectiveMaxOutputTokens,
        now: Date.now(),
      })
    } catch (e) {
      reserve = { allowed: false, reason: 'LEDGER_FAULT_FAIL_CLOSED', details: e.message }
    }

    if (!reserve.allowed) {
      st.suppressReply = true
      st.turnTerminationState = TERMINATION_STATES.ABORTED
      st.abortReason = FUSE_REASONS.BUDGET_EXCEEDED
      const reasonKey = `BUDGET_RESERVE_${reserve.reason}`
      const shouldLog = this.alertThrottler.shouldLog(reasonKey, { details: reserve.details || reserve.reason })
      if (shouldLog) this.log?.warn?.(`[CircuitBreaker] ⚠️ 全局预算拦截 (${reserve.reason}): ${reserve.details}`)
      this.recordAuditLog({ sessionId: sid, reason: FUSE_REASONS.BUDGET_EXCEEDED, tokenUsage: totalToReserve, details: reserve.details || reserve.reason })
      try { agent?.cancel?.({ kind: 'hook', reason: FUSE_REASONS.BUDGET_EXCEEDED }) } catch (e) {}
      return { allowed: false, reason: FUSE_REASONS.BUDGET_EXCEEDED, subReason: reserve.reason, details: reserve.details }
    }

    const call = {
      sessionId: sid,
      turn: Number(turn || 0),
      step: Number(step || 0),
      modelCallId: callId,
      attemptId: '',
      reservationId: reserve.reservationId,
      reservedInputTokens: measuredInput,
      effectiveMaxOutputTokens,
      reservedTokens: totalToReserve,
    }
    this.modelCalls.set(callId, call)
    st.currentReservationId = call.reservationId
    st.reservedTokens = call.reservedTokens
    return { allowed: true, ...call }
  }

  bindModelCall({ sessionId = '', turn = 0, step = 0, modelCallId = '', attemptId = '' } = {}) {
    const call = this._pendingCall({ sessionId, turn, step, modelCallId })
    if (!call || !attemptId) return null
    call.attemptId = String(attemptId)
    return call
  }

  settlePendingCalls({ sessionId, turn = 0 } = {}) {
    const sid = this._key(sessionId)
    const pending = [...this.modelCalls.values()].filter((call) => call.sessionId === sid && (turn === null || turn === undefined || call.turn === Number(turn)))
    for (const call of pending) {
      this.onModelResponse({
        sessionId: sid,
        turn: call.turn,
        step: call.step,
        modelCallId: call.modelCallId,
        attemptId: call.attemptId,
        usage: null,
        status: 'UNKNOWN',
      })
    }
    return pending.length
  }

  usageFromAssistantEvent(event) {
    const data = event?.data || {}
    if (data.usage) return data.usage
    if (!Array.isArray(data.stream)) return null
    for (let i = data.stream.length - 1; i >= 0; i--) {
      const chunk = data.stream[i]?.chunk
      if (chunk?.type === 'usage' && chunk.usage) return chunk.usage
    }
    return null
  }

  /**
   * 模型显式或隐式触发静默终止时执行
   */
  handleNoReply({ sessionId, reason = '', exec = null, agent = null } = {}) {
    const st = this.getTurnState(sessionId)
    st.isNoReply = true
    st.noReplyReason = reason || FUSE_REASONS.TURN_SILENT_TERMINATED
    st.turnTerminationState = TERMINATION_STATES.NO_REPLY
    st.suppressReply = true
    this.log?.info?.(`[CircuitBreaker] 内部合法静默终止 (TURN_SILENT_TERMINATED): ${st.noReplyReason}`)
    this.recordAuditLog({
      sessionId,
      reason: FUSE_REASONS.TURN_SILENT_TERMINATED,
      details: st.noReplyReason,
    })
    try {
      exec?.concludeTurn?.()
      agent?.cancel?.({ kind: 'hook', reason: FUSE_REASONS.TURN_SILENT_TERMINATED })
    } catch (e) {}
    return { ok: true, silent: true, reason: st.noReplyReason }
  }

  /**
   * 工具调用执行前校验（工具总数上限、轮次上限与重复调用熔断）
   */
  checkToolCall({ sessionId, toolName, args = {}, exec = null, agent = null, step = null } = {}) {
    const st = this.getTurnState(sessionId)
    st.hasToolCallsInTurn = true

    // 0. 特殊处理 no_reply 工具
    if (toolName === 'no_reply') {
      return {
        allowed: true,
        isNoReply: true,
      }
    }

    // 若已经触发静默终止或熔断，拒绝后续任何工具执行
    if (st.isNoReply || st.suppressReply) {
      return {
        allowed: false,
        reason: st.abortReason || FUSE_REASONS.TURN_SILENT_TERMINATED,
        subReason: 'SUPPRESSED',
        message: '当前回合已处于静默终止或熔断状态，拒绝执行工具',
      }
    }

    // 1. 批量单回合工具总调用次数上限检测 (MAX_TOOL_CALLS_PER_TURN = 25)
    if (st.totalToolCallCount >= this.limits.MAX_TOOL_CALLS_PER_TURN) {
      st.suppressReply = true
      st.turnTerminationState = TERMINATION_STATES.ABORTED
      st.abortReason = FUSE_REASONS.MAX_TOOL_CALLS_EXCEEDED
      this.log?.warn?.(`[CircuitBreaker] ⚠️ 触发工具调用总数熔断 (MAX_TOOL_CALLS_EXCEEDED): 已调用 ${st.totalToolCallCount} 次，立即终止回合`)
      this.recordAuditLog({
        sessionId,
        reason: FUSE_REASONS.MAX_TOOL_CALLS_EXCEEDED,
        details: `已达单回合最大工具调用总数 (${this.limits.MAX_TOOL_CALLS_PER_TURN})`,
      })
      try {
        exec?.concludeTurn?.()
        agent?.cancel?.({ kind: 'hook', reason: FUSE_REASONS.MAX_TOOL_CALLS_EXCEEDED })
      } catch (e) {}
      return {
        allowed: false,
        reason: FUSE_REASONS.MAX_TOOL_CALLS_EXCEEDED,
        subReason: 'MAX_TOOL_CALLS_EXCEEDED',
        message: `已达到单回合最大工具调用总数上限(${this.limits.MAX_TOOL_CALLS_PER_TURN}次)，当前回合已被宿主熔断终止`,
      }
    }

    // 2. 工具轮次/步数上限检测 (MAX_TOOL_STEPS = 15)
    const currentStep = step !== null && step !== undefined ? step : st.toolStepCount + 1
    if (st.toolStepCount >= this.limits.MAX_TOOL_STEPS && (st.currentStep === undefined || st.currentStep !== currentStep)) {
      st.suppressReply = true
      st.turnTerminationState = TERMINATION_STATES.ABORTED
      st.abortReason = FUSE_REASONS.MAX_TOOL_STEPS_EXCEEDED
      this.log?.warn?.(`[CircuitBreaker] ⚠️ 触发工具步数熔断 (MAX_TOOL_STEPS_EXCEEDED): 已执行 ${st.toolStepCount} 轮，立即终止回合`)
      this.recordAuditLog({
        sessionId,
        reason: FUSE_REASONS.MAX_TOOL_STEPS_EXCEEDED,
        details: `已达单回合最大工具轮次 (${this.limits.MAX_TOOL_STEPS})`,
      })
      try {
        exec?.concludeTurn?.()
        agent?.cancel?.({ kind: 'hook', reason: FUSE_REASONS.MAX_TOOL_STEPS_EXCEEDED })
      } catch (e) {}
      return {
        allowed: false,
        reason: FUSE_REASONS.MAX_TOOL_STEPS_EXCEEDED,
        subReason: 'TOOL_STEP_LIMIT',
        message: `已达到单回合最大工具调用轮次上限(${this.limits.MAX_TOOL_STEPS}轮)，当前回合已被宿主熔断终止`,
      }
    }

    // 3. 重复工具调用检测 (三级策略：第1、2次放行，第3次软拒绝且不cancel，第4次及以上硬熔断终止回合；脱敏只记录签名哈希)
    const sig = toolCallSignature(toolName, args)
    const sigHash = toolCallSignatureHash(toolName, args)
    if (!st.toolSignatureCounts) st.toolSignatureCounts = new Map()
    const callCount = (st.toolSignatureCounts.get(sig) || 0) + 1
    st.toolSignatureCounts.set(sig, callCount)
    st.duplicateToolCount = callCount

    if (callCount >= 4) {
      // 第 4 次及以上：判定为死循环，触发硬熔断，终止回合
      st.suppressReply = true
      st.turnTerminationState = TERMINATION_STATES.ABORTED
      st.abortReason = FUSE_REASONS.DUPLICATE_TOOL_CALL_BLOCKED
      this.log?.warn?.(`[CircuitBreaker] ⚠️ 触发重复工具调用硬熔断 (DUPLICATE_TOOL_CALL_BLOCKED): tool=${toolName} sigHash=${sigHash} count=${callCount}，立即终止回合`)
      this.recordAuditLog({
        sessionId,
        reason: FUSE_REASONS.DUPLICATE_TOOL_CALL_BLOCKED,
        details: `tool=${toolName} sigHash=${sigHash} count=${callCount} (hard_fuse)`,
      })
      try {
        exec?.concludeTurn?.()
        agent?.cancel?.({ kind: 'hook', reason: FUSE_REASONS.DUPLICATE_TOOL_CALL_BLOCKED })
      } catch (e) {}
      return {
        allowed: false,
        reason: FUSE_REASONS.DUPLICATE_TOOL_CALL_BLOCKED,
        subReason: 'DUPLICATE_TOOL_CALL',
        hardFuse: true,
        message: '检测到同一回合连续多次执行完全相同的工具调用，触发防死循环硬熔断，当前回合已被宿主终止',
      }
    } else if (callCount === 3) {
      // 第 3 次：软拦截，拒绝执行但允许大模型基于已有上下文继续回复，不触发 agent.cancel
      this.log?.warn?.(`[CircuitBreaker] ⚠️ 触发重复工具调用软拒绝 (DUPLICATE_TOOL_CALL_SOFT_DENIED): tool=${toolName} sigHash=${sigHash} count=${callCount}，软拒绝`)
      this.recordAuditLog({
        sessionId,
        reason: FUSE_REASONS.DUPLICATE_TOOL_CALL_BLOCKED,
        details: `tool=${toolName} sigHash=${sigHash} count=${callCount} (soft_deny)`,
      })
      return {
        allowed: false,
        reason: FUSE_REASONS.DUPLICATE_TOOL_CALL_BLOCKED,
        subReason: 'DUPLICATE_TOOL_CALL',
        hardFuse: false,
        message: '本回合已用相同参数调用过 2 次，请复用已有结果或换参数，直接基于已有结果回复',
      }
    }

    // 正常放行
    if (step !== null && step !== undefined) {
      if (st.currentStep !== step) {
        st.currentStep = step
        st.toolStepCount++
      }
    } else {
      st.toolStepCount++
    }
    st.totalToolCallCount++
    st.lastToolSignature = sig
    return { allowed: true }
  }

  /**
   * 模型步骤前 Token 检查、470K 主动压缩与全局预算原子预留（强制覆盖输入估算 + 最大输出上限）
   * 支持同步直接读取与 Promise await 双模式
   */
  beforeStep({ sessionId, messages = [], systemPromptText = '', agent = null, maxTokens = null, compactionHandler = null, contextTokens = 0, pendingInputTokens = null, meterError = null, signal = null, reserve = true, turn = 0, step = 0, modelCallId = '' } = {}) {
    const st = this.getTurnState(sessionId)

    // 宿主优先传 DSH TokenMeter 对完整上下文与待追加消息的计量；隔离调用仍可使用启发式估算。
    const measuredPending = Number(pendingInputTokens)
    const pendingProvided = pendingInputTokens !== null && pendingInputTokens !== undefined
    const pendingInvalid = pendingProvided && (!Number.isFinite(measuredPending) || measuredPending < 0)
    const estimated = pendingProvided
      ? (pendingInvalid ? 0 : measuredPending)
      : (estimateMessageTokens(messages) + estimateTextTokens(systemPromptText))
    const numericContext = Number(contextTokens)
    const meterInvalid = pendingInvalid || Boolean(meterError) || (contextTokens !== null && contextTokens !== undefined && (!Number.isFinite(numericContext) || numericContext < 0))
    const safeContextTokens = Number.isFinite(numericContext) && numericContext > 0 ? numericContext : 0
    let projectedTurnInput = safeContextTokens > 0
      ? (safeContextTokens + estimated)
      : (st.turnInputTokens + estimated)

    const runBudgetReserve = (finalEstimated) => {
      st.turnInputTokens = finalEstimated
      if (!reserve) {
        const effectiveMaxOutputTokens = typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0
          ? Math.floor(maxTokens)
          : (this.limits.MAX_OUTPUT_TOKENS_PER_CALL || 4096)
        return {
          allowed: true,
          reservationId: null,
          estimatedInputTokens: finalEstimated,
          effectiveMaxOutputTokens,
          reservedTokens: 0,
        }
      }
      const reserved = this.reserveModelCall({
        sessionId,
        inputTokens: finalEstimated,
        maxTokens,
        turn,
        step,
        modelCallId,
        agent,
      })
      return {
        ...reserved,
        estimatedInputTokens: finalEstimated,
        projectedInput: finalEstimated,
      }
    }

    const abortForContextLimit = (subReason, details, actualInput, estimatedInput) => {
      st.suppressReply = true
      st.turnTerminationState = TERMINATION_STATES.ABORTED
      st.abortReason = FUSE_REASONS.TURN_CONTEXT_LIMIT_EXCEEDED
      st.abortSubReason = subReason
      if (projectedTurnInput > 0) st.turnInputTokens = projectedTurnInput
      this.log?.warn?.(`[CircuitBreaker] ⚠️ 触发单回合 Token 上限熔断 (TURN_CONTEXT_LIMIT_EXCEEDED / ${subReason}): ${details}`)
      this.recordAuditLog({
        sessionId,
        reason: FUSE_REASONS.TURN_CONTEXT_LIMIT_EXCEEDED,
        tokenUsage: projectedTurnInput,
        details: `[${subReason}] ${details}`,
      })
      try {
        agent?.cancel?.({ kind: 'hook', reason: FUSE_REASONS.TURN_CONTEXT_LIMIT_EXCEEDED })
      } catch (e) {}
      return {
        allowed: false,
        reason: FUSE_REASONS.TURN_CONTEXT_LIMIT_EXCEEDED,
        subReason,
        actualInput,
        estimatedInput,
      }
    }

    if (meterInvalid) {
      const errMsg = meterError instanceof Error ? meterError.message : String(meterError || `invalid contextTokens=${String(contextTokens)}`)
      const failRes = abortForContextLimit('METER_FAULT', `Token Meter 计量异常 (Fail-Closed): ${errMsg}`, st.turnInputTokens, estimated)
      return Object.assign(Promise.resolve(failRes), failRes)
    }

    const compactionTrigger = this.limits.COMPACTION_TRIGGER_TOKENS || 470000

    // AURABOT-CANARY-PRELAUNCH-003: 470K 主动压缩检查
    if (projectedTurnInput >= compactionTrigger) {
      st.compactionTriggered = true

      // 定义压缩执行器
      const executeCompaction = async () => {
        let compResult = null
        try {
          if (typeof compactionHandler === 'function') {
            compResult = await compactionHandler({ sessionId, agent, projectedTurnInput, messages, systemPromptText, signal })
          } else if (typeof agent?.compactNow === 'function') {
            compResult = await agent.compactNow()
          } else if (typeof agent?.compact === 'function') {
            compResult = await agent.compact()
          } else {
            if (projectedTurnInput > this.limits.MAX_TURN_INPUT_TOKENS) {
              throw new Error('未挂载压缩引擎且上下文已超过硬上限')
            }
          }
        } catch (err) {
          // 压缩失败 Fail-Closed，保留准确失败子类码（区分服务不可用 vs 压缩执行失败）
          const sub = err?.code === 'COMPACTION_UNAVAILABLE'
            ? 'COMPACTION_UNAVAILABLE'
            : (err?.code === 'METER_UNAVAILABLE' ? 'METER_FAULT' : 'COMPACTION_FAILED')
          return abortForContextLimit(sub, `压缩失败 (Fail-Closed): ${err.message}`, st.turnInputTokens, estimated)
        }

        // 重新计算压缩后 Token
        let recalculatedEstimated = estimated
        if (compResult) {
          if (typeof compResult.newEstimatedTokens === 'number') {
            recalculatedEstimated = compResult.newEstimatedTokens
          } else if (typeof compResult.compactedTokens === 'number') {
            recalculatedEstimated = compResult.compactedTokens
          } else if (typeof compResult.shadowedTokenCount === 'number') {
            recalculatedEstimated = Math.max(0, estimated - compResult.shadowedTokenCount)
          } else if (typeof compResult.reducedTokens === 'number') {
            recalculatedEstimated = Math.max(0, estimated - compResult.reducedTokens)
          } else if (compResult.compactedMessages) {
            recalculatedEstimated = estimateMessageTokens(compResult.compactedMessages) + estimateTextTokens(systemPromptText)
          } else if (typeof agent?.measureTokens === 'function') {
            recalculatedEstimated = await agent.measureTokens()
          }
        }

        projectedTurnInput = recalculatedEstimated
        st.turnInputTokensRecalculated = projectedTurnInput
        st.turnInputTokens = projectedTurnInput

        // 压缩后仍 >= 500K 拒绝（AURABOT-CANARY-FIX-001：含等于水位）
        if (projectedTurnInput >= this.limits.MAX_TURN_INPUT_TOKENS) {
          return abortForContextLimit(
            'MAX_TURN_INPUT_TOKENS',
            `压缩后完整上下文 ${projectedTurnInput} 仍 >= ${this.limits.MAX_TURN_INPUT_TOKENS}`,
            st.turnInputTokens,
            recalculatedEstimated
          )
        }

        const reserveRes = runBudgetReserve(recalculatedEstimated)
        if (reserveRes.allowed) {
          reserveRes.compacted = true
          reserveRes.projectedInput = projectedTurnInput
        }
        return reserveRes
      }

      // 如果有压缩处理器或支持压缩的 agent
      if (typeof compactionHandler === 'function' || typeof agent?.compactNow === 'function' || typeof agent?.compact === 'function') {
        const promise = executeCompaction()
        return Object.assign(promise, {
          compactionTriggered: true,
          projectedTurnInput,
          allowed: false,
          reason: 'COMPACTION_IN_PROGRESS',
        })
      }

      // 若未挂载插件侧 compactionHandler 且仍在 470K–500K 区间，交还 DSH 原生 dsh-compaction-basic 处理；
      // 仅当达到 >=500K 硬上限时才在此处 Fail-Closed 拦截。
      const hardTurnLimit = this.limits.MAX_TURN_INPUT_TOKENS || 500000
      if (projectedTurnInput < hardTurnLimit) {
        return runBudgetReserve(projectedTurnInput)
      }
      const failRes = abortForContextLimit(
        'COMPACTION_UNAVAILABLE',
        `完整上下文 ${projectedTurnInput} 已达 ${hardTurnLimit} 上限，且未挂载可用压缩引擎`,
        st.turnInputTokens,
        estimated
      )
      return Object.assign(Promise.resolve(failRes), failRes)
    }

    // 未达 470K 压缩线，检查是否达到 500K 硬上限
    if (projectedTurnInput >= this.limits.MAX_TURN_INPUT_TOKENS) {
      const failRes = abortForContextLimit(
        'MAX_TURN_INPUT_TOKENS',
        `完整上下文 ${projectedTurnInput} >= ${this.limits.MAX_TURN_INPUT_TOKENS}`,
        st.turnInputTokens,
        estimated
      )
      return Object.assign(Promise.resolve(failRes), failRes)
    }

    // 正常通过并原子预留预算
    const normalRes = runBudgetReserve(projectedTurnInput)
    return Object.assign(Promise.resolve(normalRes), normalRes)
  }

  /**
   * 模型完成/结算
   */
  onModelResponse({ sessionId, usage = null, turn = 0, step = 0, modelCallId = '', attemptId = '', status = 'SETTLED' } = {}) {
    const sid = this._key(sessionId)
    const call = this._pendingCall({ sessionId: sid, turn, step, modelCallId, attemptId })
    if (!call) return null // 没有对应预留不得凭空生成结算记录（重复事件/非本插件调用直接忽略）

    const st = this.getTurnState(sid)
    const actualInput = usage && (usage.inputTokens !== undefined || usage.promptTokens !== undefined)
      ? Number(usage.inputTokens ?? usage.promptTokens)
      : (status === 'SETTLED' ? call.reservedInputTokens : 0)
    st.turnInputTokens = Number.isFinite(actualInput) ? actualInput : 0

    const settled = this.budgetLedger.settle({
      reservationId: call.reservationId,
      reservedTokens: call.reservedTokens,
      actualUsage: usage,
      sessionId: sid,
      turn: call.turn,
      step: call.step,
      modelCallId: call.modelCallId,
      attemptId: call.attemptId || attemptId,
      status,
      now: Date.now(),
    })
    this.modelCalls.delete(call.modelCallId)
    if (st.currentReservationId === call.reservationId) {
      st.currentReservationId = null
      st.reservedTokens = 0
    }
    return settled
  }

  /**
   * 回合结束确定最终状态 (F1 合法静默退出与熔断裁定)
   */
  concludeTurn({ sessionId, completed = true, text = '', reasonKind = 'completed', hasTools = false } = {}) {
    const key = this._key(sessionId)
    const st = this.getTurnState(sessionId)
    const rawText = String(text || '').trim()
    const containsNoReplyToken = rawText === '[NO_REPLY]' || rawText === '【NO_REPLY】'

    let result = null

    // 0. 特殊处理：[NO_REPLY] 与 tool_calls 同时出现 -> 丢弃工具调用，安全终止并记录异常
    if (containsNoReplyToken && (hasTools || st.hasToolCallsInTurn)) {
      st.suppressReply = true
      st.isNoReply = true
      st.turnTerminationState = TERMINATION_STATES.NO_REPLY
      st.abortReason = FUSE_REASONS.TURN_SILENT_TERMINATED
      this.log?.warn?.(`[CircuitBreaker] 异常终止: [NO_REPLY] 与 tool_calls 同时出现，丢弃工具调用并安全终止 (TURN_SILENT_TERMINATED)`)
      this.recordAuditLog({
        sessionId,
        reason: FUSE_REASONS.TURN_SILENT_TERMINATED,
        details: 'NO_REPLY_WITH_TOOLS',
      })
      result = {
        state: TERMINATION_STATES.NO_REPLY,
        shouldSend: false,
        reason: FUSE_REASONS.TURN_SILENT_TERMINATED,
        subReason: 'NO_REPLY_WITH_TOOLS',
      }
    } else if (st.suppressReply) {
      // 1. 已被熔断压制
      st.turnTerminationState = st.isNoReply ? TERMINATION_STATES.NO_REPLY : TERMINATION_STATES.ABORTED
      result = {
        state: st.turnTerminationState,
        shouldSend: false,
        reason: st.abortReason || st.noReplyReason || 'SUPPRESSED',
        subReason: st.abortSubReason || st.abortReason || st.noReplyReason || 'SUPPRESSED',
      }
    } else if (st.isNoReply || containsNoReplyToken || (completed && !rawText && !st.hasToolCallsInTurn && !hasTools)) {
      // 2. 合法静默退出：
      // a) 调用了 no_reply 工具
      // b) 最终文本为 [NO_REPLY] 或定义的静默控制符
      // c) 最终文本为空字符串，且无 tool_calls
      st.turnTerminationState = TERMINATION_STATES.NO_REPLY
      const subReason = st.noReplyReason || (containsNoReplyToken ? 'NO_REPLY_TOKEN' : 'EMPTY_FINAL_RESPONSE_NO_TOOL_CALLS')
      this.recordAuditLog({
        sessionId,
        reason: FUSE_REASONS.TURN_SILENT_TERMINATED,
        details: subReason,
      })
      result = {
        state: TERMINATION_STATES.NO_REPLY,
        shouldSend: false,
        reason: FUSE_REASONS.TURN_SILENT_TERMINATED,
        subReason,
      }
    } else if (!completed) {
      // 3. 异常中断或失败
      st.turnTerminationState = reasonKind === 'aborted' ? TERMINATION_STATES.ABORTED : TERMINATION_STATES.FAILED
      result = {
        state: st.turnTerminationState,
        shouldSend: false,
        reason: reasonKind,
        subReason: reasonKind,
      }
    } else {
      // 4. 正常完成
      st.turnTerminationState = TERMINATION_STATES.COMPLETED
      result = {
        state: TERMINATION_STATES.COMPLETED,
        shouldSend: Boolean(rawText),
        reason: 'COMPLETED_NORMALLY',
      }
    }

    // 回合结束同步重置回合内状态（步数、签名表、压制标记），严禁残留跨回合。
    // 若宿主在发起调用后、回执前失败，未结算预留按 UNKNOWN 保守结算，不静默丢弃。
    this.settlePendingCalls({ sessionId: key, turn: st.turnNumber })
    this.resetTurn(key)

    return result
  }
}
