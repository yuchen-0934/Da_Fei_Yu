import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createSpeakUp } from '../src/features/companion.js'
import { businessDayKey } from '../src/core/behavior-gate.js'

const OWNER = '10000001'
const silentLog = { info() {}, warn() {}, error() {}, debug() {} }

function makeSpeakUp({ recall = null, reply = '[沉默]', lastOwnerPrivateText = '', recommendation = null, nudgeIntent = null } = {}) {
  const cfg = {
    enabled: true,
    ownerQQ: OWNER,
    ownerName: '主人',
    speakUp: { enabled: true },
  }
  const prompts = []
  const delivered = []
  const recalls = []
  const hub = {
    lastOwnerChatAt: Date.now() - 60 * 60_000,
    lastBotToOwner: { at: 0, text: '' },
    lastOwnerPrivateText,
    canaryProactiveBlocked: () => false,
    runSystemTurn: async (_name, _title, prompt) => {
      prompts.push(prompt)
      return reply
    },
    deliverProactive: async (target, text, options) => {
      delivered.push({ target, text, options })
      return { ok: true }
    },
  }
  const behaviorContext = {
    snapshot: async () => ({
      mental: { social_drive: 0.7, resource_stress: 0.1, energy: 0.8, fatigue: 0.2 },
      recommendation: recommendation || { action: 'SPEAKUP', topic: '', tone: '温柔平静' },
    }),
  }
  const speakUp = createSpeakUp({
    getConfig: () => cfg,
    hub,
    log: silentLog,
    isMuted: () => false,
    behaviorContext,
    nudgeIntent,
    getMemory: () => recall ? {
      recall: async (query, options) => {
        recalls.push({ query, options })
        return recall(query, options)
      },
    } : null,
  })
  return { speakUp, cfg, hub, prompts, delivered, recalls }
}

test('回忆式搭话只使用主人私聊检索到的具体锚点，并且只调用一次模型', async () => {
  const env = makeSpeakUp({
    lastOwnerPrivateText: '明天想吃什么',
    recall: () => [{ it: { text: '主人不吃香菜，但很喜欢酸笋' } }],
    reply: '还记得你不吃香菜吗？酸笋要不要再安排一次？',
  })
  const result = await env.speakUp.fire('手动')
  assert.equal(result.ok, true)
  assert.equal(env.recalls.length, 1)
  assert.equal(env.recalls[0].query, '明天想吃什么')
  assert.equal(env.recalls[0].options.limit, 1)
  assert.equal(env.recalls[0].options.chat.kind, 'private')
  assert.equal(env.recalls[0].options.chat.userId, OWNER)
  assert.equal(env.recalls[0].options.about, OWNER)
  assert.equal(env.prompts.length, 1)
  assert.match(env.prompts[0], /长期记忆锚点原文：主人不吃香菜，但很喜欢酸笋/)
  assert.match(env.prompts[0], /必须自然说到那条锚点里的具体主题/)
  assert.equal(env.delivered.length, 1)
  assert.equal(env.delivered[0].target, `private:${OWNER}`)
})

test('没有具体记忆锚点时，无依据的回忆式输出被内部控制为沉默', async () => {
  const env = makeSpeakUp({
    lastOwnerPrivateText: '最近有点忙',
    recall: () => [],
    reply: '我记得你最喜欢香菜，还记得吗？',
  })
  const result = await env.speakUp.fire('手动')
  assert.equal(result.ok, false)
  assert.match(result.reason, /缺少具体记忆锚点/)
  assert.equal(env.prompts.length, 1)
  assert.doesNotMatch(env.prompts[0], /长期记忆锚点原文：/)
  assert.match(env.prompts[0], /没有可靠依据就不要走回忆式搭话/)
  assert.equal(env.delivered.length, 0)
})

test('空记忆或空泛占位文本不能作为回忆锚点', async () => {
  for (const text of ['', '   ', '记忆', '事情']) {
    const env = makeSpeakUp({
      lastOwnerPrivateText: '找个话题',
      recall: () => [{ it: { text } }],
      reply: '[沉默]',
    })
    const result = await env.speakUp.fire('手动')
    assert.equal(result.ok, false)
    assert.doesNotMatch(env.prompts[0], /长期记忆锚点原文：/)
    assert.equal(env.delivered.length, 0)
  }
})

test('隐含时间回忆但没有具体锚点时同样保持沉默', async () => {
  for (const reply of ['你上次说最喜欢香菜，还记得吗？', '我们之前是不是约过一起吃饭？', '你还记得那次下雨吗？', '上次那家店', '还记得那家店', '之前那家店']) {
    const env = makeSpeakUp({
      lastOwnerPrivateText: '最近有点忙',
      recall: () => [],
      reply,
    })
    const result = await env.speakUp.fire('手动')
    assert.equal(result.ok, false)
    assert.match(result.reason, /缺少具体记忆锚点/)
    assert.equal(env.delivered.length, 0)
  }
})

