// Aurabot 插件连接 Memory Core (127.0.0.1:17929) 的轻量、韧性客户端
// 满足超时控制（800ms）、错误熔断、单一写者保证与可信上下文传递。

import fs from 'node:fs'

function resolveToken(token, role = 'plugin') {
  if (token) return token
  if (role === 'admin' && process.env.MC_ADMIN_TOKEN) return process.env.MC_ADMIN_TOKEN
  if (role === 'plugin' && process.env.MC_QQ_PLUGIN_TOKEN) return process.env.MC_QQ_PLUGIN_TOKEN
  try {
    const candidates = [] // R3 隔离：禁止再从生产目录/生产配置收割 token
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        const raw = JSON.parse(fs.readFileSync(p, 'utf8'))
        if (raw.callers) {
          for (const [k, v] of Object.entries(raw.callers)) {
            if (role === 'admin' && (k === 'admin' || v.base === 'admin' || v.role === 'admin' || v.name === 'admin-cli')) return v.token || k
            if (role === 'plugin' && (k === 'qq-plugin' || v.base === 'channel' || v.role === 'plugin' || v.name === 'qq-plugin')) return v.token || k
          }
        }
        if (role === 'plugin' && raw.memory?.coreToken) return raw.memory.coreToken
        if (role === 'admin' && raw.memory?.adminToken) return raw.memory.adminToken
      }
    }
  } catch {}
  return ''
}

export class MemoryCoreClient {
  constructor({
    baseUrl = 'http://127.0.0.1:17929',
    token = '',
    adminToken = '',
    timeoutMs = 800,
    log = console.log,
  } = {}) {
    this.baseUrl = String(baseUrl || 'http://127.0.0.1:17929').replace(/\/$/, '')
    this.token = resolveToken(token, 'plugin')
    this.adminToken = resolveToken(adminToken, 'admin')
    this.timeoutMs = Number(timeoutMs) || 800
    this.log = log
    this.isAvailable = true
    this.lastFailure = 0
  }

