import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import {
  createOneBotClient,
  DELIVERY_STATUS,
  hasValidMessageId,
  isOneBotReceiptSuccess,
  isReadAction,
  OneBotError,
} from '../src/onebot/client.js'

const ok = (data) => ({ status: 'ok', retcode: 0, data })
const failed = (retcode, wording = 'synthetic rejection') => ({ status: 'failed', retcode, data: null, wording })
const quietLog = { info() {}, warn() {}, debug() {}, error() {} }
const isolatedRoot = mkdtempSync(join(tmpdir(), 'repair-onebot-'))
process.env.AURABOT_DATA_DIR = join(isolatedRoot, 'data')
process.env.AURABOT_WORKSPACE = join(isolatedRoot, 'workspace')
mkdirSync(process.env.AURABOT_WORKSPACE, { recursive: true })

async function expectDeliveryError(promise, delivery, retryable) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof OneBotError)
    assert.equal(error.delivery, delivery)
    assert.equal(error.retryable, retryable)
    return true
  })
}

async function syntheticServer(t, handler) {
  const server = createServer((request, response) => {
    request.resume()
    response.setHeader('content-type', 'application/json')
    handler(request, response)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return `http://127.0.0.1:${server.address().port}`
}

class FakeWebSocket {
  static instances = []

  constructor(url) {
    this.url = url
    this.readyState = 0
    this.sent = []
    this.throwOnSend = false
    this.autoReply = null
    FakeWebSocket.instances.push(this)
  }

  open() {
    this.readyState = 1
    this.onopen?.({})
  }

  send(text) {
    if (this.throwOnSend) throw new Error('synthetic WS send failure')
    const frame = JSON.parse(text)
    this.sent.push(frame)
    this.autoReply?.(frame)
  }

  receive(envelope) {
    this.onmessage?.({ data: JSON.stringify(envelope) })
  }

  close() {
    this.readyState = 3
    this.onclose?.({ code: 1000 })
  }
}

function wsClient() {
  FakeWebSocket.instances.length = 0
  const client = createOneBotClient({
    endpoint: () => ({ httpUrl: '', wsUrl: 'ws://synthetic.invalid/onebot', httpToken: '', wsToken: '' }),
    onEvent() {},
    log: quietLog,
    retryDelays: [0],
    sleepImpl: async () => {},
    WebSocketImpl: FakeWebSocket,
  })
  client.start()
  const socket = FakeWebSocket.instances.at(-1)
  socket.open()
  return { client, socket }
}

test('SnowLuma 严格回执：有符号 int32、flash=0、forward ID、file_id、null 与 Qzone tid', () => {
  for (const action of ['send_msg', 'send_private_msg', 'send_group_msg', 'send_custom_face', 'send_group_ai_record']) {
    assert.equal(isOneBotReceiptSuccess(action, ok({ message_id: -2147483648 })), true)
    assert.equal(isOneBotReceiptSuccess(action, ok({ message_id: 2147483647 })), true)
    assert.equal(isOneBotReceiptSuccess(action, ok({ message_id: 0 })), false)
    assert.equal(isOneBotReceiptSuccess(action, ok({ message_id: 2147483648 })), false)
    assert.equal(isOneBotReceiptSuccess(action, ok({ message_id: '123' })), false)
    assert.equal(isOneBotReceiptSuccess(action, ok({ messageId: 123 })), false)
    assert.equal(isOneBotReceiptSuccess(action, ok({})), false)
    assert.equal(isOneBotReceiptSuccess(action, { status: 'ok', retcode: 0 }), false)
    assert.equal(isOneBotReceiptSuccess(action, { status: 'ok', retcode: '0', data: { message_id: 123 } }), false)
    assert.equal(isOneBotReceiptSuccess(action, { status: 'failed', retcode: 0, data: { message_id: 123 } }), false)
  }

  assert.equal(hasValidMessageId({ message_id: -1 }), true)
  assert.equal(hasValidMessageId({ message_id: 1.5 }), false)
  assert.equal(isOneBotReceiptSuccess('send_flash_msg', ok({ message_id: 0 })), true)
  assert.equal(isOneBotReceiptSuccess('send_flash_msg', ok({ message_id: -1 })), false)

  for (const action of ['send_forward_msg', 'send_group_forward_msg', 'send_private_forward_msg']) {
    assert.equal(isOneBotReceiptSuccess(action, ok({ message_id: -8, res_id: 'forward-a', forward_id: 'forward-a' })), true)
    assert.equal(isOneBotReceiptSuccess(action, ok({ message_id: 0, res_id: 'forward-a', forward_id: 'forward-a' })), true)
    assert.equal(isOneBotReceiptSuccess(action, ok({ message_id: 0 })), false)
    assert.equal(isOneBotReceiptSuccess(action, ok({ message_id: 8, res_id: 'forward-a' })), false)
    assert.equal(isOneBotReceiptSuccess(action, ok({ message_id: 8, res_id: 'forward-a', forward_id: 'forward-b' })), false)
  }

  for (const action of ['upload_private_file', 'upload_group_file']) {
    assert.equal(isOneBotReceiptSuccess(action, ok({ file_id: 'synthetic-file-id' })), true)
    assert.equal(isOneBotReceiptSuccess(action, ok({ file_id: '  ' })), false)
    assert.equal(isOneBotReceiptSuccess(action, ok({})), false)
  }

  for (const action of ['friend_poke', 'group_poke', 'send_poke', 'send_like', 'send_tuwen_ark']) {
    assert.equal(isOneBotReceiptSuccess(action, ok(null)), true)
    assert.equal(isOneBotReceiptSuccess(action, ok({})), false)
  }

  assert.equal(isOneBotReceiptSuccess('send_qzone_msg', ok({ tid: 'synthetic-tid', time: 0 })), true)
  assert.equal(isOneBotReceiptSuccess('send_qzone_msg', ok({ tid: '', time: 0 })), false)
  assert.equal(isOneBotReceiptSuccess('send_qzone_msg', ok({ tid: 'synthetic-tid' })), false)
  assert.equal(isOneBotReceiptSuccess('send_ark_share', ok({ arkMsg: '{"synthetic":true}' })), true)
  assert.equal(isOneBotReceiptSuccess('send_ark_share', ok({ arkMsg: '' })), false)
  assert.equal(isOneBotReceiptSuccess('send_group_ark_share', ok('{"synthetic":true}')), true)
  assert.equal(isOneBotReceiptSuccess('send_group_ark_share', ok({ arkMsg: '{"synthetic":true}' })), false)
  assert.equal(isReadAction('send_ark_share'), true)
  assert.equal(isReadAction('send_group_ark_share'), true)
  assert.equal(isReadAction('share_group_ex'), true)
  assert.equal(isReadAction('send_private_msg'), false)
})

test('HTTP 损坏/丢失回执与 handler 100/1200 均为 unknown，不重试、不跨 WS 重发', async (t) => {
  const cases = [
    ['missing-message-id', () => ok({}), 200],
    ['handler-100', () => failed(100), 200],
    ['internal-1200', () => failed(1200), 500],
    ['malformed-json', () => '{', 200],
  ]
  for (const [name, body, status] of cases) {
    await t.test(name, async (tt) => {
      let calls = 0
      const httpUrl = await syntheticServer(tt, (_request, response) => {
        calls++
        response.statusCode = status
        response.end(typeof body === 'function' ? JSON.stringify(body()) : body)
      })
      const httpClient = createOneBotClient({
        endpoint: () => ({ httpUrl, wsUrl: 'ws://synthetic.invalid/onebot', httpToken: '', wsToken: '' }),
        onEvent() {},
        log: quietLog,
        retryDelays: [0],
        sleepImpl: async () => {},
        WebSocketImpl: FakeWebSocket,
      })
      httpClient.start()
      const socket = FakeWebSocket.instances.at(-1)
      socket.open()
      await expectDeliveryError(httpClient.call('send_private_msg', { user_id: 91001, message: [] }, { retries: 3 }), DELIVERY_STATUS.UNKNOWN, false)
      assert.equal(calls, 1)
      assert.equal(socket.sent.length, 0)
      httpClient.stop()
    })
  }
})

test('HTTP 1400/1401/1404/1413 真实拒绝形状是 failed，但不自动重试', async (t) => {
  for (const retcode of [1400, 1401, 1404, 1413]) {
    await t.test(String(retcode), async (tt) => {
      let calls = 0
      const httpUrl = await syntheticServer(tt, (_request, response) => {
        calls++
        response.statusCode = retcode === 1401 ? 401 : retcode === 1413 ? 413 : 200
        response.end(JSON.stringify(failed(retcode)))
      })
      const client = createOneBotClient({
        endpoint: () => ({ httpUrl, wsUrl: '', httpToken: '', wsToken: '' }),
        onEvent() {},
        log: quietLog,
        retryDelays: [0],
        sleepImpl: async () => {},
      })
      await expectDeliveryError(client.call('send_private_msg', { user_id: 91001, message: [] }, { retries: 3 }), DELIVERY_STATUS.FAILED, false)
      assert.equal(calls, 1)
    })
  }
})

test('只有证明发送前失败的 ECONNREFUSED 才重试；ECONNRESET 保持 unknown', async () => {
  let refusedCalls = 0
  const refusedClient = createOneBotClient({
    endpoint: () => ({ httpUrl: 'http://synthetic.invalid', wsUrl: '', httpToken: '', wsToken: '' }),
    onEvent() {},
    log: quietLog,
    retryDelays: [0, 0],
    sleepImpl: async () => {},
    fetchImpl: async () => {
      refusedCalls++
      if (refusedCalls < 3) {
        throw Object.assign(new TypeError('synthetic connect refused'), { cause: { code: 'ECONNREFUSED' } })
      }
      return new Response(JSON.stringify(ok({ message_id: -9 })), { status: 200 })
    },
  })
  assert.deepEqual(await refusedClient.call('send_private_msg', { user_id: 91001, message: [] }, { retries: 2 }), { message_id: -9 })
  assert.equal(refusedCalls, 3)

  let resetCalls = 0
  const resetClient = createOneBotClient({
    endpoint: () => ({ httpUrl: 'http://synthetic.invalid', wsUrl: '', httpToken: '', wsToken: '' }),
    onEvent() {},
    log: quietLog,
    retryDelays: [0, 0],
    sleepImpl: async () => {},
    fetchImpl: async () => {
      resetCalls++
      throw Object.assign(new TypeError('synthetic reset'), { cause: { code: 'ECONNRESET' } })
    },
  })
  await expectDeliveryError(resetClient.call('send_private_msg', { user_id: 91001, message: [] }, { retries: 2 }), DELIVERY_STATUS.UNKNOWN, false)
  assert.equal(resetCalls, 1)
})

test('HTTP 发送前连接拒绝可 fallback 到已连接 WS；收到响应后损坏绝不 fallback', async () => {
  let httpCalls = 0
  const fallbackClient = createOneBotClient({
    endpoint: () => ({ httpUrl: 'http://synthetic.invalid', wsUrl: 'ws://synthetic.invalid/onebot', httpToken: '', wsToken: '' }),
    onEvent() {},
    log: quietLog,
    retryDelays: [0],
    sleepImpl: async () => {},
    WebSocketImpl: FakeWebSocket,
    fetchImpl: async () => {
      httpCalls++
      throw Object.assign(new TypeError('synthetic connect refused'), { cause: { code: 'ECONNREFUSED' } })
    },
  })
  fallbackClient.start()
  const socket = FakeWebSocket.instances.at(-1)
  socket.open()
  socket.autoReply = (frame) => socket.receive({ ...ok({ message_id: -11 }), echo: frame.echo })
  const receipt = await fallbackClient.call('send_private_msg', { user_id: 91001, message: [] })
  assert.deepEqual(receipt, { message_id: -11 })
  assert.equal(httpCalls, 1)
  assert.equal(socket.sent.length, 1)

  const malformedClient = createOneBotClient({
    endpoint: () => ({ httpUrl: 'http://synthetic.invalid', wsUrl: 'ws://synthetic.invalid/onebot', httpToken: '', wsToken: '' }),
    onEvent() {},
    log: quietLog,
    retryDelays: [0],
    sleepImpl: async () => {},
    WebSocketImpl: FakeWebSocket,
    fetchImpl: async () => new Response('{', { status: 200 }),
  })
  malformedClient.start()
  const malformedSocket = FakeWebSocket.instances.at(-1)
  malformedSocket.open()
  await expectDeliveryError(malformedClient.call('send_private_msg', { user_id: 91001, message: [] }, { retries: 3 }), DELIVERY_STATUS.UNKNOWN, false)
  assert.equal(malformedSocket.sent.length, 0)
  fallbackClient.stop()
  malformedClient.stop()
})

test('WS 严格回执、send 抛错、超时与 stop 均不把写动作伪装为 failed', async () => {
  const { client, socket } = wsClient()
  let promise = client.call('send_private_msg', { user_id: 91001, message: [] }, { retries: 3 })
  socket.receive({ ...ok({}), echo: socket.sent.at(-1).echo })
  await expectDeliveryError(promise, DELIVERY_STATUS.UNKNOWN, false)

  promise = client.call('send_private_msg', { user_id: 91001, message: [] })
  socket.receive({ ...ok({ message_id: -12 }), echo: socket.sent.at(-1).echo })
  assert.deepEqual(await promise, { message_id: -12 })

  socket.throwOnSend = true
  await expectDeliveryError(client.call('send_private_msg', { user_id: 91001, message: [] }, { retries: 3 }), DELIVERY_STATUS.UNKNOWN, false)
  socket.throwOnSend = false

  await expectDeliveryError(client.call('send_private_msg', { user_id: 91001, message: [] }, { timeoutMs: 10, retries: 3 }), DELIVERY_STATUS.UNKNOWN, false)

  promise = client.call('send_private_msg', { user_id: 91001, message: [] })
  client.stop()
  await expectDeliveryError(promise, DELIVERY_STATUS.UNKNOWN, false)
})

test('只读 Ark Action 的 HTTP 损坏回执可重试，写动作仍不可重试', async () => {
  let calls = 0
  const client = createOneBotClient({
    endpoint: () => ({ httpUrl: 'http://synthetic.invalid', wsUrl: '', httpToken: '', wsToken: '' }),
    onEvent() {},
    log: quietLog,
    retryDelays: [0],
    sleepImpl: async () => {},
    fetchImpl: async () => {
      calls++
      if (calls === 1) return new Response('{', { status: 200 })
      return new Response(JSON.stringify(ok('{"synthetic":true}')), { status: 200 })
    },
  })
  assert.equal(await client.call('send_group_ark_share', { group_id: 92001 }, { retries: 1 }), '{"synthetic":true}')
  assert.equal(calls, 2)
})

test('合成 HTTP → OneBot Client → Hub → Spool 真实区分 delivered/failed/unknown', async (t) => {
  const { createHub } = await import('../src/chat/hub.js')
  const { InboundSpoolManager, InboundDedupManager } = await import('../src/chat/spool.js')
  let callCount = 0
  const httpUrl = await syntheticServer(t, (_request, response) => {
    callCount++
    const receipt = callCount === 1
      ? ok({})
      : callCount === 2
        ? failed(1400)
        : ok({ message_id: -2147483648 })
    response.end(JSON.stringify(receipt))
  })
  const onebot = createOneBotClient({
    endpoint: () => ({ httpUrl, wsUrl: '', httpToken: '', wsToken: '' }),
    onEvent() {},
    log: quietLog,
    retryDelays: [0],
    sleepImpl: async () => {},
  })
  const spoolDir = join(isolatedRoot, 'integration-spool')
  mkdirSync(spoolDir, { recursive: true })
  const inboundSpool = new InboundSpoolManager({
    filePath: join(spoolDir, 'inbound.jsonl'),
    dedup: new InboundDedupManager({ filePath: join(spoolDir, 'dedup.json'), log: quietLog }),
    log: quietLog,
  })

  const fakeSession = { id: 'synthetic-session', append() {} }
  const fakeAgent = {
    id: 'synthetic-agent',
    session: fakeSession,
    modelSelection: { provider: 'synthetic-text', model: 'synthetic-model' },
    ctx: { tools: { register: () => () => {}, restrict: () => () => {} }, systemPrompt: { context: () => () => {}, variable: () => () => {} } },
    async followup() {},
    async steer() {},
  }
  const dsh = {
    get(key) { return this[key] },
    agents: { get: () => fakeAgent },
    llm: { async resolveModelInfo() { return { inputModalities: ['text'] } } },
    attachments: { async admitPromptContent(content) { return content } },
    workspaceRegistry: { list: () => [{ id: 'synthetic-ws', cwd: process.env.AURABOT_WORKSPACE }], create: () => ({ id: 'synthetic-ws', cwd: process.env.AURABOT_WORKSPACE }), archivedSessionIds: [] },
    sessionController: {
      create: async () => ({ id: 'synthetic-session', sessionId: 'synthetic-session', session: fakeSession }),
      agents: {
        get: () => fakeAgent,
        create: async () => fakeAgent,
        resolve: async () => fakeAgent,
        selectForNextRequest(agent, selection) { agent.modelSelection = selection },
        selectionFor: (agent) => ({ current: agent.modelSelection }),
        getSelection: (agent) => agent.modelSelection,
      },
    },
    sessions: {
      get: async () => fakeSession,
      create: async () => ({ id: 'synthetic-session' }),
      on() { return () => {} },
      async flush() {},
    },
  }
  const cfg = {
    enabled: true,
    dryRun: false,
    ownerQQ: '91001',
    botQQ: '92001',
    workspaceDir: process.env.AURABOT_WORKSPACE,
    model: { provider: 'synthetic-text', model: 'synthetic-model', vision: 'off' },
    chatModels: {},
    voice: { enabled: false, autoChance: 0 },
    stickers: { enabled: false, autoChance: 0 },
    files: { enabled: false },
    groups: { mode: 'at', whitelist: [] },
    security: { circuitBreaker: { mode: 'observe' } },
  }
  const hub = createHub({
    dsh,
    getConfig: () => cfg,
    log: quietLog,
    onebot,
    stickers: { match: () => null, pickForReply: () => null },
    tts: {},
    buildTools: () => [],
    contextProviders: [],
    inboundSpool,
  })
  const chat = { chatId: 'private:91001', kind: 'private', userId: '91001' }

  async function waitForStatus(key, expected) {
    for (let i = 0; i < 200; i++) {
      if (inboundSpool.entries.get(key)?.status === expected) {
        await inboundSpool._writeQueue
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.equal(inboundSpool.entries.get(key)?.status, expected)
  }

  async function runTurn(messageId, turn) {
    const key = `private:91001:${messageId}`
    await inboundSpool.appendMessage({
      post_type: 'message',
      message_type: 'private',
      user_id: 91001,
      message_id: messageId,
      raw_message: 'synthetic inbound',
    })
    await hub.pushToSession(chat, [{ type: 'text', text: 'synthetic inbound' }], '91001', { messageIds: [messageId] })
    hub.onSessionEvent(fakeSession, { type: 'turn/start', data: { turn } })
    hub.onSessionEvent(fakeSession, { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: `synthetic reply ${turn}` }] } } })
    hub.onSessionEvent(fakeSession, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
    return key
  }

  const unknownKey = await runTurn('synthetic-unknown', 1)
  await waitForStatus(unknownKey, 'delivery_unknown')
  assert.equal(inboundSpool.entries.get(unknownKey).delivery_status, DELIVERY_STATUS.UNKNOWN)
  assert.equal(inboundSpool.dedup.has(unknownKey), false)

  const failedKey = await runTurn('synthetic-failed', 2)
  await waitForStatus(failedKey, 'failed')
  assert.equal(inboundSpool.entries.get(failedKey).delivery_status, DELIVERY_STATUS.FAILED)
  assert.equal(inboundSpool.dedup.has(failedKey), false)

  const deliveredKey = await runTurn('synthetic-delivered', 3)
  await waitForStatus(deliveredKey, 'completed')
  assert.equal(inboundSpool.entries.get(deliveredKey).delivery_status, DELIVERY_STATUS.DELIVERED)
  assert.equal(inboundSpool.dedup.has(deliveredKey), true)
  assert.equal(callCount, 3)
  assert.deepEqual(inboundSpool.getPendingEntries(), [])
  onebot.stop()
})
