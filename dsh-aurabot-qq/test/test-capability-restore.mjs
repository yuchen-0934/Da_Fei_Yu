import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { createHub } from '../src/chat/hub.js'
import { createBehaviorGate } from '../src/core/behavior-gate.js'
import { createBehaviorContext } from '../src/core/behavior-context.js'
import { normalize } from '../src/core/config.js'
import { createQzone } from '../src/features/qzone.js'

const log = { info() {}, warn() {}, error() {}, debug() {} }
const dayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

function tempData(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'aurabot-capability-restore-'))
  process.env.AURABOT_DATA_DIR = dir
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeHub(t, { ownerProactiveEnabled = true, sendImpl = null } = {}) {
  const dir = tempData(t)
  const cfg = normalize({
    enabled: true,
    dryRun: false,
    ownerQQ: '10000001',
    ownerName: '主人',
    voice: { enabled: false, autoChance: 0 },
    stickers: { enabled: false, autoChance: 0 },
    behaviorGate: {
      enabled: true,
      ownerProactiveEnabled,
      diaryPublishEnabled: false,
      quietHours: [0, 0],
      globalCooldownMinutes: 0,
      maxProactivePerDay: 99,
      timeZone: 'Asia/Shanghai',
    },
    speakUp: { maxPerDay: 4 },
  })
  const calls = []
  const onebot = {
    setCallGuard() {},
    async call(action, params, options) {
      calls.push({ action, params, options })
      return sendImpl ? sendImpl(action, params, calls.length) : { message_id: calls.length }
    },
  }
  const gate = createBehaviorGate({ getConfig: () => cfg, log })
  gate.reset()
  const hub = createHub({
    dsh: {},
    getConfig: () => cfg,
    log,
    onebot,
    stickers: { match: () => null, pickForReply: () => null },
    tts: {},
    buildTools: () => [],
    contextProviders: [],
    getBehaviorGate: () => gate,
  })
  return { dir, cfg, calls, gate, hub }
}

function makeQzone(t, { sendImpl = null, logs = [], diaryPublishEnabled = true, saveState = null } = {}) {
  const dir = tempData(t)
  const cfg = normalize({
    enabled: true,
    dryRun: false,
    ownerQQ: '10000001',
    diary: { enabled: true, attachImage: false, visibility: 'self', timesPerDay: 1 },
    behaviorGate: { diaryPublishEnabled },
  })
  const calls = []
  const prompts = []
  const memories = []
  const onebot = {
    async call(action, params) {
      calls.push({ action, params })
      return sendImpl ? sendImpl(action, params, calls.length) : { tid: `tid-${calls.length}` }
    },
  }
  const hub = {
    canaryProactiveBlocked: (scope) => scope === 'diary' ? !cfg.behaviorGate.diaryPublishEnabled : true,
    proactiveOneBotParams: (scope, action, params) => scope === 'diary' && action === 'send_qzone_msg' && cfg.behaviorGate.diaryPublishEnabled ? { ...params } : null,
    chatLogOf: () => logs,
    runSystemTurn: async (_name, _title, prompt) => { prompts.push(prompt); return '今天安安静静地发了会儿呆。' },
  }
  const qzone = createQzone({
    getConfig: () => cfg,
    onebot,
    hub,
    log,
    pickImage: async () => null,
    onDiary: async (text) => { await Promise.resolve(); memories.push(text) },
    saveState,
  })
  return { dir, cfg, calls, prompts, memories, qzone }
}

function setDuePlan(dir) {
  const now = new Date()
  const minute = now.getHours() * 60 + now.getMinutes()
  fs.writeFileSync(path.join(dir, 'diary.json'), JSON.stringify({ plan: { day: dayKey(now), times: [minute], done: [], retryAt: 0 }, history: [] }))
}

test('主人私聊主动消息默认拒绝，显式开放后才发送', async (t) => {
  const blocked = makeHub(t, { ownerProactiveEnabled: false })
  const denied = await blocked.hub.deliverProactive('private:10000001', '你好呀')
  assert.equal(denied.ok, false)
  assert.match(denied.reason, /OWNER_PROACTIVE_DISABLED/)
  assert.equal(blocked.calls.length, 0)

  const allowed = makeHub(t, { ownerProactiveEnabled: true })
  const result = await allowed.hub.deliverProactive('private:10000001', '你好呀')
  assert.equal(result.ok, true)
  assert.equal(allowed.calls.length, 1)
  assert.equal(allowed.calls[0].action, 'send_private_msg')
  assert.equal(allowed.calls[0].options.retries, 0)
  assert.equal(allowed.gate.getStatus().totalCount, 1)
})

