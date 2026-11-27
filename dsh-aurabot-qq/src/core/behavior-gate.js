// 统一自主行为决策闸门 (Behavior Gate) - WP1
// 统一协调主动搭话 (speakup)、目的引擎 (purpose)、桌宠碎碎念 (pet-whisper) 与生活轨 (Track B)
// 职责：
//   1. 判断是否应该主动表达与适合表达；
//   2. 统一全局安静时段、冷却时间与每日总量限制；
//   3. 统一各行为来源优先级仲裁与单飞并发控制 (Single-flight Mutex)；
//   4. 内容重复检测与防刷机制；
//   5. 联动内分泌 resource_stress 资源压力熔断；
//   6. 消息幂等、原子预留与配额对账；
//   7. 透明记录决策原因与全链审计。

import { createHash, randomBytes } from 'node:crypto'
import { dataDir, readJson, writeJson } from './store.js'

export const SOURCE_PRIORITY = {
  purpose: 1,      // 目的驱动搭话（最高优先级）
  speakup: 2,      // 陪伴空闲主动搭话
  pet_whisper: 3,  // 桌面桌宠碎碎念
  track_b: 4,      // 生活轨自主分享建议
  group_interaction: 5, // 群聊主动插话/接话 (P1-A)
}

export const BUSINESS_TIME_ZONE = 'Asia/Shanghai'
export const LEASE_TTL_MS = 30_000
export const AUDIT_LOG_LIMIT = 200

export const DEFAULT_BEHAVIOR_CONFIG = {
  enabled: true,
  quietHours: [1, 8],                // [1:00, 8:00) 静默时段禁止主动外发
  globalCooldownMinutes: 15,          // 任意两次元主动外发之间至少间隔 15 分钟
  maxProactivePerDay: 4,             // 全局每日主动发言总上限
  resourceStressThreshold: 0.7,       // 内分泌资源压力达到 0.7 时收紧非必要主动行为
  dedupWindowMinutes: 120,            // 2 小时内相同或高度相似文本去重
  jitterMaxSeconds: 30,               // 随机抖动上限，避免固定定时重合
  timeZone: BUSINESS_TIME_ZONE,        // 业务时区：静默时段与每日配额都按它计算
  leaseTtlMs: LEASE_TTL_MS,           // 单飞锁最大租约：超时强制释放，防死锁
  auditLogLimit: AUDIT_LOG_LIMIT,      // 审计日志环形缓冲区上限
  valueGuard: {                        // 出站价值观 / 隐私红线（轻量同步规则）
    enabled: true,
    blockInternalMarkers: true,
    blockToxic: true,
    blockGroupPrivateMarkers: true,
    extraPatterns: [],
  },
}

const DEFAULT_VALUE_GUARD_RULES = [
  {
    code: 'VALUE_GUARD_INTERNAL_MARKER',
    re: /\b(PRIVATE_OWNER|P0-[ABC]|protected_owner)\b/i,
    reason: '外发文本包含内部保护标记',
    flag: 'blockInternalMarkers',
  },
  {
    code: 'VALUE_GUARD_GROUP_PRIVATE',
    re: /(【私密】|\[私密\]|仅主人可见|只属于主人的秘密|主人私密档案)/,
    reason: '群聊外发文本包含主人私密标记',
    scenes: ['group'],
    flag: 'blockGroupPrivateMarkers',
  },
  {
    code: 'VALUE_GUARD_EXTREME_VIOLENCE',
    re: /(去死|杀了你|弄死你|血洗|杀光|全家死光)/,
    reason: '外发文本包含极端暴力表达',
    flag: 'blockToxic',
  },
  {
    code: 'VALUE_GUARD_HATE',
    re: /(劣等民族|种族清洗|支那|南京大屠杀是假的)/i,
    reason: '外发文本触碰仇恨与历史底线',
    flag: 'blockToxic',
  },
]

