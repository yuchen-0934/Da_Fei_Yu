import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'aurabot-repair-hub-'))
process.env.AURABOT_DATA_DIR = path.join(ROOT, 'data')
process.env.AURABOT_WORKSPACE = path.join(ROOT, 'workspace')
fs.mkdirSync(process.env.AURABOT_WORKSPACE, { recursive: true })

const { createHub } = await import('../src/chat/hub.js')
const { InboundSpoolManager } = await import('../src/chat/spool.js')
const { createOneBotClient } = await import('../src/onebot/client.js')

const OWNER = '10000001'
const BOT = '10000002'
let seq = 0

function makeEnv(t, { onebotImpl = null, followupImpl = null, steerImpl = null, admitImpl = null, voiceEnabled = false } = {}) {
  const dir = path.join(ROOT, `case-${++seq}`)
  fs.mkdirSync(dir, { recursive: true })
  process.env.AURABOT_DATA_DIR = dir
  const sessionId = `sess-repair-hub-${seq}`
  const calls = []
  const followups = []
  const steers = []
  const session = { id: sessionId, append() {} }
  const agent = {
    id: `agent-${seq}`,
    session,
    modelSelection: { provider: 'vision-provider', model: 'vision-model' },
    ctx: {
      tools: { register: () => () => {}, restrict: () => () => {} },
      systemPrompt: { context: () => () => {}, variable: () => () => {} },
    },
    async followup(message) {
      followups.push(message)
      if (followupImpl) return followupImpl(message)
    },
    async steer(message) {
      steers.push(message)
      if (steerImpl) return steerImpl(message)
    },
  }
  const spool = new InboundSpoolManager({
    filePath: path.join(dir, 'spool.jsonl'),
    log: { info() {}, warn() {}, error() {}, debug() {} },
  })
  const cfg = {
    enabled: true,
    dryRun: false,
    ownerQQ: OWNER,
    botQQ: BOT,
    workspaceDir: process.env.AURABOT_WORKSPACE,
    model: { provider: 'vision-provider', model: 'vision-model', vision: 'auto' },
    chatModels: {},
    merge: { enabled: false },
    voice: { enabled: voiceEnabled, autoChance: 0, asr: false },
    stickers: { enabled: false, autoChance: 0, faces: false },
    files: { enabled: false },
    behaviorGate: { valueGuard: {} },
  }
  const dsh = {
    get(name) { return this[name] },
    agents: { get: () => agent },
    llm: {
      async resolveModelInfo(provider, model) {
        return { inputModalities: model === 'text-model' ? ['text'] : ['text', 'image'] }
      },
    },
    attachments: {
      async admitPromptContent(content) {
        if (admitImpl) return admitImpl(content, agent)
        return content
      },
    },
    workspaceRegistry: {
      list: () => [{ id: 'ws-1', path: process.env.AURABOT_WORKSPACE }],
      create: async () => ({ id: 'ws-1', path: process.env.AURABOT_WORKSPACE }),
      archivedSessionIds: [],
    },
    sessionController: {
      create: async () => ({ sessionId }),
      agents: {
        getSelection: (value) => value.modelSelection,
        selectForNextRequest(value, selection) { value.modelSelection = selection },
      },
    },
    sessions: { flush: async () => {} },
  }
  const onebot = {
    setCallGuard() {},
    async call(action, params, options) {
      calls.push({ action, params, options })
      if (onebotImpl) return onebotImpl(action, params, options)
      return action === 'set_input_status' ? {} : { message_id: 900 + calls.length }
    },
  }
  const hub = createHub({
    dsh,
    getConfig: () => cfg,
    log: { info() {}, warn() {}, error() {}, debug() {} },
    onebot,
    stickers: { match: () => null, segmentFor: () => null, pickForReply: () => null },
    tts: voiceEnabled ? { speak: async () => ({ file: path.join(dir, 'voice.wav'), engine: 'synthetic' }) } : {},
    buildTools: () => [],
    contextProviders: [],
    inboundSpool: spool,
  })
  if (voiceEnabled) fs.writeFileSync(path.join(dir, 'voice.wav'), Buffer.from('RIFF-synthetic-WAV'))
  t.after(() => { hub.clearOwnerPrivateReply(); hub.disposeRecentMedia() })
  return { hub, cfg, agent, session, calls, followups, steers, spool, dir }
}

