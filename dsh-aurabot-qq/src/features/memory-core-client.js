import { readProtectedCredential } from '../core/protected-credentials.js'
// Aurabot 插件连接 Memory Core 的轻量、韧性客户端
// 满足超时控制（800ms）、错误熔断、单一写者保证与可信上下文传递。

function resolveToken(token, role = 'plugin') {
  if (token) return token
  if (role === 'admin' && process.env.MC_ADMIN_TOKEN) return process.env.MC_ADMIN_TOKEN
  if (role === 'plugin' && process.env.MC_QQ_PLUGIN_TOKEN) return process.env.MC_QQ_PLUGIN_TOKEN
  // 严禁回退读取任何历史 Home 或生产配置。
  return ''
}

export class MemoryCoreClient {
  constructor({
    baseUrl = '',
    token = '',
    adminToken = '',
    credentialDir,
    timeoutMs = 800,
    log = console.log,
  } = {}) {
    if (!baseUrl) {
      throw new Error('[MEMORY_CORE_CONFIG_REQUIRED] MemoryCoreClient 缺少 baseUrl，严禁隐式回退到 7921')
    }
    this.baseUrl = String(baseUrl).replace(/\/$/, '')
    if (credentialDir !== undefined && (token || adminToken)) {
      throw new Error('[PROTECTED_CREDENTIAL_CONFLICT] Aurabot memory')
    }
    this.token = credentialDir === undefined ? resolveToken(token, 'plugin') : readProtectedCredential(credentialDir, 'qq-plugin')
    this.adminToken = credentialDir === undefined ? resolveToken(adminToken, 'admin') : readProtectedCredential(credentialDir, 'admin')
    this.timeoutMs = Number(timeoutMs) || 800
    this.log = log
    this.requiresFreshMemory = true
    this.isAvailable = true
    this.lastFailure = 0
  }

