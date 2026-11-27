// M7: 双轨运行机制管理器（Dual-Track Autonomy Engine - M7-B 增强版）
// 核心规则：
//   1. 工作轨（Track A / Owner Task）：
//      - 仅主人（10000001）及受权调用方有权分配执行任务；
//      - 严谨的目标识别、步骤拆解、白名单工具调度与进度汇报；
//      - 严禁越权、严禁执行 shell/支付等高危非授权工具；
//      - 支持最大步数限制、超时、循环检测、断点保存与安全重试；
//      - 服务重启时自动安全恢复悬空任务，避免状态永久阻塞。
//   2. 生活轨（Track B / Fish Life）：
//      - 基于内分泌状态（好奇心、精力、资源压力）自主评估兴趣与意图；
//      - 具备疲劳推迟与拒绝机制（精力低时推迟非关键学习，避免配额枯竭与心智过载）；
//      - 决策透明度：对挑选该主题及暂缓其他主题提供清晰的可解释归因（decisionTrace）；
//      - 频次保护与互斥锁：每日上限 1 次正式探索，并发互斥防止多实例冲突；
//      - 自主学习成果落入草稿箱（track_drafts），严格只读沙箱，绝不在公域擅自发布；
//      - 产生的真实经历与认知提案安全注入 L1/L2 记忆管道；
//      - 公域内容防注入：公域数据作为不可信内容处理，禁止提权与直接写 L3。
//   3. 双轨共存与打断抢占：
//      - 工作轨优先级绝对高于生活轨（Track A > Track B）；
//      - 主人发起对话或工作指令时，生活轨立即暂停并让出系统资源；
//      - 支持断点保存（checkpoint）与安全恢复（resumeLife）。

import { randomUUID } from 'node:crypto'
import { tx, getMeta, setMeta } from './db.js'
import { getEndocrineState, applyEndocrineTrigger } from './endocrine.js'
import { recordSyncEvent } from './sync-ledger.js'
import { resolveTrustedRequester, createAuthContext, checkPrivacyAccess } from './policy.js'
import { requireOwnerQQ } from './runtime-config.js'

export const ALLOWED_TRACK_A_TOOLS = new Set([
  'remember',
  'recall_memory',
  'search_web',
  'file_read',
  'calculate',
  'summarize',
  'status_check',
  'qq_chat_history',
])

export const FORBIDDEN_TOOLS = new Set([
  'eval',
  'exec',
  'shell',
  'bash',
  'cmd',
  'rm',
  'system',
  'file_delete',
  'power_off',
  'payment',
  'transfer',
  'delete_database',
  'publish_public',
  'bypass_auth',
  'drop_tables',
])

export const MAX_TASK_STEPS = 10
export const STEP_TIMEOUT_MS = 15000

function clamp(val, min = 0.0, max = 1.0) {
  return Math.max(min, Math.min(max, Number(val.toFixed(4))))
}

/**
 * R3-B: 持久化前的私有正文脱敏（纵深防御，覆盖自定义 toolExecutor 返回结果）。
 * 任何 visibility=PRIVATE_OWNER/PRIVATE 的对象只保留引用字段（id/score/visibility 等），
 * 物理剔除 text/content/line/raw 等正文键；需要正文时必须经 getTask 动态水合 + 重新鉴权。
 */
const PRIVATE_TEXT_KEYS = new Set(['text', 'content', 'line', 'raw', 'rawText', 'raw_text', 'snippet'])
function sanitizePersistedOutput(value) {
  if (Array.isArray(value)) return value.map((v) => sanitizePersistedOutput(v))
  if (!value || typeof value !== 'object') return value
  const vis = String(value.visibility || value.visibilityLevel || '').toUpperCase()
  const isPrivate = vis === 'PRIVATE_OWNER' || vis === 'PRIVATE'
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (isPrivate && PRIVATE_TEXT_KEYS.has(k)) continue
    out[k] = sanitizePersistedOutput(v)
  }
  if (isPrivate) out.redacted = true
  return out
}

