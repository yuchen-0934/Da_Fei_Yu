// test-targeted-optimizations.mjs
// 五大定向优化（P4 / C9 / C10 / G7 / 事件失效）与五项工程避坑的独立验证。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import {
  createBehaviorGate,
  businessHour,
  businessDayKey,
  checkOutboundValueGuard,
} from '../src/core/behavior-gate.js'
import { createBehaviorContext } from '../src/core/behavior-context.js'
import { createNudgeIntent } from '../src/features/nudge-intent.js'
import { createMood, projectEndocrineOffset, effectiveMoodValue } from '../src/features/companion.js'
import { composeTransientBias, TRANSIENT_BIAS_LIMITS } from '../src/persona/transient-bias.js'

const TEST_DIR = fs.mkdtempSync(path.join(tmpdir(), 'aurabot-targeted-'))
process.env.AURABOT_DATA_DIR = TEST_DIR

let passed = 0
let failed = 0
function test(name, fn) {
  try {
    const r = fn()
    if (r && typeof r.then === 'function') {
      return r.then(() => { console.log(`  [PASS] ${name}`); passed++ })
        .catch((err) => { console.error(`  [FAIL] ${name}:`, err.message); failed++ })
    }
    console.log(`  [PASS] ${name}`)
    passed++
  } catch (err) {
    console.error(`  [FAIL] ${name}:`, err.message)
    failed++
  }
}
async function testAsync(name, fn) {
  try {
    await fn()
    console.log(`  [PASS] ${name}`)
    passed++
  } catch (err) {
    console.error(`  [FAIL] ${name}:`, err.message)
    failed++
  }
}

const gateCfg = (extra = {}) => () => ({
  behaviorGate: {
    enabled: true,
    quietHours: [1, 8],
    globalCooldownMinutes: 0,
    maxProactivePerDay: 10,
    dedupWindowMinutes: 120,
    timeZone: 'Asia/Shanghai',
    ...extra,
  },
})
const silentLog = { info: () => {}, warn: () => {}, debug: () => {} }

console.log('=== 定向优化五件套验证 ===\n')

console.log('1. 时区锁定与每日重置')
await testAsync('UTC 06:00 在 Asia/Shanghai 是 14:00', () => {
  const t = Date.parse('2026-11-16T06:00:00Z')
  assert.equal(businessHour(t, 'Asia/Shanghai'), 14)
})
await testAsync('UTC 18:00 在 Asia/Shanghai 是次日 02:00', () => {
  const t = Date.parse('2026-11-16T18:00:00Z')
  assert.equal(businessHour(t, 'Asia/Shanghai'), 2)
  assert.equal(businessDayKey(t, 'Asia/Shanghai'), '2026-11-17')
})
await testAsync('静默时段按业务时区拦截（UTC 18:00 = 上海 02:00）', () => {
  const gate = createBehaviorGate({ getConfig: gateCfg(), log: silentLog })
  gate.reset()
  const r = gate.canAct({ source: 'speakup', now: Date.parse('2026-11-16T18:00:00Z') })
  assert.equal(r.allowed, false)
  assert.ok(r.reason.includes('静默时段'))
})
await testAsync('跨日配额按业务时区重置', () => {
  const gate = createBehaviorGate({ getConfig: gateCfg(), log: silentLog })
  gate.reset()
  const day1 = Date.parse('2026-11-16T06:00:00Z') // 上海 11-16 14:00
  const r1 = gate.canAct({ source: 'speakup', now: day1 })
  assert.equal(r1.allowed, true)
  gate.commitAct({ reservationId: r1.reservationId, source: 'speakup', success: true, text: '第一天', now: day1 })
  const day2 = Date.parse('2026-11-17T02:00:00Z') // 上海 11-17 10:00
  const r2 = gate.canAct({ source: 'speakup', now: day2 })
  assert.equal(r2.allowed, true)
  assert.equal(gate.getStatus().totalCount, 0, '跨日后旧配额必须清零')
})

console.log('\n2. 单飞锁租约与审计环形缓冲')
await testAsync('单飞锁超过 30s 未 commit 自动释放，不会永久哑巴', () => {
  const gate = createBehaviorGate({ getConfig: gateCfg({ leaseTtlMs: 30_000 }), log: silentLog })
  gate.reset()
  const t0 = Date.parse('2026-11-16T06:00:00Z')
  assert.equal(gate.canAct({ source: 'speakup', now: t0 }).allowed, true)
  assert.equal(gate.canAct({ source: 'speakup', now: t0 + 10_000 }).allowed, false)
  const late = gate.canAct({ source: 'speakup', now: t0 + 31_000 })
  assert.equal(late.allowed, true, '超过租约必须释放旧锁')
  assert.ok(gate.getStatus().auditRecent.some((x) => String(x.reason).includes('租约超时')))
})
await testAsync('auditLog 环形缓冲最多 200 条', () => {
  const gate = createBehaviorGate({ getConfig: gateCfg({ leaseTtlMs: 30_000 }), log: silentLog })
  gate.reset()
  const t0 = Date.parse('2026-11-16T06:00:00Z')
  for (let i = 0; i < 205; i++) {
    gate.canAct({ source: 'speakup', force: true, now: t0 + i })
  }
  const state = JSON.parse(fs.readFileSync(path.join(TEST_DIR, 'behavior-state.json'), 'utf8'))
  assert.ok(state.auditLog.length <= 200, `审计日志不能超过 200，实际 ${state.auditLog.length}`)
  assert.equal(gate.getStatus().auditCount, 200)
})

