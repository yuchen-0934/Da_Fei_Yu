import './test-clock.mjs'
// test-behavior-and-conflict.mjs
// AURABOT-BEHAVIOR-001-A & AURABOT-MEMORY-CONFLICT-002 核心链路独立验证测试

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createBehaviorGate, inQuietHours, hashText, DEFAULT_BEHAVIOR_CONFIG } from '../src/core/behavior-gate.js'
import { createBehaviorContext, MENTAL_DEFAULTS, detectSeriousTopic } from '../src/core/behavior-context.js'
import { createBridge, MESSAGE_TYPES } from '../src/core/bridge.js'
import { chatMetaFromChatId } from '../src/features/memory-core-adapter.js'
import { SYSTEM_GROUP_LIMITS, clampGroupPolicy } from '../src/chat/group-policy.js'

let passed = 0
let failed = 0

function test(name, fn) {
  try {
    fn()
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

async function run() {
  console.log('=== 开始执行 AURABOT-BEHAVIOR-001-A & CONFLICT-002 测试 ===\n')

  // 1. chatMetaFromChatId 测试 (AURABOT-MEMORY-CONFLICT-002)
  console.log('1. 测试聊天元数据提取 (chatMetaFromChatId):')

  test('私聊主人 QQ 提取为 private 类型及 userId', () => {
    const meta = chatMetaFromChatId('private:10000001')
    assert.equal(meta.kind, 'private')
    assert.equal(meta.userId, '10000001')
    assert.equal(meta.groupId, undefined)
  })

  test('群聊提取为 group 类型及 groupId', () => {
    const meta = chatMetaFromChatId('group:257609824')
    assert.equal(meta.kind, 'group')
    assert.equal(meta.groupId, '257609824')
  })

  test('非标准/空 chatId 提取为 unknown 兜底', () => {
    const meta = chatMetaFromChatId('')
    assert.equal(meta.kind, 'unknown')
    const meta2 = chatMetaFromChatId('unknown')
    assert.equal(meta2.kind, 'unknown')
  })

  // 2. 群聊安全硬限制测试 (WP2)
  console.log('\n2. 测试群聊安全硬限制与钳制 (SYSTEM_GROUP_LIMITS):')

  test('UI 配置超出系统安全上限时被强制钳制', () => {
    const custom = {
      burstMax: 999,
      maxPerHour: 500,
      maxConsecutiveEngaged: 100,
      maxEngagedDurationSec: 99999,
    }
    const normalized = clampGroupPolicy(custom)
    assert.ok(normalized.burstMax <= SYSTEM_GROUP_LIMITS.ABSOLUTE_BURST_MAX, 'burstMax 必须受限')
    assert.ok(normalized.maxPerHour <= SYSTEM_GROUP_LIMITS.ABSOLUTE_MAX_PER_HOUR, 'maxPerHour 必须受限')
    assert.ok(normalized.maxConsecutiveEngaged <= SYSTEM_GROUP_LIMITS.MAX_CONSECUTIVE_ENGAGED, 'maxConsecutiveEngaged 必须受限')
    assert.ok(normalized.maxEngagedDurationSec <= SYSTEM_GROUP_LIMITS.MAX_ENGAGED_DURATION_SEC, 'maxEngagedDurationSec 必须受限')
  })

  // 3. 统一行为闸门测试 (Behavior Gate)
  console.log('\n3. 测试统一行为决策闸门 (Behavior Gate):')

  const testGate = createBehaviorGate({
    getConfig: () => ({
      behaviorGate: {
        enabled: true,
        quietHours: [1, 8],
        globalCooldownMinutes: 15,
        maxProactivePerDay: 5,
        resourceStressThreshold: 0.7,
        dedupWindowMinutes: 120,
      },
    }),
    log: { info: () => {}, warn: () => {}, debug: () => {} },
  })
  testGate.reset()

  test('静默时段阻断测试 (inQuietHours)', () => {
    assert.equal(inQuietHours(2, [1, 8]), true, '凌晨2点必须在静默时段')
    assert.equal(inQuietHours(7, [1, 8]), true, '早上7点必须在静默时段')
    assert.equal(inQuietHours(10, [1, 8]), false, '上午10点不在静默时段')
    assert.equal(inQuietHours(0, [23, 7]), true, '跨午夜静默时段0点必须在静默时段')
  })

  // 使用本地白昼时间 14:00 (避开静默时段)
  const localDay14 = new Date(2026, 10, 16, 14, 0, 0).getTime()

  test('正常白昼准入通过并原子预留', () => {
    const r = testGate.canAct({ source: 'speakup', now: localDay14 })
    assert.equal(r.allowed, true)
    assert.ok(r.reservationId)
  })

  test('冷却期内发起二次主动请求被暂缓 (DEFERRED)', () => {
    // 模拟第一次成功提交
    testGate.commitAct({ reservationId: 'dummy_res', source: 'speakup', success: true, text: '第一次问候', now: localDay14 })

    // 5 分钟后再次请求 (小于 15 分钟冷却)
    const r = testGate.canAct({ source: 'speakup', now: localDay14 + 5 * 60_000 })
    assert.equal(r.allowed, false)
    assert.ok(r.reason.includes('全局冷却中'))
  })

  test('内容查重防刷机制拦截相似文本', () => {
    // 20 分钟后（已过 15 分钟冷却，但仍在 120 分钟查重窗口内）
    const t2 = localDay14 + 20 * 60_000
    testGate.commitAct({ reservationId: 'r1', source: 'speakup', success: true, text: '下班啦，今天累不累呀！', now: t2 })

    // 30 分钟后再发类似文本
    const t3 = t2 + 30 * 60_000
    const r = testGate.canAct({ source: 'speakup', text: '下班啦今天累不累呀', now: t3 })
    assert.equal(r.allowed, false)
    assert.ok(r.reason.includes('高度相似') || r.reason.includes('防刷拦截'))
  })

  test('内分泌高压 (stress >= 0.7) 熔断非最高优先级行为', () => {
    // 选在 16:00 白昼时间
    const tDay = new Date(2026, 10, 16, 16, 0, 0).getTime()
    const highStress = { resource_stress: 0.85 }

    // speakup 属于普通优先级，应当被熔断
    const r = testGate.canAct({ source: 'speakup', now: tDay, endocrine: highStress })
    assert.equal(r.allowed, false)
    assert.ok(r.reason.includes('资源') || r.reason.includes('熔断'))

    // 生活轨同样属于非最高优先级，高压时继续熔断
    const rTrack = testGate.canAct({ source: 'track_b', now: tDay, endocrine: highStress })
    assert.equal(rTrack.allowed, false)
    assert.ok(rTrack.reason.includes('资源') || rTrack.reason.includes('熔断'))
  })

  test('投递失败时配额释放，不计入每日上限', () => {
    testGate.reset()
    const now = new Date(2026, 10, 16, 11, 0, 0).getTime()
    const reserve = testGate.canAct({ source: 'speakup', now })
    assert.equal(reserve.allowed, true)

    // 模拟投递异常失败
    testGate.commitAct({ reservationId: reserve.reservationId, source: 'speakup', success: false, error: '网络超时', now })
    const st = testGate.getStatus()
    assert.equal(st.totalCount, 0, '失败投递总消耗必须为0')
  })

  // 4. 心智上下文快照测试 (BehaviorContext)
  console.log('\n4. 测试心智上下文聚合快照 (BehaviorContext):')

  await testAsync('心智快照聚合及 NO_ACTION 决策退避', async () => {
    const mockAdapter = {
      client: {
        getEndocrine: async () => ({ ok: true, data: { valence: 0.1, energy: 0.8, resource_stress: 0.1, fatigue: 0.2, social_drive: 0.4 } }),
        getBond: async () => ({ ok: true, data: { stage: 'companion', familiarity: 0.9, intimacy: 0.9 } }),
        getPacts: async () => ({ ok: true, data: [] }),
      },
      getTraitsSafe: async () => [{ name: '古风音乐', strength: 0.8 }],
      agency: {
        getStatus: async () => ({ ok: true, data: { trackA: { activeTask: null }, trackB: { pendingDrafts: 0 } } }),
      },
    }

    const bCtx = createBehaviorContext({
      memoryAdapter: mockAdapter,
      hub: { lastOwnerChatAt: Date.now() - 5 * 60_000 }, // 主人 5 分钟前刚刚聊过
      getConfig: () => ({ ownerQQ: '10000001' }),
    })

    const snap = await bCtx.snapshot({ force: true })
    assert.equal(snap.owner.qq, '10000001')
    assert.equal(snap.mental.mood, '平静')
    assert.equal(snap.recommendation.action, 'NO_ACTION', '主人刚聊过5分钟必须退避保持安静')
  })

  await testAsync('存在生活轨草稿且主人空闲达标时推荐 DRAFT_SHARE', async () => {
    const mockAdapter = {
      client: {
        getEndocrine: async () => ({ ok: true, data: { valence: 0.3, energy: 0.8, resource_stress: 0.1, fatigue: 0.2, social_drive: 0.6 } }),
        getBond: async () => ({ ok: true, data: { stage: 'companion', familiarity: 0.9, intimacy: 0.9 } }),
        getPacts: async () => ({ ok: true, data: [] }),
      },
      getTraitsSafe: async () => [],
      agency: {
        getStatus: async () => ({ ok: true, data: { trackA: { activeTask: null }, trackB: { pendingDrafts: 2 } } }),
        listDrafts: async () => ({ ok: true, data: { drafts: [{ id: 'd1', topic: '关于秋天落叶的随笔' }] } }),
      },
    }

    const bCtx = createBehaviorContext({
      memoryAdapter: mockAdapter,
      hub: { lastOwnerChatAt: Date.now() - 40 * 60_000 }, // 主人空闲 40 分钟
      getConfig: () => ({ ownerQQ: '10000001' }),
    })

    const snap = await bCtx.snapshot({ force: true })
    assert.equal(snap.recommendation.action, 'DRAFT_SHARE')
    assert.ok(snap.recommendation.topic.includes('秋天落叶'))
  })

  await testAsync('严肃议题路由切换至 serious_respectful 并压制嬉皮调侃', async () => {
    const mockAdapter = {
      client: {
        getEndocrine: async () => ({ ok: true, data: { valence: 0.3, energy: 0.8, resource_stress: 0.1, fatigue: 0.2, social_drive: 0.6 } }),
        getBond: async () => ({ ok: true, data: { stage: 'companion', familiarity: 0.9, intimacy: 0.9 } }),
        getPacts: async () => ({ ok: true, data: [] }),
      },
      getTraitsSafe: async () => [],
      agency: {
        getStatus: async () => ({ ok: true, data: { trackA: { activeTask: null }, trackB: { pendingDrafts: 0 } } }),
      },
    }

    const bCtx = createBehaviorContext({
      memoryAdapter: mockAdapter,
      hub: { lastOwnerChatAt: Date.now() - 40 * 60_000 },
      getConfig: () => ({ ownerQQ: '10000001' }),
    })

    // 1. 涉及重大历史与先烈：切换至 serious_respectful
    const snapSerious = await bCtx.snapshot({ force: true, currentText: '讨论南京大屠杀遇难同胞与抗日英烈' })
    assert.equal(snapSerious.tone_profile, 'serious_respectful')
    assert.equal(snapSerious.serious_topic, true)
    assert.ok(snapSerious.suppressed_behaviors.includes('coquettish_cute'))
    assert.ok(snapSerious.suppressed_behaviors.includes('token_begging'))
    assert.ok(snapSerious.suppressed_behaviors.includes('frivolous_mockery'))
    assert.ok(snapSerious.retained_traits.includes('sincere'))
    assert.equal(snapSerious.recommendation.tone, '严肃克制、尊重真诚')

    // 2. 普通历史科普不误触：保持 normal
    const snapCasual = await bCtx.snapshot({ force: true, currentText: '唐朝李白生平介绍与文学成就' })
    assert.equal(snapCasual.tone_profile, 'normal')
    assert.equal(snapCasual.serious_topic, false)

    // 3. 离开严肃议题后恢复正常表达
    const snapNormal = await bCtx.snapshot({ force: true, currentText: '今天天气真不错，来聊点好玩的' })
    assert.equal(snapNormal.tone_profile, 'normal')
  })

  // 5. 联动双层门禁测试 (Bridge Two-Tier Gate)
  console.log('\n5. 测试 Bridge 双层门禁与消息类型分类:')

  await testAsync('Bridge 消息通过 Tier 1 权限白名单与 Tier 2 行为闸门', async () => {
    let deliveredTarget = null
    let deliveredText = null

    const mockHub = {
      deliver: async (target, text) => {
        deliveredTarget = target
        deliveredText = text
        return { ok: true }
      },
    }

    const gate = createBehaviorGate({
      getConfig: () => ({
        behaviorGate: { enabled: true, quietHours: [0, 0], globalCooldownMinutes: 0 },
      }),
    })
    gate.reset()

    const bridge = createBridge({
      ctx: {},
      getConfig: () => ({
        ownerQQ: '10000001',
        enabled: true,
        dryRun: false,
        behaviorGate: { quietHours: [0, 0] },
        bridge: { allowTargets: 'owner', dshTools: false },
      }),
      setConfig: () => {},
      hub: mockHub,
      mods: { status: () => [], listen: () => () => {}, dshTools: () => [] },
      log: { info: () => {}, warn: () => {}, debug: () => {} },
      version: '1.0.0',
      apiVersion: 1,
      overview: async () => ({ onebot: {}, config: {} }),
      behaviorGate: gate,
    })

    // 1. Tier 1 权限拦截非主人目标
    const r1 = await bridge.ops.send({ target: 'private:123456', text: '测试' })
    assert.equal(r1.ok, false)
    assert.equal(r1.stage, 'permission_gate')

    // 2. 主动消息通过并成功投递与平账
    const r2 = await bridge.ops.send({ target: 'private:10000001', text: '你好呀', type: MESSAGE_TYPES.PROACTIVE_MESSAGE })
    assert.equal(r2.ok, true)
    assert.equal(r2.stage, 'delivered')
    assert.equal(deliveredTarget, 'private:10000001')
    assert.equal(deliveredText, '你好呀')

    // 3. 任务通知类型绕过普通冷却
    const r3 = await bridge.ops.send({ target: 'private:10000001', text: '工作轨任务已完成', type: MESSAGE_TYPES.TASK_NOTIFICATION })
    assert.equal(r3.ok, true)
    assert.equal(r3.type, MESSAGE_TYPES.TASK_NOTIFICATION)
  })

  console.log(`\n========================================`)
  console.log(`测试统计: ${passed} 通过, ${failed} 失败`)
  console.log(`========================================`)

  if (failed > 0) {
    process.exit(1)
  }
}

run()

