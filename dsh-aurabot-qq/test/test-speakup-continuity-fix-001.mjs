import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createHub } from '../src/chat/hub.js'
import { createProactiveContinuity, PROACTIVE_CONTINUITY_STATUS } from '../src/chat/proactive-continuity.js'
import { createBehaviorGate } from '../src/core/behavior-gate.js'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'aurabot-speakup-continuity-'))
const WORKSPACE = path.join(ROOT, 'workspace')
fs.mkdirSync(WORKSPACE, { recursive: true })
process.env.AURABOT_WORKSPACE = WORKSPACE
const OWNER = '10000001'
const BOT = '10000002'
const CHAT = `private:${OWNER}`
const silentLog = { info() {}, warn() {}, error() {}, debug() {} }
let caseSeq = 0
let sendSeq = 0

function makeEnv(t, { dir = null, onebotImpl = null, followupImpl = null, steerImpl = null, hooks = null } = {}) {
  const caseDir = dir || path.join(ROOT, `case-${++caseSeq}`)
  fs.mkdirSync(caseDir, { recursive: true })
  process.env.AURABOT_DATA_DIR = caseDir
  const sessionId = `session-speakup-continuity-${path.basename(caseDir)}`
  const calls = []
  const followups = []
  const steers = []
  const contexts = []
  const agent = {
    id: `agent-${sessionId}`,
    session: { id: sessionId, append() {} },
    modelSelection: { provider: 'text-provider', model: 'text-model' },
    ctx: {
      tools: { register: () => () => {}, restrict: () => () => {} },
      systemPrompt: {
        context: (spec) => { contexts.push(spec); return () => {} },
        variable: () => () => {},
      },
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
  const cfg = {
    enabled: true,
    dryRun: false,
    ownerQQ: OWNER,
    ownerName: '主人',
    botQQ: BOT,
    workspaceDir: WORKSPACE,
    ownerLevel: 'full',
    allow: { private: [], groups: [] },
    model: { provider: 'text-provider', model: 'text-model', vision: 'auto' },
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
  const dsh = {
    get(name) { return this[name] },
    agents: { get: () => agent },
    llm: { resolveModelInfo: async () => ({ inputModalities: ['text'] }) },
    attachments: { admitPromptContent: async (content) => content },
    workspaceRegistry: {
      list: () => [{ id: 'ws-1', path: WORKSPACE }],
      create: async () => ({ id: 'ws-1', path: WORKSPACE }),
      archivedSessionIds: [],
    },
    sessionController: {
      create: async () => ({ sessionId }),
      rename: async () => {},
      resolveAgent: async () => ({ agent }),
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
      return action === 'set_input_status' ? {} : { message_id: `mid-${++sendSeq}` }
    },
  }
  const gate = createBehaviorGate({ getConfig: () => cfg, log: silentLog })
  gate.reset()
  const hub = createHub({
    dsh,
    getConfig: () => cfg,
    log: silentLog,
    onebot,
    stickers: { match: () => null, segmentFor: () => null, pickForReply: () => null },
    tts: {},
    buildTools: () => [],
    contextProviders: [],
    hooks,
    getBehaviorGate: () => gate,
  })
  t.after(() => hub.clearOwnerPrivateReply())
  return { hub, cfg, agent, calls, followups, steers, contexts, gate, dir: caseDir }
}

function ledgerPath(dir) {
  return path.join(dir, 'proactive-continuity.jsonl')
}

function readLedger(dir) {
  const file = ledgerPath(dir)
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function messageText(message) {
  return message.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n')
}

function contextText(env) {
  return env.contexts.map((spec) => spec.text()).filter(Boolean).join('\n')
}

function endTurn(env, turn = 1) {
  env.hub.onSessionEvent(env.agent.session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
}

async function waitFor(check, label) {
  for (let i = 0; i < 200; i++) {
    const value = check()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail(`等待超时: ${label}`)
}

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

test('连续性账本按 message_id 幂等，并支持并发 claim 与确认', async (t) => {
  const dir = path.join(ROOT, 'ledger-idempotency')
  fs.mkdirSync(dir, { recursive: true })
  const file = ledgerPath(dir)
  const store = createProactiveContinuity({ filePath: file, log: silentLog })
  const first = await store.recordDelivered({ messageId: 'm-1', chatId: CHAT, text: '第一句' })
  await store.recordDelivered({ messageId: 'm-2', chatId: CHAT, text: '第二句' })
  await store.recordDelivered({ messageId: 'm-group', chatId: 'group:20002', text: '群聊隔离' })
  const duplicate = await store.recordDelivered({ messageId: 'm-1', chatId: CHAT, text: '重复记录' })
  assert.equal(duplicate.duplicate, true)
  assert.equal(store.list().length, 3)

  const claims = await Promise.all([store.claim(CHAT), store.claim(CHAT)])
  assert.deepEqual(claims.map((items) => items.length).sort(), [0, 2])
  assert.equal(claims.flat().some((item) => item.chatId !== CHAT), false)
  await store.confirm(claims.flat().map((item) => item.eventId), 'turn-1')
  assert.equal(store.list().find((item) => item.eventId === first.eventId).status, PROACTIVE_CONTINUITY_STATUS.CONSUMED)
  assert.equal(readLedger(dir).filter((item) => item.messageId === 'm-1').length, 3)
})

test('连续性账本重启后恢复 pending，并把未确认 claim 安全退回 pending', async (t) => {
  const dir = path.join(ROOT, 'ledger-restart')
  fs.mkdirSync(dir, { recursive: true })
  const file = ledgerPath(dir)
  const store = createProactiveContinuity({ filePath: file, log: silentLog })
  await store.recordDelivered({ messageId: 'restart-1', chatId: CHAT, text: '重启后仍要知道' })
  const claimed = await store.claim(CHAT)
  assert.equal(claimed[0].status, PROACTIVE_CONTINUITY_STATUS.CLAIMED)

  const restarted = createProactiveContinuity({ filePath: file, log: silentLog })
  assert.equal(restarted.list()[0].status, PROACTIVE_CONTINUITY_STATUS.PENDING)
  const recovered = await restarted.claim(CHAT, 'restart-1')
  assert.equal(recovered.length, 1)
  assert.equal(recovered[0].messageId, 'restart-1')
})

test('连续性账本写入失败时拒绝记录，不保留假成功', async (t) => {
  const dir = path.join(ROOT, 'ledger-write-failure')
  fs.mkdirSync(dir, { recursive: true })
  const blocker = path.join(dir, 'blocker')
  fs.writeFileSync(blocker, 'synthetic')
  const store = createProactiveContinuity({ filePath: path.join(blocker, 'ledger.jsonl'), log: silentLog })
  await assert.rejects(() => store.recordDelivered({ messageId: 'blocked-1', chatId: CHAT, text: '不能落盘' }))
  assert.equal(store.list().length, 0)
})

test('连续性账本压缩保留全部未消费记录和最近 100 条已消费记录', async (t) => {
  const dir = path.join(ROOT, 'ledger-compact')
  fs.mkdirSync(dir, { recursive: true })
  const file = ledgerPath(dir)
  const rows = []
  for (let i = 0; i < 105; i++) {
    rows.push({ eventId: `done-${i}`, messageId: `done-mid-${i}`, chatId: CHAT, source: 'speakup', text: `已完成 ${i}`, sentAt: i, status: 'consumed', updatedAt: i, consumedAt: i })
  }
  for (let i = 0; i < 5; i++) {
    rows.push({ eventId: `pending-${i}`, messageId: `pending-mid-${i}`, chatId: CHAT, source: 'speakup', text: `待消费 ${i}`, sentAt: 1000 + i, status: 'pending', updatedAt: 1000 + i })
  }
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  const store = createProactiveContinuity({ filePath: file, log: silentLog })
  await store.compact()
  assert.equal(store.list().length, 105)
  const restarted = createProactiveContinuity({ filePath: file, log: silentLog })
  assert.equal(restarted.list().length, 105)
  assert.equal(restarted.list().filter((item) => item.status === 'pending').length, 5)
  assert.equal(restarted.list().some((item) => item.messageId === 'done-mid-4'), false)
  assert.equal(restarted.list().some((item) => item.messageId === 'done-mid-5'), true)
})

test('真实成功回执才写连续性，并以实际发送正文注入下一轮普通输入', async (t) => {
  const env = makeEnv(t, {
    hooks: {
      send: async (message) => message.map((segment) => segment.type === 'text'
        ? { ...segment, data: { ...segment.data, text: '实际发送正文' } }
        : segment),
    },
  })
  const result = await env.hub.deliverProactive(CHAT, '模型原始草稿')
  assert.equal(result.ok, true)
  assert.equal(result.continuityPersisted, true)
  assert.equal(result.receipts[0].messageId.startsWith('mid-'), true)
  assert.equal(result.receipts[0].text, '实际发送正文')
  assert.equal(readLedger(env.dir)[0].text, '实际发送正文')

  await env.hub.pushToSession({ chatId: CHAT, kind: 'private', userId: OWNER }, [{ type: 'text', text: '后续消息' }], OWNER)
  const firstText = messageText(env.followups[0])
  assert.doesNotMatch(firstText, /assistant_said_elsewhere/)
  assert.match(contextText(env), /assistant_said_elsewhere/)
  assert.match(contextText(env), /实际发送正文/)
  assert.doesNotMatch(contextText(env), /模型原始草稿/)

  endTurn(env)
  assert.doesNotMatch(contextText(env), /assistant_said_elsewhere/)
  await env.hub.pushToSession({ chatId: CHAT, kind: 'private', userId: OWNER }, [{ type: 'text', text: '再后续' }], OWNER)
  assert.doesNotMatch(messageText(env.followups[1]), /assistant_said_elsewhere/)
  assert.doesNotMatch(contextText(env), /assistant_said_elsewhere/)
  assert.equal(readLedger(env.dir).at(-1).status, 'consumed')
})

test('无效或 UNKNOWN 回执不写连续性，也不报告连续性成功', async (t) => {
  for (const [name, onebotImpl, expected] of [
    ['missing-id', async () => ({ ok: true }), 'failed'],
    ['unknown', async () => { throw Object.assign(new Error('synthetic lost receipt'), { delivery: 'unknown' }) }, 'unknown'],
  ]) {
    await t.test(name, async (t) => {
      const env = makeEnv(t, { onebotImpl })
      const result = await env.hub.deliverProactive(CHAT, '合成消息')
      assert.equal(result.ok, false)
      assert.equal(result.deliveryStatus, expected)
      assert.equal(result.continuityPersisted, false)
      assert.equal(readLedger(env.dir).length, 0)
    })
  }
})

test('主动消息只记录主人私聊，群聊与他人私聊不接触连续性账本', async (t) => {
  const env = makeEnv(t)
  assert.equal((await env.hub.deliverProactive('group:20002', '群消息')).ok, false)
  assert.equal((await env.hub.deliverProactive('private:20003', '他人消息')).ok, false)
  assert.equal(env.calls.length, 0)
  assert.equal(readLedger(env.dir).length, 0)

  await env.hub.deliverProactive(CHAT, '只给主人')
  await env.hub.pushToSession({ chatId: 'group:20002', kind: 'group', userId: OWNER, groupId: '20002' }, [{ type: 'text', text: '群聊输入' }], OWNER)
  assert.doesNotMatch(messageText(env.followups[0]), /assistant_said_elsewhere|只给主人/)
  assert.doesNotMatch(contextText(env), /assistant_said_elsewhere|只给主人/)
  assert.equal(readLedger(env.dir).at(-1).status, 'pending')
})

test('同一 message_id 只保留一条连续性记录', async (t) => {
  const env = makeEnv(t, { onebotImpl: async () => ({ message_id: 'same-mid' }) })
  const first = await env.hub.deliverProactive(CHAT, '第一条合成消息')
  const second = await env.hub.deliverProactive(CHAT, '第二条合成消息')
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(second.continuityPersisted, true)
  const rows = readLedger(env.dir)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].messageId, 'same-mid')
})

test('主动消息分段时逐条保存真实回执与实际正文', async (t) => {
  const env = makeEnv(t, { hooks: { items: () => [{ kind: 'text', value: '甲段' }, { kind: 'text', value: '乙段' }] } })
  const result = await env.hub.deliverProactive(CHAT, '合成草稿')
  assert.equal(result.ok, true)
  assert.equal(result.receipts.length, 2)
  assert.deepEqual(result.receipts.map((item) => item.text), ['甲段', '乙段'])
  assert.deepEqual(readLedger(env.dir).map((item) => item.text), ['甲段', '乙段'])
})

test('分段部分失败时只保存已经取得真实回执的前段', async (t) => {
  let sends = 0
  const env = makeEnv(t, {
    hooks: { items: () => [{ kind: 'text', value: '已送达前段' }, { kind: 'text', value: '失败后段' }] },
    onebotImpl: async () => {
      sends++
      if (sends === 2) throw Object.assign(new Error('synthetic rejection'), { delivery: 'failed' })
      return { message_id: 'partial-mid-1' }
    },
  })
  const result = await env.hub.deliverProactive(CHAT, '合成草稿')
  assert.equal(result.ok, false)
  assert.equal(result.deliveryStatus, 'failed')
  assert.equal(result.receipts.length, 1)
  assert.equal(result.continuityPersisted, true)
  assert.deepEqual(readLedger(env.dir).map((item) => item.text), ['已送达前段'])
})

test('DSH 接收失败时释放 claim，下一轮仍可读取主动消息上下文', async (t) => {
  const env = makeEnv(t, { followupImpl: async () => { throw new Error('synthetic dispatch failure') } })
  await env.hub.deliverProactive(CHAT, '等待重试的主动消息')
  await assert.rejects(() => env.hub.pushToSession(
    { chatId: CHAT, kind: 'private', userId: OWNER },
    [{ type: 'text', text: '第一次失败' }],
    OWNER,
  ), /synthetic dispatch failure/)
  const states = createProactiveContinuity({ filePath: ledgerPath(env.dir), log: silentLog }).list()
  assert.equal(states[0].status, 'pending')
})

test('steer 与普通输入共用连续性读取和消费逻辑', async (t) => {
  const env = makeEnv(t)
  await env.hub.pushToSession({ chatId: CHAT, kind: 'private', userId: OWNER }, [{ type: 'text', text: '先开一轮' }], OWNER)
  const delivery = await env.hub.deliverProactive(CHAT, '运行中补充的主动消息')
  await env.hub.pushToSession({ chatId: CHAT, kind: 'private', userId: OWNER }, [{ type: 'text', text: '插一句话' }], OWNER, { steer: true, replyId: delivery.receipts[0].messageId })
  assert.equal(env.steers.length, 1)
  assert.doesNotMatch(messageText(env.steers[0]), /assistant_said_elsewhere/)
  assert.match(contextText(env), /assistant_said_elsewhere/)
  assert.match(contextText(env), /运行中补充的主动消息/)
  assert.equal(readLedger(env.dir).at(-1).status, 'consumed')
})

test('引用 replyId 优先匹配对应主动消息，其余消息留到下一轮', async (t) => {
  const env = makeEnv(t)
  await env.hub.deliverProactive(CHAT, '较早的主动消息')
  const second = await env.hub.deliverProactive(CHAT, '被引用的主动消息')
  await env.hub.pushToSession({ chatId: CHAT, kind: 'private', userId: OWNER }, [{ type: 'text', text: '回复引用' }], OWNER, { replyId: second.receipts[0].messageId })
  const quotedTurn = messageText(env.followups[0])
  assert.doesNotMatch(quotedTurn, /assistant_said_elsewhere/)
  assert.match(contextText(env), /被引用的主动消息/)
  assert.doesNotMatch(contextText(env), /较早的主动消息/)
  const states = createProactiveContinuity({ filePath: ledgerPath(env.dir), log: silentLog }).list()
  assert.equal(states.filter((item) => item.status === 'pending').length, 1)

  endTurn(env)
  await env.hub.pushToSession({ chatId: CHAT, kind: 'private', userId: OWNER }, [{ type: 'text', text: '下一轮' }], OWNER)
  assert.match(contextText(env), /较早的主动消息/)
})

test('主人立即回复会等待主动投递回执落盘后再进入模型', async (t) => {
  const receipt = deferred()
  const env = makeEnv(t, {
    onebotImpl: async (action) => {
      if (action === 'send_private_msg') return receipt.promise
      return {}
    },
  })
  const sending = env.hub.deliverProactive(CHAT, '刚刚发出的主动消息')
  await waitFor(() => env.calls.some((call) => call.action === 'send_private_msg'), '主动发送开始')
  const inbound = env.hub.onMessage({
    post_type: 'message',
    message_type: 'private',
    self_id: Number(BOT),
    user_id: Number(OWNER),
    message_id: 7001,
    time: Math.floor(Date.now() / 1000),
    sender: { user_id: Number(OWNER), nickname: '主人' },
    message: [{ type: 'text', text: '嗯嗯' }],
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(env.followups.length, 0)
  receipt.resolve({ message_id: 'immediate-mid' })
  await sending
  await inbound
  await waitFor(() => env.followups.length === 1, '立即回复进入模型')
  assert.match(contextText(env), /刚刚发出的主动消息/)
  assert.doesNotMatch(messageText(env.followups[0]), /assistant_said_elsewhere/)
})

test('插件重启后下一轮仍能恢复主动消息连续性', async (t) => {
  const dir = path.join(ROOT, 'hub-restart')
  const first = makeEnv(t, { dir })
  await first.hub.deliverProactive(CHAT, '跨重启主动消息')
  const restarted = makeEnv(t, { dir })
  await restarted.hub.pushToSession({ chatId: CHAT, kind: 'private', userId: OWNER }, [{ type: 'text', text: '重启后回复' }], OWNER)
  assert.match(contextText(restarted), /跨重启主动消息/)
  assert.doesNotMatch(messageText(restarted.followups[0]), /assistant_said_elsewhere/)
  assert.equal(readLedger(dir).at(-1).status, 'consumed')
})

test('消息已送达但连续性文件写入失败时明确返回未持久化', async (t) => {
  const env = makeEnv(t)
  fs.mkdirSync(ledgerPath(env.dir))
  const result = await env.hub.deliverProactive(CHAT, '已发送但账本不可写')
  assert.equal(result.ok, true)
  assert.equal(result.continuityPersisted, false)
  assert.match(result.continuityError, /EISDIR|EPERM|EACCES|directory/i)
  assert.equal(env.calls.filter((call) => call.action === 'send_private_msg').length, 1)
  assert.equal(env.gate.getStatus().totalCount, 1)
})