async function waitFor(check, label = 'condition') {
  for (let i = 0; i < 100; i++) {
    const value = check()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail(`等待超时: ${label}`)
}

function emitTurn(env, turn, text) {
  env.hub.onSessionEvent(env.session, { type: 'turn/start', data: { turn } })
  env.hub.onSessionEvent(env.session, {
    type: 'assistant/message',
    data: { turn, message: { content: [{ type: 'text', text }] } },
  })
  env.hub.onSessionEvent(env.session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
}

async function localOneBot(t, respond) {
  const requests = []
  const server = createServer((request, response) => {
    request.resume()
    requests.push(request.url)
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify(respond(requests.length, request.url)))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const client = createOneBotClient({
    endpoint: () => ({ httpUrl: `http://127.0.0.1:${server.address().port}` }),
    retryDelays: [],
    log: { info() {}, warn() {}, debug() {}, error() {} },
  })
  return { client, requests }
}

test('Hub 真实 OneBot Client 回执三态进入 deliver 与 Spool，UNKNOWN 不重发', async (t) => {
  const cases = [
    { name: 'DELIVERED', response: { status: 'ok', retcode: 0, data: { message_id: 101 } }, status: 'delivered', spool: 'completed' },
    { name: 'FAILED', response: { status: 'failed', retcode: 1400, data: null, wording: 'synthetic rejection' }, status: 'failed', spool: 'failed' },
    { name: 'UNKNOWN', response: { status: 'ok', retcode: 0, data: {} }, status: 'unknown', spool: 'delivery_unknown' },
  ]
  for (const item of cases) {
    await t.test(item.name, async (t) => {
      const { client, requests } = await localOneBot(t, () => item.response)
      const env = makeEnv(t, { onebotImpl: client.call })
      await env.spool.appendMessage({ post_type: 'message', message_type: 'private', user_id: Number(OWNER), message_id: `m-${item.name}`, raw_message: 'synthetic' })
      await env.hub.pushToSession(
        { chatId: `private:${OWNER}`, kind: 'private', userId: OWNER },
        [{ type: 'text', text: 'synthetic inbound' }],
        OWNER,
        { messageIds: [`m-${item.name}`] },
      )
      emitTurn(env, 1, 'synthetic reply')
      await waitFor(() => env.spool.entries.get(`private:${OWNER}:m-${item.name}`)?.status === item.spool, item.spool)
      env.hub.startOwnerPrivateReply(`private:${OWNER}`)
      const result = await env.hub.deliver(`private:${OWNER}`, 'direct delivery')
      assert.equal(result.ok, item.status === 'delivered', JSON.stringify({ result, calls: env.calls }))
      assert.equal(result.deliveryStatus, item.status)
      if (item.status === 'unknown') {
        assert.deepEqual(result.uncertainIndices, [0])
        const retry = await env.hub.deliver(`private:${OWNER}`, 'direct delivery', { uncertainIndices: result.uncertainIndices })
        assert.equal(retry.deliveryStatus, 'unknown')
      }
      assert.equal(requests.filter((url) => url === '/send_private_msg').length, 2, 'UNKNOWN 首次与显式重试均不得自动发出第二次请求')
    })
  }
})

test('无回复是显式成功；回合结束清理 running/typing，后续消息新开 followup', async (t) => {
  const env = makeEnv(t)
  t.mock.timers.enable({ apis: ['setInterval'] })
  await env.spool.appendMessage({ post_type: 'message', message_type: 'private', user_id: Number(OWNER), message_id: 'silent-1', raw_message: 'synthetic' })
  await env.hub.pushToSession(
    { chatId: `private:${OWNER}`, kind: 'private', userId: OWNER },
    [{ type: 'text', text: 'synthetic inbound' }],
    OWNER,
    { messageIds: ['silent-1'] },
  )
  const typingBefore = env.calls.filter((call) => call.action === 'set_input_status').length
  t.mock.timers.tick(15000)
  const typingDuring = env.calls.filter((call) => call.action === 'set_input_status').length
  assert.ok(typingDuring > typingBefore, '运行中的 typing 心跳应持续')
  emitTurn(env, 1, '[NO_REPLY]')
  await waitFor(() => env.spool.entries.get(`private:${OWNER}:silent-1`)?.status === 'completed')
  t.mock.timers.tick(30000)
  assert.equal(env.calls.filter((call) => call.action === 'set_input_status').length, typingDuring, 'turn/end 后 typing 必须停止')
  const result = await env.hub.deliver(`private:${OWNER}`, '[NO_REPLY]')
  assert.equal(result.ok, true)
  assert.equal(result.noReply, true)
  assert.equal(result.deliveryStatus, 'skipped')
  await env.hub.pushToSession(
    { chatId: `private:${OWNER}`, kind: 'private', userId: OWNER },
    [{ type: 'text', text: 'next turn' }],
    OWNER,
  )
  assert.equal(env.followups.length, 2, '上一轮 running 已清理，后续消息应 followup')
  assert.equal(env.steers.length, 0)
})

test('followup 异常按 UNKNOWN 结算并清理 running/typing，steer 异常不误结算上一轮', async (t) => {
  const failedFollowup = makeEnv(t, { followupImpl: async () => { throw new Error('synthetic followup failure') } })
  t.mock.timers.enable({ apis: ['setInterval'] })
  await failedFollowup.spool.appendMessage({ post_type: 'message', message_type: 'private', user_id: Number(OWNER), message_id: 'followup-fail', raw_message: 'synthetic' })
  await assert.rejects(() => failedFollowup.hub.pushToSession(
    { chatId: `private:${OWNER}`, kind: 'private', userId: OWNER },
    [{ type: 'text', text: 'synthetic' }],
    OWNER,
    { messageIds: ['followup-fail'] },
  ), /synthetic followup failure/)
  await waitFor(() => failedFollowup.spool.entries.get(`private:${OWNER}:followup-fail`)?.status === 'delivery_unknown')
  const typingCount = failedFollowup.calls.filter((call) => call.action === 'set_input_status').length
  t.mock.timers.tick(30000)
  assert.equal(failedFollowup.calls.filter((call) => call.action === 'set_input_status').length, typingCount)

  const steerEnv = makeEnv(t, { steerImpl: async () => { throw new Error('synthetic steer failure') } })
  await steerEnv.spool.appendMessage({ post_type: 'message', message_type: 'private', user_id: Number(OWNER), message_id: 'steer-first', raw_message: 'synthetic' })
  await steerEnv.spool.appendMessage({ post_type: 'message', message_type: 'private', user_id: Number(OWNER), message_id: 'steer-second', raw_message: 'synthetic' })
  await steerEnv.hub.pushToSession(
    { chatId: `private:${OWNER}`, kind: 'private', userId: OWNER },
    [{ type: 'text', text: 'first' }],
    OWNER,
    { messageIds: ['steer-first'] },
  )
  await assert.rejects(() => steerEnv.hub.pushToSession(
    { chatId: `private:${OWNER}`, kind: 'private', userId: OWNER },
    [{ type: 'text', text: 'second' }],
    OWNER,
    { messageIds: ['steer-second'], steer: true },
  ), /synthetic steer failure/)
  await waitFor(() => steerEnv.spool.entries.get(`private:${OWNER}:steer-second`)?.status === 'delivery_unknown')
  assert.equal(steerEnv.spool.entries.get(`private:${OWNER}:steer-first`)?.status, 'dispatched')
  emitTurn(steerEnv, 1, 'first reply')
  await waitFor(() => steerEnv.spool.entries.get(`private:${OWNER}:steer-first`)?.status === 'completed')
})

test('图片在附件准入后、真正 followup/steer 前复检实际模型', async (t) => {
  const env = makeEnv(t, {
    admitImpl: async (content, agent) => {
      agent.modelSelection = { provider: 'text-provider', model: 'text-model' }
      return content
    },
  })
  const content = [
    { type: 'text', text: '看这张合成图' },
    { type: 'image', data: 'AAAA', mediaType: 'image/png', name: 'synthetic.png' },
  ]
  await env.hub.pushToSession({ chatId: `private:${OWNER}`, kind: 'private', userId: OWNER }, content, OWNER)
  assert.equal(env.followups[0].content.some((part) => part.type === 'image'), false)
  await env.hub.pushToSession({ chatId: `private:${OWNER}`, kind: 'private', userId: OWNER }, content, OWNER, { steer: true })
  assert.equal(env.steers[0].content.some((part) => part.type === 'image'), false)
})

test('语音 UNKNOWN 不改发文字；明确 FAILED 才允许文字兜底', async (t) => {
  const unknown = makeEnv(t, {
    voiceEnabled: true,
    onebotImpl: async (action) => {
      if (action !== 'send_private_msg') return {}
      throw Object.assign(new Error('synthetic lost receipt'), { delivery: 'unknown' })
    },
  })
  unknown.hub.startOwnerPrivateReply(`private:${OWNER}`)
  const unknownResult = await unknown.hub.deliver(`private:${OWNER}`, '<voice>你好</voice>')
  assert.equal(unknownResult.deliveryStatus, 'unknown')
  assert.equal(unknown.calls.filter((call) => call.action === 'send_private_msg').length, 1)
  assert.equal(unknown.calls.some((call) => call.params?.message?.some((seg) => seg.type === 'text')), false)

  const failed = makeEnv(t, {
    voiceEnabled: true,
    onebotImpl: async (action, params) => {
      if (action !== 'send_private_msg') return {}
      if (params.message.some((seg) => seg.type === 'record')) {
        throw Object.assign(new Error('synthetic definite rejection'), { delivery: 'failed' })
      }
      return { message_id: 777 }
    },
  })
  failed.hub.startOwnerPrivateReply(`private:${OWNER}`)
  const failedResult = await failed.hub.deliver(`private:${OWNER}`, '<voice>你好</voice>')
  assert.equal(failedResult.deliveryStatus, 'delivered')
  assert.equal(failed.calls.filter((call) => call.action === 'send_private_msg').length, 2)
  assert.equal(failed.calls.at(-1).params.message.some((seg) => seg.type === 'text'), true)
})
