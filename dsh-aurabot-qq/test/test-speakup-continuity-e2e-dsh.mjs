import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { createHub } from '../src/chat/hub.js'
import { createBehaviorGate } from '../src/core/behavior-gate.js'

const DSH_ROOT = process.env.DSH_MODULES_DIR || 'D:/DSH/DSH Desktop/resources/app/node_modules/@deepseek-ai'
const dshImport = (pkg) => import(pathToFileURL(path.join(DSH_ROOT, pkg, 'lib/index.js')).href)
const { Context } = await dshImport('cordis')
const { default: SessionStore } = await dshImport('dsh-session')
const persistencePlugin = await dshImport('dsh-session-persistence-jsonl')
const { default: SessionProjectionRegistry } = await dshImport('dsh-session-projection')
const { default: TokenMeter } = await dshImport('dsh-token-meter')
const { LlmAdapter, LlmRuntime } = await dshImport('dsh-llm')
const { default: AgentRegistry } = await dshImport('dsh-agent')
const { default: AgentLoop } = await dshImport('dsh-agent-loop')
const { default: SystemPrompt } = await dshImport('dsh-system-prompt')
const { default: ToolRuntime } = await dshImport('dsh-tools')

const OWNER = '10000001'
const BOT = '10000002'
const SESSION_ID = 'session-speakup-continuity-e2e'
const log = { info() {}, warn() {}, error() {}, debug() {} }

class SyntheticAdapter extends LlmAdapter {
  constructor() {
    super()
    this.requests = []
  }
  providerInfo() { return { id: 'synthetic', name: 'Synthetic' } }
  async resolveModel(provider, model) {
    return {
      id: model,
      provider,
      name: 'Synthetic',
      contextWindow: 1048576,
      maxTokens: 4096,
      defaultMaxTokens: 4096,
      inputModalities: ['text'],
    }
  }
  async prepareCall(provider, model) {
    return { model: await this.resolveModel(provider, model), stream: (options) => this.stream(options) }
  }
  async *stream(options) {
    this.requests.push(options)
    yield { type: 'text-delta', index: 0, text: '合成回复' }
    yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 110 } }
    yield { type: 'finish', reason: 'stop' }
  }
}

