// AURABOT-REPAIR-CONSOLIDATION-001 / P2：Core 四维映射与插件 Mood 只读投影回归。
// 全部状态与文件均为合成数据；不连接生产 Core，不写生产 Home。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createBehaviorContext, MENTAL_DEFAULTS } from '../src/core/behavior-context.js'
import { createMood, effectiveMoodValue } from '../src/features/companion.js'

const FOUR_DIMS = {
  curiosity: 0.82,
  irritation: 0.63,
  attachment: 0.77,
  resource_stress: 0.91,
}

function makeAdapter(getEndocrine) {
  return {
    client: {
      getEndocrine,
      getBond: async () => ({ ok: true, data: { stage: 'companion', familiarity: 0.8, intimacy: 0.8 } }),
      getPacts: async () => ({ ok: true, data: [] }),
    },
    getTraitsSafe: async () => [],
    agency: { getStatus: async () => ({ ok: true, data: { trackA: {}, trackB: {} } }) },
  }
}

function makeContext(getEndocrine) {
  return createBehaviorContext({
    memoryAdapter: makeAdapter(getEndocrine),
    hub: { lastOwnerChatAt: 0, lastBotToOwner: { at: 0 } },
    getConfig: () => ({ ownerQQ: '10000001' }),
    log: { debug: () => {} },
  })
}

function useMoodDir(t, value) {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-repair-mood-'))
  const previous = process.env.AURABOT_DATA_DIR
  process.env.AURABOT_DATA_DIR = dir
  t.after(() => {
    if (previous === undefined) delete process.env.AURABOT_DATA_DIR
    else process.env.AURABOT_DATA_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  })
  const file = join(dir, 'mood.json')
  writeFileSync(file, JSON.stringify({ value, at: Date.now(), reason: '合成基线', history: [] }))
  return file
}

test('P2-01：Core 真实四维字段及基线完整进入 MENTAL_DEFAULTS', () => {
  assert.equal(MENTAL_DEFAULTS.curiosity, 0.5)
  assert.equal(MENTAL_DEFAULTS.irritation, 0)
  assert.equal(MENTAL_DEFAULTS.attachment, 0.8)
  assert.equal(MENTAL_DEFAULTS.resource_stress, 0.1)
})

test('P2-02：BehaviorContext 传递 Core 顶层四维，不只保留 resource_stress', async () => {
  const context = makeContext(async () => ({ ok: true, data: { ok: true, id: 'default', ...FOUR_DIMS } }))
  const snapshot = await context.snapshot({ force: true, ownerIdleMinutes: 60 })
  assert.equal(snapshot.mental.coreOffline, false)
  for (const [key, value] of Object.entries(FOUR_DIMS)) {
    assert.equal(snapshot.mental[key], value, `四维映射缺失或错误：${key}`)
  }
  assert.deepEqual(context.peek().mental, snapshot.mental, 'companion 同步投影应读到同一四维快照')
})

test('P2-03：兼容 current 包装时四维仍完整映射', async () => {
  const context = makeContext(async () => ({ ok: true, data: { current: { ...FOUR_DIMS } } }))
  const snapshot = await context.snapshot({ force: true, ownerIdleMinutes: 60 })
  for (const [key, value] of Object.entries(FOUR_DIMS)) {
    assert.equal(snapshot.mental[key], value, `current 包装四维映射缺失或错误：${key}`)
  }
})

test('P2-04：插件基础 Mood 与 Core 四维表达投影分离，投影不落盘、不触发 nudge', (t) => {
  const file = useMoodDir(t, 80)
  const before = readFileSync(file, 'utf8')
  let nudges = 0
  const mental = { ...FOUR_DIMS, coreOffline: false }
  const mood = createMood({
    getConfig: () => ({ mood: { enabled: true, halfLifeHours: 3, judge: false } }),
    behaviorContext: { peek: () => ({ mental }) },
    onNudge: () => { nudges++ },
  })

  const state = mood.state()
  assert.equal(state.value, 80, '插件基础 Mood 必须保持独立')
  assert.ok(state.effectiveValue < state.value, 'Core 高压/烦躁应只影响本次表达投影')
  assert.equal(state.endocrineOffset, state.effectiveValue - state.value)
  assert.deepEqual(state.mental, mental, 'UI/companion 应看到完整 Core 四维')
  mood.effects()
  mood.contextLine()
  assert.equal(nudges, 0, '只读投影不得触发 forwardMoodNudge 的 onNudge 回调')
  assert.equal(readFileSync(file, 'utf8'), before, '只读投影不得改写 mood.json')
})

test('P2-05：Core 不可用时不改变插件基础 Mood（含离线标志与真实失败快照）', async (t) => {
  const file = useMoodDir(t, 74)
  const before = readFileSync(file, 'utf8')
  const offlineMental = { ...FOUR_DIMS, coreOffline: true, fatigue: 0.99 }
  assert.equal(effectiveMoodValue(74, offlineMental), 74, 'coreOffline 必须优先于任何残留四维偏置')

  const context = makeContext(async () => { throw new Error('SYNTHETIC_CORE_OFFLINE') })
  const snapshot = await context.snapshot({ force: true, ownerIdleMinutes: 60 })
  assert.equal(snapshot.mental.coreOffline, true)
  let nudges = 0
  const mood = createMood({
    getConfig: () => ({ mood: { enabled: true, halfLifeHours: 3, judge: false } }),
    behaviorContext: context,
    onNudge: () => { nudges++ },
  })
  const state = mood.state()
  assert.equal(state.value, 74)
  assert.equal(state.effectiveValue, 74, 'Core 失败时有效心情必须等于插件基础 Mood')
  assert.equal(state.endocrineOffset, 0)
  assert.equal(nudges, 0)
  assert.equal(readFileSync(file, 'utf8'), before)
})