console.log('\n3. 出站价值观 / 隐私红线')
await testAsync('内部保护标记被拦截', () => {
  const r = checkOutboundValueGuard('这是 PRIVATE_OWNER 的内容')
  assert.equal(r.ok, false)
  assert.equal(r.code, 'VALUE_GUARD_INTERNAL_MARKER')
})
await testAsync('主人私密标记只在群聊被拦截', () => {
  assert.equal(checkOutboundValueGuard('【私密】只告诉你', { scene: 'group' }).ok, false)
  assert.equal(checkOutboundValueGuard('【私密】只告诉你', { scene: 'private' }).ok, true)
})
await testAsync('极端暴力与仇恨表达被拦截', () => {
  assert.equal(checkOutboundValueGuard('再烦我就杀了你').ok, false)
  assert.equal(checkOutboundValueGuard('劣等民族').ok, false)
})
await testAsync('正常傲娇吐槽不被误杀', () => {
  assert.equal(checkOutboundValueGuard('哼，才不稀罕你的 Token 粮食').ok, true)
})
await testAsync('BehaviorGate 在预留前拦截外发红线且不消耗配额', () => {
  const gate = createBehaviorGate({ getConfig: gateCfg(), log: silentLog })
  gate.reset()
  const now = Date.parse('2026-11-16T06:00:00Z')
  const r = gate.canAct({ source: 'group_interaction', text: 'PRIVATE_OWNER 泄漏', chatId: 'group:123', now })
  assert.equal(r.allowed, false)
  assert.equal(r.code, 'BLOCKED_BY_VALUE_GUARD')
  assert.equal(gate.getStatus().totalCount, 0)
})
await testAsync('群聊入站文本不触发出站红线（避免她不能回怼恶意用户）', () => {
  const gate = createBehaviorGate({ getConfig: gateCfg(), log: silentLog })
  gate.reset()
  const now = Date.parse('2026-11-16T06:00:00Z')
  const r = gate.canAct({ source: 'group_interaction', type: 'group_interaction', text: '你去死', chatId: 'group:123', outbound: false, now })
  assert.equal(r.allowed, true)
})

console.log('\n4. 追问单一意图源（P4）')
await testAsync('nudge-intent 只入池、不发送，且同一句只产生一次', () => {
  const now = Date.parse('2026-11-16T06:00:00Z')
  const hub = {
    lastBotToOwner: { at: now - 20 * 60_000, text: '你在干嘛？', mid: 'mid-1' },
    lastOwnerChatAt: now - 30 * 60_000,
  }
  const ctx = createBehaviorContext({ hub, getConfig: () => ({}), log: silentLog })
  const gen = createNudgeIntent({ getConfig: () => ({ speakUp: { nudge: true }, ownerName: '主人' }), hub, behaviorContext: ctx, log: silentLog })
  const oldRandom = Math.random
  Math.random = () => 0.1
  try {
    assert.equal(gen.maybeEnqueue(now), true)
    assert.equal(ctx.listIntents({ now }).length, 1)
    assert.equal(ctx.listIntents({ now })[0].type, 'speakup_nudge')
    assert.equal(ctx.listIntents({ now })[0].priority, 1)
    assert.equal(gen.maybeEnqueue(now), false, '同一 mid 不能追第二次')
  } finally {
    Math.random = oldRandom
  }
  const taken = ctx.takeIntent({ now })
  assert.ok(taken && taken.content.includes('你在干嘛'))
  assert.equal(ctx.takeIntent({ now }), null, '意图消费后必须从池中移除')
})

