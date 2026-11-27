// test/test-circuit-redesign-002.mjs
// AURABOT-CIRCUIT-REDESIGN-002 专项验证：
// 1) 滚动预算默认 observe：只记账/告警，不进入 READ_ONLY，不拦截正常对话；历史只读状态加载时被忽略。
// 2) enforce 硬拦截代码保留且仍可用（供未来无人值守后台任务单独启用）。
// 3) 硬护栏中止回执：仅活跃主人私聊生成并发送；群聊/非主人严格静默。
// 约束：0 真实 QQ 连接、0 真实 LLM 请求、仅隔离临时目录。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {
  ReasoningBudgetLedger,
  CIRCUIT_BREAKER_LIMITS,
} from '../src/security/llm-circuit-breakers.js'
import { buildAbortReceipt, shouldSendAbortReceipt } from '../src/chat/hub.js'

const OWNER = '10000001'
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-circuit-002-'))
let seq = 0
const ledgerFile = () => path.join(tmp, `ledger-${++seq}.json`)
const collectLog = () => {
  const warns = []
  return { log: { info() {}, warn: (...a) => warns.push(a.join(' ')), debug() {}, error() {} }, warns }
}

test('AURABOT-CIRCUIT-REDESIGN-002 滚动预算观测模式与中止回执', async (t) => {
  await t.test('1. 默认 observe：10min/24h 超阈值仅 warn + 标记观测，不 READ_ONLY、不拦截', () => {
    const { log, warns } = collectLog()
    const f = ledgerFile()
    const now = Date.now()
    const ledger = new ReasoningBudgetLedger({
      filePath: f,
      log,
      limits: { ROLLING_10_MIN_MAX_TOKENS: 1000, ROLLING_24_HR_MAX_TOKENS: 5000 },
    })
    assert.equal(ledger.rollingBudgetMode, 'observe')
    ledger.settle({ reservationId: 'seed', actualUsage: { totalTokens: 900 }, now: now - 1000 })
    const res = ledger.reserve({ estimatedTokens: 200, now })
    assert.equal(res.allowed, true, '观测模式不得拦截正常对话')
    assert.ok(ledger.lastObservation, '必须标记观测事件')
    assert.equal(ledger.lastObservation.kind, 'ROLLING_10_MIN_EXCEEDED')
    assert.equal(ledger.lastObservation.window, '10m', '观测事件必须记录时间窗口')
    assert.equal(ledger.lastObservation.actualTokens, 900, '观测事件必须记录实际消耗')
    assert.equal(ledger.lastObservation.thresholdTokens, 1000, '观测事件必须记录窗口阈值')
    assert.equal(ledger.getUsage(now).isReadOnlyMode, false, '不得进入只读静默模式')
    assert.ok(warns.some((w) => w.includes('观测模式')), '必须打 warn 日志')
    // 结算超限同样只观测
    ledger.settle({ reservationId: 'seed2', actualUsage: { totalTokens: 9000 }, now })
    assert.equal(ledger.getUsage(now).isReadOnlyMode, false)
    assert.ok(warns.filter((w) => w.includes('观测模式')).length >= 2)
    // 账本记录仍完整保留（纯记账）
    const saved = JSON.parse(fs.readFileSync(f, 'utf8'))
    assert.ok(saved.records.length >= 3, '观测模式仍须完整记录 SETTLED 消耗')
  })

  await t.test('2. observe：启动加载时忽略历史 circuitBrokenAt / READ_ONLY_MODE', () => {
    const f = ledgerFile()
    const now = Date.now()
    fs.writeFileSync(f, JSON.stringify({
      records: [{ id: 'old', timestamp: now - 3600_000, totalTokens: 12053563, status: 'SETTLED' }],
      isReadOnlyMode: true,
      circuitBrokenReason: 'ROLLING_24_HR_EXCEEDED: 12053563 > 12000000',
      circuitBrokenAt: now - 3600_000,
      lastUnlockedAt: null,
    }), 'utf8')
    const ledger = new ReasoningBudgetLedger({ filePath: f, log: { info() {}, warn() {}, debug() {}, error() {} } })
    assert.equal(ledger.getUsage(now).isReadOnlyMode, false, '历史只读锁必须被忽略')
    const res = ledger.reserve({ estimatedTokens: 500, now })
    assert.equal(res.allowed, true, '不得因历史状态误锁对话')
  })

  await t.test('2b. observe：不得清除其他安全机制的独立只读锁', () => {
    const f = ledgerFile()
    const now = Date.now()
    fs.writeFileSync(f, JSON.stringify({
      records: [],
      isReadOnlyMode: true,
      circuitBrokenReason: 'SECURITY_HARD_LOCK: 非预算来源的独立安全锁',
      circuitBrokenAt: now - 1000,
      lastUnlockedAt: null,
    }), 'utf8')
    const ledger = new ReasoningBudgetLedger({ filePath: f, log: { info() {}, warn() {}, debug() {}, error() {} } })
    assert.equal(ledger.getUsage(now).isReadOnlyMode, true, '非滚动预算安全锁必须保留')
    const res = ledger.reserve({ estimatedTokens: 100, now })
    assert.equal(res.allowed, false, '独立安全锁仍必须拦截')
    assert.equal(res.reason, 'READ_ONLY_MODE')
  })

  await t.test('3. enforce：硬拦截代码保留，超限仍拒绝并进入 READ_ONLY', () => {
    const { log } = collectLog()
    const now = Date.now()
    const ledger = new ReasoningBudgetLedger({
      filePath: ledgerFile(),
      log,
      rollingBudgetMode: 'enforce',
      limits: { ROLLING_10_MIN_MAX_TOKENS: 1000, ROLLING_24_HR_MAX_TOKENS: 5000 },
    })
    ledger.settle({ reservationId: 'seed', actualUsage: { totalTokens: 900 }, now: now - 1000 })
    const res = ledger.reserve({ estimatedTokens: 200, now })
    assert.equal(res.allowed, false)
    assert.equal(res.reason, 'ROLLING_10_MIN_EXCEEDED')
    assert.equal(ledger.getUsage(now).isReadOnlyMode, true)
  })

  await t.test('4. 主人私聊硬护栏中止回执模板齐全（含关键数值/工具名）', () => {
    const cases = [
      [{ conclusion: { reason: 'TURN_CONTEXT_LIMIT_EXCEEDED' }, preAbort: { turnInputTokens: 510000 } }, ['500K', '510K']],
      [{ conclusion: { reason: 'COMPACTION_UNAVAILABLE' }, preAbort: { turnInputTokens: 475000 } }, ['470K']],
      [{ conclusion: { reason: 'MAX_TOOL_STEPS_EXCEEDED' }, preAbort: {} }, ['15 步']],
      [{ conclusion: { reason: 'MAX_TOOL_CALLS_EXCEEDED' }, preAbort: {} }, ['25 次']],
      [{ conclusion: { reason: 'DUPLICATE_TOOL_CALL_BLOCKED' }, preAbort: { lastSignature: 'qq_send_message:{"a":1}', duplicateCount: 4 } }, ['qq_send_message', '重复 4 次']],
      [{ conclusion: { reason: 'failed' }, reasonKind: 'failed', errorDetail: '401 invalid api key' }, ['模型调用异常', '鉴权失败', '401']],
    ]
    for (const [input, needles] of cases) {
      const text = buildAbortReceipt(input)
      assert.ok(text && text.startsWith('[系统提示]'), `回执模板缺失: ${JSON.stringify(input)}`)
      for (const n of needles) assert.ok(text.includes(n), `回执缺少 ${n}: ${text}`)
    }
    const authText = buildAbortReceipt({ conclusion: { reason: 'failed' }, reasonKind: 'failed', errorDetail: '401 invalid api key: sk-secret-token-value' })
    assert.ok(!authText.includes('invalid api key'), '不得回显原始错误消息')
    assert.ok(!authText.includes('sk-secret'), '不得回显 Token/凭据')
    assert.equal(buildAbortReceipt({ conclusion: { reason: 'COMPLETED_NORMALLY' }, reasonKind: 'completed' }), null, '正常完成不生成回执')
    assert.equal(buildAbortReceipt({ conclusion: { reason: 'TURN_SILENT_TERMINATED' } }), null, '合法静默不生成回执')
    assert.equal(buildAbortReceipt({ conclusion: { reason: 'aborted' }, reasonKind: 'aborted' }), null, '用户主动取消不回执')
    assert.equal(buildAbortReceipt({ conclusion: { reason: 'shutdown' }, reasonKind: 'shutdown' }), null, '宿主关闭不回执')
    assert.equal(buildAbortReceipt({ conclusion: { reason: 'failed' }, reasonKind: 'failed', errorDetail: 'fetch failed ECONNRESET' }), null, '普通网络中断不回执')
  })

  await t.test('5. 回执发送范围：仅活跃主人私聊；群聊/非主人严格静默', () => {
    assert.equal(shouldSendAbortReceipt({ chatId: `private:${OWNER}`, senderIds: new Set([OWNER]), ownerQQ: OWNER }), true)
    assert.equal(shouldSendAbortReceipt({ chatId: `private:${OWNER}`, senderIds: [OWNER], ownerQQ: OWNER }), true)
    assert.equal(shouldSendAbortReceipt({ chatId: 'group:88888', senderIds: new Set([OWNER]), ownerQQ: OWNER }), false, '群聊必须静默')
    assert.equal(shouldSendAbortReceipt({ chatId: 'private:99999999', senderIds: new Set([OWNER]), ownerQQ: OWNER }), false, '非主人私聊必须静默')
    assert.equal(shouldSendAbortReceipt({ chatId: `private:${OWNER}`, senderIds: new Set(['99999999']), ownerQQ: OWNER }), false, '非主人发送者必须静默')
  })

  await t.test('6. 硬护栏常量未被改动（470K/500K/4096/15 步/25 次）', () => {
    assert.equal(CIRCUIT_BREAKER_LIMITS.COMPACTION_TRIGGER_TOKENS, 470000)
    assert.equal(CIRCUIT_BREAKER_LIMITS.MAX_TURN_INPUT_TOKENS, 500000)
    assert.equal(CIRCUIT_BREAKER_LIMITS.MAX_OUTPUT_TOKENS_PER_CALL, 4096)
    assert.equal(CIRCUIT_BREAKER_LIMITS.MAX_TOOL_STEPS, 15)
    assert.equal(CIRCUIT_BREAKER_LIMITS.MAX_TOOL_CALLS_PER_TURN, 25)
  })

  await t.test('7. hub 源码断言：默认 observe + 主人私聊回执接入 turn/end', () => {
    const hub = fs.readFileSync(new URL('../src/chat/hub.js', import.meta.url), 'utf8')
    assert.match(hub, /rollingBudgetMode = process\.env\.AURABOT_ROLLING_BUDGET_MODE === 'enforce' \? 'enforce' : 'observe'/)
    assert.match(hub, /shouldSendAbortReceipt\(\{ chatId, senderIds: turnSenderIds/)
    assert.match(hub, /deliver\(chatId, abortReceipt/)
    assert.match(hub, /st\.abortReceiptTurn = d\.turn/, '每回合最多一条回执')
    assert.match(hub, /FATAL_LLM_REASON_KINDS/)
  })
})