test('检索到锚点但输出没有提到锚点主题时仍然沉默', async () => {
  for (const [anchor, reply] of [
    ['主人喜欢摄影', '你上次答应买奶茶'],
    ['主人喜欢摄影', '今天天气不错'],
    ['主人最近喜欢摄影', '你最近答应买奶茶'],
    ['主人不吃香菜，但很喜欢酸笋', '你上次答应买奶茶'],
  ]) {
    const env = makeSpeakUp({
      lastOwnerPrivateText: '最近有点忙',
      recall: () => [{ it: { text: anchor } }],
      reply,
    })
    const result = await env.speakUp.fire('手动')
    assert.equal(result.ok, false)
    assert.match(result.reason, /未提到锚点主题/)
    assert.equal(env.delivered.length, 0)
  }
})

test('模型选择沉默时不发送、不重试，也不产生第二条模型调用', async () => {
  const env = makeSpeakUp({
    lastOwnerPrivateText: '今天累了',
    recall: () => [{ it: { text: '主人最近在准备考试' } }],
    reply: '[沉默]',
  })
  const result = await env.speakUp.fire('手动')
  assert.equal(result.ok, false)
  assert.equal(result.reason, '模型选择沉默')
  assert.equal(env.prompts.length, 1)
  assert.equal(env.delivered.length, 0)
})

test('追问 promptOverride 保持原样，不额外检索记忆或改写提示', async () => {
  const env = makeSpeakUp({
    recall: () => { throw new Error('追问不应该检索记忆') },
    reply: '人呢？',
  })
  const promptOverride = '【系统提醒】轻轻追一句。'
  const result = await env.speakUp.fire('追问', { nudge: true, promptOverride })
  assert.equal(result.ok, true)
  assert.equal(env.prompts.length, 1)
  assert.equal(env.prompts[0], promptOverride)
  assert.equal(env.recalls.length, 0)
  assert.equal(env.delivered.length, 1)
})

test('定时搭话选择沉默后按正常随机间隔退避，不进入五分钟重试循环', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aurabot-speakup-silence-'))
  const oldDataDir = process.env.AURABOT_DATA_DIR
  const oldRandom = Math.random
  process.env.AURABOT_DATA_DIR = dir
  Math.random = () => 0
  t.after(() => {
    if (oldDataDir === undefined) delete process.env.AURABOT_DATA_DIR
    else process.env.AURABOT_DATA_DIR = oldDataDir
    Math.random = oldRandom
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const env = makeSpeakUp({ recall: () => [], reply: '[沉默]' })
  env.cfg.speakUp = {
    enabled: true,
    awakeFrom: 0,
    awakeTo: 24,
    idleMinutes: 0,
    maxPerDay: 4,
    minIntervalMinutes: 60,
    maxIntervalMinutes: 120,
  }
  env.hub.lastOwnerChatAt = 0
  const now = Date.now()
  fs.writeFileSync(path.join(dir, 'speakup.json'), JSON.stringify({
    day: businessDayKey(now, 'Asia/Shanghai'),
    count: 0,
    reserved: 0,
    nextAt: now - 1000,
    last: 0,
  }))
  await env.speakUp.tick()
  const state = env.speakUp.state()
  assert.equal(env.prompts.length, 1)
  assert.equal(env.delivered.length, 0)
  assert.ok(state.nextAt >= now + 55 * 60_000, `nextAt=${state.nextAt}`)
  assert.ok(state.nextAt <= now + 125 * 60_000, `nextAt=${state.nextAt}`)
})

test('当前具体事项可进入真实上下文，但通用兴趣不会被伪装成记忆事件', async () => {
  const withPact = makeSpeakUp({
    recall: () => [],
    reply: '周末一起看展的约定后来怎么样了？',
    recommendation: { action: 'PACT_CHECK', topic: '周末一起看展', tone: '认真关切' },
  })
  await withPact.speakUp.fire('手动')
  assert.match(withPact.prompts[0], /当前具体事项：周末一起看展/)
  assert.doesNotMatch(withPact.prompts[0], /长期记忆锚点原文：/)

  const withTrait = makeSpeakUp({
    recall: () => [],
    reply: '[沉默]',
    recommendation: { action: 'SPEAKUP', topic: '摄影', tone: '好奇' },
  })
  await withTrait.speakUp.fire('手动')
  assert.doesNotMatch(withTrait.prompts[0], /当前具体事项：摄影/)
  assert.doesNotMatch(withTrait.prompts[0], /长期记忆锚点原文：/)
})
