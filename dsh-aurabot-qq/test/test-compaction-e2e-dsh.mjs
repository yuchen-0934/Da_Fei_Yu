// test/test-compaction-e2e-dsh.mjs
// AURABOT-COMPACTION-ROOTCAUSE-001: 真实 DSH Agent Loop + TokenMeter + BasicCompactionEngine +
// ToolResultPruner + JSONL 持久化 + Aurabot compaction-bridge / llm-circuit-breakers / cordis.patch.yml 端到端回归测试。
// 约束：0 真实 QQ 连接、0 真实 LLM 请求（使用本地 Mock LlmAdapter，contextWindow=1048576 / maxTokens=256000）。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import {
  LlmCircuitBreakersManager,
  ReasoningBudgetLedger,
} from '../src/security/llm-circuit-breakers.js'
import { createDshCompactionBridge } from '../src/chat/compaction-bridge.js'
import { buildAbortReceipt } from '../src/chat/hub.js'

const DSH_ROOT = process.env.DSH_MODULES_DIR || 'D:/DSH/DSH Desktop/resources/app/node_modules/@deepseek-ai'
const dshImport = (pkg) => import(pathToFileURL(path.join(DSH_ROOT, pkg, 'lib/index.js')).href)

const { Context } = await dshImport('cordis')
const { default: SessionStore } = await dshImport('dsh-session')
const persistencePlugin = await dshImport('dsh-session-persistence-jsonl')
const { default: SessionProjectionRegistry } = await dshImport('dsh-session-projection')
const { default: TokenMeter } = await dshImport('dsh-token-meter')
const { LlmAdapter, LlmRuntime, createUserMessage } = await dshImport('dsh-llm')
const { default: AgentRegistry } = await dshImport('dsh-agent')
const { default: AgentLoop } = await dshImport('dsh-agent-loop')
const { default: SystemPrompt } = await dshImport('dsh-system-prompt')
const { default: ToolRuntime } = await dshImport('dsh-tools')
const { default: BasicCompactionEngine } = await dshImport('dsh-compaction-basic')
const { default: ToolResultPruner } = await dshImport('dsh-compaction-tool-result-pruner')
const { createScope, bindScopeParent, scopeOf } = await dshImport('dsh-scope')
const { toolPairingBalancedBefore } = await dshImport('dsh-compaction')

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const CORDIS_PATCH = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8')

// 从 cordis.patch.yml 解析真实的 compaction-basic 配置，保证测试与发布配置严格一致
function parseCompactionConfigFromPatch() {
  const m = CORDIS_PATCH.match(/name:\s*'@deepseek-ai\/dsh-compaction-basic'\s*\r?\n\s*config:\s*\r?\n([\s\S]*?)(?=\r?\n\s*-\s*id:|\r?\n\s*-\s*name:|$)/)
  assert.ok(m, 'cordis.patch.yml 必须包含 dsh-compaction-basic config')
  const block = m[1]
  const num = (key) => {
    const km = block.match(new RegExp(`${key}:\\s*([0-9.]+)`))
    return km ? Number(km[1]) : undefined
  }
  return {
    maxTokens: num('maxTokens'),
    headroomTokens: num('headroomTokens'),
    thresholdRatio: num('thresholdRatio'),
    retainRatio: num('retainRatio'),
  }
}

class MockDeepSeekAdapter extends LlmAdapter {
  constructor({ scriptedChatResponses = [], summaryText = '## Primary Request and Intent\n- Continue chat\n\n## Key Technical Concepts\n- DSH\n\n## Files and Code\n- (none)\n\n## Errors and Fixes\n- (none)\n\n## Pending Jobs\n- (none)\n\n## Current Work\n- (none)\n\n## Next Step\n- Reply\n\n## Critical Context\n- Preserved' } = {}) {
    super()
    this.scriptedChatResponses = [...scriptedChatResponses]
    this.summaryText = summaryText
    this.chatRequests = []
    this.compactionRequests = []
  }
  providerInfo(provider) { return { id: provider, name: 'Mock DeepSeek' } }
  async resolveModel(provider, model) {
    return {
      id: model,
      provider,
      name: 'DeepSeek-V4.1-Flash',
      contextWindow: 1048576,
      maxTokens: 256000,
      defaultMaxTokens: 256000,
      systemPromptUpdate: 'in-history',
      inputModalities: ['text'],
    }
  }
  async prepareCall(provider, model) {
    return {
      model: await this.resolveModel(provider, model),
      stream: (options) => this.stream(options),
    }
  }
  async *stream(options) {
    if (options.purpose === 'compaction') {
      this.compactionRequests.push(options)
      const text = typeof this.summaryText === 'function' ? this.summaryText(options) : this.summaryText
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'usage', usage: { inputTokens: 1000, outputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 1080 } }
      yield { type: 'finish', reason: 'stop' }
      return
    }
    this.chatRequests.push(options)
    const next = this.scriptedChatResponses.shift()
    if (next) {
      for (const chunk of next(options)) yield chunk
      return
    }
    yield { type: 'text-delta', index: 0, text: '收到，上下文已经接住了！' }
    yield { type: 'usage', usage: { inputTokens: 500, outputTokens: 20, cacheReadTokens: 2000, cacheWriteTokens: 0, totalTokens: 2520 } }
    yield { type: 'finish', reason: 'stop' }
  }
}