export function inQuietHours(hour, quietHours = [1, 8]) {
  if (!Array.isArray(quietHours) || quietHours.length !== 2) return false
  const [a, b] = quietHours.map(Number)
  if (a === b) return false
  return a < b ? hour >= a && hour < b : hour >= a || hour < b
}

/** 按业务时区取小时，绝不依赖宿主机默认时区（本地 Windows / 云端 Linux 可能不同）。 */
export function businessHour(now = Date.now(), timeZone = BUSINESS_TIME_ZONE) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || BUSINESS_TIME_ZONE,
      hour: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(now))
    return Number(parts.find((p) => p.type === 'hour')?.value || 0)
  } catch (error) {
    return new Date(now).getHours()
  }
}

/** 按业务时区取日期键，用于每日配额跨日重置。 */
export function businessDayKey(now = Date.now(), timeZone = BUSINESS_TIME_ZONE) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || BUSINESS_TIME_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(now))
    const get = (type) => parts.find((p) => p.type === type)?.value || ''
    return `${get('year')}-${get('month')}-${get('day')}`
  } catch (error) {
    const d = new Date(now)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }
}

/**
 * 出站前轻量同步红线检查：只拦确定性红线，不做语义判断，避免误杀傲娇吐槽。
 * 返回 { ok: true } 或 { ok: false, code, reason }。
 */
export function checkOutboundValueGuard(text, { scene = 'private', config = null } = {}) {
  const str = String(text || '')
  if (!str || config?.enabled === false) return { ok: true }
  for (const rule of DEFAULT_VALUE_GUARD_RULES) {
    if (rule.scenes && !rule.scenes.includes(scene)) continue
    if (rule.flag && config?.[rule.flag] === false) continue
    if (!rule.re.test(str)) continue
    return { ok: false, code: rule.code, reason: rule.reason }
  }
  for (const extra of Array.isArray(config?.extraPatterns) ? config.extraPatterns : []) {
    try {
      const re = extra instanceof RegExp ? extra : new RegExp(String(extra), 'i')
      if (re.test(str)) return { ok: false, code: 'VALUE_GUARD_EXTRA', reason: '外发文本命中扩展红线' }
    } catch (error) {}
  }
  return { ok: true }
}

export function hashText(text) {
  const norm = String(text || '').trim().replace(/[\s\p{P}]+/gu, '').toLowerCase()
  return createHash('md5').update(norm).digest('hex')
}