test('真实 DSH Agent Loop 接收临时主动消息上下文但不写入用户消息', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aurabot-speakup-dsh-e2e-'))
  const dataDir = path.join(root, 'data')
  const workspaceDir = path.join(root, 'workspace')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(workspaceDir, { recursive: true })
  fs.mkdirSync(path.join(root, 'sessions'), { recursive: true })
  process.env.AURABOT_DATA_DIR = dataDir
  process.env.AURABOT_WORKSPACE = workspaceDir

  const ctx = new Context()
  const fibers = [
    ctx.plugin(SessionProjectionRegistry),
    ctx.plugin(SessionStore),
    ctx.plugin(persistencePlugin, { root: path.join(root, 'sessions') }),
    ctx.plugin(SystemPrompt, { personaPrefix: '我是大肥鱼。' }),
    ctx.plugin(ToolRuntime),
    ctx.plugin(LlmRuntime),
    ctx.plugin(TokenMeter),
    ctx.plugin(AgentRegistry),
    ctx.plugin(AgentLoop, { agents: [] }),
  ]
  await Promise.all(fibers.map((fiber) => fiber.await()))
  const adapter = new SyntheticAdapter()
  ctx.get('llm').registerAdapter(['synthetic'], adapter)
  const agents = ctx.get('agents')
  const off = ctx.on('session/event', (session, event) => {
    hub.onSessionEvent(session, event)
  })

  const cfg = {
    enabled: true,
    dryRun: false,
    ownerQQ: OWNER,
    ownerName: '主人',
    botQQ: BOT,
    workspaceDir,
    ownerLevel: 'chat',
    model: { provider: 'synthetic', model: 'synthetic', vision: 'off' },
    chatModels: {},
    merge: { enabled: false },
    voice: { enabled: false, autoChance: 0, asr: false },
    stickers: { enabled: false, autoChance: 0, faces: false },
    files: { enabled: false },
    behaviorGate: {
      enabled: true,
      ownerProactiveEnabled: true,
      diaryPublishEnabled: false,
      quietHours: [0, 0],
      globalCooldownMinutes: 0,
      maxProactivePerDay: 99,
      timeZone: 'Asia/Shanghai',
      valueGuard: {},
    },
  }
  const createdAgents = new Map()
  const controller = {
    create: async () => {
      const handle = await agents.create({
        sessionId: SESSION_ID,
        agentOptions: { provider: 'synthetic', model: 'synthetic' },
      })
      createdAgents.set(SESSION_ID, handle.agent)
      return { sessionId: SESSION_ID, agent: handle.agent }
    },
    resolveAgent: async (sessionId) => ({ agent: createdAgents.get(sessionId) || agents.get(sessionId) }),
    rename: async () => {},
    agents: {
      getSelection: (agent) => agent.modelSelection,
      selectForNextRequest(agent, selection) { agent.modelSelection = selection },
    },
  }
  const dsh = {
    get: (name) => ctx.get(name) || (name === 'sessionController' ? controller : null),
    llm: ctx.get('llm'),
    agents,
    sessionController: controller,
    workspaceRegistry: {
      list: () => [{ id: 'ws-e2e', path: workspaceDir }],
      create: async () => ({ id: 'ws-e2e', path: workspaceDir }),
      archivedSessionIds: [],
    },
    attachments: { admitPromptContent: async (content) => content },
    sessions: { flush: async () => {} },
  }
  const onebot = {
    setCallGuard() {},
    call: async (action) => action === 'send_private_msg' ? { message_id: 'e2e-proactive-mid' } : {},
  }
  const gate = createBehaviorGate({ getConfig: () => cfg, log })
  gate.reset()
  const hub = createHub({
    dsh,
    getConfig: () => cfg,
    log,
    onebot,
    stickers: { match: () => null, segmentFor: () => null, pickForReply: () => null },
    tts: {},
    buildTools: () => [],
    contextProviders: [],
    getBehaviorGate: () => gate,
  })

  t.after(async () => {
    hub.clearOwnerPrivateReply()
    try { off?.() } catch {}
    await ctx.fiber.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  })

  const delivery = await hub.deliverProactive(`private:${OWNER}`, '这是刚刚主动发给主人的合成消息')
  assert.equal(delivery.ok, true)
  assert.equal(delivery.continuityPersisted, true)
  await hub.pushToSession(
    { chatId: `private:${OWNER}`, kind: 'private', userId: OWNER },
    [{ type: 'text', text: '嗯嗯' }],
    OWNER,
  )
  const agent = createdAgents.get(SESSION_ID)
  await agent.whenIdle()
  assert.equal(adapter.requests.length, 1)
  const request = adapter.requests[0]
  assert.match(JSON.stringify(request), /assistant_said_elsewhere/)
  assert.match(JSON.stringify(request), /这是刚刚主动发给主人的合成消息/)
  assert.match(JSON.stringify(request.messages), /嗯嗯/)
  const inboundMessage = request.messages.find((message) => message.source?.kind === 'aurabot')
  assert.ok(inboundMessage)
  assert.doesNotMatch(JSON.stringify(inboundMessage), /assistant_said_elsewhere|这是刚刚主动发给主人的合成消息/)
  const runtimeContext = request.messages.find((message) => message.source?.kind === 'runtime-context')
  assert.ok(runtimeContext)
  assert.match(JSON.stringify(runtimeContext), /assistant_said_elsewhere/)
  const sessionFiles = fs.readdirSync(path.join(root, 'sessions'), { recursive: true })
    .filter((file) => fs.statSync(path.join(root, 'sessions', file)).isFile())
    .map((file) => fs.readFileSync(path.join(root, 'sessions', file), 'utf8'))
    .join('\n')
  assert.doesNotMatch(sessionFiles, /assistant_said_elsewhere|这是刚刚主动发给主人的合成消息/)
})