async function bootDshHarness({ tmpDir, sessionsDir, adapter, mountCompaction = true, meterOverride = null, patchConfig = parseCompactionConfigFromPatch() }) {
  const ctx = new Context()
  const fibers = [
    ctx.plugin(SessionProjectionRegistry),
    ctx.plugin(SessionStore),
    ctx.plugin(persistencePlugin, { root: sessionsDir }),
    ctx.plugin(SystemPrompt, { personaPrefix: '我是大肥鱼。' }),
    ctx.plugin(ToolRuntime),
    ctx.plugin(LlmRuntime),
    ctx.plugin(TokenMeter),
    ctx.plugin(AgentRegistry),
    ctx.plugin(AgentLoop, { agents: [] }),
  ]

  await Promise.all(fibers.map((f) => f.await()))
  ctx.get('llm').registerAdapter(['deepseek-account'], adapter)

  // 注册一个真实测试工具（用于验证 tool-call/result 配对平衡）
  let toolSeq = 0
  ctx.get('tools').register({
    name: 'qq_lookup',
    description: 'synthetic lookup tool for compaction pairing tests',
    parameters: { type: 'object', properties: { q: { type: 'string' } } },
    output: {
      schema: { type: 'string' },
      render: (result) => [{ type: 'text', text: String(result) }],
    },
    async execute(args) {
      toolSeq += 1
      return `lookup-ok-${toolSeq}:${args?.q || ''}`
    },
  })

  // 模拟真实 preset 隔离作用域：compaction 与 toolResultPruner 位于 preset isolated scope，
  // 通过 dsh-scope bindScopeParent 接收所属 agent 的 agent/pre-step 事件，并通过 agentPresets.serviceFor 暴露给宿主。
  const presetKey = {}
  const presetScope = createScope(ctx, presetKey)
  const scopeFibers = []
  if (mountCompaction) {
    scopeFibers.push(
      presetScope.ctx.plugin(ToolResultPruner, { thresholdChars: 8192, headChars: 4096, tailChars: 1024 }),
      presetScope.ctx.plugin(BasicCompactionEngine, patchConfig),
    )
  }
  await Promise.all(scopeFibers.map((f) => f.await()))

  const findService = (name) => {
    const store = ctx.reflect.store
    for (const key of Object.getOwnPropertySymbols(store)) {
      const impl = store[key]
      if (impl && impl.name === name && impl.fiber !== ctx.fiber) return impl.value
    }
    return ctx.get(name)
  }
  const isolatedCompaction = mountCompaction ? findService('compaction') : null
  const isolatedPruner = mountCompaction ? findService('toolResultPruner') : null

  const infos = []
  const warns = []
  const log = {
    info: (...a) => infos.push(a.join(' ')),
    warn: (...a) => warns.push(a.join(' ')),
    debug() {}, error() {},
  }
  const ledger = new ReasoningBudgetLedger({ filePath: path.join(tmpDir, `ledger-${Date.now()}-${Math.random()}.json`), log })
  const circuitBreakers = new LlmCircuitBreakersManager({ log, budgetLedger: ledger, rollingBudgetMode: 'observe' })

  const resolveService = (name) => {
    if (name === 'tokenMeter') return meterOverride || ctx.get('tokenMeter')
    if (name === 'agentPresets') {
      return {
        serviceFor(_agent, svcName) {
          if (svcName === 'compaction') return isolatedCompaction
          if (svcName === 'toolResultPruner') return isolatedPruner
          return undefined
        },
      }
    }
    return ctx.get(name)
  }

  const readContextTokens = (agent) => {
    try {
      const meter = resolveService('tokenMeter')
      if (!meter || typeof meter.measure !== 'function' || typeof meter.estimateMessage !== 'function' || !agent?.session) {
        return { tokens: 0, error: new Error('DSH tokenMeter 服务或 agent.session 不可用') }
      }
      const measured = meter.measure(agent.session)
      if (!measured || !Number.isFinite(Number(measured.totalTokens)) || Number(measured.totalTokens) < 0) {
        return { tokens: 0, error: new Error('tokenMeter.measure 返回无效 totalTokens') }
      }
      return { tokens: Number(measured.totalTokens), error: null }
    } catch (error) {
      return { tokens: 0, error }
    }
  }
  const measurePendingInputTokens = (messages = []) => {
    const meter = resolveService('tokenMeter')
    if (!meter || typeof meter.estimateMessage !== 'function') throw new Error('DSH tokenMeter.estimateMessage 不可用')
    let total = 0
    for (const message of messages) {
      const tokens = Number(meter.estimateMessage(message))
      if (!Number.isFinite(tokens) || tokens < 0) throw new Error('tokenMeter.estimateMessage 返回无效 Token 数')
      total += tokens
    }
    return total
  }

  const dshCompactionBridge = createDshCompactionBridge({ resolveService, log })
  const compactionHandlerWithMeter = (agent, pendingInputTokens) => async (args) => {
    const result = await dshCompactionBridge({ ...args, agent })
    const measured = readContextTokens(agent)
    if (measured.error) throw Object.assign(new Error(`DSH tokenMeter 压缩后复计失败: ${measured.error.message}`), { code: 'METER_UNAVAILABLE' })
    return { ...result, newEstimatedTokens: measured.tokens + pendingInputTokens }
  }
  const budgetAdmissions = new Map()
  const budgetKey = (agent, turn = 0, step = 0) => `${String(agent?.session?.id || '')}:${Number(turn || 0)}:${Number(step || 0)}`
  const resolveEffectiveMaxTokens = async (agent, config = {}) => {
    for (const value of [config?.maxTokens, agent?.options?.maxTokens]) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value)
    }
    const llm = resolveService('llm')
    if (llm && typeof llm.resolveModelInfo === 'function' && config?.provider && config?.model) {
      const info = await llm.resolveModelInfo(config.provider, config.model)
      if (Number.isSafeInteger(info?.defaultMaxTokens) && info.defaultMaxTokens > 0) return info.defaultMaxTokens
    }
    return 4096
  }
  const hookResults = []
  const requestInputs = []

  // 与 src/host.js 保持一致：pre-step 只准入，agent/request 对每次真实尝试预留一次。
  ctx.on('agent/pre-step', async (event, next) => {
    const decision = await next()
    if (!decision || decision.kind === 'reject' || event.signal?.aborted) return decision
    const agent = event.agent || ctx.get('agents').requireInitiator()
    const sessionId = agent?.session?.id
    const messages = decision.messages || event.messages || []
    const meterSnapshot = readContextTokens(agent)
    let pendingInputTokens = 0
    let meterError = meterSnapshot.error
    try { pendingInputTokens = measurePendingInputTokens(messages) } catch (error) { meterError = error }
    const hasCompaction = Boolean(resolveService('agentPresets').serviceFor(agent, 'compaction'))
    const check = await circuitBreakers.beforeStep({
      sessionId,
      messages,
      agent,
      signal: event.signal || null,
      contextTokens: meterSnapshot.tokens,
      pendingInputTokens,
      meterError,
      compactionHandler: hasCompaction ? compactionHandlerWithMeter(agent, pendingInputTokens) : null,
      reserve: false,
      turn: event.turn,
      step: event.step,
    })
    hookResults.push(check)
    if (!check.allowed) {
      try { agent?.cancel?.({ kind: 'hook', reason: check.reason }) } catch {}
      return { kind: 'reject' }
    }
    budgetAdmissions.set(budgetKey(agent, event.turn, event.step), {
      inputTokens: check.estimatedInputTokens,
      sessionId,
      turn: event.turn,
      step: event.step,
    })
    return decision
  })

  ctx.on('agent/request', async (event, next) => {
    const config = await next()
    if (event.signal?.aborted) return config
    const agent = event.agent || ctx.get('agents').requireInitiator()
    const sessionId = agent.session.id
    const key = budgetKey(agent, event.turn, event.step)
    let admission = budgetAdmissions.get(key)
    budgetAdmissions.delete(key)
    if (!admission) {
      const meterSnapshot = readContextTokens(agent)
      const check = await circuitBreakers.beforeStep({
        sessionId,
        messages: [],
        agent,
        signal: event.signal || null,
        contextTokens: meterSnapshot.tokens,
        meterError: meterSnapshot.error,
        compactionHandler: resolveService('agentPresets').serviceFor(agent, 'compaction') ? compactionHandlerWithMeter(agent, 0) : null,
        reserve: false,
        turn: event.turn,
        step: event.step,
      })
      if (!check.allowed) throw Object.assign(new Error(`[ReasoningBudget] ${check.reason}: ${check.subReason || ''}`), { code: 'AURABOT_BUDGET_REJECTED' })
      admission = { inputTokens: check.estimatedInputTokens, sessionId, turn: event.turn, step: event.step }
    }
    const maxTokens = await resolveEffectiveMaxTokens(agent, config)
    const reserved = circuitBreakers.reserveModelCall({ sessionId, inputTokens: admission.inputTokens, maxTokens, turn: event.turn, step: event.step, agent })
    if (!reserved.allowed) throw Object.assign(new Error(`[ReasoningBudget] ${reserved.reason}: ${reserved.subReason || ''}`), { code: 'AURABOT_BUDGET_REJECTED' })
    return config
  })

  ctx.on('agent/assistant-stream', ({ frame }) => {
    if (!frame) return
    const agent = ctx.get('agents').requireInitiator()
    if (frame.type === 'start') {
      circuitBreakers.bindModelCall({ sessionId: agent.session.id, turn: frame.turn, step: frame.step, attemptId: frame.attemptId })
      requestInputs.push({ sessionId: agent.session.id, turn: frame.turn, step: frame.step, attemptId: frame.attemptId, inputTokens: readContextTokens(agent).tokens })
    } else if (frame.type === 'end' && frame.outcome?.kind === 'abandoned') {
      circuitBreakers.onModelResponse({ sessionId: agent.session.id, turn: frame.turn, step: frame.step, attemptId: frame.attemptId, usage: null, status: 'UNKNOWN' })
    }
  })

  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id
    if (event?.type === 'assistant/message' || event?.type === 'assistant/attempt') {
      circuitBreakers.onModelResponse({
        sessionId,
        usage: circuitBreakers.usageFromAssistantEvent(event),
        turn: event.data?.turn,
        step: event.data?.step,
        attemptId: event.data?.attemptId,
        status: event.type === 'assistant/attempt' ? 'FAILED' : (event.data?.interrupted ? 'UNKNOWN' : 'SETTLED'),
      })
    } else if (event?.type === 'turn/end') {
      circuitBreakers.settlePendingCalls({ sessionId, turn: event.data?.turn })
      const prefix = `${String(sessionId || '')}:${Number(event.data?.turn || 0)}:`
      for (const key of budgetAdmissions.keys()) if (key.startsWith(prefix)) budgetAdmissions.delete(key)
    }
  })

  return {
    ctx,
    circuitBreakers,
    ledger,
    budgetAdmissions,
    requestInputs,
    hookResults,
    infos,
    warns,
    resolveService,
    async createAgent(sessionId, { maxTokens } = {}) {
      const handle = await ctx.get('agents').create({
        sessionId,
        agentOptions: { provider: 'deepseek-account', model: 'deepseek-flash', ...(maxTokens ? { maxTokens } : {}) },
        setup(agentCtx) {
          bindScopeParent(scopeOf(agentCtx), presetKey)
        },
      })
      return handle.agent
    },
    async resumeAgent(resumeSessionId, { maxTokens } = {}) {
      const handle = await ctx.get('agents').resume({
        resumeSessionId,
        agentOptions: { provider: 'deepseek-account', model: 'deepseek-flash', ...(maxTokens ? { maxTokens } : {}) },
        setup(agentCtx) {
          bindScopeParent(scopeOf(agentCtx), presetKey)
        },
      })
      return handle.agent
    },
    async dispose() {
      await presetScope.dispose()
      await ctx.fiber.dispose()
    },
  }
}