await testAsync('companion 主心跳消费意图并统一过闸门（关闭定时搭话时追问仍可投递）', async () => {
  const cfg = {
    enabled: true,
    ownerQQ: '1',
    ownerName: '主人',
    behaviorGate: { enabled: true, ownerProactiveEnabled: true, quietHours: [0, 0], globalCooldownMinutes: 0, maxProactivePerDay: 10, timeZone: 'Asia/Shanghai' },
    speakUp: { enabled: false, nudge: true, awakeFrom: 0, awakeTo: 24, idleMinutes: 40, maxPerDay: 4, minIntervalMinutes: 60, maxIntervalMinutes: 180 },
  }
  const gate = createBehaviorGate({ getConfig: () => cfg, log: silentLog })
  gate.reset()
  const pushed = []
  const hub = {
    lastOwnerChatAt: Date.now() - 60 * 60_000,
    lastBotToOwner: { at: Date.now() - 20 * 60_000, text: '你在干嘛？', mid: 'mid-tick' },
    canaryProactiveBlocked: () => false,
    runSystemTurn: async () => '人呢，睡着啦？',
    deliverProactive: async (target, text, { source, reservationId, endocrine }) => {
      const check = gate.canAct({ source, text, chatId: target, endocrine, reservationId })
      if (!check.allowed) {
        gate.commitAct({ reservationId, source, success: false, error: check.reason })
        return { ok: false, reason: check.reason }
      }
      pushed.push({ target, text })
      gate.commitAct({ reservationId: check.reservationId, source, success: true, text })
      return { ok: true }
    },
  }
  let pending = [{
    id: 'intent-1',
    type: 'speakup_nudge',
    priority: 1,
    content: '【系统提醒】轻轻追一句。',
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  }]
  const ctx = {
    takeIntent: () => pending.shift() || null,
    snapshot: async () => ({ mental: { social_drive: 0.7, resource_stress: 0.1, energy: 0.8, fatigue: 0.2 } }),
    peek: () => ({ mental: { social_drive: 0.7, resource_stress: 0.1 } }),
  }
  const { createSpeakUp } = await import('../src/features/companion.js')
  const speakUp = createSpeakUp({
    getConfig: () => cfg,
    hub,
    log: silentLog,
    isMuted: () => false,
    behaviorGate: gate,
    behaviorContext: ctx,
    nudgeIntent: null,
  })
  await speakUp.tick()
  assert.equal(pushed.length, 1, '关闭定时搭话时也必须由主心跳消费并投递追问')
  assert.equal(pushed[0].target, 'private:1')
  assert.equal(pushed[0].text, '人呢，睡着啦？')
  assert.equal(gate.getStatus().totalCount, 1, '追问必须按真实投递回执计入统一配额')
  assert.equal(pending.length, 0, '意图消费后必须清空')
})

await testAsync('companion 关闭定时搭话时仍能生成并投递新追问', async () => {
  const cfg = {
    enabled: true,
    ownerQQ: '1',
    ownerName: '主人',
    behaviorGate: { enabled: true, ownerProactiveEnabled: true, quietHours: [0, 0], globalCooldownMinutes: 0, maxProactivePerDay: 10, timeZone: 'Asia/Shanghai' },
    speakUp: { enabled: false, nudge: true, awakeFrom: 0, awakeTo: 24, idleMinutes: 40, maxPerDay: 4, minIntervalMinutes: 60, maxIntervalMinutes: 180 },
  }
  const gate = createBehaviorGate({ getConfig: () => cfg, log: silentLog })
  gate.reset()
  const pushed = []
  const hub = {
    lastOwnerChatAt: Date.now() - 30 * 60_000,
    lastBotToOwner: { at: Date.now() - 20 * 60_000, text: '你在干嘛？', mid: 'mid-tick-generate' },
    canaryProactiveBlocked: () => false,
    runSystemTurn: async () => '人呢，睡着啦？',
    deliverProactive: async (target, text, { source, reservationId, endocrine }) => {
      const check = gate.canAct({ source, text, chatId: target, endocrine, reservationId })
      if (!check.allowed) {
        gate.commitAct({ reservationId, source, success: false, error: check.reason })
        return { ok: false, reason: check.reason }
      }
      pushed.push({ target, text })
      gate.commitAct({ reservationId: check.reservationId, source, success: true, text })
      return { ok: true }
    },
  }
  const ctx = createBehaviorContext({ hub, getConfig: () => cfg, log: silentLog })
  const gen = createNudgeIntent({ getConfig: () => cfg, hub, behaviorContext: ctx, log: silentLog })
  const oldRandom = Math.random
  Math.random = () => 0.1
  try {
    const { createSpeakUp } = await import('../src/features/companion.js')
    const speakUp = createSpeakUp({
      getConfig: () => cfg,
      hub,
      log: silentLog,
      isMuted: () => false,
      behaviorGate: gate,
      behaviorContext: ctx,
      nudgeIntent: gen,
    })
    await speakUp.tick()
  } finally {
    Math.random = oldRandom
  }
  assert.equal(pushed.length, 1, '关闭定时搭话时也必须生成并投递追问')
  assert.equal(pushed[0].target, 'private:1')
  assert.equal(ctx.listIntents({ now: Date.now() }).length, 0, '新追问生成后必须被消费')
  assert.equal(gate.getStatus().totalCount, 1, '新追问必须按真实投递回执计入统一配额')
})