test('主动消息只允许主人私聊，群聊与他人私聊在联网前拒绝', async (t) => {
  const env = makeHub(t)
  assert.equal((await env.hub.deliverProactive('group:20002', '群里说')).ok, false)
  assert.equal((await env.hub.deliverProactive('private:20003', '私聊说')).ok, false)
  assert.equal(env.calls.length, 0)
  assert.equal(env.gate.getStatus().totalCount, 0)
})

test('真实送达回执才记账；空回执不消耗配额', async (t) => {
  const env = makeHub(t, { sendImpl: async () => ({}) })
  const result = await env.hub.deliverProactive('private:10000001', '这条没有有效回执')
  assert.equal(result.ok, false)
  assert.equal(env.calls.length, 1)
  assert.equal(env.gate.getStatus().totalCount, 0)
})

test('主动消息拒绝无 message_id 的 ok 回执', async (t) => {
  const env = makeHub(t, { sendImpl: async () => ({ ok: true }) })
  const result = await env.hub.deliverProactive('private:10000001', '没有消息 ID')
  assert.equal(result.ok, false)
  assert.equal(env.gate.getStatus().totalCount, 0)
})

test('主动消息合并为单条纯文本，特殊分段标记直接拒绝', async (t) => {
  const env = makeHub(t)
  const result = await env.hub.deliverProactive('private:10000001', '第一行\n第二行')
  assert.equal(result.ok, true)
  assert.equal(env.calls.length, 1)
  assert.equal(env.calls[0].params.message[0].data.text, '第一行 第二行')
  const special = await env.hub.deliverProactive('private:10000001', '<poke>')
  assert.equal(special.ok, false)
  assert.match(special.reason, /单条纯文本/)
  assert.equal(env.calls.length, 1)
})

test('最终正文查重生效，重复内容不会再次发送', async (t) => {
  const env = makeHub(t)
  assert.equal((await env.hub.deliverProactive('private:10000001', '同一句话')).ok, true)
  const duplicate = await env.hub.deliverProactive('private:10000001', '同一句话')
  assert.equal(duplicate.ok, false)
  assert.match(duplicate.reason, /高度相似内容/)
  assert.equal(env.calls.length, 1)
  assert.equal(env.gate.getStatus().totalCount, 1)
})

test('主动消息每日有效上限硬钳制为 4，配置更大也不能突破', async (t) => {
  const env = makeHub(t)
  for (let i = 1; i <= 4; i++) assert.equal((await env.hub.deliverProactive('private:10000001', `第 ${i} 句`)).ok, true)
  const fifth = await env.hub.deliverProactive('private:10000001', '第 5 句')
  assert.equal(fifth.ok, false)
  assert.match(fifth.reason, /已达上限 \(4 次\)/)
  assert.equal(env.calls.length, 4)
  assert.equal(env.gate.getStatus().totalCount, 4)
})

test('资源高压熔断保留，主动消息不绕过', async (t) => {
  const env = makeHub(t)
  const result = await env.hub.deliverProactive('private:10000001', '压力很大时沉默', { endocrine: { resource_stress: 0.9 } })
  assert.equal(result.ok, false)
  assert.match(result.reason, /资源高压熔断/)
  assert.equal(env.calls.length, 0)
})

test('raw OneBot 无内部授权仍被拒绝，日记授权仅限 send_qzone_msg', (t) => {
  const env = makeHub(t)
  assert.equal(env.hub.guardOneBotCall('send_private_msg', { user_id: 10000001 }).allowed, false)
  env.cfg.behaviorGate.diaryPublishEnabled = true
  const params = env.hub.proactiveOneBotParams('diary', 'send_qzone_msg', { content: '日记' })
  assert.ok(params)
  assert.equal(env.hub.guardOneBotCall('send_qzone_msg', params).allowed, true)
  assert.equal(env.hub.guardOneBotCall('send_qzone_msg', { content: '日记' }).allowed, false)
  assert.equal(env.hub.proactiveOneBotParams('diary', 'send_private_msg', { user_id: 10000001 }), null)
})

