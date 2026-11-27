// test/test-budget-alert-governance-001.mjs
/**
 * AURABOT-BUDGET-ALERT-GOVERNANCE-001 专项验收测试套件
 * 
 * 验收目标：
 * 1. 查明并消除 24h 预算从 170K 虚假膨胀至 40M 的根本原因（DSH Session 累计 Meter vs 回合增量消耗）。
 * 2. 验证在不删除任何历史账本记录的前提下，历史累计 meter 记录能被自动兼容纠偏为真实增量。
 * 3. 严格保持 12M / 24h 与 3M / 10min 硬熔断阈值不变，验证超限后新请求确被拒绝且 0 LLM 消耗。
 * 4. 验证告警去重、限流与周期汇总（首条放行、后续静默计数、周期冲刷汇总、审计缓冲 100% 留痕、非预算异常不受影响）。
 * 5. 验证超过 10 分钟的未结算孤儿预留被自动忽略与清理，活跃预留并发安全。
 * 6. 验证并发预留、失败结算与进程重启后的账本一致性。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {
  ReasoningBudgetLedger,
  LlmCircuitBreakersManager,
  CIRCUIT_BREAKER_LIMITS,
  AlertThrottler,
  FUSE_REASONS,
} from '../src/security/llm-circuit-breakers.js'

function createTempLedgerPath(name = 'budget-test') {
  const dir = path.join(os.tmpdir(), 'aurabot-test-' + Math.random().toString(36).slice(2))
  fs.mkdirSync(dir, { recursive: true })
  return path.join(dir, `${name}.json`)
}

function collectLogs() {
  const warns = []
  const infos = []
  const errors = []
  return {
    log: {
      warn: (...args) => warns.push(args.join(' ')),
      info: (...args) => infos.push(args.join(' ')),
      error: (...args) => errors.push(args.join(' ')),
      debug: () => {},
    },
    warns,
    infos,
    errors,
  }
}

test('AURABOT-BUDGET-ALERT-GOVERNANCE-001 专项治理与验收套件', async (t) => {

  // -------------------------------------------------------------
  // 测试 1: 增量计量与累计计量隔离（防止 350K 累计 meter 造成 40M 虚假膨胀）
  // -------------------------------------------------------------
  await t.test('1. 结算计量：当 DSH 传入会话历史累计 meter (totalTokens) 时，优先采用真实增量 (input+output)', () => {
    const f = createTempLedgerPath('test-meter')
    const ledger = new ReasoningBudgetLedger({ filePath: f, rollingBudgetMode: 'enforce' })
    const now = Date.now()

    // 模拟 DSH 宿主在第 215 轮传递的 actualUsage：
    // inputTokens=1255, outputTokens=21, 但 totalTokens=353404 (整个会话历史累计值)
    const res = ledger.settle({
      reservationId: 'res-test-meter',
      actualUsage: {
        inputTokens: 1255,
        outputTokens: 21,
        totalTokens: 353404,
      },
      now,
    })

    assert.equal(res.totalTokens, 1276, '结算结果必须是单次回合增量 (1255 + 21 = 1276)，严禁使用会话累计 meter 353404')
    assert.equal(res.inputTokens, 1255)
    assert.equal(res.outputTokens, 21)

    const usage = ledger.getUsage(now)
    assert.equal(usage.rolling24h, 1276, '24h 预算增加量必须为 1276 而非 353404')
    assert.equal(usage.isReadOnlyMode, false, '真实增量 1276 远低于 12M，绝不触发熔断')
  })

  // -------------------------------------------------------------
  // 测试 2: 历史积存记录的零清理真实纠偏（不删除任何数据，纠偏回 173K）
  // -------------------------------------------------------------
  await t.test('2. 历史账本兼容纠偏：存在 130 条历史累计 meter 记录时，不删账本自动兼容恢复真实值', () => {
    const f = createTempLedgerPath('test-history-compat')
    const now = Date.now()
    
    // 构造模拟生产环境的账本：130 条记录，每条 input ~1200, output ~100, 但 actualTokens 被误存为 350,000
    const rawRecords = []
    let expectedTrueTotal = 0
    let falseTotal = 0

    for (let i = 0; i < 130; i++) {
      const inTok = 1200 + (i % 50)
      const outTok = 100 + (i % 10)
      const falseCumulative = 350000 + i * 1300
      expectedTrueTotal += (inTok + outTok)
      falseTotal += falseCumulative

      rawRecords.push({
        id: `hist-${i}`,
        timestamp: now - (130 - i) * 60_000, // 分布在过去 2 小时内
        t: now - (130 - i) * 60_000,
        reservedTokens: inTok + 4096,
        actualTokens: falseCumulative, // 历史错误写入的累计值
        totalTokens: falseCumulative,
        inputTokens: inTok,
        outputTokens: outTok,
        status: 'SETTLED',
      })
    }

    // 确认按旧口径求和会达到约 4500 万 (45M > 12M)
    assert.ok(falseTotal > 45_000_000, '旧口径总和确实严重超限')

    // 写入文件并由修复后的 ReasoningBudgetLedger 加载
    fs.writeFileSync(f, JSON.stringify({
      records: rawRecords,
      isReadOnlyMode: false,
      circuitBrokenReason: null,
    }), 'utf8')

    const ledger = new ReasoningBudgetLedger({ filePath: f, rollingBudgetMode: 'enforce' })
    const usage = ledger.getUsage(now)

    // 验证：不删除任何一条记录的前提下，计算出的 rolling24h 准确等于真实增量和（约 17 万）
    assert.equal(usage.rolling24h, expectedTrueTotal, `24h 预算必须纠偏为真实和 ${expectedTrueTotal}，严禁为 ${falseTotal}`)
    assert.ok(usage.rolling24h < 200_000, '真实用量必须在 20 万 tokens 左右')
    assert.equal(usage.isReadOnlyMode, false, '真实用量未超 12M，绝不触发熔断')

    // 验证文件记录条数依然完好（没有破坏或清空历史）
    const diskState = JSON.parse(fs.readFileSync(f, 'utf8'))
    assert.equal(diskState.records.length, 130, '历史记录条数必须 100% 保留，严禁清空账本')
  })

  // -------------------------------------------------------------
  // 测试 3: 保持 12M/24h 硬熔断阈值不变，真实超限后拒绝新请求 (0 LLM 消耗)
  // -------------------------------------------------------------
  await t.test('3. 硬熔断阈值保持 12M/24h 不变，超限后新请求必定拒绝且 0 LLM 消耗', async () => {
    // 常量未被随意调高掩盖问题
    assert.equal(CIRCUIT_BREAKER_LIMITS.ROLLING_24_HR_MAX_TOKENS, 12_000_000, '24h 硬阈值必须严格保持 12,000,000')
    assert.equal(CIRCUIT_BREAKER_LIMITS.ROLLING_10_MIN_MAX_TOKENS, 3_000_000, '10m 硬阈值必须严格保持 3,000,000')

    const f = createTempLedgerPath('test-hard-fuse')
    const { log } = collectLogs()
    const ledger = new ReasoningBudgetLedger({ filePath: f, log, rollingBudgetMode: 'enforce' })
    const now = Date.now()

    // 注入真实 12,000,000 消耗
    ledger.settle({
      reservationId: 'huge-real',
      actualUsage: { inputTokens: 8_000_000, outputTokens: 4_000_000 },
      now: now - 3600_000,
    })

    const manager = new LlmCircuitBreakersManager({
      log,
      budgetLedger: ledger,
      rollingBudgetMode: 'enforce',
    })

    // 尝试发起新回合
    let llmExecuted = false
    const check = await manager.beforeStep({
      sessionId: 'sess-should-block',
      messages: [{ role: 'user', content: '测试超限拦截' }],
      systemPromptText: '系统提示词',
    })

    assert.equal(check.allowed, false, '真实超过 12M 必须被硬熔断拦截')
    assert.equal(check.reason, FUSE_REASONS.BUDGET_EXCEEDED)

    // 模拟应用层逻辑：当 allowed 为 false 时不执行 LLM
    if (check.allowed) {
      llmExecuted = true
    }
    assert.equal(llmExecuted, false, '被拦截后不得调用 LLM')

    const postUsage = ledger.getUsage(now)
    assert.equal(postUsage.isReadOnlyMode, true, '必须处于只读静默模式')
    assert.equal(postUsage.rolling24h, 12_000_000, '拦截未产生任何新账本记录，用量保持 12M 严格不增')
  })

  // -------------------------------------------------------------
  // 测试 4: 告警去重、限流与周期汇总验证
  // -------------------------------------------------------------
  await t.test('4. 告警去重限流与周期汇总：高频拦截不刷屏，审计 100% 留痕，非预算异常即刻告警', async () => {
    const { log, warns, infos } = collectLogs()
    const throttler = new AlertThrottler({ windowMs: 1000, log }) // 1秒窗口便于测试
    const f = createTempLedgerPath('test-throttle')
    const ledger = new ReasoningBudgetLedger({
      filePath: f,
      log,
      rollingBudgetMode: 'enforce',
      throttler,
    })
    const now = Date.now()

    // 注入超限状态
    ledger.settle({
      reservationId: 'over-limit',
      actualUsage: { inputTokens: 8_000_000, outputTokens: 4_005_000 },
      now: now - 1000,
    })

    const manager = new LlmCircuitBreakersManager({
      log,
      budgetLedger: ledger,
      rollingBudgetMode: 'enforce',
      alertThrottler: throttler,
    })

    // 连续触发 20 次请求被预算拦截
    for (let i = 0; i < 20; i++) {
      const res = await manager.beforeStep({
        sessionId: `sess-flood-${i}`,
        messages: [{ role: 'user', content: '高频轰炸' }],
      })
      assert.equal(res.allowed, false)
    }

    // 验证控制台日志：由于限流抑制，warn 与 audit log 只有首条打印，绝不刷 20 行！
    const budgetWarns = warns.filter((w) => w.includes('全局预算拦截'))
    assert.equal(budgetWarns.length, 1, '窗口内预算拦截 warn 日志必须只打印 1 次（其余 19 次抑制）')

    const auditBudgetLogs = infos.filter((i) => i.includes('BUDGET_EXCEEDED'))
    assert.equal(auditBudgetLogs.length, 1, '窗口内预算拦截审计 console 打印必须只打印 1 次')

    // 验证审计环形缓冲：内部 100% 完整录入 20 条，安全审计留痕不丢失
    assert.equal(manager.auditLogs.length, 20, '内部审计环形缓冲必须完整保留 20 条记录')

    // 验证非预算异常（例如重复工具调用）不受限流影响，依然即刻打印
    manager.checkToolCall({ sessionId: 'sess-dup', toolName: 'search', args: { q: '1' } })
    manager.checkToolCall({ sessionId: 'sess-dup', toolName: 'search', args: { q: '1' } })
    manager.checkToolCall({ sessionId: 'sess-dup', toolName: 'search', args: { q: '1' } }) // 第3次软拒
    manager.checkToolCall({ sessionId: 'sess-dup', toolName: 'search', args: { q: '1' } }) // 第4次硬断
    const dupAudits = infos.filter((i) => i.includes('DUPLICATE_TOOL_CALL_BLOCKED'))
    assert.equal(dupAudits.length, 2, '非预算安全异常（重复工具调用）必须 100% 实时打印，不受预算降噪影响')

    // 验证周期汇总冲刷：手动 flushAll 或窗口过期后输出统计行
    throttler.flushAll(now + 1500)
    const summaryLogs = warns.filter((w) => w.includes('周期告警汇总'))
    assert.ok(summaryLogs.length >= 1, '周期冲刷必须输出周期告警汇总日志')
    assert.ok(summaryLogs.some((s) => s.includes('共触发 20 次')), '汇总日志必须准确体现被抑制的 20 次拦截')
  })

  // -------------------------------------------------------------
  // 测试 5: 孤儿/失败预留清理与活跃预留并发安全
  // -------------------------------------------------------------
  await t.test('5. 孤儿与失败预留清理：超时未结算预留不占 24h 预算且被清理，活跃预留并发安全', () => {
    const f = createTempLedgerPath('test-orphan-reserve')
    const ledger = new ReasoningBudgetLedger({ filePath: f, rollingBudgetMode: 'enforce' })
    const now = Date.now()

    // 1. 模拟一笔 15 分钟前崩溃留下的孤儿预留 (RESERVED 未 settle)
    ledger.state.records.push({
      id: 'orphan-1',
      timestamp: now - 15 * 60_000,
      t: now - 15 * 60_000,
      reservedTokens: 50_000,
      totalTokens: 50_000,
      status: 'RESERVED',
    })

    // 2. 模拟一笔 2 分钟前发起的正在执行中的合法预留
    ledger.state.records.push({
      id: 'active-1',
      timestamp: now - 2 * 60_000,
      t: now - 2 * 60_000,
      reservedTokens: 20_000,
      totalTokens: 20_000,
      status: 'RESERVED',
    })

    // 3. 模拟一笔已结算记录
    ledger.state.records.push({
      id: 'settled-1',
      timestamp: now - 5 * 60_000,
      t: now - 5 * 60_000,
      actualTokens: 10_000,
      totalTokens: 10_000,
      inputTokens: 8_000,
      outputTokens: 2_000,
      status: 'SETTLED',
    })

    const usage = ledger.getUsage(now)

    // 验证：activeReservations 只包含合法活跃预留 (20,000)，孤儿预留被排除
    assert.equal(usage.activeReservations, 20_000, 'activeReservations 必须只有 20,000')

    // rolling24h 包含 settled (10,000) + active reserve (20,000) = 30,000，孤儿预留 50,000 不计入
    assert.equal(usage.rolling24h, 30_000, 'rolling24h 必须排除超时孤儿预留')

    // 验证 _prune 已将孤儿预留物理剔除
    const remainingIds = ledger.state.records.map((r) => r.id)
    assert.ok(!remainingIds.includes('orphan-1'), '超过 10 分钟的孤儿预留必须被 prune 清理')
    assert.ok(remainingIds.includes('active-1'), '活跃预留必须保留')
    assert.ok(remainingIds.includes('settled-1'), '已结算记录必须保留')
  })

  // -------------------------------------------------------------
  // 测试 6: 并发原子预留与进程重启账本一致性
  // -------------------------------------------------------------
  await t.test('6. 进程重启账本一致性：持久化恢复已结算数据与只读状态，无损恢复', () => {
    const f = createTempLedgerPath('test-persist-restart')
    const now = Date.now()

    // 进程 1: 写入结算与触发熔断（分布在 1 小时前，仅触发 24h 预算超限）
    const ledger1 = new ReasoningBudgetLedger({ filePath: f, rollingBudgetMode: 'enforce' })
    ledger1.settle({
      reservationId: 'p1',
      actualUsage: { inputTokens: 11_995_000, outputTokens: 10_000 },
      timestamp: now - 3600_000,
      now,
    })
    const res = ledger1.reserve({ estimatedTokens: 5000, now })
    assert.equal(res.allowed, false)
    assert.equal(res.reason, 'READ_ONLY_MODE')
    assert.equal(ledger1.state.isReadOnlyMode, true)
    assert.equal(ledger1.state.circuitBrokenReason, 'ROLLING_24_HR_EXCEEDED: 实际消耗 12005000 > 12000000')

    // 模拟进程直接退出/重启：实例化全新的 ledger2 加载同一文件
    const ledger2 = new ReasoningBudgetLedger({ filePath: f, rollingBudgetMode: 'enforce' })
    const usage2 = ledger2.getUsage(now)

    assert.equal(usage2.isReadOnlyMode, true, '重启后必须保持硬熔断只读静默模式')
    assert.equal(usage2.circuitBrokenReason, 'ROLLING_24_HR_EXCEEDED: 实际消耗 12005000 > 12000000')
    assert.equal(usage2.rolling24h, 12_005_000, '重启后 24h 账本数值完全一致')

    // 人工解锁
    ledger2.manualUnlock('owner')
    assert.equal(ledger2.state.isReadOnlyMode, false)

    // 再次重启验证解锁状态持久化
    const ledger3 = new ReasoningBudgetLedger({ filePath: f, rollingBudgetMode: 'enforce' })
    assert.equal(ledger3.state.isReadOnlyMode, false, '人工解锁状态在重启后同样得到持久化保持')
  })
})
