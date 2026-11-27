import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p1ab-'))
process.env.AURABOT_DATA_DIR = tmpRoot
process.env.AURABOT_WORKSPACE = path.join(tmpRoot, 'ws')
fs.mkdirSync(process.env.AURABOT_WORKSPACE, { recursive: true })

const { createHub } = await import('../src/chat/hub.js')
const { InboundSpoolManager } = await import('../src/chat/spool.js')

function makeMockEnv({ selectThrows = false, modelInfoMap = {}, onebotImpl = null } = {}) {
  const sentMessages = []
  const sessionAppends = []
  const followups = []
  const steers = []
  let eventHandler = null

  const fakeSession = {
    id: 'sess-p1-001',
    append(type, data) {
      sessionAppends.push({ type, data })
      if (selectThrows) throw new Error('MODEL_SWITCH_FAILED')
    },
  }

  const fakeAgent = {
    id: 'agent-p1-001',
    session: fakeSession,
    modelSelection: { provider: 'deepseek-account', model: 'deepseek-chat' },
    ctx: {
      tools: { register: () => () => {}, restrict: () => () => {} },
      systemPrompt: { context: () => () => {}, variable: () => () => {} },
    },
    async followup(msg) { followups.push(msg) },
    async steer(msg) { steers.push(msg) },
  }

  const dsh = {
    get(k) { return this[k] },
    agents: { get: () => fakeAgent },
    llm: {
      async resolveModelInfo(provider, model) {
        return modelInfoMap[`${provider}::${model}`] || { inputModalities: ['text'] }
      },
    },
    attachments: {
      async admitPromptContent(content) { return content },
    },
    workspaceRegistry: {
      list: () => [{ id: 'ws-1', cwd: process.env.AURABOT_WORKSPACE }],
      create: () => ({ id: 'ws-1', cwd: process.env.AURABOT_WORKSPACE }),
      archivedSessionIds: [],
    },
    sessionController: {
      create: async () => ({ id: 'sess-p1-001', sessionId: 'sess-p1-001', session: fakeSession }),
      agents: {
        get: () => fakeAgent,
        create: async () => fakeAgent,
        resolve: async () => fakeAgent,
        selectForNextRequest(agent, sel) {
          if (selectThrows) throw new Error('SWITCH_REJECTED')
          agent.modelSelection = sel
        },
        getSelection: (agent) => agent.modelSelection,
      },
    },
    sessions: {
      get: async () => fakeSession,
      create: async () => ({ id: 'sess-p1-001' }),
      on: (_ev, fn) => { eventHandler = fn; return () => {} },
    },
  }

  const spoolDir = fs.mkdtempSync(path.join(tmpRoot, 'spool-'))
  const inboundSpool = new InboundSpoolManager({ filePath: path.join(spoolDir, 'inbound.jsonl'), log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } })

  const cfg = {
    enabled: true,
    dryRun: false,
    ownerQQ: '10000001',
    botQQ: '10000',
    workspaceDir: process.env.AURABOT_WORKSPACE,
    model: { provider: 'gpt-vision', model: 'gpt-4o', vision: 'auto' },
    chatModels: {},
    voice: { enabled: false, autoChance: 0 },
    stickers: { enabled: false, autoChance: 0 },
    files: { enabled: false },
    groups: { mode: 'at', whitelist: ['999888'] },
    security: { circuitBreaker: { mode: 'observe' } },
  }

  const onebot = {
    async call(action, params) {
      if (onebotImpl) return onebotImpl(action, params)
      sentMessages.push({ action, params })
      return { message_id: sentMessages.length }
    },
  }

  const hub = createHub({
    dsh,
    getConfig: () => cfg,
    log: { info: (...a) => console.log('[INFO]', ...a), warn: (...a) => console.log('[WARN]', ...a), error: (...a) => console.log('[ERR]', ...a), debug: () => {} },
    onebot,
    stickers: { match: () => null, pickForReply: () => null },
    tts: {},
    buildTools: () => [],
    contextProviders: [],
    inboundSpool,
  })

  return {
    hub,
    cfg,
    fakeAgent,
    fakeSession,
    followups,
    steers,
    sentMessages,
    inboundSpool,
    emitTurnEnd: (turn, text) => {
      hub.onSessionEvent(fakeSession, { type: 'turn/start', data: { turn } })
      hub.onSessionEvent(fakeSession, { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } } })
      hub.onSessionEvent(fakeSession, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
    },
  }
}