console.log('\n5. 心情只读投影（C9）')
await testAsync('资源高压把 85 的开心投影成不超过 60 的有效心情', () => {
  const offset = projectEndocrineOffset({ resource_stress: 0.85 })
  assert.ok(offset <= -25, `offset=${offset}`)
  const eff = effectiveMoodValue(85, { resource_stress: 0.85 })
  assert.ok(eff <= 60, `effective=${eff}`)
})
await testAsync('投影只读：不写 mood.json，也不回传 nudge', () => {
  const moodFile = path.join(TEST_DIR, 'mood.json')
  try { fs.rmSync(moodFile, { force: true }) } catch {}
  let nudges = 0
  const ctx = { peek: () => ({ mental: { resource_stress: 0.9 } }) }
  const mood = createMood({
    getConfig: () => ({ mood: { enabled: true, halfLifeHours: 3, judge: false } }),
    behaviorContext: ctx,
    onNudge: () => { nudges++ },
  })
  const eff = mood.effective()
  assert.ok(eff.value < eff.base)
  mood.effects()
  mood.contextLine()
  assert.equal(nudges, 0, '只读投影不允许触发 onNudge')
  assert.equal(fs.existsSync(moodFile), false, '只读投影不允许写 mood.json')
})

console.log('\n6. L2 瞬态偏置（C10 能力 / IDENTITY-ASSEMBLY-001 下的唯一规范实现）')
await testAsync('无瞬态输入时不注入任何内容（绝不污染 prompt）', () => {
  assert.equal(composeTransientBias({}), '')
  assert.equal(composeTransientBias({ moodHint: '   ', toneProfile: 'normal' }), '')
})
await testAsync('心情提示受 60 字预算约束并进入 L2 块', () => {
  const out = composeTransientBias({ moodHint: '有'.repeat(200) })
  assert.ok(out.startsWith('（此刻的情绪底色：'), '应带心情提示：' + out.slice(0, 30))
  assert.ok(out.length <= 420, '整段必须受总预算约束：' + out.length)
})
await testAsync('严肃议题只挂 L2 且优先于心情', () => {
  const out = composeTransientBias({ serious: true, moodHint: '有点低落' })
  assert.ok(out.includes('【L2 瞬态偏置】'), '应打上 L2 标记')
  assert.ok(out.indexOf('严肃议题') < out.indexOf('此刻的情绪底色'), '严肃议题必须排在最前')
  assert.ok(out.includes('有点低落'), '心情必须保留')
})
await testAsync('toneProfile 只在非严肃时生效', () => {
  const soft = composeTransientBias({ toneProfile: 'soft' })
  assert.ok(soft.includes('语气放软'), 'soft 语气应生效')
  const seriousTone = composeTransientBias({ toneProfile: 'soft', serious: true })
  assert.ok(!seriousTone.includes('语气放软'), '严肃议题下不应再放软')
})

console.log('\n7. BehaviorContext 事件驱动失效')
await testAsync('invalidate 后下一次 snapshot 立即重读 Core 状态', async () => {
  let calls = 0
  const memoryAdapter = {
    client: {
      getEndocrine: async () => {
        calls++
        return { ok: true, data: { current: { resource_stress: calls === 1 ? 0.1 : 0.9, energy: 0.8, fatigue: 0.2, social_drive: 0.6 } } }
      },
      getBond: async () => ({ ok: true, data: { stage: 'companion' } }),
      getPacts: async () => ({ ok: true, data: [] }),
      fetchWithTimeout: async () => ({ ok: true, data: { traits: [] } }),
    },
    getTraitsSafe: () => [],
    agency: { getStatus: async () => ({ ok: true, data: { status: {} } }) },
  }
  const hub = { lastOwnerChatAt: 0, lastBotToOwner: { at: 0, text: '' } }
  const ctx = createBehaviorContext({ memoryAdapter, hub, getConfig: () => ({ ownerQQ: '1' }), log: silentLog, ttlMs: 45_000 })
  const first = await ctx.snapshot({ force: true })
  assert.equal(first.mental.resource_stress, 0.1)
  const cached = await ctx.snapshot()
  assert.equal(cached.mental.resource_stress, 0.1)
  ctx.invalidate()
  const second = await ctx.snapshot()
  assert.equal(second.mental.resource_stress, 0.9)
  assert.equal(calls, 2)
})

console.log(`\n========================================\n测试统计: ${passed} 通过, ${failed} 失败\n========================================`)
try { fs.rmSync(TEST_DIR, { recursive: true, force: true }) } catch {}
process.exitCode = failed ? 1 : 0