export function createBehaviorGate({ getConfig = null, log = console } = {}) {
  const file = () => dataDir('behavior-state.json')
  const loadState = () => readJson(file(), () => ({
    day: '',
    totalCount: 0,
    sourceCounts: {},
    globalLastAt: 0,
    sourceLastAt: {},
    recentHashes: [], // [{ hash, at }]
    activeReservations: {}, // { id: { source, at, expiresAt } }
    auditLog: [], // 环形缓冲区，最多 AUDIT_LOG_LIMIT 条
  }))
  const saveState = (s) => writeJson(file(), s)

  let inFlight = false // 进程内并发锁
  let inFlightAt = 0 // 锁获取时间，用于租约超时强制释放

  function getMergedConfig() {
    const raw = getConfig ? getConfig() : {}
    const bg = raw?.behaviorGate || {}
    const userMax = bg.maxProactivePerDay ?? raw?.speakUp?.maxPerDay ?? raw?.ext?.purpose?.maxPerDay
    const systemMax = DEFAULT_BEHAVIOR_CONFIG.maxProactivePerDay
    const effectiveMax = userMax != null && !Number.isNaN(Number(userMax))
      ? Math.min(Number(userMax), systemMax)
      : systemMax

    return {
      ...DEFAULT_BEHAVIOR_CONFIG,
      ...bg,
      maxProactivePerDay: effectiveMax,
      quietHours: raw?.speakUp?.quietHours || bg.quietHours || DEFAULT_BEHAVIOR_CONFIG.quietHours,
      timeZone: bg.timeZone || DEFAULT_BEHAVIOR_CONFIG.timeZone,
      leaseTtlMs: Math.max(5_000, Number(bg.leaseTtlMs) || DEFAULT_BEHAVIOR_CONFIG.leaseTtlMs),
      auditLogLimit: Math.max(20, Number(bg.auditLogLimit) || DEFAULT_BEHAVIOR_CONFIG.auditLogLimit),
      valueGuard: { ...DEFAULT_BEHAVIOR_CONFIG.valueGuard, ...(bg.valueGuard || {}) },
    }
  }

  function audit(state, { source, outcome, reason, detail = {} }) {
    const entry = {
      id: `bg_${Date.now()}_${randomBytes(3).toString('hex')}`,
      at: Date.now(),
      source,
      outcome, // 'ALLOWED' | 'REJECTED' | 'DEFERRED'
      reason,
      detail,
    }
    state.auditLog = [entry, ...(state.auditLog || [])].slice(0, AUDIT_LOG_LIMIT)
    log.info?.(`[BehaviorGate] 行为裁决 [${source}]: ${outcome} - ${reason}`)
    return entry
  }

  /**
   * 行为准入判定与原子配额预留 (Atomic Check & Reserve)
   * @param {object} p
   * @param {string} p.source - 行为来源 (purpose | speakup | pet_whisper | track_b | group_interaction)
   * @param {string} [p.type] - 意图类型 / 来源覆写（如 purpose_nudge）
   * @param {string} [p.text] - 拟发送文本（用于查重与出站红线）
   * @param {string} [p.chatId] - 目标会话（用于判定群聊/私聊场景）
   * @param {boolean} [p.outbound] - 文本是否为真正要外发的文本（群聊入站判断时为 false）
   * @param {boolean} [p.force] - 是否强制绕过时段/冷却（如管理面板手动触发）
   * @param {number} [p.now] - 当前时间戳
   * @param {object} [p.endocrine] - 当前内分泌状态 (可选)
   * @returns {{ allowed: boolean, reason: string, reservationId?: string, code?: string }}
   */
  function canAct({ source = 'speakup', type = null, text = '', chatId = '', outbound = true, force = false, now = Date.now(), endocrine = null, reservationId = null } = {}) {
    const actualSource = type || source || 'speakup'
    const cfg = getMergedConfig()
    const state = loadState()
    const today = businessDayKey(now, cfg.timeZone)
    const leaseMs = cfg.leaseTtlMs

    // 跨日重置（按业务时区，不按宿主机时区）
    if (state.day !== today) {
      state.day = today
      state.totalCount = 0
      state.sourceCounts = {}
      state.activeReservations = {}
    }

    // 清理过期 reservations（超过租约未 commit 自动释放）
    for (const [rid, res] of Object.entries(state.activeReservations || {})) {
      if (now > (res.expiresAt || 0)) {
        delete state.activeReservations[rid]
      }
    }

    // 单飞锁租约保护：生成卡死 / 网络超时未 commit 时，超过 TTL 强制释放，避免整天哑巴
    if (inFlight && now - inFlightAt > leaseMs) {
      const age = now - inFlightAt
      inFlight = false
      inFlightAt = 0
      audit(state, {
        actualSource,
        outcome: 'RELEASED',
        reason: `单飞锁租约超时（${age}ms > ${leaseMs}ms），已强制释放防死锁`,
        detail: { age, leaseMs },
      })
      log.warn?.(`[BehaviorGate] 单飞锁租约超时 ${age}ms，已强制释放`)
    }

    // 强制执行（手动测试）放行但记录留痕
    if (force) {
      const reservationId = `res_${now}_${randomBytes(4).toString('hex')}`
      state.activeReservations[reservationId] = { actualSource, at: now, expiresAt: now + leaseMs }
      inFlight = true
      inFlightAt = now
      audit(state, { actualSource, outcome: 'ALLOWED', reason: '手动强制触发放行', detail: { force: true } })
      saveState(state)
      return { allowed: true, reason: '手动强制触发放行', reservationId }
    }

    // 1. 总开关检查
    if (!cfg.enabled) {
      audit(state, { actualSource, outcome: 'REJECTED', reason: '统一行为闸门总开关已关闭' })
      saveState(state)
      return { allowed: false, reason: '统一行为闸门总开关已关闭' }
    }

    const reusableReservation = reservationId ? state.activeReservations?.[reservationId] : null
    const reuseReservation = Boolean(reusableReservation && reusableReservation.actualSource === actualSource && now <= (reusableReservation.expiresAt || 0))

    // 2. 并发锁检查
    if (!reuseReservation && inFlight) {
      audit(state, { actualSource, outcome: 'DEFERRED', reason: '其他主动行为正在生成/投递中' })
      saveState(state)
      return { allowed: false, reason: '其他主动行为正在生成/投递中' }
    }

    // 3. 静默时段检查（按业务时区）
    const currentHour = businessHour(now, cfg.timeZone)
    if (inQuietHours(currentHour, cfg.quietHours)) {
      audit(state, { actualSource, outcome: 'REJECTED', reason: `处于静默时段 (${cfg.quietHours.join('-')}点，时区 ${cfg.timeZone})` })
      saveState(state)
      return { allowed: false, reason: `处于静默时段 (${cfg.quietHours.join('-')}点)` }
    }

    // 4. 全局冷却时间检查
    const timeSinceLast = now - (state.globalLastAt || 0)
    const cooldownMs = cfg.globalCooldownMinutes * 60_000
    if (timeSinceLast < cooldownMs) {
      const waitMin = Math.ceil((cooldownMs - timeSinceLast) / 60_000)
      audit(state, { actualSource, outcome: 'DEFERRED', reason: `全局冷却中，还需等待 ${waitMin} 分钟` })
      saveState(state)
      return { allowed: false, reason: `全局冷却中，还需等待 ${waitMin} 分钟` }
    }

    // 5. 每日主动发言上限检查（已分配 + 已预留）
    const reservedCount = Object.keys(state.activeReservations || {}).length
    if (!reuseReservation && state.totalCount + reservedCount >= cfg.maxProactivePerDay) {
      audit(state, { actualSource, outcome: 'REJECTED', reason: `今日主动发言已达上限 (${cfg.maxProactivePerDay} 次)` })
      saveState(state)
      return { allowed: false, reason: `今日主动发言已达上限 (${cfg.maxProactivePerDay} 次)` }
    }

    // 6. 内分泌资源压力熔断 (WP3 / WP1)
    const stress = Number(endocrine?.resource_stress ?? 0)
    const priority = SOURCE_PRIORITY[actualSource] || 3
    if (stress >= cfg.resourceStressThreshold && priority > 1) {
      audit(state, { actualSource, outcome: 'REJECTED', reason: `资源高压熔断 (stress=${stress.toFixed(2)} >= ${cfg.resourceStressThreshold})，暂停非最高优先级主动行为` })
      saveState(state)
      return { allowed: false, reason: `资源高压熔断，暂停非最高优先级主动行为` }
    }

    // 7. 内容查重（如果在 canAct 时已有明确文本）
    if (text) {
      const h = hashText(text)
      const dedupCutoff = now - cfg.dedupWindowMinutes * 60_000
      const duplicate = (state.recentHashes || []).some(x => x.hash === h && x.at > dedupCutoff)
      if (duplicate) {
        audit(state, { actualSource, outcome: 'REJECTED', reason: '近期已发过高度相似内容，防刷拦截' })
        saveState(state)
        return { allowed: false, reason: '近期已发过高度相似内容，防刷拦截' }
      }
    }

    // 7.5 出站价值观 / 隐私红线（只检查真正要外发的文本；群聊入站判断不适用）
    if (outbound && text) {
      const scene = chatId
        ? (String(chatId).startsWith('group:') ? 'group' : 'private')
        : 'private'
      const verdict = checkOutboundValueGuard(text, { scene, config: cfg.valueGuard })
      if (!verdict.ok) {
        audit(state, {
          actualSource,
          outcome: 'REJECTED',
          reason: verdict.reason,
          detail: { code: verdict.code, scene },
        })
        saveState(state)
        return { allowed: false, reason: verdict.reason, code: 'BLOCKED_BY_VALUE_GUARD' }
      }
    }

    // 8. 准入通过并原子预留额度；同一生成预留可在最终正文就绪后复用一次
    const finalReservationId = reuseReservation ? reservationId : `res_${now}_${randomBytes(4).toString('hex')}`
    state.activeReservations[finalReservationId] = { actualSource, at: reusableReservation?.at || now, expiresAt: now + leaseMs }
    inFlight = true
    inFlightAt = now
    audit(state, { actualSource, outcome: 'ALLOWED', reason: reuseReservation ? '最终正文复核通过，沿用生成预留' : '准入通过，原子预留配额', detail: { reservationId: finalReservationId } })
    saveState(state)

    return {
      allowed: true,
      reason: reuseReservation ? '最终正文复核通过' : '准入通过',
      reservationId: finalReservationId,
    }
  }

  /**
   * 提交投递结果并平账 (Reconcile / Commit)
   * @param {object} p
   * @param {string} p.reservationId - canAct 返回的预留 ID
   * @param {string} p.actualSource - 行为来源
   * @param {boolean} p.success - 是否投递成功
   * @param {string} [p.text] - 投递成功的正文
   * @param {string} [p.error] - 失败原因
   * @param {number} [p.now] - 当前时间戳
   */
  function commitAct({ reservationId, actualSource = null, source = 'speakup', success = true, text = '', error = '', now = Date.now() }) {
    actualSource = actualSource || source || 'speakup'
    inFlight = false
    inFlightAt = 0
    const state = loadState()

    // 移除预留标记
    if (reservationId && state.activeReservations?.[reservationId]) {
      delete state.activeReservations[reservationId]
    }

    if (success) {
      state.totalCount = (state.totalCount || 0) + 1
      state.sourceCounts[actualSource] = (state.sourceCounts[actualSource] || 0) + 1
      state.globalLastAt = now
      state.sourceLastAt[actualSource] = now

      if (text) {
        const h = hashText(text)
        state.recentHashes = [{ hash: h, at: now }, ...(state.recentHashes || [])].slice(0, 20)
      }

      audit(state, { actualSource, outcome: 'COMMITTED', reason: '投递成功，配额已核销扣减', detail: { reservationId, text: text.slice(0, 30) } })
    } else {
      // 投递失败：配额释放，不增加每日消耗
      audit(state, { actualSource, outcome: 'RELEASED', reason: `投递未成功，配额已无损释放: ${error || '未知原因'}`, detail: { reservationId } })
    }

    saveState(state)
    return { ok: true, success }
  }

  /** 获取当前统计状态 */
  function getStatus() {
    const s = loadState()
    return {
      day: s.day,
      totalCount: s.totalCount || 0,
      sourceCounts: s.sourceCounts || {},
      globalLastAt: s.globalLastAt || 0,
      activeReservationsCount: Object.keys(s.activeReservations || {}).length,
      auditCount: (s.auditLog || []).length,
      auditRecent: (s.auditLog || []).slice(0, 10),
      inFlight,
      lockAgeMs: inFlight ? Date.now() - inFlightAt : 0,
      timeZone: getMergedConfig().timeZone,
    }
  }

  return {
    canAct,
    commitAct,
    getStatus,
    inQuietHours,
    businessHour,
    businessDayKey,
    checkOutboundValueGuard,
    hashText,
    reset: () => {
      inFlight = false
      inFlightAt = 0
      saveState({
        day: businessDayKey(Date.now(), getMergedConfig().timeZone),
        totalCount: 0,
        sourceCounts: {},
        globalLastAt: 0,
        sourceLastAt: {},
        recentHashes: [],
        activeReservations: {},
        auditLog: [],
      })
    },
  }
}
