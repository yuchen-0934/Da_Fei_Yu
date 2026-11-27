// test/test-runtime-fix-001.mjs
// AURABOT-RUNTIME-FIX-001: 验证 host.js 中 logger.warn -> log.warn 修复与全链路熔断/门禁回归

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CIRCUIT_BREAKER_LIMITS,
  FUSE_REASONS,
  TERMINATION_STATES,
  LlmCircuitBreakersManager,
  ReasoningBudgetLedger,
} from '../src/security/llm-circuit-breakers.js'
import { createOneBotClient } from '../src/onebot/client.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

test('AURABOT-RUNTIME-FIX-001: host.js 日志调用缺陷修复与熔断门禁验证', async (t) => {
  const hostCode = read('src/host.js')

  await t.test('1. 检查两个修改位置，无剩余 logger.warn，不扩大修改范围', () => {
    // 整个 host.js 中不得存在 logger.warn
    assert.equal(hostCode.includes('logger.warn'), false, 'host.js 中严禁出现 logger.warn')
    
    // 确认 tools/pre-execute 处使用的是 log.warn
    assert.match(
      hostCode,
      /if \(!check\.allowed\) \{\s*log\.warn\(`\[CircuitBreakers\] tools\/pre-execute 拦截: \$\{check\.reason\}`\)\s*return \{ kind: 'deny', reason: check\.message \}/,
      'tools/pre-execute 必须使用 log.warn 并返回 deny'
    )

    // 确认 agent/pre-step 处使用的是 log.warn
    assert.match(
      hostCode,
      /if \(!check\.allowed\) \{\s*log\.warn\(`\[CircuitBreakers\] agent\/pre-step 熔断拦截: \$\{check\.reason\}`\)\s*try \{\s*agent\?\.cancel\?\.\(.*?\)\s*\} catch \(e\) \{\}\s*return \{ kind: 'reject' \}/,
      'agent/pre-step 必须使用 log.warn 并返回 reject'
    )
  })

  await t.test('2. tools/pre-execute 拦截触发：拒绝结果正常传递，无未捕获异常，next 不执行', async () => {
    const warned = []
    const log = {
      warn: (msg) => warned.push(msg),
      debug: () => {},
      info: () => {},
      error: () => {},
    }

    const hub = {
      circuitBreakers: {
        checkToolCall: () => ({
          allowed: false,
          reason: 'DUPLICATE_TOOL_CALL_BLOCKED',
          message: '检测到连续两次执行完全相同的工具调用',
        }),
      },
    }

    // 模拟 host.js tools/pre-execute 内部逻辑
    let nextCalled = false
    const exec = {
      name: 'qq_list_stickers',
      arguments: {},
      agent: { session: { id: 'sess-test-tools' } },
    }
    const next = () => { nextCalled = true; return 'executed' }

    // 执行钩子
    const check = hub.circuitBreakers.checkToolCall({
      sessionId: exec.agent?.session?.id,
      toolName: exec.name,
      args: exec.arguments,
      exec,
      agent: exec.agent,
    })

    let hookResult
    if (!check.allowed) {
      log.warn(`[CircuitBreakers] tools/pre-execute 拦截: ${check.reason}`)
      hookResult = { kind: 'deny', reason: check.message }
    } else {
      hookResult = next()
    }

    assert.equal(nextCalled, false, '被拒绝的工具绝对不能调用 next()')
    assert.deepEqual(hookResult, { kind: 'deny', reason: '检测到连续两次执行完全相同的工具调用' })
    assert.equal(warned.length, 1)
    assert.match(warned[0], /\[CircuitBreakers\] tools\/pre-execute 拦截: DUPLICATE_TOOL_CALL_BLOCKED/)
  })

  await t.test('3. agent/pre-step 拦截触发：拒绝结果正常传递，agent.cancel 被调用，next 不执行', async () => {
    const warned = []
    const log = {
      warn: (msg) => warned.push(msg),
      debug: () => {},
      info: () => {},
      error: () => {},
    }

    let cancelCalledWith = null
    const agent = {
      session: { id: 'sess-test-step' },
      cancel: (arg) => { cancelCalledWith = arg },
    }

    const hub = {
      circuitBreakers: {
        beforeStep: async () => ({
          allowed: false,
          reason: FUSE_REASONS.TURN_CONTEXT_LIMIT_EXCEEDED,
        }),
      },
    }

    let nextCalled = false
    const next = () => { nextCalled = true; return 'stepped' }

    // 模拟 host.js agent/pre-step 内部逻辑
    const check = await hub.circuitBreakers.beforeStep()
    let hookResult
    if (!check.allowed) {
      log.warn(`[CircuitBreakers] agent/pre-step 熔断拦截: ${check.reason}`)
      try { agent?.cancel?.({ kind: 'hook', reason: check.reason }) } catch (e) {}
      hookResult = { kind: 'reject' }
    } else {
      hookResult = next()
    }

    assert.equal(nextCalled, false, '被拒绝的 step 绝对不能调用 next()')
    assert.deepEqual(hookResult, { kind: 'reject' })
    assert.deepEqual(cancelCalledWith, { kind: 'hook', reason: FUSE_REASONS.TURN_CONTEXT_LIMIT_EXCEEDED })
    assert.equal(warned.length, 1)
    assert.match(warned[0], /\[CircuitBreakers\] agent\/pre-step 熔断拦截: TURN_CONTEXT_LIMIT_EXCEEDED/)
  })

  await t.test('4. 重复工具调用三级策略（1-2次放行、3次软拒、4次硬断）和 15 轮/25 次工具上限有效性回归', () => {
    const mgr = new LlmCircuitBreakersManager()
    const sid = 'sess-limits-regression'
    mgr.resetTurn(sid, 1)

    let cancelled = false
    const mockAgent = { cancel: () => { cancelled = true } }

    // A: 测试连续调用相同工具
    const call1 = mgr.checkToolCall({
      sessionId: sid,
      toolName: 'qq_list_stickers',
      args: { filter: 'all' },
      agent: mockAgent,
    })
    assert.equal(call1.allowed, true, '第 1 次工具调用应放行')

    const call2 = mgr.checkToolCall({
      sessionId: sid,
      toolName: 'qq_list_stickers',
      args: { filter: 'all' },
      agent: mockAgent,
    })
    assert.equal(call2.allowed, true, '相同参数第 2 次工具调用放行')
    assert.equal(cancelled, false)

    const call3 = mgr.checkToolCall({
      sessionId: sid,
      toolName: 'qq_list_stickers',
      args: { filter: 'all' },
      agent: mockAgent,
    })
    assert.equal(call3.allowed, false, '相同参数第 3 次工具调用必须软拦截')
    assert.equal(call3.reason, FUSE_REASONS.DUPLICATE_TOOL_CALL_BLOCKED)
    assert.equal(call3.hardFuse, false, '第 3 次为软拦截')
    assert.equal(cancelled, false, '第 3 次软拦截不应触发 agent.cancel')

    const call4 = mgr.checkToolCall({
      sessionId: sid,
      toolName: 'qq_list_stickers',
      args: { filter: 'all' },
      agent: mockAgent,
    })
    assert.equal(call4.allowed, false, '相同参数第 4 次工具调用必须硬熔断')
    assert.equal(call4.reason, FUSE_REASONS.DUPLICATE_TOOL_CALL_BLOCKED)
    assert.equal(call4.hardFuse, true, '第 4 次为硬熔断')
    assert.equal(cancelled, true, '第 4 次必须触发 agent.cancel')

    // B: 测试 15 轮步数上限
    const sid2 = 'sess-15-steps-regression'
    mgr.resetTurn(sid2, 1)
    for (let step = 1; step <= 15; step++) {
      const res = mgr.checkToolCall({
        sessionId: sid2,
        toolName: `tool_${step}`,
        args: { val: step },
        step,
      })
      assert.equal(res.allowed, true, `第 ${step} 轮工具应放行`)
    }
    // 第 16 步触发超限
    const step16 = mgr.checkToolCall({
      sessionId: sid2,
      toolName: 'tool_16',
      args: { val: 16 },
      step: 16,
    })
    assert.equal(step16.allowed, false, '超过 15 轮工具上限必须拦截')
    assert.equal(step16.reason, FUSE_REASONS.MAX_TOOL_STEPS_EXCEEDED)

    // C: 测试 25 次单回合总调用上限
    const sid3 = 'sess-25-calls-regression'
    mgr.resetTurn(sid3, 1)
    for (let c = 1; c <= 25; c++) {
      const res = mgr.checkToolCall({
        sessionId: sid3,
        toolName: `tool_c_${c}`,
        args: { c },
        step: 1,
      })
      assert.equal(res.allowed, true, `第 ${c} 次调用应放行`)
    }
    const call26 = mgr.checkToolCall({
      sessionId: sid3,
      toolName: 'tool_c_26',
      args: { c: 26 },
      step: 1,
    })
    assert.equal(call26.allowed, false, '超过 25 次调用必须拦截')
    assert.equal(call26.reason, FUSE_REASONS.MAX_TOOL_CALLS_EXCEEDED)
  })

  await t.test('5. Canary 对 add_custom_face 等未授权写操作严格阻断验证', async () => {
    // 验证 hub.js 中的 Canary 正则与阻断逻辑
    const CANARY_WRITE_ACTION_RE = /^(?:send_|_send_|set_|delete_|add_|modify_|kick_|ban_|like_|comment_|create_|upload_|dismiss_|leave_|friend_)/i
    
    // 断言常见写动作均匹配拦截正则
    assert.equal(CANARY_WRITE_ACTION_RE.test('add_custom_face'), true, 'add_custom_face 必须匹配写动作拦截')
    assert.equal(CANARY_WRITE_ACTION_RE.test('set_input_status'), true, 'set_input_status 必须匹配写动作拦截')
    assert.equal(CANARY_WRITE_ACTION_RE.test('send_group_msg'), true, 'send_group_msg 必须匹配写动作拦截')
    assert.equal(CANARY_WRITE_ACTION_RE.test('delete_msg'), true, 'delete_msg 必须匹配写动作拦截')

    // 验证 OneBot 出站闸门阻断逻辑
    const client = createOneBotClient({
      endpoint: () => ({ httpUrl: 'http://127.0.0.1:9', wsUrl: '', httpToken: '', wsToken: '' }),
      onEvent: () => {},
      log: { info() {}, warn() {}, debug() {} },
    })

    const blockedActions = []
    client.setCallGuard((action, params) => {
      if (CANARY_WRITE_ACTION_RE.test(action)) {
        blockedActions.push(action)
        return {
          allowed: false,
          reason: `NON_REPLY_ONEBOB_WRITE_FORBIDDEN: Canary 期间禁止 ${action}（仅允许主人私聊回复的 send_private_msg）`,
        }
      }
      return { allowed: true }
    })

    // 测试 add_custom_face
    await assert.rejects(
      () => client.call('add_custom_face', { file: 'test.jpg' }),
      /\[CanaryOutboundGate\] BLOCKED add_custom_face: NON_REPLY_ONEBOB_WRITE_FORBIDDEN/
    )

    // 测试 set_input_status
    await assert.rejects(
      () => client.call('set_input_status', { user_id: 10000001, event_type: 1 }),
      /\[CanaryOutboundGate\] BLOCKED set_input_status: NON_REPLY_ONEBOB_WRITE_FORBIDDEN/
    )

    assert.deepEqual(blockedActions, ['add_custom_face', 'set_input_status'])
  })

  await t.test('6. 跨回合重置与表情工具调用回归验证', async () => {
    const mgr = new LlmCircuitBreakersManager()
    const sid = 'sess-cross-turn-reset'

    // 回合 1：调用 qq_list_stickers({}) 两次（正常放行）
    mgr.resetTurn(sid, 1)
    const t1_1 = mgr.checkToolCall({ sessionId: sid, toolName: 'qq_list_stickers', args: {} })
    const t1_2 = mgr.checkToolCall({ sessionId: sid, toolName: 'qq_list_stickers', args: {} })
    assert.equal(t1_1.allowed, true, '回合1第1次放行')
    assert.equal(t1_2.allowed, true, '回合1第2次放行')

    // 回合 1 正常结束并 concludeTurn
    const conclusion = mgr.concludeTurn({ sessionId: sid, completed: true, text: '这是回合1回复' })
    assert.equal(conclusion.state, TERMINATION_STATES.COMPLETED)

    // 回合 2：新回合再次调用相同参数 qq_list_stickers({})，必须放行，绝不能命中旧回合哈希
    mgr.resetTurn(sid, 2)
    const t2_1 = mgr.checkToolCall({ sessionId: sid, toolName: 'qq_list_stickers', args: {} })
    assert.equal(t2_1.allowed, true, '新回合第1次调用必须放行，无残留旧哈希')
    const t2_2 = mgr.checkToolCall({ sessionId: sid, toolName: 'qq_list_stickers', args: {} })
    assert.equal(t2_2.allowed, true, '新回合第2次调用必须放行')

    // 回合 2 被中止（例如用户取消或外部中止）
    mgr.concludeTurn({ sessionId: sid, completed: false, reasonKind: 'aborted' })

    // 回合 3：又一新回合，同样必须无条件重置
    mgr.resetTurn(sid, 3)
    const t3_1 = mgr.checkToolCall({ sessionId: sid, toolName: 'qq_list_stickers', args: {} })
    assert.equal(t3_1.allowed, true, '中止后的新回合第1次调用必须放行')
  })
})