test('BehaviorContext 无 Memory Core client 时明确离线', async (t) => {
  tempData(t)
  const ctx = createBehaviorContext({
    memoryAdapter: { client: null },
    hub: { lastOwnerChatAt: 0, lastBotToOwner: { at: 0, text: '' } },
    getConfig: () => ({ ownerQQ: '10000001' }),
    log,
  })
  const snap = await ctx.snapshot({ force: true, ownerIdleMinutes: 60 })
  assert.equal(snap.mental.coreOffline, true)
  assert.equal(snap.recommendation.action, 'NO_ACTION')
})

test('日记素材只使用公开群聊中机器人自己的回复', async (t) => {
  const env = makeQzone(t, { logs: [
    { chatId: 'group:20002', who: 'bot', text: '公开回复：今天天气不错', t: Date.now() },
    { chatId: 'group:20002', who: '群友', text: '群友私密内容', t: Date.now() },
    { chatId: 'private:10000001', who: '主人', text: '主人私密内容', t: Date.now() },
    { chatId: 'private:20003', who: '陌生人', text: '他人私密内容', t: Date.now() },
    { chatId: 'system:diary', who: 'bot', text: '系统内容', t: Date.now() },
  ] })
  const result = await env.qzone.writeDiary()
  assert.equal(result.ok, true)
  assert.match(env.prompts[0], /公开回复：今天天气不错/)
  assert.doesNotMatch(env.prompts[0], /群友私密内容|主人私密内容|他人私密内容|系统内容/)
  assert.deepEqual(env.memories, ['今天安安静静地发了会儿呆。'])
})

test('日记定时成功后才标记 done，重复 tick 不重复发布', async (t) => {
  const env = makeQzone(t)
  setDuePlan(env.dir)
  assert.equal((await env.qzone.tick()).ok, true)
  assert.equal(await env.qzone.tick(), undefined)
  assert.equal(env.calls.length, 1)
  const state = JSON.parse(fs.readFileSync(path.join(env.dir, 'diary.json'), 'utf8'))
  assert.equal(state.plan.done.length, 1)
})

test('日记确定失败 5 分钟后重试，未到重试时间不重复发布', async (t) => {
  let attempt = 0
  const env = makeQzone(t, { sendImpl: async () => {
    attempt++
    if (attempt === 1) throw new Error('业务参数错误')
    return { tid: 'retry-ok' }
  } })
  setDuePlan(env.dir)
  const first = await env.qzone.tick()
  assert.equal(first.ok, false)
  assert.equal(first.retryable, true)
  assert.equal(await env.qzone.tick(), undefined)
  assert.equal(env.calls.length, 1)
  const file = path.join(env.dir, 'diary.json')
  const waiting = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(waiting.plan.done.length, 0)
  assert.ok(waiting.plan.retryAt > Date.now())
  waiting.plan.retryAt = 0
  fs.writeFileSync(file, JSON.stringify(waiting))
  assert.equal((await env.qzone.tick()).ok, true)
  assert.equal(env.calls.length, 2)
})

test('日记发布后本地结算写盘失败时保留占位，不自动重发', async (t) => {
  let failSave = false
  const env = makeQzone(t, {
    sendImpl: async () => { failSave = true; return { tid: 'published-before-save-failure' } },
    saveState: (state) => {
      if (failSave) throw new Error(' synthetic disk failure ')
      fs.writeFileSync(path.join(process.env.AURABOT_DATA_DIR, 'diary.json'), JSON.stringify(state))
    },
  })
  const first = await env.qzone.writeDiary()
  assert.equal(first.ok, true)
  assert.match(first.persistenceError, /disk failure/)
  const second = await env.qzone.writeDiary()
  assert.equal(second.ok, false)
  assert.equal(second.uncertain, true)
  assert.equal(env.calls.length, 1)
})

test('日记超时或缺少 tid 时结果不确定，不自动重发', async (t) => {
  const env = makeQzone(t, { sendImpl: async () => { throw new Error('超时') } })
  setDuePlan(env.dir)
  const first = await env.qzone.tick()
  assert.equal(first.ok, false)
  assert.equal(first.uncertain, true)
  assert.equal(await env.qzone.tick(), undefined)
  assert.equal(env.calls.length, 1)
  const state = JSON.parse(fs.readFileSync(path.join(env.dir, 'diary.json'), 'utf8'))
  assert.equal(state.plan.done.length, 1)
})