test('P1-A: failed model switch strips images before followup and steer', async () => {
  const env = makeMockEnv({
    selectThrows: true,
    modelInfoMap: {
      'gpt-vision::gpt-4o': { inputModalities: ['text', 'image'] },
      'deepseek-account::deepseek-chat': { inputModalities: ['text'] },
    },
  })

  const chat = { chatId: 'private:10000001', kind: 'private', userId: '10000001' }
  const imgContent = [
    { type: 'text', text: '看这张图' },
    { type: 'image', data: 'AAAA', mediaType: 'image/png', name: 'test.png' },
  ]

  await env.hub.pushToSession(chat, imgContent, '10000001', { messageIds: ['m1'] })
  assert.equal(env.followups.length, 1)
  assert.equal(env.followups[0].content.some((b) => b.type === 'image'), false, 'followup must NOT contain image after failed switch')

  await env.hub.pushToSession(chat, imgContent, '10000001', { steer: true, messageIds: ['m2'] })
  assert.equal(env.steers.length, 1)
  assert.equal(env.steers[0].content.some((b) => b.type === 'image'), false, 'steer must NOT contain image after failed switch')
})

test('P1-B: OneBot throw / empty receipt / partial failure do NOT mark spool completed; confirmedIndices prevents dupes', async () => {
  let callCount = 0
  const env = makeMockEnv({
    onebotImpl: async (action, params) => {
      if (action !== 'send_private_msg' && action !== 'send_group_msg') return {}
      callCount++
      if (callCount === 1) throw new Error('ONEBOT_NET_TIMEOUT')
      if (callCount === 2) return {} // empty receipt without message_id
      return { message_id: 100 + callCount }
    },
  })

  const chat = { chatId: 'private:10000001', kind: 'private', userId: '10000001' }

  // Case 1: OneBot throws -> spool stays failed, NOT completed
  await env.inboundSpool.appendMessage({ post_type: 'message', message_type: 'private', user_id: 10000001, message_id: 'msg-1', raw_message: 'hi' })
  await env.hub.pushToSession(chat, [{ type: 'text', text: 'hi' }], '10000001', { messageIds: ['msg-1'] })
  env.emitTurnEnd(1, '第一条回复')
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(env.inboundSpool.entries.get('private:10000001:msg-1')?.status, 'failed')

  // Case 2: Empty receipt -> spool stays failed, NOT completed
  await env.inboundSpool.appendMessage({ post_type: 'message', message_type: 'private', user_id: 10000001, message_id: 'msg-2', raw_message: 'hi2' })
  await env.hub.pushToSession(chat, [{ type: 'text', text: 'hi2' }], '10000001', { messageIds: ['msg-2'] })
  env.emitTurnEnd(2, '第二条回复')
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(env.inboundSpool.entries.get('private:10000001:msg-2')?.status, 'failed')

  // Case 3: Valid receipt -> spool marked completed
  await env.inboundSpool.appendMessage({ post_type: 'message', message_type: 'private', user_id: 10000001, message_id: 'msg-3', raw_message: 'hi3' })
  await env.hub.pushToSession(chat, [{ type: 'text', text: 'hi3' }], '10000001', { messageIds: ['msg-3'] })
  env.emitTurnEnd(3, '第三条回复')
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(env.inboundSpool.entries.get('private:10000001:msg-3')?.status, 'completed')

  // Case 4: Partial delivery with confirmedIndices skips already-sent item
  let sentTexts = []
  const envPartial = makeMockEnv({
    onebotImpl: async (action, params) => {
      if (action !== 'send_private_msg' && action !== 'send_group_msg') return {}
      sentTexts.push(params.message.map((s) => s.data?.text || '').join(''))
      if (sentTexts.length === 2) return null // 2nd item fails
      return { message_id: 200 + sentTexts.length }
    },
  })
  await envPartial.hub.pushToSession(chat, [{ type: 'text', text: 'x' }], '10000001', { messageIds: ['p1'] })
  const d1 = await envPartial.hub.deliver(chat.chatId, '段1\n|||\n段2')
  assert.equal(d1.ok, false)
  assert.deepEqual(d1.confirmedIndices, [0])
  assert.equal(d1.failedIndex, 1)

  const d2 = await envPartial.hub.deliver(chat.chatId, '段1\n|||\n段2', { confirmedIndices: d1.confirmedIndices })
  assert.equal(d2.ok, true)
  assert.deepEqual(sentTexts, ['段1', '段2', '段2']) // 段1 was NOT re-sent!
})