  async fetchWithTimeout(path, method = 'GET', body = null, query = null, timeoutOverrideMs = null) {
    const url = new URL(path, this.baseUrl)
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null) url.searchParams.set(k, String(v))
      }
    }

    const controller = new AbortController()
    const timeout = Number(timeoutOverrideMs) || this.timeoutMs
    const timer = setTimeout(() => controller.abort(), timeout)

    try {
      const res = await fetch(url.toString(), {
        method,
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${this.token}`,
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      })
      clearTimeout(timer)
      this.isAvailable = true
      const json = await res.json().catch(() => null)
      return { ok: res.ok, status: res.status, data: json }
    } catch (err) {
      clearTimeout(timer)
      this.isAvailable = false
      this.lastFailure = Date.now()
      return { ok: false, status: 0, error: err.name === 'AbortError' ? 'TIMEOUT' : err.message }
    }
  }

  async health() {
    return this.fetchWithTimeout('/health', 'GET')
  }

  async search({ query, about, limit = 6, mode = 'core', requester, context, layers, includeEpisodes }) {
    return this.fetchWithTimeout('/v1/search', 'POST', {
      query,
      about,
      limit,
      mode,
      requester,
      context,
      layers,
      includeEpisodes,
    })
  }

  async propose(payload) {
    return this.fetchWithTimeout('/v1/propose', 'POST', payload)
  }

  async getContinuityNote(requester) {
    return this.fetchWithTimeout('/v1/continuity/note', 'GET', null, {
      userId: requester?.userId,
      chatId: requester?.chatId,
      groupId: requester?.groupId,
      kind: requester?.kind,
    })
  }

  async getPacts(opts = {}) {
    return this.fetchWithTimeout('/v1/pacts', 'GET', null, opts)
  }

  async createPact(pact) {
    return this.fetchWithTimeout('/v1/pacts', 'POST', pact)
  }

  async updatePactStatus({ id, status, reason }) {
    return this.fetchWithTimeout('/v1/pacts/status', 'POST', { id, status, reason })
  }

  async getBond(userId) {
    return this.fetchWithTimeout('/v1/bond', 'GET', null, { userId })
  }

  async getEndocrine() {
    return this.fetchWithTimeout('/v1/endocrine/state', 'GET')
  }

  async triggerEndocrine({ eventType, delta, reason }) {
    return this.fetchWithTimeout('/v1/endocrine/trigger', 'POST', { eventType, delta, reason })
  }

  async contextPack() {
    return this.fetchWithTimeout('/v1/context', 'GET')
  }

  async listProposals({ status = 'pending', limit = 20, userId } = {}) {
    return this.fetchWithTimeout('/v1/proposals', 'GET', null, { status, limit, userId })
  }

  async getProposalDetail({ id, userId } = {}) {
    return this.fetchWithTimeout('/v1/proposals/detail', 'GET', null, { id, userId })
  }

  async confirmProposal({ id, decision, targetMemoryId, reason } = {}) {
    const token = this.adminToken || this.token
    const url = new URL('/v1/confirm', this.baseUrl)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 3000)
    try {
      const res = await fetch(url.toString(), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${token}`,
        },
        body: JSON.stringify({
          id,
          decision,
          target_uuid: targetMemoryId,
          into: targetMemoryId,
          reason,
        }),
        signal: controller.signal,
      })
      clearTimeout(timer)
      const json = await res.json().catch(() => null)
      return { ok: res.ok, status: res.status, data: json, memoryId: json?.memoryId, error: json?.error }
    } catch (err) {
      clearTimeout(timer)
      return { ok: false, status: 0, error: err.message }
    }
  }

  // ---------------------------------------------------------
  // M7 双轨系统 (Dual-Track Agency) 接口
  // ---------------------------------------------------------

  async createTask({ title, goal, requester = null, priority = 0.5, plan = [], steps = null } = {}) {
    // Core /v1/agency/task 契约字段为 `steps`；保留 `plan` 作为客户端侧历史别名，二者同时给出时以 steps 为准。
    return this.fetchWithTimeout('/v1/agency/task', 'POST', {
      title,
      goal,
      requester,
      priority,
      steps: Array.isArray(steps) ? steps : (Array.isArray(plan) ? plan : []),
    })
  }

  async executeStep({ taskId, stepIndex, requester = null } = {}) {
    return this.fetchWithTimeout('/v1/agency/step', 'POST', { taskId, stepIndex, requester }, null, 15000)
  }

  async runTask(taskId, { requester = null } = {}) {
    return this.fetchWithTimeout('/v1/agency/task/run', 'POST', { taskId, requester }, null, 20000)
  }

  async retryTask(taskId, { requester = null } = {}) {
    return this.fetchWithTimeout('/v1/agency/task/retry', 'POST', { taskId, requester }, null, 20000)
  }

  async pauseTask(taskId, { requester = null } = {}) {
    return this.fetchWithTimeout('/v1/agency/task/pause', 'POST', { taskId, requester })
  }

  async resumeTask(taskId, { requester = null } = {}) {
    return this.fetchWithTimeout('/v1/agency/task/resume', 'POST', { taskId, requester }, null, 20000)
  }

  async cancelTask(taskId, { requester = null } = {}) {
    return this.fetchWithTimeout('/v1/agency/task/cancel', 'POST', { taskId, requester })
  }

  async listTasks(opts = {}) {
    return this.fetchWithTimeout('/v1/agency/tasks', 'GET', null, opts)
  }

  async getTask(id, requester = null) {
    const query = { id }
    if (requester) {
      if (requester.userId) query.userId = requester.userId
      if (requester.chatId) query.chatId = requester.chatId
      if (requester.groupId) query.groupId = requester.groupId
      if (requester.kind) query.kind = requester.kind
    }
    return this.fetchWithTimeout('/v1/agency/task', 'GET', null, query)
  }

  async getLifeIntent() {
    return this.fetchWithTimeout('/v1/agency/intent', 'GET')
  }

  async createDraft({ topic, title, content, targetPlatform = 'diary' } = {}) {
    return this.fetchWithTimeout('/v1/agency/draft', 'POST', { topic, title, content, targetPlatform }, null, 10000)
  }

  async listDrafts(opts = {}) {
    return this.fetchWithTimeout('/v1/agency/drafts', 'GET', null, opts)
  }

  async adjudicateDraft({ draftId, decision, decidedBy = 'owner', reason = '' } = {}) {
    const token = this.adminToken || this.token
    const url = new URL('/v1/agency/draft/adjudicate', this.baseUrl)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 3000)
    try {
      const res = await fetch(url.toString(), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${token}`,
        },
        body: JSON.stringify({ draftId, decision, decidedBy, reason }),
        signal: controller.signal,
      })
      clearTimeout(timer)
      const json = await res.json().catch(() => null)
      return { ok: res.ok, status: res.status, data: json }
    } catch (err) {
      clearTimeout(timer)
      return { ok: false, status: 0, error: err.message }
    }
  }

  async resumeLife(taskId = null) {
    return this.fetchWithTimeout('/v1/agency/life/resume', 'POST', { taskId }, null, 15000)
  }

  async cancelLife(taskId = null, reason = '') {
    return this.fetchWithTimeout('/v1/agency/life/cancel', 'POST', { taskId, reason })
  }

  async routeEvent({ type, payload = {}, requester = null } = {}) {
    return this.fetchWithTimeout('/v1/agency/route', 'POST', { type, payload, requester })
  }

  async getAgencyStatus(requester = null) {
    const query = {}
    if (requester) {
      if (requester.userId) query.userId = requester.userId
      if (requester.chatId) query.chatId = requester.chatId
      if (requester.groupId) query.groupId = requester.groupId
      if (requester.kind) query.kind = requester.kind
    }
    return this.fetchWithTimeout('/v1/agency/status', 'GET', null, Object.keys(query).length ? query : null)
  }

  async getLifeGoals(opts = {}) {
    return this.fetchWithTimeout('/v1/agency/life/goals', 'GET', null, opts)
  }

  async triggerLifeExploration({ force = false } = {}) {
    return this.fetchWithTimeout('/v1/agency/life/trigger', 'POST', { force }, null, 20000)
  }

  async getAnchorTraits() {
    return this.fetchWithTimeout('/v1/traits/anchors', 'GET')
  }

  async reviseTrait({ traitId, strengthDelta = 0, newDescription = null, status = null, reason = '' } = {}) {
    const token = this.adminToken || this.token
    const url = new URL('/v1/traits/revise', this.baseUrl)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    try {
      const res = await fetch(url.toString(), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${token}`,
        },
        body: JSON.stringify({ traitId, strengthDelta, newDescription, status, reason }),
        signal: controller.signal,
      })
      clearTimeout(timer)
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.ok) {
        return { ok: false, error: data?.error || `HTTP ${res.status}` }
      }
      return { ok: true, data }
    } catch (err) {
      clearTimeout(timer)
      return { ok: false, error: err.message }
    }
  }
}