  async fetchWithTimeout(path, method = 'GET', body = null, query = null, timeoutOverrideMs = null, token = this.token) {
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
          'authorization': `Bearer ${token}`,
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

  async getConfig() {
    return this.fetchWithTimeout('/v1/config', 'GET')
  }

  async updateConfig({ patch, mode = 'merge', expectedRevision = null } = {}) {
    return this.fetchWithTimeout('/v1/config', 'POST', { patch, mode, expectedRevision })
  }

  async triggerReflection(payload = {}) {
    return this.fetchWithTimeout('/v1/reflection/trigger', 'POST', payload, null, 20000)
  }

  async runLifecycleSweep(payload = {}) {
    return this.fetchWithTimeout('/v1/lifecycle/sweep', 'POST', payload, null, 20000, this.adminToken || this.token)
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

  async forget(payload) {
    if (!this.adminToken) return { ok: false, status: 403, error: 'FORGET_APPROVAL_UNAVAILABLE' }
    return this.fetchWithTimeout('/v1/forget', 'POST', { ...payload, action: 'approve' }, null, null, this.adminToken)
  }

  async forgetStatus({ eventId = '' } = {}) {
    if (!eventId) return { ok: false, status: 422, error: 'MISSING_EVENT_ID' }
    return this.fetchWithTimeout('/v1/forget/status', 'GET', null, { eventId }, null, this.token)
  }

  async verifyForgetReceipt({ eventId = '', targetId = '', targetType = 'memory', response = null } = {}) {
    const status = await this.forgetStatus({ eventId })
    const data = status?.data
    if (!status?.ok || data?.ok !== true || data.found !== true || data.verified !== true) {
      return { ok: false, error: 'FORGET_STATUS_NOT_VERIFIED', status }
    }
    const pending = data.pending
    const tombstone = data.tombstone
    if (pending?.eventId !== eventId || pending?.targetId !== String(targetId) ||
        pending?.targetType !== targetType || pending?.state !== 'confirmed' ||
        tombstone?.id !== pending.tombstoneId || tombstone?.target_id !== String(targetId) ||
        tombstone?.target_type !== targetType || !['forgotten', 'superseded', 'archived'].includes(data.memoryStatus)) {
      return { ok: false, error: 'FORGET_STATUS_MISMATCH', status }
    }
    if (response?.ok === true && response.data?.ok === true) {
      const receipt = response.data.receipt
      if (receipt?.receiptVersion !== 2 || receipt.issuer !== 'memory-core' || receipt.operation !== 'forget' ||
          receipt.status !== 'forgotten' || receipt.eventId !== eventId || receipt.targetId !== String(targetId) ||
          receipt.targetType !== targetType || receipt.tombstoneId !== tombstone.id ||
          response.data.id !== targetId || response.data.status !== 'forgotten' || response.data.tombstoneId !== tombstone.id) {
        return { ok: false, error: 'FORGET_RECEIPT_MISMATCH', status }
      }
    }
    return {
      ok: true,
      receipt: {
        receiptVersion: 2, issuer: 'memory-core', operation: 'forget', status: 'forgotten',
        eventId, targetId: String(targetId), targetType, tombstoneId: tombstone.id,
        memoryStatus: data.memoryStatus, pendingState: pending.state, tombstone,
      },
      status,
    }
  }

  // ---------------------------------------------------------
  // M1-005 (P0-B)：Pending Delete 隐私屏障
  // AURABOT-REV3.1.2 / TASK-01：渠道动作固定使用渠道令牌
  //
  // memory-core-r3 的 /v1/forget/intent 要求 forget:apply（渠道令牌具备），且
  // store.registerForgetIntent 对 PRIVATE_OWNER / owner 域目标要求“已验证主人私聊上下文”
  // （authCtx.isOwnerPrivate）。admin 令牌按设计**不能**冒充主人私聊
  // （policy.resolveTrustedRequester 对 base=admin 直接降级为 anonymous），
  // 因此这里若沿用 `adminToken || token`，真实产品的单 Client 登记必然 403。
  //
  // 令牌分工是安全边界，不得混用：
  //   - 渠道令牌 this.token：/v1/forget/intent、/v1/forget/cancel、/v1/forget/failure
  //     （由平台网关验证的 chat 元数据提供主人私聊身份）；
  //   - 管理令牌 this.adminToken：仅 /v1/forget（approve）、/v1/forget/pending、
  //     /v1/forget/retry 等管理动作。严禁把管理令牌用于需要主人私聊上下文的渠道动作。
  // ---------------------------------------------------------

  /** 登记删除意图（独立于任何其它提案；Core 收到后立即全局阻断读取） */
  async forgetIntent({ id, eventId, reason = '', chat = null } = {}) {
    return this.fetchWithTimeout('/v1/forget/intent', 'POST', { id, eventId, reason, chat }, null, null, this.token)
  }

  /** 主人显式取消删除（独立授权流程；需渠道令牌 + 主人私聊上下文） */
  async forgetCancel({ eventId, reason = '', chat = null } = {}) {
    return this.fetchWithTimeout('/v1/forget/cancel', 'POST', { eventId, reason, chat }, null, null, this.token)
  }

  /** 投递失败登记（路由仅要求 forget:apply；Core 侧保持屏障不解除，仅记录原因） */
  async forgetFailure({ eventId, error = '', quarantined = false } = {}) {
    return this.fetchWithTimeout('/v1/forget/failure', 'POST', { eventId, error, quarantined }, null, null, this.token)
  }

  /** 读取当前全局隐私屏障摘要 */
  async forgetBarrier() {
    return this.fetchWithTimeout('/v1/forget/barrier', 'GET')
  }

  /** 列出未完成的删除意图（仅主人/管理员令牌） */
  async pendingForgets() {
    return this.fetchWithTimeout('/v1/forget/pending', 'GET', null, null, null, this.adminToken || this.token)
  }

  /** 人工恢复：清零重试计数，保留屏障 */
  async retryForget({ eventId = '' } = {}) {
    const token = this.adminToken || this.token
    return this.fetchWithTimeout('/v1/forget/retry', 'POST', { eventId }, null, null, token)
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

  async memoryRevision() {
    return this.fetchWithTimeout('/v1/memory/revision', 'GET')
  }

  async contextPack(requester) {
    return this.fetchWithTimeout('/v1/context', 'GET', null, requester)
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

  async createTask({ title, goal, requester = null, priority = 0.5, plan = [] } = {}) {
    return this.fetchWithTimeout('/v1/agency/task', 'POST', {
      title,
      goal,
      requester,
      priority,
      plan,
    })
  }

  async executeStep({ taskId, stepIndex } = {}) {
    return this.fetchWithTimeout('/v1/agency/step', 'POST', { taskId, stepIndex }, null, 15000)
  }

  async runTask(taskId) {
    return this.fetchWithTimeout('/v1/agency/task/run', 'POST', { taskId }, null, 20000)
  }

  async retryTask(taskId) {
    return this.fetchWithTimeout('/v1/agency/task/retry', 'POST', { taskId }, null, 20000)
  }

  async pauseTask(taskId) {
    return this.fetchWithTimeout('/v1/agency/task/pause', 'POST', { taskId })
  }

  async resumeTask(taskId) {
    return this.fetchWithTimeout('/v1/agency/task/resume', 'POST', { taskId }, null, 20000)
  }

  async cancelTask(taskId) {
    return this.fetchWithTimeout('/v1/agency/task/cancel', 'POST', { taskId })
  }

  async listTasks(opts = {}) {
    return this.fetchWithTimeout('/v1/agency/tasks', 'GET', null, opts)
  }

  async getTask(id) {
    return this.fetchWithTimeout('/v1/agency/task', 'GET', null, { id })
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

  async getAgencyStatus() {
    return this.fetchWithTimeout('/v1/agency/status', 'GET')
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