// 生成 100% 真实 AgentLoop 多轮对话（真实文本密度 + 工具调用 + 目标 usage 锚点）
// 每轮约 48K heuristic tokens（~192KB 文本），共 10 轮使 surfaceTokens ≈ 480K，完全还原真实长会话结构。
async function runWarmupConversation(agent, adapter, { targetUsageTokens = 475000, withTools = true, turns = 10 } = {}) {
  const chunkText = 'ABCD1234'.repeat(24000) // 192,000 chars ≈ 48,000 tokens per turn
  for (let t = 1; t <= turns; t++) {
    const isLast = t === turns
    const perTurnUsage = isLast ? targetUsageTokens : Math.min(400000, t * 40000)

    if (withTools && t === 2) {
      adapter.scriptedChatResponses.push(() => [
        { type: 'tool-call-delta', index: 0, id: 'call-warmup-1', name: 'qq_lookup', argumentsDelta: '{"q":"warmup"}' },
        { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-warmup-1', name: 'qq_lookup', arguments: '{"q":"warmup"}' } },
        { type: 'usage', usage: { inputTokens: 700, outputTokens: 30, cacheReadTokens: 79300, cacheWriteTokens: 0, totalTokens: 80030 } },
        { type: 'finish', reason: 'tool-calls' },
      ])
      adapter.scriptedChatResponses.push(() => [
        { type: 'text-delta', index: 0, text: '工具查到了，内容如下。' },
        { type: 'usage', usage: { inputTokens: 800, outputTokens: 40, cacheReadTokens: 80000, cacheWriteTokens: 0, totalTokens: 80840 } },
        { type: 'finish', reason: 'stop' },
      ])
      agent.followup(createUserMessage({ content: [{ type: 'text', text: `OLD_HISTORY_TOOL_TURN_${t}_` + chunkText.slice(0, 4000) }], source: { kind: 'qq-inbound' } }))
      await agent.whenIdle()
      continue
    }

    adapter.scriptedChatResponses.push(() => [
      { type: 'text-delta', index: 0, text: `第 ${t} 轮回复。` },
      { type: 'usage', usage: { inputTokens: 1000, outputTokens: 20, cacheReadTokens: Math.max(0, perTurnUsage - 1020), cacheWriteTokens: 0, totalTokens: perTurnUsage } },
      { type: 'finish', reason: 'stop' },
    ])
    agent.followup(createUserMessage({ content: [{ type: 'text', text: `OLD_HISTORY_TURN_${t}_` + chunkText }], source: { kind: 'qq-inbound' } }))
    await agent.whenIdle()
  }
}

test('AURABOT-COMPACTION-ROOTCAUSE-001 真实 DSH Agent Loop + TokenMeter + BasicCompactionEngine 回归套件', async (t) => {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aurabot-dsh-e2e-'))
  t.after(() => fs.rmSync(baseTmp, { recursive: true, force: true }))

  await t.test('0. cordis.patch.yml 权威配置检查（非 500000 误配置，470K 阈值正确）', () => {
    const cfg = parseCompactionConfigFromPatch()
    assert.ok(cfg.maxTokens <= 65536, `summary maxTokens 不得误设为 500000，当前=${cfg.maxTokens}`)
    assert.ok(cfg.thresholdRatio > 0.3 && cfg.thresholdRatio <= 0.5, `1M DeepSeek 窗口下 thresholdRatio 应约 0.448，当前=${cfg.thresholdRatio}`)
    assert.ok(cfg.retainRatio > 0 && cfg.retainRatio < cfg.thresholdRatio, 'retainRatio 必须小于 thresholdRatio')
  })

  await t.test('1+2+9. 470K 自动触发真实 DSH 压缩、重新计量并继续模型请求，且保护最新入站与工具配对', async () => {
    const dir = path.join(baseTmp, 'case-470k')
    const sessionsDir = path.join(dir, 'sessions')
    fs.mkdirSync(sessionsDir, { recursive: true })
    const adapter = new MockDeepSeekAdapter()
    const h = await bootDshHarness({ tmpDir: dir, sessionsDir, adapter })
    t.after(() => h.dispose())

    const agent = await h.createAgent('sess-470k')
    await runWarmupConversation(agent, adapter, { targetUsageTokens: 475000, withTools: true })

    const meterBefore = h.ctx.get('tokenMeter').measure(agent.session).totalTokens
    assert.ok(meterBefore >= 470000, `压缩前真实 meter 应 >= 470K，实际=${meterBefore}`)
    const chatCountBefore = adapter.chatRequests.length

    const inboundText = 'LATEST_INBOUND_470K_SENTINEL_请记住这句'
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: inboundText }],
      source: { kind: 'qq-inbound' },
    }))
    await agent.whenIdle()

    // 验证：真实发生了 compaction/summary 与 surfaceOp=replace
    const events = agent.session.snapshotEvents()
    const summaries = events.filter((e) => e.type === 'compaction/summary')
    const replaces = events.filter((e) => e.surfaceOp?.op === 'replace')
    assert.ok(summaries.length >= 1, '真实 DSH 必须产生 compaction/summary 事件')
    assert.ok(replaces.length >= 1, '真实 DSH 必须产生 surfaceOp=replace 替换事件')

    // 验证：摘要请求绝对不包含当前最新入站消息
    assert.ok(adapter.compactionRequests.length >= 1, 'Mock Adapter 必须收到摘要 LLM 请求')
    const summaryInputJson = JSON.stringify(adapter.compactionRequests[0].messages)
    assert.equal(summaryInputJson.includes(inboundText), false, '摘要历史绝不能把最新入站消息压缩掉')

    // 验证：聊天模型请求成功发出，且包含最新入站消息 + 摘要 checkpoint
    assert.equal(adapter.chatRequests.length, chatCountBefore + 1, '压缩后必须自动恢复并发送聊天模型请求')
    const lastReq = adapter.chatRequests.at(-1)
    const sentJson = JSON.stringify(lastReq.messages)
    assert.ok(sentJson.includes(inboundText), '最终模型请求必须保留最新入站消息')
    assert.ok(sentJson.includes('compacted-summary'), '最终模型请求必须包含压缩后的 checkpoint 摘要')

    // 验证：surface tool-pairing 平衡
    for (const seq of agent.session.surface.nodes) {
      assert.equal(toolPairingBalancedBefore(agent.session, seq), true, `surface seq ${seq} 必须保持 tool-call/result 配对平衡`)
    }

    // 验证：压缩后 TokenMeter 重新计量远低于 470K
    const meterAfter = h.ctx.get('tokenMeter').measure(agent.session).totalTokens
    assert.ok(meterAfter < 470000, `压缩后真实 meter 必须 < 470K，实际=${meterAfter}`)
  })

  await t.test('2b. 复现生产 500,458 存量超限会话：通过桥接 DSH BasicCompactionEngine 自动压缩并恢复回复', async () => {
    const dir = path.join(baseTmp, 'case-500458')
    const sessionsDir = path.join(dir, 'sessions')
    fs.mkdirSync(sessionsDir, { recursive: true })
    const adapter = new MockDeepSeekAdapter()
    const h = await bootDshHarness({ tmpDir: dir, sessionsDir, adapter })
    t.after(() => h.dispose())

    const agent = await h.createAgent('sess-prod-500458')
    await runWarmupConversation(agent, adapter, { targetUsageTokens: 500458, withTools: true })

    assert.ok(h.ctx.get('tokenMeter').measure(agent.session).totalTokens >= 500458)
    const chatCountBefore = adapter.chatRequests.length

    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'RECOVERY_500458_SENTINEL' }],
      source: { kind: 'qq-inbound' },
    }))
    await agent.whenIdle()

    assert.equal(adapter.chatRequests.length, chatCountBefore + 1, '500458 存量会话经桥接压缩后应成功恢复请求')
    assert.ok(JSON.stringify(adapter.chatRequests.at(-1).messages).includes('RECOVERY_500458_SENTINEL'))
    assert.ok(h.ctx.get('tokenMeter').measure(agent.session).totalTokens < 500000)
  })

  await t.test('3. 压缩后仍 >=500K 时 Fail-Closed 安全拦截，不放行超限模型请求', async () => {
    const dir = path.join(baseTmp, 'case-still-over')
    const sessionsDir = path.join(dir, 'sessions')
    fs.mkdirSync(sessionsDir, { recursive: true })
    const adapter = new MockDeepSeekAdapter()
    const h = await bootDshHarness({ tmpDir: dir, sessionsDir, adapter })
    t.after(() => h.dispose())

    const agent = await h.createAgent('sess-uncompactable')
    // 先跑一轮正常小对话
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'qq-inbound' } }))
    await agent.whenIdle()
    const chatCountBefore = adapter.chatRequests.length

    // 发一条单条即超 500K 的消息（不可压缩）
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '超大不可压缩文本'.repeat(260000) }],
      source: { kind: 'qq-inbound' },
    }))
    await agent.whenIdle()

    assert.equal(adapter.chatRequests.length, chatCountBefore, '无法压到 500K 以下时绝不能发聊天模型请求')
    const lastHook = h.hookResults.at(-1)
    assert.equal(lastHook.allowed, false)
    assert.equal(lastHook.reason, 'TURN_CONTEXT_LIMIT_EXCEEDED')
  })

  await t.test('4. Token Meter 异常 -> Fail-Closed (METER_FAULT)，准确回执不伪装成 500K', async () => {
    const dir = path.join(baseTmp, 'case-meter-fault')
    const sessionsDir = path.join(dir, 'sessions')
    fs.mkdirSync(sessionsDir, { recursive: true })
    const adapter = new MockDeepSeekAdapter()
    const brokenMeter = {
      measure() { throw new Error('corrupt session surface fold') },
      estimateMessage() { return 10 },
    }
    const h = await bootDshHarness({ tmpDir: dir, sessionsDir, adapter, meterOverride: brokenMeter })
    t.after(() => h.dispose())

    const agent = await h.createAgent('sess-meter-fault')
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'meter fault test' }],
      source: { kind: 'qq-inbound' },
    }))
    await agent.whenIdle()

    assert.equal(adapter.chatRequests.length, 0, 'Meter 异常时必须 Fail-Closed 拦截')
    assert.equal(h.hookResults.at(-1).subReason, 'METER_FAULT')
    const receipt = buildAbortReceipt({
      conclusion: { reason: 'TURN_CONTEXT_LIMIT_EXCEEDED', subReason: 'METER_FAULT' },
      preAbort: { turnInputTokens: 0 },
    })
    assert.match(receipt, /Token 计量异常/, 'Meter 异常回执不得伪装成超过 500K')
  })

  await t.test('5. Compaction 服务不可用且 >=500K -> Fail-Closed (COMPACTION_UNAVAILABLE) + 准确回执', async () => {
    const dir = path.join(baseTmp, 'case-compaction-unavailable')
    const sessionsDir = path.join(dir, 'sessions')
    fs.mkdirSync(sessionsDir, { recursive: true })
    const adapter = new MockDeepSeekAdapter()
    const h = await bootDshHarness({ tmpDir: dir, sessionsDir, adapter, mountCompaction: false })
    t.after(() => h.dispose())

    const agent = await h.createAgent('sess-no-compaction')
    await runWarmupConversation(agent, adapter, { targetUsageTokens: 500500, withTools: false })
    const chatCountBefore = adapter.chatRequests.length

    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'no compaction service test' }],
      source: { kind: 'qq-inbound' },
    }))
    await agent.whenIdle()

    assert.equal(adapter.chatRequests.length, chatCountBefore, '无 Compaction 服务且 >=500K 时必须拦截')
    assert.equal(h.hookResults.at(-1).subReason, 'COMPACTION_UNAVAILABLE')
    const receipt = buildAbortReceipt({
      conclusion: { reason: 'TURN_CONTEXT_LIMIT_EXCEEDED', subReason: 'COMPACTION_UNAVAILABLE' },
      preAbort: { turnInputTokens: 500500 },
    })
    assert.match(receipt, /压缩引擎不可用/, '压缩服务不可用回执不得伪装成压缩后仍超过 500K')
  })

  await t.test('6+7. 连续多轮压缩 + DSH 重启（销毁重建 Context 从 JSONL resume）后继续对话与再压缩', async () => {
    const dir = path.join(baseTmp, 'case-multiround-restart')
    const sessionsDir = path.join(dir, 'sessions')
    fs.mkdirSync(sessionsDir, { recursive: true })

    // 第 1 次生命周期：触发第 1 轮压缩并持久化到 JSONL
    const adapter1 = new MockDeepSeekAdapter()
    const h1 = await bootDshHarness({ tmpDir: dir, sessionsDir, adapter: adapter1 })
    const agent1 = await h1.createAgent('sess-restart')
    await runWarmupConversation(agent1, adapter1, { targetUsageTokens: 478000, withTools: true })

    const chatBefore1 = adapter1.chatRequests.length
    agent1.followup(createUserMessage({
      content: [{ type: 'text', text: 'ROUND_1_SENTINEL' }],
      source: { kind: 'qq-inbound' },
    }))
    await agent1.whenIdle()
    await h1.ctx.get('sessions').flush(agent1.session)
    assert.equal(adapter1.chatRequests.length, chatBefore1 + 1)
    assert.equal(agent1.session.snapshotEvents().filter((e) => e.type === 'compaction/summary').length, 1)
    await h1.dispose()

    // 第 2 次生命周期（模拟 DSH 重启）：从同一 sessionsDir resume 历史会话，继续多轮并触发第 2 轮压缩
    const adapter2 = new MockDeepSeekAdapter()
    const h2 = await bootDshHarness({ tmpDir: dir, sessionsDir, adapter: adapter2 })
    t.after(() => h2.dispose())

    const agent2 = await h2.resumeAgent('sess-restart')
    assert.ok(agent2.session.snapshotEvents().some((e) => e.type === 'compaction/summary'), '重启恢复后必须保留历史摘要')

    // 模拟重启后继续聊天使上下文再次到达 482K
    await runWarmupConversation(agent2, adapter2, { targetUsageTokens: 482000, withTools: false })
    const chatBefore2 = adapter2.chatRequests.length
    agent2.followup(createUserMessage({
      content: [{ type: 'text', text: 'ROUND_2_AFTER_RESTART_SENTINEL' }],
      source: { kind: 'qq-inbound' },
    }))
    await agent2.whenIdle()

    assert.equal(adapter2.chatRequests.length, chatBefore2 + 1, 'DSH 重启后第 2 次触发压缩应继续成功请求')
    assert.ok(JSON.stringify(adapter2.chatRequests.at(-1).messages).includes('ROUND_2_AFTER_RESTART_SENTINEL'))
    const summariesAfter = agent2.session.snapshotEvents().filter((e) => e.type === 'compaction/summary')
    assert.ok(summariesAfter.length >= 2, `连续两轮应有 >=2 次持久化压缩摘要，实际=${summariesAfter.length}`)
  })

  await t.test('8. Plugin 更新 / Profile 切换后（不同配置组合）压缩功能保持生效', async () => {
    const dir = path.join(baseTmp, 'case-profile-switch')
    const sessionsDir = path.join(dir, 'sessions')
    fs.mkdirSync(sessionsDir, { recursive: true })
    const adapter = new MockDeepSeekAdapter()
    const h = await bootDshHarness({
      tmpDir: dir,
      sessionsDir,
      adapter,
      patchConfig: { maxTokens: 16384, headroomTokens: 30000, thresholdRatio: 0.448, retainRatio: 0.10 },
    })
    t.after(() => h.dispose())

    // 验证所有 3 个 preset（private / private-long / social）均声明了正确参数且无 maxTokens: 500000
    const matches = [...CORDIS_PATCH.matchAll(/name:\s*'@deepseek-ai\/dsh-compaction-basic'[\s\S]*?thresholdRatio:\s*([0-9.]+)/g)]
    assert.equal(matches.length, 3, 'cordis.patch.yml 3 个 preset 均必须配置 compaction-basic')
    for (const m of matches) {
      assert.equal(Number(m[1]), 0.448, '每个 preset 的 thresholdRatio 必须保持 0.448')
    }
    assert.doesNotMatch(CORDIS_PATCH, /maxTokens:\s*500000/, '不得残留将 maxTokens 误设为 500000 的错误配置')

    const agent = await h.createAgent('sess-profile-switch')
    await runWarmupConversation(agent, adapter, { targetUsageTokens: 472000, withTools: false })
    const chatBefore = adapter.chatRequests.length
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'PROFILE_SWITCH_SENTINEL' }],
      source: { kind: 'qq-inbound' },
    }))
    await agent.whenIdle()
    assert.equal(adapter.chatRequests.length, chatBefore + 1)
    assert.ok(h.ctx.get('tokenMeter').measure(agent.session).totalTokens < 470000)
  })

  await t.test('9a. 普通真实 AgentLoop 调用只预留一次，8192 输出上限不被 4096 截断', async () => {
    const dir = path.join(baseTmp, 'case-budget-normal')
    const sessionsDir = path.join(dir, 'sessions')
    fs.mkdirSync(sessionsDir, { recursive: true })
    const adapter = new MockDeepSeekAdapter()
    const h = await bootDshHarness({ tmpDir: dir, sessionsDir, adapter })
    t.after(() => h.dispose())

    const agent = await h.createAgent('sess-budget-normal', { maxTokens: 8192 })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'BUDGET_NORMAL_SENTINEL' }], source: { kind: 'qq-inbound' } }))
    await agent.whenIdle()

    assert.equal(adapter.chatRequests.length, 1)
    assert.equal(h.requestInputs.length, 1)
    assert.equal(h.ledger.state.records.length, 1)
    const record = h.ledger.state.records[0]
    assert.equal(record.status, 'SETTLED')
    assert.equal(record.effectiveMaxOutputTokens, 8192)
    assert.equal(record.reservedTokens, record.reservedInputTokens + 8192)
    assert.equal(record.inputTokens, 500)
    assert.equal(record.outputTokens, 20)
    assert.ok(record.modelCallId)
    assert.ok(record.attemptId)
  })

  await t.test('9b. 工具多轮每次真实模型调用各保留一次预留与结算', async () => {
    const dir = path.join(baseTmp, 'case-budget-tools')
    const sessionsDir = path.join(dir, 'sessions')
    fs.mkdirSync(sessionsDir, { recursive: true })
    const adapter = new MockDeepSeekAdapter()
    adapter.scriptedChatResponses.push(() => [
      { type: 'tool-call-delta', index: 0, id: 'call-budget-1', name: 'qq_lookup', argumentsDelta: '{"q":"budget"}' },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-budget-1', name: 'qq_lookup', arguments: '{"q":"budget"}' } },
      { type: 'usage', usage: { inputTokens: 700, outputTokens: 30, totalTokens: 730 } },
      { type: 'finish', reason: 'tool-calls' },
    ])
    adapter.scriptedChatResponses.push(() => [
      { type: 'text-delta', index: 0, text: 'BUDGET_TOOL_DONE' },
      { type: 'usage', usage: { inputTokens: 800, outputTokens: 40, totalTokens: 840 } },
      { type: 'finish', reason: 'stop' },
    ])
    const h = await bootDshHarness({ tmpDir: dir, sessionsDir, adapter })
    t.after(() => h.dispose())

    const agent = await h.createAgent('sess-budget-tools', { maxTokens: 4096 })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'BUDGET_TOOL_SENTINEL' }], source: { kind: 'qq-inbound' } }))
    await agent.whenIdle()

    assert.equal(adapter.chatRequests.length, 2)
    assert.equal(h.requestInputs.length, 2)
    assert.equal(h.ledger.state.records.length, 2)
    assert.equal(new Set(h.ledger.state.records.map((record) => record.modelCallId)).size, 2)
    assert.deepEqual(h.ledger.state.records.map((record) => record.status), ['SETTLED', 'SETTLED'])
    assert.deepEqual(h.ledger.state.records.map((record) => record.outputTokens), [30, 40])
  })

  await t.test('9c. 后台旧预留路径不产生账本记录，真实 AgentLoop 仍只预留一次', async () => {
    const dir = path.join(baseTmp, 'case-budget-background')
    const sessionsDir = path.join(dir, 'sessions')
    fs.mkdirSync(sessionsDir, { recursive: true })
    const adapter = new MockDeepSeekAdapter()
    const h = await bootDshHarness({ tmpDir: dir, sessionsDir, adapter })
    t.after(() => h.dispose())

    const admission = await h.circuitBreakers.beforeStep({
      sessionId: 'sess-budget-background',
      messages: [],
      contextTokens: 100,
      pendingInputTokens: 5,
      reserve: false,
      turn: 1,
      step: 0,
    })
    assert.equal(admission.allowed, true)
    assert.equal(h.ledger.state.records.length, 0)

    const agent = await h.createAgent('sess-budget-background', { maxTokens: 4096 })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'BUDGET_BACKGROUND_SENTINEL' }], source: { kind: 'qq-inbound' } }))
    await agent.whenIdle()
    assert.equal(adapter.chatRequests.length, 1)
    assert.equal(h.ledger.state.records.length, 1)
    assert.equal(h.ledger.state.records[0].status, 'SETTLED')
  })
})