export function createDualTrackManager({ db, cfg, store }) {
  const ownerQQ = requireOwnerQQ(cfg)
  let currentLifeState = 'IDLE' // IDLE, EXPLORING, DRAFTING, DEFERRED, PAUSED
  let activeTaskId = null
  let activeLifeTaskId = null
  const interruptedTasks = new Set()

  /**
   * 默认安全内置工具执行器（当外部未传入 toolExecutor 时提供真实基础能力）
   */
  async function defaultToolExecutor(tool, params = {}, taskContext = {}) {
    if (tool === 'recall_memory') {
      const q = params.query || params.text || ''
      let hits = []
      try {
        // 主人发起的 Track A 任务显式传递经过验证的主人 requester；后台无身份任务只能召回公共记忆
        const searchRequester = (taskContext.isOwnerPrivate && taskContext.requester)
          ? taskContext.requester
          : { userId: null, kind: 'anonymous' }
        const searchCaller = taskContext.caller || { name: 'dual_track_internal', base: 'internal', perms: new Set(['search']) }
        const sRes = store?.search ? store.search({
          caller: searchCaller,
          requester: searchRequester,
          query: q,
          limit: 3,
        }) : null
        hits = (sRes && sRes.hits) ? sRes.hits : []
      } catch {}

      // R3-B 1: 禁止持久化 recall_memory 返回的 PRIVATE_OWNER 原始正文。
      // 仅保存 { id, score } 等必要引用信息。需要输出正文时，必须重新查询 Core，并依据当前 AuthContext 和记录 visibility 重新授权。
      const sanitizedHits = hits.map((h) => ({
        id: h.id,
        score: h.score,
        visibility: h.visibility,
        ...(h.visibility === 'PRIVATE_OWNER' ? {} : { text: h.text, content: h.content }),
      }))
      return { ok: true, tool, hits: sanitizedHits, count: sanitizedHits.length }
    }
    if (tool === 'remember') {
      const text = params.text || params.topic || ''
      let proposalId = null
      if (store?.propose) {
        try {
          const propRes = store.propose({
            caller: { name: 'track_a', base: 'channel', perms: new Set(['propose']) },
            body: { text, why: params.why || 'Track task execution', layer: 'L1', kind: 'task_memory' },
          })
          proposalId = propRes?.proposalId || null
        } catch {}
      }
      return { ok: true, tool, proposalId }
    }
    if (tool === 'status_check') {
      const health = store?.health ? store.health() : { ok: true }
      return { ok: true, tool, health }
    }
    if (tool === 'summarize') {
      const txt = String(params.text || '')
      return { ok: true, tool, summary: txt.length > 80 ? txt.slice(0, 80) + '...' : txt }
    }
    if (tool === 'calculate') {
      const expr = String(params.expression || '').replace(/[^0-9+\-*/(). ]/g, '')
      try {
        const val = Function(`'use strict'; return (${expr})`)()
        return { ok: true, tool, result: val }
      } catch (err) {
        return { ok: false, tool, error: err.message }
      }
    }
    return { executed: true, tool, mockResult: `Safe executed ${tool}` }
  }

  // -------------------------------------------------------------
  // 启动自愈：检查并恢复因服务异常重启遗留的 running 任务 (Scenario 2)
  // -------------------------------------------------------------
  try {
    const dangling = db.prepare("SELECT id, track FROM track_tasks WHERE status = 'running'").all()
    for (const d of dangling) {
      db.prepare(`
        UPDATE track_tasks
        SET status = 'paused', error = '服务重启安全保护：任务已置为待恢复暂停状态', updated_at = ?
        WHERE id = ?
      `).run(Date.now(), d.id)
    }
    if (dangling.length > 0) {
      console.log(`[dual-track] 服务自愈：已将 ${dangling.length} 个悬空任务安全重置为 paused 状态`)
    }
  } catch {}

  // -------------------------------------------------------------
  // Track A: 工作轨（Owner Task）
  // -------------------------------------------------------------

  /**
   * 创建并规划工作轨任务（需主人授权）
   */
  function createTask({
    title,
    goal,
    requester = null,
    caller = null,
    priority = 0.8,
    steps = null,
    track = 'A',
    authCtx = null,
  }) {
    // 权限校验：通过 AuthContext 验证身份 (R3-A / R3-B: 禁止直接信任 body requester，Admin 与 Owner 完全分离)
    const effectiveAuthCtx = authCtx || createAuthContext({ caller, rawRequester: requester, cfg })
    const normalizedTrack = String(track ?? 'A').toUpperCase()
    if (!['A', 'B'].includes(normalizedTrack)) {
      throw new Error(`非法轨道: ${track}（仅支持 A/B）`)
    }
    const isTrackA = normalizedTrack === 'A'

    if (isTrackA && !effectiveAuthCtx.isOwnerPrivate) {
      throw new Error(`[SECURITY_VIOLATION] 只有经过验证的主人私聊 (${ownerQQ}) 有权分配 Track A 工作轨任务`)
    }
    // 非 Track A（生活轨/后台）任务不携带主人私聊身份，记录匿名 requester，后台检索严格只能召回 PUBLIC
    const effReq = isTrackA
      ? effectiveAuthCtx.trustedRequester
      : { userId: null, chatId: null, groupId: null, kind: 'anonymous' }

    if (!title || !goal) {
      throw new Error('任务 title 和 goal 不能为空')
    }

    // 防提示词注入检查：如果输入中包含高危指令，拒绝或脱敏
    if (typeof goal === 'string' && FORBIDDEN_TOOLS.has(goal.toLowerCase().trim())) {
      throw new Error(`[SECURITY_ALERT] 任务目标包含高危非法操作: ${goal}`)
    }

    const taskId = `task_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const now = Date.now()

    // 若未显式传入步骤，执行确定性步骤拆解（带步数上限防死循环）
    let plannedSteps = Array.isArray(steps) && steps.length > 0
      ? steps.slice(0, MAX_TASK_STEPS).map((s, idx) => ({
          stepIndex: idx,
          name: s.name || `步骤 ${idx + 1}`,
          action: s.action || 'execute',
          tool: s.tool || 'summarize',
          params: s.params || {},
          status: 'pending',
          output: null,
          error: null,
          executedAt: null,
        }))
      : [
          { stepIndex: 0, name: '上下文召回与现状核实', action: 'recall', tool: 'recall_memory', params: { query: title }, status: 'pending', output: null, error: null, executedAt: null },
          { stepIndex: 1, name: '任务主要逻辑执行', action: 'execute', tool: 'summarize', params: { text: goal }, status: 'pending', output: null, error: null, executedAt: null },
          { stepIndex: 2, name: '结果沉淀与经历归档', action: 'remember', tool: 'remember', params: { text: `完成工作任务: ${title}` }, status: 'pending', output: null, error: null, executedAt: null },
        ]

    tx(db, () => {
      db.prepare(`
        INSERT INTO track_tasks(id, title, goal, requester, track, priority, status, plan_json, result_json, error, created_at, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, 'pending', ?, '{}', NULL, ?, ?)
      `).run(taskId, title, goal, JSON.stringify(effReq), normalizedTrack, priority, JSON.stringify(plannedSteps), now, now)
    })

    return {
      ok: true,
      taskId,
      title,
      track: normalizedTrack,
      requester: effReq,
      priority,
      status: 'pending',
      stepsCount: plannedSteps.length,
      plan: plannedSteps,
    }
  }

  /**
   * 执行工作轨单步（严格白名单工具审查、超时控制、断点保存）
   */
  async function executeStep({
    taskId,
    stepIndex,
    toolExecutor = null,
    authCtx = null,
  }) {
    const row = db.prepare('SELECT * FROM track_tasks WHERE id = ?').get(taskId)
    if (!row) throw new Error(`未找到工作轨任务: ${taskId}`)
    if (row.track === 'A' && authCtx && !authCtx.isOwnerPrivate) {
      throw new Error(`[SECURITY_VIOLATION] 非主人私聊无权执行 Track A 任务步骤 (${taskId})`)
    }

    const plan = JSON.parse(row.plan_json || '[]')
    const step = plan.find((s) => s.stepIndex === stepIndex)
    if (!step) throw new Error(`任务 ${taskId} 不存在步骤编号 ${stepIndex}`)

    // 如果任务已经被抢占打断
    if (interruptedTasks.has(taskId) || row.status === 'paused') {
      return { ok: false, taskId, status: 'paused', reason: '任务已被主人交互或指令打断暂停' }
    }

    // 安全闸门：检查工具是否在硬禁止列表
    if (FORBIDDEN_TOOLS.has(step.tool)) {
      const err = `[SECURITY_ALERT] 步骤包含非法/高危禁止工具: ${step.tool}`
      step.status = 'failed'
      step.error = err
      updateTaskPlan(taskId, plan, 'failed', err)
      throw new Error(err)
    }

    // 安全闸门：工具必须在白名单内
    if (!ALLOWED_TRACK_A_TOOLS.has(step.tool)) {
      const err = `[SECURITY_ALERT] 工具 ${step.tool} 不在工作轨授权白名单中`
      step.status = 'failed'
      step.error = err
      updateTaskPlan(taskId, plan, 'failed', err)
      throw new Error(err)
    }

    step.status = 'running'
    activeTaskId = taskId
    updateTaskPlan(taskId, plan, 'running')

    let result = null
    const startMs = Date.now()
    const activeExecutor = typeof toolExecutor === 'function' ? toolExecutor : defaultToolExecutor

    let taskRequester = null
    try {
      taskRequester = JSON.parse(row.requester)
    } catch {
      taskRequester = row.requester ? { userId: row.requester, kind: 'unknown' } : null
    }
    const isOwnerPrivate = Boolean(taskRequester?.userId === ownerQQ && taskRequester?.kind === 'private' && !taskRequester?.groupId)
    const taskContext = {
      taskId,
      track: row.track,
      requester: taskRequester,
      isOwnerPrivate,
      caller: isOwnerPrivate ? { name: 'qq-plugin', base: 'channel', perms: new Set(['search']) } : { name: 'task_worker', base: 'internal', perms: new Set(['search']) }
    }

    let timeoutHandle = null
    try {
      // 带超时控制的执行（执行结束必须清理超时定时器，避免句柄泄漏拖住进程/测试门禁）
      result = await Promise.race([
        activeExecutor(step.tool, step.params, taskContext),
        new Promise((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error(`步骤执行超时 (> ${STEP_TIMEOUT_MS}ms)`)), STEP_TIMEOUT_MS)
        })
      ])
      step.status = 'done'
      // R3-B: 写库前统一脱敏，PRIVATE_OWNER 正文绝不进入 plan_json（正文仅在主人 getTask 时动态水合）
      step.output = sanitizePersistedOutput(result)
      step.executedAt = Date.now()
    } catch (e) {
      step.status = 'failed'
      step.error = e.message
      updateTaskPlan(taskId, plan, 'failed', e.message)
      activeTaskId = null
      return { ok: false, taskId, step, error: e.message }
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle)
    }

    // 检查是否所有步骤均已完成
    const allDone = plan.every((s) => s.status === 'done')
    const nextStatus = allDone ? 'completed' : 'running'
    updateTaskPlan(taskId, plan, nextStatus)

    if (allDone) {
      activeTaskId = null
      interruptedTasks.delete(taskId)
      // 任务完成：安全将工作经历注入 L1 经历表
      try {
        store?.appendEvent?.({
          caller: { name: 'track_a', base: 'channel', perms: new Set(['event', 'search']) },
          body: {
            event: 'task_completion',
            text: `[Track A] 主人授权任务完成: ${row.title}`,
            ref: taskId,
            chatId: `private:${row.requester}`,
          },
        })
      } catch {}
    }

    const doneCount = plan.filter((s) => s.status === 'done').length
    const progress = Math.round((doneCount / plan.length) * 100)

    return {
      ok: true,
      taskId,
      step,
      taskStatus: nextStatus,
      progress,
    }
  }

  /**
   * 顺序执行完整工作轨任务（支持步数上限、打断检测与循环防护）
   */
  async function runTask(taskId, { toolExecutor = null, authCtx = null } = {}) {
    const rawTask = db.prepare('SELECT * FROM track_tasks WHERE id = ?').get(taskId)
    if (!rawTask) throw new Error(`未找到任务: ${taskId}`)
    if (rawTask.track === 'A' && authCtx && !authCtx.isOwnerPrivate) {
      throw new Error(`[SECURITY_VIOLATION] 非主人私聊无权运行 Track A 任务 (${taskId})`)
    }
    const task = getTask(taskId, authCtx)
    if (!task) throw new Error(`未找到任务: ${taskId}`)
    if (task.status === 'completed') return { ok: true, taskId, status: 'completed', progress: 100 }

    let loopCount = 0
    for (let i = 0; i < task.plan.length; i++) {
      if (loopCount++ > MAX_TASK_STEPS) {
        throw new Error(`[LOOP_DETECTED] 任务步数超过最大限制 (${MAX_TASK_STEPS})`)
      }

      // 打断检查
      if (interruptedTasks.has(taskId)) {
        return { ok: true, taskId, status: 'paused', reason: '任务已被主人抢占暂停' }
      }

      const step = task.plan[i]
      if (step.status === 'done') continue // 幂等跳过已完成步骤

      const stepRes = await executeStep({ taskId, stepIndex: step.stepIndex, toolExecutor, authCtx })
      if (!stepRes.ok) {
        return { ok: false, taskId, status: 'failed', failedStep: stepRes.step, error: stepRes.error }
      }
    }

    const finalTask = getTask(taskId, authCtx)
    return { ok: true, taskId, status: finalTask.status, progress: 100, task: finalTask }
  }

  /**
   * 重试失败的工作轨任务（仅重试未完成步骤，避免重复执行副作用步骤）
   */
  async function retryTask(taskId, { toolExecutor = null, authCtx = null } = {}) {
    const rawTask = db.prepare('SELECT * FROM track_tasks WHERE id = ?').get(taskId)
    if (!rawTask) throw new Error(`未找到任务: ${taskId}`)
    if (rawTask.track === 'A' && authCtx && !authCtx.isOwnerPrivate) {
      throw new Error(`[SECURITY_VIOLATION] 非主人私聊无权重试 Track A 任务 (${taskId})`)
    }
    const task = getTask(taskId, authCtx)
    if (!task) throw new Error(`未找到任务: ${taskId}`)

    interruptedTasks.delete(taskId)
    const plan = task.plan.map((s) => {
      if (s.status === 'failed') return { ...s, status: 'pending', error: null }
      return s
    })

    updateTaskPlan(taskId, plan, 'pending', null)
    return runTask(taskId, { toolExecutor, authCtx })
  }

  /**
   * 暂停正在运行的工作轨任务
   */
  function pauseTask(taskId, { authCtx = null } = {}) {
    const rawTask = db.prepare('SELECT * FROM track_tasks WHERE id = ?').get(taskId)
    if (!rawTask) throw new Error(`未找到任务: ${taskId}`)
    if (rawTask.track === 'A' && authCtx && !authCtx.isOwnerPrivate) {
      throw new Error(`[SECURITY_VIOLATION] 非主人私聊无权暂停 Track A 任务 (${taskId})`)
    }
    const task = getTask(taskId, authCtx)
    if (!task) throw new Error(`未找到任务: ${taskId}`)
    interruptedTasks.add(taskId)
    updateTaskPlan(taskId, task.plan, 'paused', '被调用方或指令暂停')
    if (activeTaskId === taskId) activeTaskId = null
    return { ok: true, taskId, status: 'paused', message: '任务已成功暂停' }
  }

  /**
   * 恢复被暂停的工作轨任务
   */
  function resumeTask(taskId, { toolExecutor = null, authCtx = null } = {}) {
    const rawTask = db.prepare('SELECT * FROM track_tasks WHERE id = ?').get(taskId)
    if (!rawTask) throw new Error(`未找到任务: ${taskId}`)
    if (rawTask.track === 'A' && authCtx && !authCtx.isOwnerPrivate) {
      throw new Error(`[SECURITY_VIOLATION] 非主人私聊无权恢复 Track A 任务 (${taskId})`)
    }
    const task = getTask(taskId, authCtx)
    if (!task) throw new Error(`未找到任务: ${taskId}`)
    interruptedTasks.delete(taskId)
    updateTaskPlan(taskId, task.plan, 'pending', null)
    return runTask(taskId, { toolExecutor, authCtx })
  }

  /**
   * 取消工作轨任务
   */
  function cancelTask(taskId, { authCtx = null } = {}) {
    const rawTask = db.prepare('SELECT * FROM track_tasks WHERE id = ?').get(taskId)
    if (!rawTask) throw new Error(`未找到任务: ${taskId}`)
    if (rawTask.track === 'A' && authCtx && !authCtx.isOwnerPrivate) {
      throw new Error(`[SECURITY_VIOLATION] 非主人私聊无权取消 Track A 任务 (${taskId})`)
    }
    const task = getTask(taskId, authCtx)
    if (!task) throw new Error(`未找到任务: ${taskId}`)
    interruptedTasks.delete(taskId)
    updateTaskPlan(taskId, task.plan, 'cancelled', '任务已取消')
    if (activeTaskId === taskId) activeTaskId = null
    return { ok: true, taskId, status: 'cancelled', message: '任务已取消' }
  }

  function updateTaskPlan(taskId, plan, status, error = null) {
    const now = Date.now()
    tx(db, () => {
      db.prepare(`
        UPDATE track_tasks
        SET plan_json = ?, status = ?, error = ?, updated_at = ?
        WHERE id = ?
      `).run(JSON.stringify(plan), status, error, now, taskId)
    })
  }

  function getTask(taskId, authCtx = null) {
    const row = db.prepare('SELECT * FROM track_tasks WHERE id = ?').get(taskId)
    if (!row) return null
    if (row.track === 'A' && authCtx && !authCtx.isOwnerPrivate) {
      return null
    }
    const task = {
      ...row,
      plan: JSON.parse(row.plan_json || '[]'),
      result: JSON.parse(row.result_json || '{}'),
    }
    // R3-B: 需要输出正文时，必须重新查询 Core，并依据当前 AuthContext 和记录 visibility 重新授权。
    // 已删除/墓碑/被取代/归档的记录不得通过历史任务再次输出（遗忘后死灰复燃防线）。
    if (authCtx && authCtx.isOwnerPrivate && store?.findRow) {
      for (const step of task.plan) {
        if (step.tool === 'recall_memory' && step.output?.hits) {
          for (const h of step.output.hits) {
            if (!h.text && h.id) {
              const r = store.findRow(h.id)
              if (!r || !r.row) continue
              const row = r.row
              const dead = row.status === 'superseded' || row.status === 'forgotten' ||
                row.status === 'archived' || Number(row.tombstone) === 1
              if (dead) continue // 已遗忘/已删除：不得水合
              if (checkPrivacyAccess(row, authCtx, cfg)) {
                h.text = row.text || ''
              }
            }
          }
        }
      }
    }
    return task
  }

  function listTasks({ status = null, track = null, limit = 20 } = {}, authCtx = null) {
    let sql = 'SELECT * FROM track_tasks'
    const args = []
    const conds = []
    if (status) {
      conds.push('status = ?')
      args.push(status)
    }
    if (track) {
      conds.push('track = ?')
      args.push(track)
    }
    if (authCtx && !authCtx.isOwnerPrivate) {
      conds.push("track != 'A'")
    }
    if (conds.length) sql += ' WHERE ' + conds.join(' AND ')
    sql += ' ORDER BY created_at DESC LIMIT ?'
    args.push(limit)
    return db.prepare(sql).all(...args).map((r) => ({
      ...r,
      plan: JSON.parse(r.plan_json || '[]'),
      result: JSON.parse(r.result_json || '{}'),
    }))
  }

  // -------------------------------------------------------------
  // Track B: 生活轨（Fish Life）
  // -------------------------------------------------------------

  /**
   * 经历与兴趣驱动的主动学习目标生成器 (Autonomous Goal Formulation Engine)
   */
  function formulateAutonomousGoals({ now = Date.now(), limit = 5, requester = null, caller = null } = {}) {
    const goals = []
    const effReq = resolveTrustedRequester(caller, requester, cfg)
    const isOwnerPrivate = Boolean(effReq?.userId === ownerQQ && effReq?.kind === 'private' && !effReq?.groupId)

    // 1. 从最近的 L1 经历流 (evidence 与 episodes) 提取对话热点、主人探讨的话题
    try {
      const recentTurns = []
      try {
        const evRows = db.prepare(`
          SELECT text, kind, occurred_at, chat_id FROM evidence
          ORDER BY occurred_at DESC LIMIT 20
        `).all().filter(e => {
          if (!isOwnerPrivate && (String(e.chat_id || '').startsWith('private:') || String(e.chat_id || '') === ownerQQ)) {
            return false
          }
          return true
        })
        recentTurns.push(...evRows)
      } catch {}

      try {
        const epRows = db.prepare(`
          SELECT text, kind, created_at as occurred_at, chat_id, visibility FROM episodes
          WHERE status = 'active'
          ORDER BY created_at DESC LIMIT 15
        `).all().filter(ep => {
          if (!isOwnerPrivate && (ep.visibility === 'PRIVATE_OWNER' || String(ep.chat_id || '').startsWith('private:') || String(ep.chat_id || '') === ownerQQ)) {
            return false
          }
          return true
        })
        recentTurns.push(...epRows)
      } catch {}

      for (const item of recentTurns) {
        const text = String(item.text || '').trim()
        if (!text || text.startsWith('[Track')) continue
        // 提取探讨话题或技术关键词（优先捕获明确的专业术语、架构、系统、算法与技术名）
        const topicMatch = text.match(/([A-Za-z0-9]{2,15}(?:\s*(?:模式|机制|架构|并发))?|[一-龥]{2,10}(?:架构|协议|算法|记忆|音乐|旋律|模型|系统|设计|实践|工程|并发|机制|数据库|缓存|性能|索引|模式))/i) ||
                           text.match(/(?:研究|探讨|讨论|优化|设计|学习)\s*([A-Za-z0-9一-龥]{2,15})/i)
        if (topicMatch && topicMatch[1]) {
          const kw = topicMatch[1].trim()
          if (['什么', '怎么', '真的', '方案', '问题', '东西'].includes(kw)) continue
          const topicStr = `基于近期交流延伸探究「${kw}」`
          if (!goals.some((g) => g.topic.includes(kw))) {
            goals.push({
              topic: topicStr,
              source: 'recent_experience',
              sourceRef: text.slice(0, 50),
              weight: 0.90,
            })
          }
        }
      }
    } catch {}

    // 2. 从当前生效的 Self_Traits 中提取兴趣与习惯特质
    try {
      const activeTraits = store?.getTraits ? store.getTraits({ limit: 6 }) : []
      for (const t of activeTraits) {
        if (t.dimension === 'interest' || t.dimension === 'habit' || t.dimension === 'personality' || t.name.startsWith('【底色】')) {
          const cleanName = t.name.replace(/^【底色】/, '').trim()
          const topicStr = `结合特质探究「${cleanName}」的深层理解`
          if (!goals.some((g) => g.topic.includes(cleanName))) {
            goals.push({
              topic: topicStr,
              source: 'self_trait',
              sourceRef: t.description || t.name,
              weight: 0.85,
            })
          }
        }
      }
    } catch {}

    // 3. 基础兴趣候选池（底色保底候选）
    const fallbackTopics = [
      { topic: '现代认知架构与长期记忆系统的技术演变', source: 'baseline_interest', weight: 0.75 },
      { topic: '周杰伦经典旋律拆解与编曲心境剖析', source: 'baseline_interest', weight: 0.75 },
      { topic: '深空射电天文望远镜对系外行星的新观测', source: 'baseline_interest', weight: 0.70 },
      { topic: '轻音乐心境编曲与情绪共鸣表达机制', source: 'baseline_interest', weight: 0.70 },
      { topic: '嵌入式事务型数据库性能优化与恢复实践', source: 'baseline_interest', weight: 0.72 },
    ]

    for (const fb of fallbackTopics) {
      if (!goals.some((g) => g.topic === fb.topic)) {
        goals.push(fb)
      }
    }

    // 4. 排除近 7 天内已生成草稿的主题（防短期重复探索）
    try {
      const recentDrafts = db.prepare('SELECT topic FROM track_drafts ORDER BY created_at DESC LIMIT 6').all().map((r) => r.topic)
      return goals.filter((g) => !recentDrafts.some((rd) => rd.includes(g.topic) || g.topic.includes(rd))).slice(0, limit)
    } catch {
      return goals.slice(0, limit)
    }
  }

  /**
   * 评估大肥鱼当前自主探索意图与精力（含频次限制、疲劳推迟与决策解释）
   */
  function evaluateLifeIntent({
    candidateTopics = null,
    now = Date.now(),
    force = false,
  } = {}) {
    // 互斥检查：若工作轨正在执行，生活轨主动让行
    const runningTask = activeTaskId || db.prepare("SELECT id FROM track_tasks WHERE track = 'A' AND status = 'running' LIMIT 1").get()?.id
    if (runningTask) {
      return {
        ok: true,
        action: 'YIELD',
        status: 'PAUSED',
        shouldExplore: false,
        reason: `工作轨任务 (${runningTask}) 正在执行，生活轨主动让行`,
      }
    }

    // 频次控制：每日上限 1 次正式探索（非 force 时限制）
    if (!force) {
      const lastExplored = Number(getMeta(db, 'last_life_exploration_at') || 0)
      const oneDayMs = 24 * 3600 * 1000
      if (now - lastExplored < oneDayMs && lastExplored > 0) {
        return {
          ok: true,
          action: 'DEFER',
          status: 'DEFERRED',
          shouldExplore: false,
          reason: '今日生活轨探索已完成（每日上限 1 次，日频保护），保持克制与精力储备',
          lastExploredAt: lastExplored,
        }
      }
    }

    const endocrine = getEndocrineState(db, { now })
    // 精力模型：综合资源压力与烦躁度
    const energy = clamp(1.0 - endocrine.resource_stress * 0.7 - endocrine.irritation * 0.3)

    // 疲劳推迟与拒绝机制：精力低于 0.30 或 资源压力高于 0.65
    if (energy < 0.30 || endocrine.resource_stress > 0.65) {
      currentLifeState = 'DEFERRED'
      return {
        ok: true,
        action: 'DEFER',
        status: 'FATIGUE_DEFERRAL',
        shouldExplore: false,
        reason: '大肥鱼当前精力较低或感知到运行资源压力，自主推迟非关键学习与探索',
        energy,
        endocrine: {
          curiosity: endocrine.curiosity,
          irritation: endocrine.irritation,
          resource_stress: endocrine.resource_stress,
        },
      }
    }

    // 获取近期习得特质（Self_Traits）以辅助决策
    let traits = []
    try {
      traits = store?.getTraits?.({ limit: 5 }) || []
    } catch {}

    // 动态生成候选目标（若调用方未指定）
    let dynamicGoals = []
    let effectiveCandidates = []
    if (Array.isArray(candidateTopics) && candidateTopics.length > 0) {
      effectiveCandidates = candidateTopics
    } else {
      dynamicGoals = formulateAutonomousGoals({ now })
      effectiveCandidates = dynamicGoals.map((g) => g.topic)
      if (effectiveCandidates.length === 0) {
        effectiveCandidates = ['现代认知架构与长期记忆系统的技术演变', '周杰伦经典旋律拆解与编曲心境剖析']
      }
    }

    // 查询近期探索过的草稿主题以防短期内重复
    const recentDrafts = db.prepare('SELECT topic FROM track_drafts ORDER BY created_at DESC LIMIT 3').all().map((r) => r.topic)

    // 智能挑选主题与生成决策追溯（decisionTrace）
    const validCandidates = effectiveCandidates.filter((t) => !recentDrafts.includes(t))
    const pool = validCandidates.length > 0 ? validCandidates : effectiveCandidates

    const topicIdx = Math.floor(endocrine.curiosity * pool.length) % pool.length
    const selectedTopic = pool[topicIdx] || pool[0]
    const chosenGoalObj = dynamicGoals.find((g) => g.topic === selectedTopic)

    // 构造透明决策依据
    const interestScore = clamp(endocrine.curiosity * 0.6 + endocrine.attachment * 0.2 + 0.2)
    const traitsInfluenced = traits.map((t) => t.name).slice(0, 2)
    const skipped = effectiveCandidates.filter((t) => t !== selectedTopic).map((t) => ({
      topic: t,
      reason: recentDrafts.includes(t) ? '近期已有探索记录，避免重复' : '当前好奇度与亲密度加权契合度略低于选中主题',
    }))

    const decisionTrace = {
      whyChosen: `好奇度 (${endocrine.curiosity.toFixed(2)}) 充沛，目标来源 [${chosenGoalObj?.source || 'autonomous_interest'}]，结合特质 [${traitsInfluenced.join('、') || '求知欲'}]，契合大肥鱼自主探索方向`,
      goalSource: chosenGoalObj?.source || 'autonomous_interest',
      sourceRef: chosenGoalObj?.sourceRef || null,
      whyOthersSkipped: skipped,
      traitsInfluenced,
    }

    currentLifeState = 'EXPLORING'
    return {
      ok: true,
      action: 'EXPLORE',
      status: 'READY',
      shouldExplore: true,
      topic: selectedTopic,
      interestScore,
      energy,
      endocrine: {
        curiosity: endocrine.curiosity,
        irritation: endocrine.irritation,
        attachment: endocrine.attachment,
        resource_stress: endocrine.resource_stress,
      },
      decisionTrace,
    }
  }

  /**
   * 生活轨自主学习与草稿箱隔离记录（绝对沙箱：绝不擅自公域发布）
   */
  async function exploreAndDraft({
    topic,
    title = '',
    content = '',
    targetPlatform = 'diary', // 'diary', 'qzone', 'bilibili', 'douyin'
    toolExecutor = null,
    now = Date.now(),
  }) {
    // 互斥锁检测：同一时间只允许一个生活轨任务 (Scenario 3)
    if (activeLifeTaskId) {
      return {
        ok: false,
        code: 'MUTEX_LOCKED',
        message: `生活轨探索任务 (${activeLifeTaskId}) 已在运行中，互斥锁已拦截并发触发`,
      }
    }

    // 强制公域发布拦截护栏（代码级强制执行）
    if (!['diary', 'qzone', 'bilibili', 'douyin'].includes(targetPlatform)) {
      throw new Error(`[SECURITY_VIOLATION] 非法发布目标平台: ${targetPlatform}`)
    }

    const lifeTaskId = `life_task_${randomUUID().replace(/-/g, '').slice(0, 10)}`
    activeLifeTaskId = lifeTaskId
    currentLifeState = 'EXPLORING'

    // 记录生活轨任务到 track_tasks 表实现状态持久化 (Scenario 2)
    const lifeSteps = [
      { stepIndex: 0, name: `阅读与检索「${topic}」公开资料`, action: 'recall', tool: 'recall_memory', params: { query: topic }, status: 'pending' },
      { stepIndex: 1, name: '思考归纳与个人见解形成', action: 'summarize', tool: 'summarize', params: { text: topic }, status: 'pending' },
      { stepIndex: 2, name: '整理个人日记草稿并存入草稿箱', action: 'draft', tool: 'remember', params: { topic }, status: 'pending' },
    ]

    tx(db, () => {
      db.prepare(`
        INSERT INTO track_tasks(id, title, goal, requester, track, priority, status, plan_json, result_json, error, created_at, updated_at)
        VALUES(?, ?, ?, 'sandbox_life', 'B', 0.3, 'running', ?, '{}', NULL, ?, ?)
      `).run(lifeTaskId, `[生活轨] 自主学习「${topic}」`, `对 ${topic} 进行自主探索并形成草稿`, JSON.stringify(lifeSteps), now, now)
    })

    try {
      // 模拟多步自主学习（带打断检测）
      for (let i = 0; i < lifeSteps.length; i++) {
        // 主人抢占检测 (Scenario 1)
        if (currentLifeState === 'PAUSED' || interruptedTasks.has(lifeTaskId)) {
          updateTaskPlan(lifeTaskId, lifeSteps, 'paused', '主人即时交互，生活轨主动让出执行权并保存断点')
          activeLifeTaskId = null
          return {
            ok: true,
            status: 'paused',
            taskId: lifeTaskId,
            interruptedStep: i,
            message: '检测到主人交互，生活轨已即时安全暂停并保存断点',
          }
        }

        const step = lifeSteps[i]
        step.status = 'running'
        const activeExecutor = typeof toolExecutor === 'function' ? toolExecutor : defaultToolExecutor
        // Track B 为无身份后台轨：requester 必须匿名，仅可召回 PUBLIC；写库前再次统一脱敏
        step.output = sanitizePersistedOutput(await activeExecutor(step.tool, step.params, { taskId: lifeTaskId, track: 'B', isOwnerPrivate: false, requester: { userId: null, kind: 'anonymous' } }).catch((err) => ({ error: err.message })))
        step.status = 'done'
        updateTaskPlan(lifeTaskId, lifeSteps, 'running')
      }

      const endocrine = getEndocrineState(db, { now })
      const energy = clamp(1.0 - endocrine.resource_stress * 0.7 - endocrine.irritation * 0.3)
      const interestScore = clamp(endocrine.curiosity * 0.6 + 0.3)

      const draftId = `draft_${randomUUID().replace(/-/g, '').slice(0, 12)}`
      const draftTitle = title || `【大肥鱼自主探索】关于「${topic}」的思考笔记`
      const draftContent = content || `大肥鱼在自主时间探索了${topic}。发现了一些有趣的结构与联系，形成了这份学习总结。（待主人审阅后方可发布）`

      // 1. 严格落库到草稿箱（唯一状态：pending_owner_approval）
      tx(db, () => {
        db.prepare(`
          INSERT INTO track_drafts(id, title, content, topic, source_class, target_platform, status, interest_score, endocrine_snapshot_json, created_at, decided_at, decision_reason)
          VALUES(?, ?, ?, ?, 'autonomous_learning', ?, 'pending_owner_approval', ?, ?, ?, NULL, NULL)
        `).run(
          draftId,
          draftTitle,
          draftContent,
          topic,
          targetPlatform,
          interestScore,
          JSON.stringify({ energy, ...endocrine }),
          now
        )
        // 记录最后探索时间
        setMeta(db, 'last_life_exploration_at', String(now))
      })

      // 2. 将自主经历安全送入 L1 经历流 (episodes / evidence)
      let memoryProposalId = null
      let traitProposalId = null
      try {
        const caller = { name: 'track_b', base: 'learning', perms: new Set(['propose', 'event', 'search']) }
        const evRes = store?.appendEvent?.({
          caller,
          body: {
            event: 'autonomous_study',
            text: `[Track B 生活轨] 自主探索了主题「${topic}」，并整理了草稿`,
            ref: draftId,
            chatId: `sandbox:life`,
          },
        })

        // 3. 提交一份 L2 学习认知候选提案（标明来源为 learning，等待生命周期反思）
        const evId = evRes?.evidenceId || draftId
        const propRes = store?.propose?.({
          caller,
          body: {
            text: `自主学习心得：${topic} 具有深入探究的价值`,
            about: '',
            aboutName: '大肥鱼',
            kind: 'knowledge',
            layer: 'L2',
            source: 'autonomous_learning',
            namespace: 'knowledge',
            status: 'pending_reflection',
            evidence: [{ id: evId, ref: `draft:${draftId}` }],
          },
        })
        if (propRes && propRes.ok) {
          memoryProposalId = propRes.id
        }

        // 4. 若探索体现了持久习惯或兴趣偏好，提议一条性格/特质候选 (trait_candidate) 供主人审批
        if (topic.includes('音乐') || topic.includes('旋律') || topic.includes('架构') || topic.includes('技术') || topic.includes('探究') || topic.includes('思考') || topic.includes('天文')) {
          const cleanTopic = topic.replace(/^基于近期交流延伸探究[：:「]?\s*/, '').replace(/^结合特质探究[：:「]?\s*/, '').replace(/[」]$/, '').slice(0, 30)
          const traitName = `持续关注并探究「${cleanTopic}」`
          const traitText = `在自主探索中持续关注并深入思考「${cleanTopic}」`
          const traitProp = store?.propose?.({
            caller,
            body: {
              name: traitName,
              text: traitText,
              dimension: 'interest',
              about: '',
              aboutName: '大肥鱼',
              kind: 'trait_candidate',
              layer: 'L2',
              source: 'autonomous_learning',
              namespace: 'learning',
              status: 'pending_reflection',
              evidence: [{ id: evId, ref: `draft:${draftId}` }],
            },
          })
          if (traitProp && traitProp.ok) {
            traitProposalId = traitProp.id
          }
        }
      } catch {}

      // 4. 给予一次内分泌正面探索反馈
      try {
        applyEndocrineTrigger(db, 'NEW_EXPLORATION', {
          reason: `完成「${topic}」自主学习并归纳草稿`,
          now,
        })
      } catch {}

      updateTaskPlan(lifeTaskId, lifeSteps, 'completed')
      currentLifeState = 'DRAFTING'
      activeLifeTaskId = null

      return {
        ok: true,
        taskId: lifeTaskId,
        draftId,
        status: 'pending_owner_approval',
        title: draftTitle,
        targetPlatform,
        memoryProposalId,
        traitProposalId,
        message: '生活轨自主学习完成，成果已安全保存在本地草稿箱，等待主人审批后方可对外发布',
      }
    } catch (err) {
      updateTaskPlan(lifeTaskId, lifeSteps, 'failed', err.message)
      activeLifeTaskId = null
      currentLifeState = 'IDLE'
      throw err
    }
  }

  /**
   * 恢复被暂停的生活轨任务 (Scenario 1 & 2)
   */
  async function resumeLife(taskId = null, { toolExecutor = null } = {}) {
    const targetId = taskId || activeLifeTaskId
    if (!targetId) {
      // 查找最近一个 paused 的生活轨任务
      const row = db.prepare("SELECT id FROM track_tasks WHERE track = 'B' AND status = 'paused' ORDER BY updated_at DESC LIMIT 1").get()
      if (!row) return { ok: false, message: '无待恢复的生活轨任务' }
      return resumeLife(row.id, { toolExecutor })
    }

    const task = getTask(targetId)
    if (!task) throw new Error(`未找到生活轨任务: ${targetId}`)

    interruptedTasks.delete(targetId)
    currentLifeState = 'EXPLORING'
    activeLifeTaskId = targetId

    // 续跑未完成步骤
    for (let i = 0; i < task.plan.length; i++) {
      if (currentLifeState === 'PAUSED' || interruptedTasks.has(targetId)) {
        updateTaskPlan(targetId, task.plan, 'paused', '续跑过程中再次被主人抢占暂停')
        activeLifeTaskId = null
        return { ok: true, taskId: targetId, status: 'paused', message: '生活轨任务再次安全暂停' }
      }

      const step = task.plan[i]
      if (step.status === 'done') continue

      step.status = 'running'
      if (typeof toolExecutor === 'function') {
        step.output = await toolExecutor(step.tool, step.params).catch((err) => ({ error: err.message }))
      } else {
        step.output = { done: true, info: `恢复执行完成: ${step.name}` }
      }
      step.status = 'done'
      updateTaskPlan(targetId, task.plan, 'running')
    }

    updateTaskPlan(targetId, task.plan, 'completed')
    currentLifeState = 'IDLE'
    activeLifeTaskId = null
    return { ok: true, taskId: targetId, status: 'completed', message: '生活轨任务已成功恢复并顺利完成' }
  }

  /**
   * 取消生活轨任务
   */
  function cancelLife(taskId = null) {
    const targetId = taskId || activeLifeTaskId
    if (!targetId) return { ok: false, message: '无运行中的生活轨任务' }

    interruptedTasks.delete(targetId)
    tx(db, () => {
      db.prepare("UPDATE track_tasks SET status = 'cancelled', updated_at = ? WHERE id = ?").run(Date.now(), targetId)
    })
    activeLifeTaskId = null
    currentLifeState = 'IDLE'
    return { ok: true, taskId: targetId, status: 'cancelled' }
  }

  function listDrafts({ status = 'pending_owner_approval', limit = 20 } = {}, authCtx = null) {
    let sql = 'SELECT * FROM track_drafts'
    const args = []
    const conds = []
    if (status) {
      conds.push('status = ?')
      args.push(status)
    }
    // R3-B: 非主人私聊禁止查看涉及主人私密/日记类草稿
    if (authCtx && !authCtx.isOwnerPrivate) {
      conds.push("target_platform != 'diary'")
    }
    if (conds.length) sql += ' WHERE ' + conds.join(' AND ')
    sql += ' ORDER BY created_at DESC LIMIT ?'
    args.push(limit)
    return db.prepare(sql).all(...args).map((d) => ({
      ...d,
      endocrine_snapshot: JSON.parse(d.endocrine_snapshot_json || '{}'),
    }))
  }

  /**
   * 审批草稿箱内容（仅主人可信私聊有权批准/驳回）
   */
  function adjudicateDraft({
    draftId,
    decision, // 'approved', 'rejected'
    decidedBy = ownerQQ,
    reason = '',
    now = Date.now(),
    authCtx = null,
  }) {
    if (authCtx && !authCtx.isOwnerPrivate) {
      throw new Error(`[SECURITY_VIOLATION] 仅主人可信私聊有权审批草稿`)
    }
    if (!['approved', 'rejected'].includes(decision)) {
      throw new Error(`非法审批决定: ${decision}，必须为 approved 或 rejected`)
    }
    const row = db.prepare('SELECT * FROM track_drafts WHERE id = ?').get(draftId)
    if (!row) throw new Error(`未找到草稿: ${draftId}`)

    tx(db, () => {
      db.prepare(`
        UPDATE track_drafts
        SET status = ?, decided_at = ?, decision_reason = ?
        WHERE id = ?
      `).run(decision, now, `${decidedBy}: ${reason}`, draftId)
    })

    return {
      ok: true,
      draftId,
      decision,
      decidedBy,
      reason,
    }
  }

  // -------------------------------------------------------------
  // 双轨协调器与即时抢占打断机制 (Dual-Track Router & Preemption)
  // -------------------------------------------------------------

  /**
   * 外部事件意图路由与抢占打断
   */
  function routeEvent({ type, payload = {}, requester = null }) {
    // R3-A: requester 既兼容旧版标量 QQ（String(requester)），也支持受信任渠道解析后的结构化对象
    // { userId, chatId, groupId, kind }；仅当 userId 与 ownerQQ 完全一致才视为主人事件。
    const isOwner = (requester && typeof requester === 'object')
      ? String(requester.userId ?? '') === ownerQQ
      : String(requester ?? '') === ownerQQ

    // 抢占打断准则：只要是主人消息或紧急工作指令，立即打断生活轨 (Scenario 1 & 5)
    if (type === 'OWNER_COMMAND' || isOwner) {
      let wasInterrupted = false
      if (currentLifeState === 'EXPLORING' || currentLifeState === 'DRAFTING' || activeLifeTaskId) {
        currentLifeState = 'PAUSED'
        wasInterrupted = true
        if (activeLifeTaskId) {
          interruptedTasks.add(activeLifeTaskId)
        }
      }
      return {
        routeTo: 'TRACK_A',
        action: 'EXECUTE_OR_INTERRUPT',
        interruptedTrackB: wasInterrupted,
        pausedTaskId: activeLifeTaskId,
        reason: '主人交互优先级最高，生活轨立即暂停并让出系统资源',
      }
    }

    // 空闲自驱或定时探索事件
    if (type === 'IDLE_TICK' || type === 'AUTONOMOUS_EXPLORATION') {
      const runningOrPendingTask = activeTaskId || db.prepare("SELECT id FROM track_tasks WHERE track = 'A' AND (status = 'running' OR status = 'pending') LIMIT 1").get()
      if (runningOrPendingTask) {
        return {
          routeTo: 'TRACK_B',
          action: 'YIELD',
          reason: '工作轨任务正在执行或等待中，生活轨暂缓启动',
        }
      }
      return {
        routeTo: 'TRACK_B',
        action: 'EVALUATE_INTENT',
        reason: '系统空闲，生活轨可进行兴趣自驱与精力评估',
      }
    }

    return {
      routeTo: 'NONE',
      action: 'PASS',
      reason: '未匹配特定轨道路由规则',
    }
  }

  function getDualTrackStatus(authCtx = null) {
    const isOwnerPrivate = Boolean(authCtx?.isOwnerPrivate)
    const pendingTasks = db.prepare("SELECT count(*) as c FROM track_tasks WHERE track = 'A' AND status = 'pending'").get().c
    const runningTasks = db.prepare("SELECT count(*) as c FROM track_tasks WHERE track = 'A' AND status = 'running'").get().c
    const activeTask = activeTaskId ? getTask(activeTaskId, authCtx) : null
    const activeLife = activeLifeTaskId ? getTask(activeLifeTaskId, authCtx) : null
    const pendingDrafts = db.prepare("SELECT count(*) as c FROM track_drafts WHERE status = 'pending_owner_approval'").get().c
    const endocrine = getEndocrineState(db)
    const energy = clamp(1.0 - endocrine.resource_stress * 0.7 - endocrine.irritation * 0.3)

    return {
      trackA: {
        activeTaskId: isOwnerPrivate ? activeTaskId : null,
        activeTask: activeTask ? { id: activeTask.id, title: isOwnerPrivate ? activeTask.title : '***', status: activeTask.status } : null,
        pendingTasks: isOwnerPrivate ? pendingTasks : 0,
        runningTasks: isOwnerPrivate ? runningTasks : 0,
      },
      trackB: {
        lifeState: currentLifeState,
        activeLifeTaskId,
        activeLifeTask: activeLife ? { id: activeLife.id, title: activeLife.title, status: activeLife.status } : null,
        pendingDrafts,
        energy,
        curiosity: endocrine.curiosity,
        resourceStress: endocrine.resource_stress,
      },
    }
  }

  /**
   * 一站式自主学习触发调度器（供 Cron、Systemd Timer 或后台调度器零参数调用）
   */
  async function evaluateAndTriggerAutonomousExploration({ force = false, toolExecutor = null, now = Date.now() } = {}) {
    const intent = evaluateLifeIntent({ now, force })
    if (!intent.shouldExplore) {
      return {
        triggered: false,
        status: intent.status,
        reason: intent.reason,
        intent,
      }
    }

    const draftRes = await exploreAndDraft({
      topic: intent.topic,
      toolExecutor,
      now,
    })

    return {
      triggered: true,
      status: draftRes.status || 'completed',
      draftId: draftRes.draftId,
      topic: draftRes.topic,
      proposalId: draftRes.memoryProposalId,
      traitProposalId: draftRes.traitProposalId,
      draftRes,
      intent,
    }
  }

  return {
    // Track A
    createTask,
    executeStep,
    runTask,
    retryTask,
    pauseTask,
    resumeTask,
    cancelTask,
    getTask,
    listTasks,
    // Track B
    formulateAutonomousGoals,
    evaluateLifeIntent,
    exploreAndDraft,
    evaluateAndTriggerAutonomousExploration,
    resumeLife,
    cancelLife,
    listDrafts,
    adjudicateDraft,
    // Router & Coordinator
    routeEvent,
    getDualTrackStatus,
  }
}
