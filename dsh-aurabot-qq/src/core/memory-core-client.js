// Aurabot 插件连接 Memory Core 的轻量、韧性客户端
// 满足超时控制（800ms）、错误熔断、单一写者保证与可信上下文传递。

export class MemoryCoreClient {
  constructor({
    baseUrl = '',
    token = '',
    timeoutMs = 800,
    log = console.log,
  } = {}) {
    if (!baseUrl) {
      throw new Error('[MEMORY_CORE_CONFIG_REQUIRED] MemoryCoreClient 缺少 baseUrl，严禁隐式回退到 7921')
    }
    this.baseUrl = String(baseUrl).replace(/\/$/, '')
    this.token = token
    this.timeoutMs = Number(timeoutMs) || 800
    this.log = log
    this.isAvailable = true
    this.lastFailure = 0
  }

  async fetchWithTimeout(path, method = 'GET', body = null, query = null) {
    const url = new URL(path, this.baseUrl)
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null) url.searchParams.set(k, String(v))
      }
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)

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
}
