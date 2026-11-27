// test/test-llm-circuit-breakers.mjs
/**
 * 大肥鱼 Agent Loop 防死循环、静默终止与推理费用硬熔断隔离测试套件
 * 任务指令：AURABOT-LLM-CIRCUIT-BREAKERS-001
 * 
 * 遵守约束：
 * - 隔离目录运行
 * - 0 真实 QQ 连接
 * - 0 真实 DeepSeek API 请求
 * - 0 实际费用消耗
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {
  CIRCUIT_BREAKER_LIMITS,
  TERMINATION_STATES,
  MAX_OUTPUT_TOKENS_PER_CALL,
  FUSE_REASONS,
  isNoReplyText,
  canonicalizeJson,
  toolCallSignature,
  toolCallSignatureHash,
  estimateTextTokens,
  estimateMessageTokens,
  ReasoningBudgetLedger,
  PreLlmFilter,
  LlmCircuitBreakersManager,
} from '../src/security/llm-circuit-breakers.js'
import { createHub } from '../src/chat/hub.js'

test('AURABOT-LLM-CIRCUIT-BREAKERS-001 熔断与安全门禁验证套件', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cb-test-'))
  const ledgerPath = path.join(tempDir, 'test-budget-ledger.json')

  let realApiCallCount = 0
  const mockApiCaller = async () => {
    realApiCallCount++
    throw new Error('RED LINE VIOLATION: Real API must never be called during tests!')
  }

  // -------------------------------------------------------------
  // 1. JSON 规范化与签名一致性测试
  // -------------------------------------------------------------
  await t.test('1. 参数规范化防绕过：不同字段顺序生成相同签名', () => {
    const args1 = { query: '天气', city: '北京', details: { high: 20, low: 10 } }
    const args2 = { city: '北京', details: { low: 10, high: 20 }, query: '天气' }
    
    const sig1 = toolCallSignature('get_weather', args1)
    const sig2 = toolCallSignature('get_weather', args2)
    assert.equal(sig1, sig2, '无论 JSON 字段顺序如何，规范化签名必须完全一致')
  })

  // -------------------------------------------------------------
  // 2. Token 估算器可靠性测试（绝不为 0，中文加权）
  // -------------------------------------------------------------
  await t.test('2. Tokenizer 估算：非空输入绝不为 0，中文 CJK 加权', () => {
    assert.equal(estimateTextTokens(''), 0)
    const enTokens = estimateTextTokens('Hello world')
    assert.ok(enTokens > 0, '英文文本估算大于 0')
    const zhTokens = estimateTextTokens('你好大肥鱼，今天天气怎么样？')
    assert.ok(zhTokens >= 15, '中文文本估算必须合理加权且绝不偏低')
    
    const msgTokens = estimateMessageTokens([
      { role: 'user', content: '今天吃什么？' },
      { role: 'assistant', content: [{ type: 'text', text: '吃红烧鱼！' }] },
    ])
    assert.ok(msgTokens > 20, '消息结构体估算必须包含块与角色开销')
  })

  // -------------------------------------------------------------
  // 3. 场景 1: 群聊抖音/小程序分享卡片，无 @ -> 入口直接过滤，0 次 LLM 请求
  // -------------------------------------------------------------
  await t.test('场景 1: 群聊抖音分享卡片，无 @ -> 入口直接过滤，0 次 LLM 请求', () => {
    const filter = new PreLlmFilter({
      isOwnerFn: (uid) => uid === '10001',
    })

    const shareMsg = {
      kind: 'group',
      chatId: 'group:88888',
      groupId: '88888',
      userId: '20002',
      nickname: '群友A',
      text: '[分享卡片（抖音）：来看这个可爱小猫 https://v.douyin.com/xyz/]',
      mentioned: false,
      repliedToBot: false,
      stickers: [],
      images: [],
    }

    const res = filter.filter(shareMsg, { post_type: 'message' })
    assert.equal(res.pass, false, '未 @ 的分享卡片必须直接拦截')
    assert.ok(res.reason === FUSE_REASONS.INPUT_NOISE_FILTERED || res.reason === 'SHARE_CARD_IGNORED' || res.subReason === 'SHARE_CARD_IGNORED')
    assert.equal(res.llmCalls, 0, 'LLM 请求数必须确定为 0')

    // 验证：如果是主人私聊发分享卡片，绝不误杀！
    const ownerPrivateShare = {
      kind: 'private',
      chatId: 'private:10001',
      userId: '10001',
      nickname: '主人',
      text: '[分享卡片（抖音）：老爹发你的视频]',
      stickers: [],
      images: [],
    }
    const ownerRes = filter.filter(ownerPrivateShare, { post_type: 'message' })
    assert.equal(ownerRes.pass, true, '主人私聊正常分享绝不能被误杀')
  })

  // -------------------------------------------------------------
  // 4. 场景 2: NO_REPLY 工具调用 -> 立即终止，0 条 QQ 回复
  // -------------------------------------------------------------
  await t.test('场景 2: NO_REPLY 工具调用 -> 立即终止回合，0 条 QQ 回复', () => {
    const mgr = new LlmCircuitBreakersManager()
    let concluded = false
    const mockExec = {
      concludeTurn: () => { concluded = true },
    }

    const res = mgr.handleNoReply({
      sessionId: 'sess-test-1',
      reason: '群聊无意义噪音，保持沉默',
      exec: mockExec,
    })

    assert.equal(res.ok, true)
    assert.equal(res.silent, true)
    assert.equal(concluded, true, '必须调用 concludeTurn 终止回合')

    const conclusion = mgr.concludeTurn({
      sessionId: 'sess-test-1',
      completed: true,
      text: '不该发出的残留文本',
    })

    assert.equal(conclusion.state, TERMINATION_STATES.NO_REPLY)
    assert.equal(conclusion.shouldSend, false, '宿主绝不能向 QQ 发送消息')
  })

  // -------------------------------------------------------------
  // 5. 场景 3: 空最终响应 -> 合法静默，不继续循环
  // -------------------------------------------------------------
  await t.test('场景 3: 空最终响应 -> 合法静默，不继续循环', () => {
    const mgr = new LlmCircuitBreakersManager()
    mgr.resetTurn('sess-test-empty', 1)

    const conclusion = mgr.concludeTurn({
      sessionId: 'sess-test-empty',
      completed: true,
      text: '   ',
      reasonKind: 'completed',
    })

    assert.equal(conclusion.state, TERMINATION_STATES.NO_REPLY)
    assert.equal(conclusion.shouldSend, false, '空响应不得向 QQ 发送消息')
    assert.ok(conclusion.reason === FUSE_REASONS.TURN_SILENT_TERMINATED || conclusion.subReason === 'EMPTY_FINAL_RESPONSE_NO_TOOL_CALLS')
  })

  // -------------------------------------------------------------
  // 6. 场景 4: 持续返回不同 tool_calls -> 最多执行 15 次后熔断 (TOOL_STEP_LIMIT)
  // -------------------------------------------------------------
  await t.test('场景 4: 持续返回不同 tool_calls -> 最多执行 15 次后熔断', () => {
    const mgr = new LlmCircuitBreakersManager()
    const sid = 'sess-loop-limit'
    mgr.resetTurn(sid, 1)

    let cancelled = false
    let turnConcluded = false
    const mockAgent = { cancel: () => { cancelled = true } }
    const mockExec = { concludeTurn: () => { turnConcluded = true } }

    // 连续调用 15 次不同参数的工具
    for (let i = 1; i <= 15; i++) {
      const check = mgr.checkToolCall({
        sessionId: sid,
        toolName: 'query_db',
        args: { step: i },
        exec: mockExec,
        agent: mockAgent,
      })
      assert.equal(check.allowed, true, `第 ${i} 次调用应该允许`)
    }

    // 第 16 次调用必须被硬熔断拦截
    const sixteenthCheck = mgr.checkToolCall({
      sessionId: sid,
      toolName: 'query_db',
      args: { step: 16 },
      exec: mockExec,
      agent: mockAgent,
    })

    assert.equal(sixteenthCheck.allowed, false, '第 16 次必须被熔断')
    assert.ok(sixteenthCheck.reason === FUSE_REASONS.MAX_TOOL_STEPS_EXCEEDED || sixteenthCheck.subReason === 'TOOL_STEP_LIMIT')
    assert.equal(cancelled, true, '必须取消 Agent Loop')
    assert.equal(turnConcluded, true, '必须通知 host concludeTurn')

    const conclusion = mgr.concludeTurn({
      sessionId: sid,
      completed: false,
      text: '半成品结果',
    })
    assert.equal(conclusion.shouldSend, false, '熔断后严禁发送半成品或未完成结果')
    assert.equal(conclusion.state, TERMINATION_STATES.ABORTED)
  })

  // -------------------------------------------------------------
  // 7. 场景 5: 连续重复相同 tool_calls -> 三级策略：第1、2次放行，第3次软拒(不cancel)、第4次硬断(触发cancel)
  // -------------------------------------------------------------
  await t.test('场景 5: 连续重复相同 tool_calls -> 第1、2次放行，第3次软拒不cancel、第4次硬断触发cancel', () => {
    const mgr = new LlmCircuitBreakersManager()
    const sid = 'sess-dup-call'
    mgr.resetTurn(sid, 1)

    let cancelled = false
    const mockAgent = { cancel: () => { cancelled = true } }
    const mockExec = { concludeTurn: () => {} }

    // 第一次调用允许
    const first = mgr.checkToolCall({
      sessionId: sid,
      toolName: 'search_memory',
      args: { keyword: '红烧肉', limit: 5 },
      exec: mockExec,
      agent: mockAgent,
    })
    assert.equal(first.allowed, true)

    // 第二次调用相同参数（故意交换 JSON 键名顺序测试防绕过）-> 仍然放行
    const second = mgr.checkToolCall({
      sessionId: sid,
      toolName: 'search_memory',
      args: { limit: 5, keyword: '红烧肉' },
      exec: mockExec,
      agent: mockAgent,
    })
    assert.equal(second.allowed, true, '第 2 次相同签名工具调用放行')
    assert.equal(cancelled, false)

    // 第三次相同参数 -> 软拒绝，不触发 cancel
    const third = mgr.checkToolCall({
      sessionId: sid,
      toolName: 'search_memory',
      args: { limit: 5, keyword: '红烧肉' },
      exec: mockExec,
      agent: mockAgent,
    })
    assert.equal(third.allowed, false, '第 3 次相同签名工具调用必须软拦截')
    assert.ok(third.reason === FUSE_REASONS.DUPLICATE_TOOL_CALL_BLOCKED || third.subReason === 'DUPLICATE_TOOL_CALL')
    assert.equal(third.hardFuse, false, '第 3 次必须为软拦截')
    assert.match(third.message, /已用相同参数调用过 2 次/)
    assert.equal(cancelled, false, '第 3 次软拦截严禁触发 Agent cancel')

    // 第四次连续相同参数 -> 硬熔断，触发 cancel
    const fourth = mgr.checkToolCall({
      sessionId: sid,
      toolName: 'search_memory',
      args: { limit: 5, keyword: '红烧肉' },
      exec: mockExec,
      agent: mockAgent,
    })
    assert.equal(fourth.allowed, false, '第 4 次相同签名工具调用必须硬熔断')
    assert.equal(fourth.hardFuse, true, '第 4 次必须为硬熔断')
    assert.equal(cancelled, true, '第 4 次必须立即触发 Agent cancel')
  })

  // -------------------------------------------------------------
  // 8. 场景 6: 单回合输入超过 500K -> 下一次模型请求前熔断
  // -------------------------------------------------------------
  await t.test('场景 6: 单回合输入超过 500K -> 下一次模型请求前熔断', () => {
    const mgr = new LlmCircuitBreakersManager({
      budgetLedger: new ReasoningBudgetLedger({ filePath: path.join(tempDir, 'ledger-turn-500k.json'), rollingBudgetMode: 'enforce' })
    })
    const sid = 'sess-500k-test'
    mgr.resetTurn(sid, 1)

    // 模拟先消耗了 498,000 tokens
    mgr.getTurnState(sid).turnInputTokens = 498000

    // 下一次请求带大长上下文（预计 3,000 tokens，累计将达 501,000 > 500,000）
    const longPrompt = '大肥鱼的记忆与上下文内容。'.repeat(600)
    let cancelled = false
    const mockAgent = { cancel: () => { cancelled = true } }

    const check = mgr.beforeStep({
      sessionId: sid,
      messages: [{ role: 'user', content: longPrompt }],
      agent: mockAgent,
    })

    assert.equal(check.allowed, false, '累计超过 500000 时必须拒绝')
    assert.ok(check.reason === FUSE_REASONS.TURN_CONTEXT_LIMIT_EXCEEDED || check.subReason === 'MAX_TURN_INPUT_TOKENS')
    assert.equal(cancelled, true, '必须取消 Agent 下一次请求')
  })

  // -------------------------------------------------------------
  // 9. 场景 7: 10 分钟预算超限 (3,000,000 tokens) -> 拒绝模型请求并进入只读模式
  // -------------------------------------------------------------
  await t.test('场景 7: 10 分钟预算超限 (3,000,000 tokens) -> 拒绝模型请求并触发只读模式', () => {
    const ledgerFile = path.join(tempDir, 'ledger-10m.json')
    const ledger = new ReasoningBudgetLedger({ filePath: ledgerFile, rollingBudgetMode: 'enforce' })
    const now = Date.now()

    // 记录 2,996,000 tokens 消耗
    ledger.settle({
      reservationId: 'r1',
      reservedTokens: 0,
      actualUsage: { totalTokens: 2996000, inputTokens: 2000000, outputTokens: 996000 },
      sessionId: 'sess-1',
      turn: 1,
      now: now - 60_000, // 1分钟前
    })

    // 再请求 5,000 tokens，预计将达 3,001,000 > 3,000,000
    const reserve = ledger.reserve({ estimatedTokens: 5000, turnInputTokens: 100, now })
    assert.equal(reserve.allowed, false, '10分钟超限必须拒绝')
    assert.equal(reserve.reason, 'ROLLING_10_MIN_EXCEEDED')

    const usage = ledger.getUsage(now)
    assert.equal(usage.isReadOnlyMode, true, '必须进入只读静默模式')
  })

  // -------------------------------------------------------------
  // 10. 场景 8: 24 小时预算超限 (12,000,000 tokens) -> 拒绝模型请求并触发只读模式
  // -------------------------------------------------------------
  await t.test('场景 8: 24 小时预算超限 (12,000,000 tokens) -> 拒绝模型请求并触发只读模式', () => {
    const ledgerFile = path.join(tempDir, 'ledger-24h.json')
    const ledger = new ReasoningBudgetLedger({ filePath: ledgerFile, rollingBudgetMode: 'enforce' })
    const now = Date.now()

    // 记录 11,995,000 tokens 消耗（分布在 5 小时前）
    ledger.settle({
      reservationId: 'r24',
      reservedTokens: 0,
      actualUsage: { totalTokens: 11995000, inputTokens: 6000000, outputTokens: 5995000 },
      sessionId: 'sess-historical',
      turn: 1,
      timestamp: now - 5 * 3600_000,
      now,
    })

    // 再请求 10,000 tokens，预计将达 12,005,000 > 12,000,000
    const reserve = ledger.reserve({ estimatedTokens: 10000, turnInputTokens: 100, now })
    assert.equal(reserve.allowed, false, '24小时超限必须拒绝')
    assert.equal(reserve.reason, 'ROLLING_24_HR_EXCEEDED')

    const usage = ledger.getUsage(now)
    assert.equal(usage.isReadOnlyMode, true, '必须进入只读静默模式')
  })

  // -------------------------------------------------------------
  // 11. 场景 9: 多会话并发超限 -> 原子预算保护生效
  // -------------------------------------------------------------
  await t.test('场景 9: 多会话并发超限 -> 原子预算保护生效', () => {
    const ledgerFile = path.join(tempDir, 'ledger-concurrency.json')
    const ledger = new ReasoningBudgetLedger({ filePath: ledgerFile, rollingBudgetMode: 'enforce' })
    const now = Date.now()

    // 会话 A 预留 1,000,000
    const resA = ledger.reserve({ estimatedTokens: 1000000, now })
    assert.equal(resA.allowed, true)

    // 会话 B 并发预留 1,000,000
    const resB = ledger.reserve({ estimatedTokens: 1000000, now })
    assert.equal(resB.allowed, true)

    // 会话 C 并发预留 900,000 (累计在途 2,900,000)
    const resC = ledger.reserve({ estimatedTokens: 900000, now })
    assert.equal(resC.allowed, true)

    // 会话 D 此时并发请求 150,000（在途总计 1M + 1M + 0.9M + 0.15M = 3.05M > 3M 限制）
    const resD = ledger.reserve({ estimatedTokens: 150000, now })
    assert.equal(resD.allowed, false, '并发累计在途必须被原子预算拦截')
    assert.equal(resD.reason, 'ROLLING_10_MIN_EXCEEDED')

    // 会话 A 结算释放
    ledger.settle({
      reservationId: resA.reservationId,
      reservedTokens: 1000000,
      actualUsage: { totalTokens: 50000 }, // 实际上只用了 50K
      now,
    })

    // 解锁后由于释放了空间，新预留可以正常通过
    ledger.manualUnlock('test')
    const resE = ledger.reserve({ estimatedTokens: 100000, now })
    assert.equal(resE.allowed, true, '释放预留并恢复后应正常准入')
  })

  // -------------------------------------------------------------
  // 12. 场景 10: 进程重启 -> 已消耗预算仍然保留
  // -------------------------------------------------------------
  await t.test('场景 10: 进程重启 -> 已消耗预算与只读模式状态持久化保留', () => {
    const ledgerFile = path.join(tempDir, 'ledger-restart.json')
    const now = Date.now()
    
    // 第 1 代进程写入预算消耗
    const ledger1 = new ReasoningBudgetLedger({ filePath: ledgerFile, rollingBudgetMode: 'enforce' })
    ledger1.settle({
      reservationId: 'p1',
      reservedTokens: 0,
      actualUsage: { totalTokens: 42000 },
      now,
    })

    // 模拟进程退出与重启（全新实例化读取同一物理文件）
    const ledger2 = new ReasoningBudgetLedger({ filePath: ledgerFile, rollingBudgetMode: 'enforce' })
    const usage = ledger2.getUsage(now)
    assert.equal(usage.rolling10m, 42000, '进程重启后 10 分钟消耗必须完整恢复')
    assert.equal(usage.rolling24h, 42000, '进程重启后 24 小时消耗必须完整恢复')
  })

  // -------------------------------------------------------------
  // 13. 场景 11 & 12: 预算耗尽进入只读模式 & 人工解锁
  // -------------------------------------------------------------
  await t.test('场景 11 & 12: 预算耗尽进入只读模式 & 人工解锁', () => {
    const ledgerFile = path.join(tempDir, 'ledger-unlock.json')
    const ledger = new ReasoningBudgetLedger({ filePath: ledgerFile, rollingBudgetMode: 'enforce' })
    const now = Date.now()

    ledger.setReadOnlyMode('测试熔断', now)
    assert.equal(ledger.getUsage(now).isReadOnlyMode, true)

    // 只读模式下拒绝所有模型请求预留
    const blocked = ledger.reserve({ estimatedTokens: 100, now })
    assert.equal(blocked.allowed, false)
    assert.equal(blocked.reason, 'READ_ONLY_MODE')

    // 执行人工解锁
    const unlockRes = ledger.manualUnlock('owner')
    assert.equal(unlockRes.ok, true)
    assert.equal(ledger.getUsage(now).isReadOnlyMode, false)

    // 解锁后恢复正常
    const restored = ledger.reserve({ estimatedTokens: 100, now })
    assert.equal(restored.allowed, true, '解锁后必须恢复正常推理预留')
  })

  // -------------------------------------------------------------
  // 14. Mock 模型持续返回 tool_calls 压力测试（证明绝不无限死循环）
  // -------------------------------------------------------------
  await t.test('场景 13: Mock 模型持续死循环请求 tool_calls -> 宿主在 15 步硬熔断终止，真实 API 请求为 0', async () => {
    const mgr = new LlmCircuitBreakersManager({
      budgetLedger: new ReasoningBudgetLedger({ filePath: path.join(tempDir, 'ledger-mock-loop.json'), rollingBudgetMode: 'enforce' }),
    })
    const sid = 'sess-infinite-loop-mock'
    mgr.resetTurn(sid, 1)

    let totalSimulatedSteps = 0
    let totalSimulatedTokens = 0
    let stoppedByHost = false

    // 模拟恶意或失控模型：无限循环生成 tool_calls
    for (let loopStep = 1; loopStep <= 20; loopStep++) {
      totalSimulatedSteps++
      totalSimulatedTokens += 200 // 模拟每步 200 tokens

      // 宿主工具检查
      const check = mgr.checkToolCall({
        sessionId: sid,
        toolName: `infinite_tool_${loopStep}`,
        args: { step: loopStep },
      })

      if (!check.allowed) {
        stoppedByHost = true
        break
      }
    }

    assert.equal(stoppedByHost, true, '失控循环必须被宿主强制阻断')
    assert.equal(totalSimulatedSteps, 16, '第 15 步执行后，第 16 步必须被完全拦截')
    assert.ok(totalSimulatedTokens <= 10000, '模拟循环累计消耗必须远低于 10,000 tokens')
    assert.equal(realApiCallCount, 0, '对真实 DeepSeek API 的调用次数必须严格为 0')
  })

  // -------------------------------------------------------------
  // 15. 场景 14 (AURABOT-LLM-CIRCUIT-BREAKERS-002): 输出 Token 预留拦截测试 (Output Token Coverage)
  // -------------------------------------------------------------
  await t.test('场景 14: 输出 Token 预留拦截测试：2995K 已用 + 3K 输入 + 4096 输出预留 -> 请求前被 reserve() 拦截，LLM 调用 = 0', () => {
    const ledgerFile = path.join(tempDir, 'ledger-output-coverage.json')
    const ledger = new ReasoningBudgetLedger({ filePath: ledgerFile, rollingBudgetMode: 'enforce' })
    const now = Date.now()

    // 1. 模拟当前 10 分钟窗口已用 2,995,000 (剩余 5,000)
    ledger.settle({
      reservationId: 'initial-2995k',
      actualUsage: { totalTokens: 2995000, inputTokens: 2000000, outputTokens: 995000 },
      now: now - 30_000,
    })
    assert.equal(ledger.getUsage(now).rolling10m, 2995000, '初始已用必须精确为 2,995,000')

    // 2. 发起一条仅 3K 输入、但 max_tokens = 4096 的请求（合计需预留 7,096 > 5,000）
    const estimatedInputTokens = 3000
    const rawMaxTokens = 4096
    const effectiveMaxOutputTokens = Math.min(rawMaxTokens, MAX_OUTPUT_TOKENS_PER_CALL || 4096)
    const totalToReserve = estimatedInputTokens + effectiveMaxOutputTokens // 7096 > 5000

    let llmCallCount = 0
    const mockCallLlm = () => {
      llmCallCount++
      return { text: 'response' }
    }

    // 调用 reserve(estimatedInputTokens + effectiveMaxOutputTokens) 进行预留
    const reserve = ledger.reserve(totalToReserve)

    // 必须在请求发出前被 reserve() 拦截
    assert.equal(reserve.allowed, false, '合计需预留 7,096 > 5,000 必须被 reserve() 拦截')
    assert.equal(reserve.reason, 'ROLLING_10_MIN_EXCEEDED')

    if (reserve.allowed) {
      mockCallLlm()
    }

    // LLM 实际调用次数必须严格为 0
    assert.equal(llmCallCount, 0, 'LLM 实际调用次数必须严格为 0')
  })

  // -------------------------------------------------------------
  // 16. 场景 15 (AURABOT-LLM-CIRCUIT-BREAKERS-002): 异常崩溃未结算持久化恢复测试 (Crash-Safe Write-Ahead Reserve)
  // -------------------------------------------------------------
  await t.test('场景 15: 异常崩溃未结算持久化恢复测试：reserve(2500000) 后不 settle 模拟崩溃，重启后识别 2.5M 占用，再申请 600K 拒批', () => {
    const ledgerFile = path.join(tempDir, 'ledger-crash-safe.json')
    const now = Date.now()

    // 1. 调用 reserve(2500000)
    const ledger1 = new ReasoningBudgetLedger({ filePath: ledgerFile, rollingBudgetMode: 'enforce' })
    const res1 = ledger1.reserve(2500000)
    assert.equal(res1.allowed, true, '首次预留 2,500,000 必须成功')

    // 检查磁盘文件：预留阶段已同步原子落盘
    assert.ok(fs.existsSync(ledgerFile), '持久化文件必须已同步原子写盘')
    const fileContent = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'))
    const reservedRecord = fileContent.records.find((r) => r.id === res1.reservationId)
    assert.ok(reservedRecord, '持久化文件中必须包含该预留条目')
    assert.equal(reservedRecord.status, 'RESERVED', '条目状态必须为 RESERVED')
    assert.equal(reservedRecord.reservedTokens, 2500000, '预留额度必须记录为 2,500,000')

    // 2. 模拟发出请求后进程直接崩溃：不调用 settle()，直接全新实例化一个新的 ReasoningBudgetLedger 加载同一持久化文件
    const ledger2 = new ReasoningBudgetLedger({ filePath: ledgerFile, rollingBudgetMode: 'enforce' })
    const usage2 = ledger2.getUsage(now)

    // 核验新实例立即识别出这 2,500,000 笔未结算占用
    assert.equal(usage2.rolling10m, 2500000, '新实例重启后必须立即识别出这 2,500,000 笔未结算占用')

    // 3. 若再申请 600,000（合计 3.1M > 3M 限制）直接拒批
    const res2 = ledger2.reserve(600000)
    assert.equal(res2.allowed, false, '合计 3.1M > 3M 必须直接拒批')
    assert.equal(res2.reason, 'ROLLING_10_MIN_EXCEEDED')
  })

  // -------------------------------------------------------------
  // 17. 场景 16 (AURABOT-LLM-LOOP-FUSE-001): F1 合法静默退出协议全矩阵核验
  // -------------------------------------------------------------
  await t.test('场景 16: F1 合法静默退出协议全矩阵测试 ([NO_REPLY] / 空输出 / 工具冲突)', () => {
    const mgr = new LlmCircuitBreakersManager()

    // 1. [NO_REPLY]，无 tool_calls -> 合法静默退出
    mgr.resetTurn('sess-f1-1', 1)
    const res1 = mgr.concludeTurn({
      sessionId: 'sess-f1-1',
      completed: true,
      text: '[NO_REPLY]',
      hasTools: false,
    })
    assert.equal(res1.state, TERMINATION_STATES.NO_REPLY)
    assert.equal(res1.shouldSend, false, '不得发送 QQ 消息')
    assert.equal(res1.reason, FUSE_REASONS.TURN_SILENT_TERMINATED)

    // 2. 空字符串，无 tool_calls -> 合法终止，不再续跑
    mgr.resetTurn('sess-f1-2', 1)
    const res2 = mgr.concludeTurn({
      sessionId: 'sess-f1-2',
      completed: true,
      text: '   ',
      hasTools: false,
    })
    assert.equal(res2.state, TERMINATION_STATES.NO_REPLY)
    assert.equal(res2.shouldSend, false)
    assert.equal(res2.reason, FUSE_REASONS.TURN_SILENT_TERMINATED)

    // 3. 空字符串，有 tool_calls -> 正常工具流程，受熔断限制
    mgr.resetTurn('sess-f1-3', 1)
    const check3 = mgr.checkToolCall({
      sessionId: 'sess-f1-3',
      toolName: 'read_status',
      args: { target: 'system' },
    })
    assert.equal(check3.allowed, true, '有工具调用时空前置文本正常执行工具')

    // 4. 正常文本，无 tool_calls -> 正常结束
    mgr.resetTurn('sess-f1-4', 1)
    const res4 = mgr.concludeTurn({
      sessionId: 'sess-f1-4',
      completed: true,
      text: '今天天气真好！',
      hasTools: false,
    })
    assert.equal(res4.state, TERMINATION_STATES.COMPLETED)
    assert.equal(res4.shouldSend, true, '正常回复允许发送')

    // 5. 正常文本，有 tool_calls -> 正常执行工具
    mgr.resetTurn('sess-f1-5', 1)
    const check5 = mgr.checkToolCall({
      sessionId: 'sess-f1-5',
      toolName: 'query_time',
      args: { zone: 'CST' },
    })
    assert.equal(check5.allowed, true)

    // 6. [NO_REPLY] 与 tool_calls 同时出现 -> 丢弃工具调用，安全终止并记录异常
    mgr.resetTurn('sess-f1-6', 1)
    const res6 = mgr.concludeTurn({
      sessionId: 'sess-f1-6',
      completed: true,
      text: '[NO_REPLY]',
      hasTools: true,
    })
    assert.equal(res6.state, TERMINATION_STATES.NO_REPLY)
    assert.equal(res6.shouldSend, false, '绝不得发送 QQ 消息')
    assert.equal(res6.reason, FUSE_REASONS.TURN_SILENT_TERMINATED)
    assert.equal(res6.subReason, 'NO_REPLY_WITH_TOOLS')

    // 7. 文本中包含 stop / halt 单词：不得误判为控制指令
    assert.equal(isNoReplyText('Please stop sending notifications'), false)
    assert.equal(isNoReplyText('system halt is not requested'), false)
    assert.equal(isNoReplyText('stop'), false)
    assert.equal(isNoReplyText('halt'), false)
    assert.equal(isNoReplyText('[NO_REPLY]'), true)
    assert.equal(isNoReplyText('【NO_REPLY】'), true)
    assert.equal(isNoReplyText('[沉默]'), true)
  })

  // -------------------------------------------------------------
  // 18. 场景 17 (AURABOT-LLM-LOOP-FUSE-001): F2 单回合工具总调用次数上限 (MAX_TOOL_CALLS_PER_TURN = 25)
  // -------------------------------------------------------------
  await t.test('场景 17: F2 单回合工具调用总数硬上限 (MAX_TOOL_CALLS_PER_TURN = 25) 拦截批量工具滥用', () => {
    const mgr = new LlmCircuitBreakersManager()
    const sid = 'sess-batch-tool-limit'
    mgr.resetTurn(sid, 1)

    let cancelled = false
    const mockAgent = { cancel: () => { cancelled = true } }
    const mockExec = { concludeTurn: () => {} }

    // 连续在同一轮 (step: 1) 调用 25 次不同的工具
    for (let i = 1; i <= 25; i++) {
      const check = mgr.checkToolCall({
        sessionId: sid,
        toolName: `tool_${i}`,
        args: { id: i },
        step: 1,
        exec: mockExec,
        agent: mockAgent,
      })
      assert.equal(check.allowed, true, `第 ${i} 次调用应该成功`)
    }

    // 第 26 次调用必须被硬拦截
    const twentySixth = mgr.checkToolCall({
      sessionId: sid,
      toolName: 'tool_26',
      args: { id: 26 },
      step: 1,
      exec: mockExec,
      agent: mockAgent,
    })
    assert.equal(twentySixth.allowed, false, '第 26 次工具调用必须被拦截')
    assert.equal(twentySixth.reason, FUSE_REASONS.MAX_TOOL_CALLS_EXCEEDED)
    assert.equal(cancelled, true, '必须立即触发 Agent cancel')
  })

  // -------------------------------------------------------------
  // 19. 场景 18 (AURABOT-LLM-LOOP-FUSE-001): F2 重复工具调用签名哈希脱敏记录 (防隐私泄密)
  // -------------------------------------------------------------
  await t.test('场景 18: F2 重复工具调用只记录签名哈希，严禁记录可能包含隐私的原始参数', () => {
    const mgr = new LlmCircuitBreakersManager()
    const sid = 'sess-sig-hash-test'
    mgr.resetTurn(sid, 1)

    const secretArgs = { userToken: 'super-secret-123456', password: 'my-password' }
    const hash = toolCallSignatureHash('auth_service', secretArgs)
    assert.equal(typeof hash, 'string')
    assert.equal(hash.length, 12, '哈希必须为 12 位十六进制')

    // 第一次调用放行
    const c1 = mgr.checkToolCall({ sessionId: sid, toolName: 'auth_service', args: secretArgs })
    assert.equal(c1.allowed, true)
    // 第二次调用放行
    const c2 = mgr.checkToolCall({ sessionId: sid, toolName: 'auth_service', args: secretArgs })
    assert.equal(c2.allowed, true)
    // 第三次重复调用 -> 软拒绝
    const check3 = mgr.checkToolCall({ sessionId: sid, toolName: 'auth_service', args: secretArgs })
    assert.equal(check3.allowed, false)
    assert.equal(check3.reason, FUSE_REASONS.DUPLICATE_TOOL_CALL_BLOCKED)

    // 检查审计日志：确认不包含密码或令牌明文，仅包含哈希
    const lastAudit = mgr.auditLogs.at(-1)
    assert.ok(lastAudit, '必须产生审计条目')
    assert.equal(lastAudit.reason, FUSE_REASONS.DUPLICATE_TOOL_CALL_BLOCKED)
    assert.ok(!lastAudit.details.includes('super-secret'), '审计日志严禁泄露 Token')
    assert.ok(!lastAudit.details.includes('my-password'), '审计日志严禁泄露密码')
    assert.ok(lastAudit.details.includes(`sigHash=${hash}`), '审计日志必须包含签名哈希')
  })

  // -------------------------------------------------------------
  // 20. 场景 19 (AURABOT-LLM-LOOP-FUSE-001): F4 群聊滑动 1 小时 20 回合限额拦截
  // -------------------------------------------------------------
  await t.test('场景 19: F4 群聊速率限制 (GROUP_LLM_TURNS_PER_HOUR = 20) 第 21 次被拦截', () => {
    const filter = new PreLlmFilter()
    const groupId = 'test-group-hourly'
    const now = Date.now()

    // 模拟该群 1 小时内已触发 20 次模型推理回合
    for (let i = 0; i < 20; i++) {
      filter.recordGroupLlmTurn(groupId, now - i * 60_000)
    }

    const msg = {
      kind: 'group',
      chatId: `group:${groupId}`,
      groupId,
      userId: '30003',
      text: '大肥鱼，继续说！', // 带唤醒词
      mentioned: true,
    }

    const res = filter.filter(msg, { post_type: 'message' })
    assert.equal(res.pass, false, '第 21 次触发必须被限流拦截')
    assert.equal(res.reason, FUSE_REASONS.GROUP_RATE_LIMITED)
  })

  // -------------------------------------------------------------
  // 21. 场景 20 (AURABOT-LLM-LOOP-FUSE-001): 核心端到端演练场景
  // Mock 真实格式抖音分享 XML/JSON 卡片，模拟模型持续返回相同 tool_calls
  // -------------------------------------------------------------
  await t.test('场景 20: 核心端到端场景：抖音分享 XML/JSON 卡片 + 模型持续返回相同 tool_calls 全闭环演练', () => {
    const mgr = new LlmCircuitBreakersManager()
    const filter = mgr.preLlmFilter
    const sid = 'sess-douyin-e2e'
    mgr.resetTurn(sid, 1)

    // 1. 无意图的群聊抖音分享 JSON 卡片在入口被拦截，0 次 LLM 请求
    const douyinCardMsg = {
      kind: 'group',
      chatId: 'group:77777',
      groupId: '77777',
      userId: '40004',
      text: '{"app":"com.ss.android.ugc.aweme","meta":{"detail_1":{"title":"这个特效好好玩","url":"https://v.douyin.com/dQw4w9WgXcQ/"}}}',
      mentioned: false,
      stickers: [],
      images: [],
    }
    const preCheck = filter.filter(douyinCardMsg, { post_type: 'message' })
    assert.equal(preCheck.pass, false, '无意图群聊抖音卡片必须在入口拦截')
    assert.equal(preCheck.reason, FUSE_REASONS.INPUT_NOISE_FILTERED)
    assert.equal(preCheck.llmCalls, 0, 'LLM 请求次数必须为 0')

    // 2. 即使入口未命中（假设带有 @），进入推理后模型试图持续返回相同 tool_calls
    let agentCancelled = false
    const mockAgent = { cancel: () => { agentCancelled = true } }
    const mockExec = { concludeTurn: () => {} }

    // 第一次调用允许
    const step1 = mgr.checkToolCall({
      sessionId: sid,
      toolName: 'parse_douyin_video',
      args: { url: 'https://v.douyin.com/dQw4w9WgXcQ/' },
      exec: mockExec,
      agent: mockAgent,
    })
    assert.equal(step1.allowed, true, '第一次工具调用允许')

    // 第二次调用相同参数 -> 放行
    const step2 = mgr.checkToolCall({
      sessionId: sid,
      toolName: 'parse_douyin_video',
      args: { url: 'https://v.douyin.com/dQw4w9WgXcQ/' },
      exec: mockExec,
      agent: mockAgent,
    })
    assert.equal(step2.allowed, true, '重复工具调用第2次放行')
    assert.equal(agentCancelled, false)

    // 第三次连续调用相同参数 -> 软拦截，不取消 Agent
    const step3 = mgr.checkToolCall({
      sessionId: sid,
      toolName: 'parse_douyin_video',
      args: { url: 'https://v.douyin.com/dQw4w9WgXcQ/' },
      exec: mockExec,
      agent: mockAgent,
    })
    assert.equal(step3.allowed, false, '重复工具调用第3次必须被软拦截')
    assert.equal(step3.reason, FUSE_REASONS.DUPLICATE_TOOL_CALL_BLOCKED)
    assert.equal(step3.hardFuse, false)
    assert.equal(agentCancelled, false, '第3次软拦截不得取消 Agent Loop')

    // 第四次连续调用相同参数 -> 触发硬熔断，取消 Agent Loop
    const step4 = mgr.checkToolCall({
      sessionId: sid,
      toolName: 'parse_douyin_video',
      args: { url: 'https://v.douyin.com/dQw4w9WgXcQ/' },
      exec: mockExec,
      agent: mockAgent,
    })
    assert.equal(step4.allowed, false, '重复工具调用第4次必须被硬熔断')
    assert.equal(step4.reason, FUSE_REASONS.DUPLICATE_TOOL_CALL_BLOCKED)
    assert.equal(step4.hardFuse, true)
    assert.equal(agentCancelled, true, '第4次必须取消 Agent Loop')

    // 3. 验证整个过程中绝对不发送 QQ 消息
    const conclusion = mgr.concludeTurn({
      sessionId: sid,
      completed: false,
      text: '半成品解析结果',
    })
    assert.equal(conclusion.shouldSend, false, '异常终止绝对不得向 QQ 发送消息')
    assert.equal(conclusion.state, TERMINATION_STATES.ABORTED)
  })

  // -------------------------------------------------------------
  // AURABOT-CANARY-PRELAUNCH-003 专项验证套件 (12 必测场景)
  // -------------------------------------------------------------
  await t.test('CANARY-003 场景 1: 470K 主动压缩触发', async () => {
    const mgr = new LlmCircuitBreakersManager({
      budgetLedger: new ReasoningBudgetLedger({ filePath: path.join(tempDir, 'ledger-470k.json'), rollingBudgetMode: 'enforce' })
    })
    const sid = 'sess-470k'
    mgr.resetTurn(sid, 1)
    mgr.getTurnState(sid).turnInputTokens = 472000

    let compacted = false
    const mockAgent = {
      compact: async () => {
        compacted = true
        return { ok: true, compactedTokens: 100000 }
      }
    }
    const res = await mgr.beforeStep({
      sessionId: sid,
      messages: [{ role: 'user', content: 'hello' }],
      agent: mockAgent,
    })
    assert.equal(compacted, true, '上下文 >= 470K 时必须主动调用 agent.compact()')
    assert.equal(res.allowed, true, '压缩成功后单回合输入允许继续')
  })

  await t.test('CANARY-003 场景 2: 压缩完成重新计算上下文', async () => {
    const mgr = new LlmCircuitBreakersManager({
      budgetLedger: new ReasoningBudgetLedger({ filePath: path.join(tempDir, 'ledger-recalc.json'), rollingBudgetMode: 'enforce' })
    })
    const sid = 'sess-recalc'
    mgr.resetTurn(sid, 1)
    mgr.getTurnState(sid).turnInputTokens = 472000

    const mockAgent = {
      compact: async () => ({ ok: true, compactedTokens: 120000 })
    }
    await mgr.beforeStep({
      sessionId: sid,
      messages: [{ role: 'user', content: 'hello' }],
      agent: mockAgent,
    })
    const st = mgr.getTurnState(sid)
    assert.equal(st.turnInputTokens, 120000, '压缩后必须重新计算并更新为压缩后精确 Token 数')
  })

  await t.test('CANARY-003 场景 3: 超过 500K 拒绝请求 (硬熔断)', async () => {
    const mgr = new LlmCircuitBreakersManager({
      budgetLedger: new ReasoningBudgetLedger({ filePath: path.join(tempDir, 'ledger-500k-fuse.json'), rollingBudgetMode: 'enforce' })
    })
    const sid = 'sess-500k-fuse'
    mgr.resetTurn(sid, 1)
    mgr.getTurnState(sid).turnInputTokens = 480000

    let cancelled = false
    const mockAgent = {
      cancel: () => { cancelled = true },
      compact: async () => ({ ok: true, compactedTokens: 510000 }) // 压缩后仍超 500K
    }
    const res = await mgr.beforeStep({
      sessionId: sid,
      messages: [{ role: 'user', content: 'hello' }],
      agent: mockAgent,
    })
    assert.equal(res.allowed, false, '最终超过 500K 必须拒绝请求硬熔断')
    assert.equal(cancelled, true, '必须取消 Agent 请求')
  })

  await t.test('CANARY-003 场景 4: 单次输出上限保持 4096 且强制预留', () => {
    assert.equal(MAX_OUTPUT_TOKENS_PER_CALL, 4096, 'MAX_OUTPUT_TOKENS_PER_CALL 必须为 4096')
    const ledger = new ReasoningBudgetLedger({ filePath: path.join(tempDir, 'ledger-4096.json'), rollingBudgetMode: 'enforce' })
    const res = ledger.reserve(4096)
    assert.equal(res.allowed, true)
    assert.equal(res.reservedTokens, 4096)
  })

  await t.test('CANARY-003 场景 5: 10 分钟滚动预算 3,000,000 Tokens 硬熔断', () => {
    const ledger = new ReasoningBudgetLedger({ filePath: path.join(tempDir, 'ledger-3m.json'), rollingBudgetMode: 'enforce' })
    const now = Date.now()
    ledger.settle({
      reservationId: 'r-3m',
      actualUsage: { totalTokens: 2999000, inputTokens: 2000000, outputTokens: 999000 },
      now: now - 10000,
    })
    const res = ledger.reserve({ estimatedTokens: 2000, now })
    assert.equal(res.allowed, false, '累计超过 3M 时必须拦截')
    assert.equal(res.reason, 'ROLLING_10_MIN_EXCEEDED')
    assert.equal(ledger.getUsage(now).isReadOnlyMode, true, '必须进入只读静默模式')
  })

  await t.test('CANARY-003 场景 6: 24 小时滚动预算 12,000,000 Tokens 硬熔断', () => {
    const ledger = new ReasoningBudgetLedger({ filePath: path.join(tempDir, 'ledger-12m.json'), rollingBudgetMode: 'enforce' })
    const now = Date.now()
    ledger.settle({
      reservationId: 'r-12m',
      actualUsage: { totalTokens: 11998000, inputTokens: 8000000, outputTokens: 3998000 },
      timestamp: now - 3600000,
      now,
    })
    const res = ledger.reserve({ estimatedTokens: 3000, now })
    assert.equal(res.allowed, false, '累计超过 12M 时必须拦截')
    assert.equal(res.reason, 'ROLLING_24_HR_EXCEEDED')
    assert.equal(ledger.getUsage(now).isReadOnlyMode, true, '必须进入只读静默模式')
  })

  await t.test('CANARY-003 场景 7: 账本故障 Fail-Closed', () => {
    const invalidPath = path.join(tempDir, 'non-existent-sub', 'invalid-ledger.json')
    const ledger = new ReasoningBudgetLedger({ filePath: invalidPath, rollingBudgetMode: 'enforce' })
    ledger._saveSync = () => { throw new Error('DISK_IO_FAILURE') }
    const res = ledger.reserve(1000)
    assert.equal(res.allowed, false, '账本故障时必须 Fail-Closed 拒绝请求')
    assert.equal(res.reason, 'LEDGER_FAULT_FAIL_CLOSED')
  })

  await t.test('CANARY-003 场景 8: 允许主人主动私聊后回复', async () => {
    const mockSent = []
    const hub = createHub({
      dsh: {
        workspaceRegistry: { list: () => [{ id: 'ws-1', path: process.env.AURABOT_WORKSPACE || tempDir }], create: async () => ({ id: 'ws-1' }) },
        get: () => ({ create: async () => ({ sessionId: 's-1' }), list: () => [] }),
      },
      getConfig: () => ({ enabled: true, dryRun: false, ownerQQ: '10000001', botQQ: '10000003', files: { enabled: true, dirs: [] }, behaviorGate: { valueGuard: {} } }),
      log: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
      onebot: { call: async (act, params) => { mockSent.push({ act, params }); return { message_id: 101 } } },
      stickers: { match: () => null, segmentFor: () => null },
      tts: { speak: async () => ({ file: '', engine: '' }) },
    })

    hub.startOwnerPrivateReply('private:10000001', 'msg-101')
    const check = hub.checkCanaryOutboundAllowed('private:10000001')
    assert.equal(check.allowed, true, '主人私聊处于活跃上下文时出站必须允许')

    const res = await hub.sendSegments('private:10000001', [{ type: 'text', data: { text: '主人我在' } }], '测试')
    assert.ok(res, '出站发送成功')
    assert.equal(mockSent.length, 1)
  })

  await t.test('CANARY-003 场景 9: 禁止在群聊中回复主人与任何人', async () => {
    const mockSent = []
    const hub = createHub({
      dsh: {},
      getConfig: () => ({ enabled: true, dryRun: false, ownerQQ: '10000001', botQQ: '10000003' }),
      log: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
      onebot: { call: async (act, params) => { mockSent.push({ act, params }); return { message_id: 102 } } },
      stickers: { match: () => null },
      tts: { speak: async () => ({ file: '', engine: '' }) },
    })

    hub.startOwnerPrivateReply('private:10000001', 'msg-101')
    const check = hub.checkCanaryOutboundAllowed('group:88888')
    assert.equal(check.allowed, false, '群聊出站必须严格禁止')
    assert.ok(check.reason.includes('GROUP_OUTBOUND_FORBIDDEN'))

    const res = await hub.sendSegments('group:88888', [{ type: 'text', data: { text: '群聊回复' } }], '测试')
    assert.equal(res, null, '群聊出站必须被拦截返回 null')
    assert.equal(mockSent.length, 0, 'OneBot 严禁收到任何群发送请求')
  })

  await t.test('CANARY-003 场景 10: 禁止回复非主人私聊', async () => {
    const mockSent = []
    const hub = createHub({
      dsh: {},
      getConfig: () => ({ enabled: true, dryRun: false, ownerQQ: '10000001', botQQ: '10000003' }),
      log: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
      onebot: { call: async (act, params) => { mockSent.push({ act, params }); return { message_id: 103 } } },
      stickers: { match: () => null },
      tts: { speak: async () => ({ file: '', engine: '' }) },
    })

    const check = hub.checkCanaryOutboundAllowed('private:99999999')
    assert.equal(check.allowed, false, '非主人私聊出站必须严格禁止')
    assert.ok(check.reason.includes('NON_OWNER_PRIVATE_FORBIDDEN'))

    const res = await hub.sendSegments('private:99999999', [{ type: 'text', data: { text: '你好' } }], '测试')
    assert.equal(res, null)
    assert.equal(mockSent.length, 0)
  })

  await t.test('CANARY-003 场景 11: 工具调用无法绕过出站限制', async () => {
    const hub = createHub({
      dsh: {},
      getConfig: () => ({ enabled: true, dryRun: false, ownerQQ: '10000001', botQQ: '10000003', files: { enabled: true, dirs: [] } }),
      log: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
      onebot: { call: async () => ({}) },
      stickers: { match: () => null },
      tts: { speak: async () => ({ file: '', engine: '' }) },
    })

    await assert.rejects(async () => {
      await hub.sendFile('group:88888', 'D:\\DaFeiYu\\test.txt', 'test.txt')
    }, /CanaryOutboundGate.*GROUP_OUTBOUND_FORBIDDEN/)

    await assert.rejects(async () => {
      await hub.sendFile('private:99999999', 'D:\\DaFeiYu\\test.txt', 'test.txt')
    }, /CanaryOutboundGate.*NON_OWNER_PRIVATE_FORBIDDEN/)
  })

  await t.test('CANARY-003 场景 12: 禁止自主发起私聊与定时/调度出站', async () => {
    const hub = createHub({
      dsh: {},
      getConfig: () => ({ enabled: true, dryRun: false, ownerQQ: '10000001', botQQ: '10000003' }),
      log: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
      onebot: { call: async () => ({}) },
      stickers: { match: () => null },
      tts: { speak: async () => ({ file: '', engine: '' }) },
    })

    // 1. 无上下文时 (主动发起 / 调度器)
    hub.clearOwnerPrivateReply()
    const check1 = hub.checkCanaryOutboundAllowed('private:10000001')
    assert.equal(check1.allowed, false, '无活跃上下文时禁止主动发起私聊')
    assert.ok(check1.reason.includes('NO_ACTIVE_OWNER_REPLY_CONTEXT'))

    // 2. 上下文超时 (超过 5 分钟)
    hub.startOwnerPrivateReply('private:10000001', 'msg-old')
    hub.getActiveOwnerReplyContext().timestamp = Date.now() - 6 * 60 * 1000 // 6 分钟前
    const check2 = hub.checkCanaryOutboundAllowed('private:10000001')
    assert.equal(check2.allowed, false, '上下文超时后禁止出站')
    assert.ok(check2.reason.includes('REPLY_CONTEXT_EXPIRED'))
  })

  // 清理临时测试文件
  try {
    fs.rmSync(tempDir, { recursive: true, force: true })
  } catch (e) {}
})
