// 统一 API（架构设计 §5）：HTTP + Bearer 能力令牌，127.0.0.1 本地回环。
// 每个请求：鉴权 → 权限检查（缺失即 403 + 入审计）→ 执行 → 全部响应带 requestId。
// 写操作的来源盖章/域检查在 store 内再判一道（纵深防御）。
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { auth, can, resolveTrustedRequester, createAuthContext } from './policy.js'

export function createApi({ cfg, store, configPolicy = null, policyLog }) {
  const started = Date.now()

  const routes = [
    { method: 'GET', path: '/v1/config', perm: () => 'context:read', handler: (c) => {
        if (c.base === 'external') return { ok: false, http: 403, error: '外部调用方无权读取 Core 配置' }
        if (!configPolicy) return { ok: false, http: 503, error: 'CONFIG_POLICY_UNAVAILABLE' }
        const health = store.health()
        return { ok: true, ...configPolicy.snapshot(), identity: { ownerQQ: cfg.ownerQQ, identityId: health.identity?.identity_id || health.identity?.id || null, continuityStatus: health.identity?.continuity_status || null }, runtime: { status: health.status, schemaVersion: health.schemaVersion } }
      } },
    { method: 'POST', path: '/v1/config', perm: () => 'update', handler: (c, b) => {
        if (c.base === 'external') return { ok: false, http: 403, error: '外部调用方无权修改 Core 配置' }
        if (!configPolicy) return { ok: false, http: 503, error: 'CONFIG_POLICY_UNAVAILABLE' }
        if (typeof b.expectedRevision !== 'string' || !b.expectedRevision) return { ok: false, http: 422, error: 'CONFIG_POLICY_REVISION_REQUIRED' }
        try {
          const result = configPolicy.update({ patch: b.patch, mode: b.mode || 'merge', expectedRevision: b.expectedRevision ?? null })
          store.audit({ caller: c.name, action: 'config:update', decision: result.ok ? 'applied' : 'rejected', detail: { mode: b.mode || 'merge', revision: result.revision || null, error: result.error || null } })
          return result
        } catch (error) {
          return { ok: false, http: 422, error: error.message }
        }
      } },
    { method: 'POST', path: '/v1/search', perm: () => 'search', handler: (c, b, _q, authCtx) => {
        return store.search({
          caller: c,
          query: b.query,
          about: b.about,
          limit: b.limit,
          mode: b.mode,
          layers: b.layers,
          includeEpisodes: b.includeEpisodes,
          context: b.context,
          intent: b.intent,
          requester: authCtx.trustedRequester,
          authCtx,
          recordHits: b.recordHits !== false,
        })
      } },
    { method: 'GET', path: '/v1/memory/revision', perm: () => 'search', handler: () => ({ ok: true, memoryRevision: store.memoryRevision() }) },
    { method: 'POST', path: '/v1/propose', perm: () => 'propose', handler: (c, b) => store.propose({ caller: c, body: b }) },
    { method: 'POST', path: '/v1/confirm', perm: () => 'confirm:approve', handler: (c, b) => store.confirm({ caller: c, body: b }) },
    { method: 'POST', path: '/v1/update', perm: () => 'update', handler: (c, b, _q, authCtx) => store.update({ caller: c, body: b, authCtx }) },
    { method: 'POST', path: '/v1/archive', perm: () => 'archive', handler: (c, b) => store.archive({ caller: c, body: b }) },
    { method: 'POST', path: '/v1/unarchive', perm: () => 'archive', handler: (c, b) => store.unarchive({ caller: c, body: b }) },
    { method: 'POST', path: '/v1/event', perm: () => 'event', handler: (c, b) => store.appendEvent({ caller: c, body: b }) },
    { method: 'GET', path: '/v1/context', perm: () => 'context:read', handler: (c, _b, _q, authCtx) => {
        if (c.base === 'external') {
          return { ok: false, http: 403, error: '外部调用方无权访问上下文 (/v1/context)' }
        }
        return store.contextPack({ requester: authCtx.trustedRequester, caller: c, authCtx })
      } },
    // M5 连续性、约定、羁绊与内分泌 API
    { method: 'GET', path: '/v1/continuity/note', perm: () => 'search', handler: (c, _b, _q, authCtx) => {
        if (c.base === 'external') {
          return { ok: false, http: 403, error: '外部调用方无权访问 continuity note' }
        }
        return store.getContinuityNote({ caller: c, requester: authCtx.trustedRequester, authCtx })
      } },
    { method: 'GET', path: '/v1/pacts', perm: () => 'search', handler: (c, _b, q, authCtx) => {
        if (c.base === 'external') {
          return { ok: false, http: 403, error: '外部调用方无权访问 pacts' }
        }
        const queryMap = Object.fromEntries(q || [])
        return store.getPactsList({ caller: c, status: queryMap.status, party: queryMap.party, requester: authCtx.trustedRequester, authCtx })
      } },
    { method: 'POST', path: '/v1/pacts', perm: () => 'propose', handler: (c, b) =>
        store.createPactEntry({ caller: c, body: b }) },
    { method: 'POST', path: '/v1/pacts/status', perm: () => 'update', handler: (c, b) =>
        store.updatePactStatusEntry({ caller: c, body: b }) },
    { method: 'GET', path: '/v1/bond', perm: () => 'search', handler: (c, _b, q, authCtx) => {
        if (c.base === 'external') {
          return { ok: false, http: 403, error: '外部调用方无权访问 bond' }
        }
        const queryMap = Object.fromEntries(q || [])
        return store.getBondState({ caller: c, entityId: queryMap.entityId, requester: authCtx.trustedRequester, authCtx })
      } },
    { method: 'POST', path: '/v1/bond', perm: () => 'confirm:approve', handler: (c, b) =>
        store.updateBondState({ caller: c, body: b }) },
    { method: 'GET', path: '/v1/endocrine/state', perm: () => 'search', handler: (c) => {
        if (c.base === 'external') {
          return { ok: false, http: 403, error: '外部调用方无权直接读取心智内分泌状态' }
        }
        return store.getEndocrine({ caller: c })
      } },
    { method: 'POST', path: '/v1/endocrine/trigger', perm: () => 'event', handler: (c, b) => {
        if (c.base === 'external') {
          return { ok: false, http: 403, error: '外部调用方无权直接触发心智内分泌扰动' }
        }
        return store.triggerEndocrine({ caller: c, body: b })
      } },
    // M6-A: 记忆反思与认知沉淀
    { method: 'POST', path: '/v1/reflection/trigger', perm: () => 'propose', handler: async (c, b) => {
        if (c.base === 'external') {
          return { ok: false, http: 403, error: '外部调用方无权直接触发记忆反思' }
        }
        return store.triggerReflection({ caller: c, body: b })
      } },
    { method: 'GET', path: '/v1/reflection/pool', perm: () => 'search', handler: (c, _b, q, authCtx) => {
        if (c.base === 'external') {
          return { ok: false, http: 403, error: '外部调用方无权访问 reflection pool' }
        }
        const queryMap = Object.fromEntries(q || [])
        return store.getReflectionPool({ caller: c, query: queryMap, requester: authCtx.trustedRequester, authCtx })
      } },
    // 待审批提案查询与详情（供主人审查与 QQ 审批命令）
    { method: 'GET', path: '/v1/proposals', perm: () => 'proposals:read', handler: (c, _b, q, authCtx) => {
        const queryMap = Object.fromEntries(q || [])
        return store.getProposalsList({ caller: c, query: queryMap, requester: authCtx.trustedRequester, authCtx })
      } },
    { method: 'GET', path: '/v1/proposals/detail', perm: () => 'proposals:read', handler: (c, _b, q, authCtx) => {
        const queryMap = Object.fromEntries(q || [])
        return store.getProposalDetail({ caller: c, id: queryMap.id, requester: authCtx.trustedRequester, authCtx })
      } },
    // M6-B: 习得性格与行为习惯特征 (Self_Traits)
    { method: 'GET', path: '/v1/traits', perm: () => 'traits:read', handler: (c, _b, q, authCtx) => {
        const queryMap = Object.fromEntries(q || [])
        const limit = Number(queryMap.limit) || 10
        const dimension = queryMap.dimension || null
        const minStrength = Number(queryMap.minStrength) || 0.2
        const traits = store.getTraits({ limit, dimension, minStrength, requester: authCtx.trustedRequester, caller: c, authCtx })
        return { ok: true, count: traits.length, traits }
      } },
    { method: 'GET', path: '/v1/traits/anchors', perm: () => 'traits:read', handler: (_c) => {
        return { ok: true, anchors: store.ensureAnchorTraits() }
      } },
    { method: 'POST', path: '/v1/traits/revise', perm: () => 'confirm:approve', handler: (_c, b) => {
        if (!b.traitId) return { ok: false, http: 400, error: '缺少 traitId 参数' }
        return store.reviseTrait({
          traitId: b.traitId,
          strengthDelta: Number(b.strengthDelta) || 0,
          newDescription: b.newDescription || null,
          status: b.status || null,
          reason: b.reason || '',
        })
      } },
    { method: 'POST', path: '/v1/traits/decay', perm: () => '*', handler: (_c, b) => {
        const halfLifeDays = Number(b.halfLifeDays) || 30
        return store.decayTraits({ halfLifeDays })
      } },
    // M6-D: 记忆生命周期管理
    { method: 'POST', path: '/v1/lifecycle/sweep', perm: () => '*', handler: (_c, b) => {
        return store.runLifecycleSweep({ dryRun: Boolean(b.dryRun), now: b.now ? Number(b.now) : undefined })
      } },
    { method: 'GET', path: '/v1/lifecycle/health', perm: () => 'search', handler: (c, _b, q, authCtx) => {
        // R3-C / B-10: 外部调用方无权探测记忆存在性与元数据 oracle
        if (c.base === 'external') {
          return { ok: false, http: 403, error: '外部调用方无权访问 lifecycle health' }
        }
        const queryMap = Object.fromEntries(q || [])
        const id = queryMap.id
        if (!id) return { ok: false, http: 400, error: '缺少 id 参数' }
        const health = store.getMemoryHealth(id, undefined, authCtx)
        if (!health) return { ok: false, http: 404, error: '记忆不存在' }
        if (health.forbidden) return { ok: false, http: 403, error: '无权访问该记忆的健康状态' }
        return { ok: true, id, health }
      } },
    // M7: 双轨运行机制 (Agency & Dual-Track)
    { method: 'POST', path: '/v1/agency/task', perm: () => 'agency:write', handler: (c, b, _q, authCtx) => {
        try {
          const track = b.track || 'A'
          if (track === 'A' && !authCtx.isOwnerPrivate) {
            return { ok: false, http: 403, error: 'SECURITY_VIOLATION: 非主人私聊无权创建 Track A 工作轨任务' }
          }
          return store.dualTrack.createTask({
            title: b.title,
            goal: b.goal,
            requester: authCtx.trustedRequester,
            caller: c,
            priority: b.priority,
            steps: b.steps,
            track,
            authCtx,
          })
        } catch (e) {
          return { ok: false, http: e.message.includes('SECURITY_VIOLATION') ? 403 : 422, error: e.message }
        }
      } },
    { method: 'POST', path: '/v1/agency/step', perm: () => 'agency:write', handler: async (c, b, _q, authCtx) => {
        try {
          return await store.dualTrack.executeStep({
            taskId: b.taskId,
            stepIndex: Number(b.stepIndex),
            toolExecutor: null,
            authCtx,
          })
        } catch (e) {
          return { ok: false, http: (e.message.includes('SECURITY_ALERT') || e.message.includes('SECURITY_VIOLATION')) ? 403 : 422, error: e.message }
        }
      } },
    { method: 'POST', path: '/v1/agency/task/run', perm: () => 'agency:write', handler: async (c, b, _q, authCtx) => {
        if (!b.taskId) return { ok: false, http: 400, error: '缺少 taskId 参数' }
        try {
          return await store.dualTrack.runTask(b.taskId, { authCtx })
        } catch (e) {
          return { ok: false, http: (e.message.includes('SECURITY_ALERT') || e.message.includes('SECURITY_VIOLATION')) ? 403 : 422, error: e.message }
        }
      } },
    { method: 'POST', path: '/v1/agency/task/retry', perm: () => 'agency:write', handler: async (c, b, _q, authCtx) => {
        if (!b.taskId) return { ok: false, http: 400, error: '缺少 taskId 参数' }
        try {
          return await store.dualTrack.retryTask(b.taskId, { authCtx })
        } catch (e) {
          return { ok: false, http: (e.message.includes('SECURITY_ALERT') || e.message.includes('SECURITY_VIOLATION')) ? 403 : 422, error: e.message }
        }
      } },
    { method: 'POST', path: '/v1/agency/task/pause', perm: () => 'agency:write', handler: (c, b, _q, authCtx) => {
        if (!b.taskId) return { ok: false, http: 400, error: '缺少 taskId 参数' }
        try {
          return store.dualTrack.pauseTask(b.taskId, { authCtx })
        } catch (e) {
          return { ok: false, http: (e.message.includes('SECURITY_ALERT') || e.message.includes('SECURITY_VIOLATION')) ? 403 : 422, error: e.message }
        }
      } },
    { method: 'POST', path: '/v1/agency/task/resume', perm: () => 'agency:write', handler: async (c, b, _q, authCtx) => {
        if (!b.taskId) return { ok: false, http: 400, error: '缺少 taskId 参数' }
        try {
          return await store.dualTrack.resumeTask(b.taskId, { authCtx })
        } catch (e) {
          return { ok: false, http: (e.message.includes('SECURITY_ALERT') || e.message.includes('SECURITY_VIOLATION')) ? 403 : 422, error: e.message }
        }
      } },
    { method: 'POST', path: '/v1/agency/task/cancel', perm: () => 'agency:write', handler: (c, b, _q, authCtx) => {
        if (!b.taskId) return { ok: false, http: 400, error: '缺少 taskId 参数' }
        try {
          return store.dualTrack.cancelTask(b.taskId, { authCtx })
        } catch (e) {
          return { ok: false, http: (e.message.includes('SECURITY_ALERT') || e.message.includes('SECURITY_VIOLATION')) ? 403 : 422, error: e.message }
        }
      } },
    { method: 'POST', path: '/v1/agency/life/resume', perm: () => 'agency:write', handler: async (c, b) => {
        try {
          return await store.dualTrack.resumeLife(b.taskId)
        } catch (e) {
          return { ok: false, http: 422, error: e.message }
        }
      } },
    { method: 'POST', path: '/v1/agency/life/cancel', perm: () => 'agency:write', handler: (c, b) => {
        try {
          return store.dualTrack.cancelLife(b.taskId, b.reason)
        } catch (e) {
          return { ok: false, http: 422, error: e.message }
        }
      } },
    { method: 'GET', path: '/v1/agency/tasks', perm: () => 'agency:read', handler: (c, _b, q, authCtx) => {
        const queryMap = Object.fromEntries(q || [])
        return { ok: true, tasks: store.dualTrack.listTasks({ status: queryMap.status, track: queryMap.track, limit: Number(queryMap.limit) || 20 }, authCtx) }
      } },
    { method: 'GET', path: '/v1/agency/task', perm: () => 'agency:read', handler: (c, _b, q, authCtx) => {
        const queryMap = Object.fromEntries(q || [])
        if (!queryMap.id) return { ok: false, http: 400, error: '缺少 id 参数' }
        const task = store.dualTrack.getTask(queryMap.id, authCtx)
        if (!task) return { ok: false, http: 404, error: '任务不存在' }
        return { ok: true, task }
      } },
    { method: 'GET', path: '/v1/agency/intent', perm: () => 'agency:read', handler: (_c) => {
        return store.dualTrack.evaluateLifeIntent()
      } },
    { method: 'GET', path: '/v1/agency/life/goals', perm: () => 'agency:read', handler: (c, _b, q, authCtx) => {
        const queryMap = Object.fromEntries(q || [])
        return { ok: true, goals: store.dualTrack.formulateAutonomousGoals({ limit: Number(queryMap.limit) || 5, requester: authCtx.trustedRequester, caller: c }) }
      } },
    { method: 'POST', path: '/v1/agency/life/trigger', perm: () => 'agency:write', handler: async (_c, b) => {
        try {
          return await store.dualTrack.evaluateAndTriggerAutonomousExploration({ force: Boolean(b?.force) })
        } catch (e) {
          return { ok: false, http: 422, error: e.message }
        }
      } },
    { method: 'POST', path: '/v1/agency/draft', perm: () => 'agency:write', handler: async (c, b) => {
        try {
          return await store.dualTrack.exploreAndDraft({
            topic: b.topic,
            title: b.title,
            content: b.content,
            targetPlatform: b.targetPlatform || 'diary',
          })
        } catch (e) {
          return { ok: false, http: 422, error: e.message }
        }
      } },
    { method: 'GET', path: '/v1/agency/drafts', perm: () => 'agency:read', handler: (c, _b, q, authCtx) => {
        const queryMap = Object.fromEntries(q || [])
        return { ok: true, drafts: store.dualTrack.listDrafts({ status: queryMap.status, limit: Number(queryMap.limit) || 20 }, authCtx) }
      } },
    { method: 'POST', path: '/v1/agency/draft/adjudicate', perm: () => 'confirm:approve', handler: (c, b, _q, authCtx) => {
        if (!authCtx.isOwnerPrivate) {
          return { ok: false, http: 403, error: 'SECURITY_VIOLATION: 仅主人可信私聊有权审批草稿' }
        }
        try {
          return store.dualTrack.adjudicateDraft({
            draftId: b.draftId,
            decision: b.decision,
            decidedBy: authCtx.trustedRequester.userId || cfg?.ownerQQ,
            reason: b.reason,
            authCtx,
          })
        } catch (e) {
          return { ok: false, http: 422, error: e.message }
        }
      } },
    { method: 'POST', path: '/v1/agency/route', perm: () => 'agency:write', handler: (c, b, _q, authCtx) => {
        return store.dualTrack.routeEvent({
          type: b.type,
          payload: b.payload,
          requester: authCtx.trustedRequester,
        })
      } },
    { method: 'GET', path: '/v1/agency/status', perm: () => 'agency:read', handler: (_c, _b, _q, authCtx) => {
        return { ok: true, status: store.dualTrack.getDualTrackStatus(authCtx) }
      } },
    // AUTO-MEM-001: 自主记忆治理与纠偏 API
    { method: 'POST', path: '/v1/memory/correct', perm: () => 'update', handler: (c, b, _q, authCtx) => {
        // R3-A / B-06: 严禁直接信任 body.callerId，只有经过白名单网关验证的主人私聊有权进行纠偏
        if (!authCtx.isOwnerPrivate) {
          return { ok: false, http: 403, error: '非主人私聊无权进行记忆纠偏' }
        }
        return store.correctMemory({
          authCtx,
          text: b.text,
          isPrivate: true,
        })
      } },
    { method: 'GET', path: '/v1/memory/budget', perm: (c) => c?.base === 'external' ? 'budget:not_allowed_for_external' : 'search', handler: (c) => {
        if (c?.base === 'external') {
          return { ok: false, http: 403, error: '外部调用方无权访问 memory budget' }
        }
        return { ok: true, budget: store.getBudgetStatus() }
      } },
    { method: 'POST', path: '/v1/memory/shadow/evaluate', perm: () => 'propose', handler: (c, b) => {
        return store.evaluateInShadow({
          callerId: b.callerId || c.name,
          sourceType: b.sourceType || 'api',
          text: b.text,
          candidate: b.candidate,
        })
      } },
    // /v1/forget 与 /v1/audit 的权限随参数变化，在 handler 内判
    { method: 'POST', path: '/v1/forget', perm: null, handler: (c, b) => {
        const want = String(b.action || 'apply') === 'approve' ? 'forget:approve' : 'forget:apply'
        if (!can(c, want)) { store.audit({ caller: c.name, action: 'forget', target: String(b.id || ''), decision: 'deny', detail: { reason: `缺少 ${want}` } }); return { ok: false, http: 403, error: `缺少 ${want} 权限` } }
        return store.forget({ caller: c, body: b })
      } },
    // M1-005 / P0-B：删除意图优先登记（独立入口，屏障立即生效，不依赖其它提案是否成功）
    { method: 'POST', path: '/v1/forget/intent', perm: () => 'forget:apply', handler: (c, b, _q, authCtx) =>
        store.registerForgetIntent({ caller: c, body: b, authCtx }) },
    { method: 'POST', path: '/v1/forget/cancel', perm: null, handler: (c, b, _q, authCtx) =>
        store.cancelForget({ caller: c, body: b, authCtx }) },
    { method: 'POST', path: '/v1/forget/failure', perm: () => 'forget:apply', handler: (c, b) =>
        store.reportForgetFailure({ caller: c, body: b }) },
    { method: 'GET', path: '/v1/forget/pending', perm: () => 'forget:approve', handler: (_c, _b, q) =>
        store.listPendingForgets({ state: String(Object.fromEntries(q || []).state || 'pending') }) },
    { method: 'GET', path: '/v1/forget/barrier', perm: () => 'forget:read', handler: () =>
        store.forgetBarrierState() },
    { method: 'GET', path: '/v1/forget/status', perm: null, handler: (caller, _body, query) => {
        if (!can(caller, 'forget:read') && !can(caller, 'forget:apply') && !can(caller, 'forget:approve')) {
          return { ok: false, http: 403, error: '缺少 forget:read/forget:apply/forget:approve 权限' }
        }
        return store.getForgetStatus({ eventId: String(Object.fromEntries(query || []).eventId || '') })
      } },
    { method: 'POST', path: '/v1/forget/retry', perm: () => 'confirm:approve', handler: (c, b) =>
        store.retryPendingForget({ caller: c, eventId: b?.eventId || '' }) },
    { method: 'GET', path: '/v1/audit', perm: null, handler: (c, _b, q) => {
        if (!can(c, 'audit:self') && !can(c, 'audit:all') && !can(c, '*')) { return { ok: false, http: 403, error: '缺少审计查询权限' } }
        return store.auditList({ caller: c, query: Object.fromEntries(q || []) })
      } },
  ]

  const server = createServer(async (req, res) => {
    const requestId = randomUUID().slice(0, 8)
    try {
      const url = new URL(req.url, 'http://localhost')
      if (req.method === 'GET' && url.pathname === '/health') {
        return send(res, 200, { ...store.health(), requestId, startedAt: started })
      }
      const token = bearer(req)
      const caller = auth(cfg, token)
      if (!caller) {
        store.audit({ caller: '(anonymous)', action: 'auth', decision: 'deny', detail: { path: url.pathname, requestId } })
        return send(res, 401, { ok: false, error: 'unauthorized', requestId })
      }
      const route = routes.find((r) => r.method === req.method && r.path === url.pathname)
      if (!route) return send(res, 404, { ok: false, error: 'not found', requestId })

      let body = {}
      if (req.method === 'POST') {
        body = await readJson(req, res, cfg.bodyLimitBytes || 262144)
        if (req.tooBig) return // P4：超限已回 413，不再二次响应
        if (body === null) return send(res, 400, { ok: false, error: 'invalid JSON body', requestId })
      }

      // R3-A: 以 policy.js 为统一权威入口，构造唯一不可变 AuthContext
      // 可信身份来源优先级：平台网关验证的 body.chat > GET query 频道元数据 > 兼容旧客户端的 body.requester。
      // 严禁让 body.requester 覆盖已提供的 body.chat：否则伪造 requester 可绕过 chat 域约束（B-04/B-06）。
      const queryMap = Object.fromEntries(url.searchParams || [])
      const queryReq = (queryMap.userId || queryMap.groupId || queryMap.chatId)
        ? { userId: queryMap.userId, kind: queryMap.kind, groupId: queryMap.groupId, chatId: queryMap.chatId }
        : undefined
      const rawReq = body.chat
        ? { userId: body.chat.userId, kind: body.chat.kind, groupId: body.chat.groupId, chatId: body.chat.chatId }
        : (body.requester !== undefined ? body.requester : queryReq)

      const authCtx = createAuthContext({ caller, rawRequester: rawReq, cfg })

      if (route.perm) {
        const need = route.perm(caller, body)
        if (!can(caller, need)) {
          store.audit({ caller: caller.name, action: route.path, target: String(body.id || body.query || ''), decision: 'deny', detail: { perm: need, requestId } })
          return send(res, 403, { ok: false, error: `缺少 ${need} 权限`, requestId })
        }
      }

      // 修复 B-11: 安全计算 perm 与 revision，避免 route.perm() 缺参导致 500
      const isSearchPerm = typeof route.perm === 'function' ? route.perm(caller, body) === 'search' : false
      const revision = (isSearchPerm || route.path === '/v1/search' || route.path === '/v1/context')
        ? store.memoryRevision?.() : undefined

      const result = await route.handler(caller, body, url.searchParams, authCtx)
      if (revision !== undefined && result && typeof result === 'object') result.memoryRevision = revision
      // 纠偏成功：返回纠偏事务提交后的 revision，调用方据此确认墓碑/取代已推进（禁止伪报成功）
      if (route.path === '/v1/memory/correct' && result && result.ok === true && typeof result === 'object') {
        result.memoryRevision = store.memoryRevision?.()
      }
      const { http, ...out } = result // http=错误码（fail()），status=领域状态（pending/auto_confirmed…）原样进响应体
      return send(res, http || 200, { ...out, requestId })
    } catch (e) {
      console.error(`[api] ${requestId} error:`, e)
      return send(res, 500, { ok: false, error: 'internal error', requestId })
    }
  })

  return server
}

function send(res, status, obj) {
  const payload = JSON.stringify(obj)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(payload)
}

function bearer(req) {
  const h = req.headers.authorization || ''
  return h.startsWith('Bearer ') ? h.slice(7).trim() : null
}

function readJson(req, res, limit) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        // P4：先回 413 再断连，让客户端拿到明确的 JSON 错误而不是 socket 消失
        req.tooBig = true
        try {
          res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: 'payload too large' }))
        } catch {}
        req.destroy()
        resolve(null)
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { resolve(null) }
    })
    req.on('error', () => resolve(null))
  })
}
