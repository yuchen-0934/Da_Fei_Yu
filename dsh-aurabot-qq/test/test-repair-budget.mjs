import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  CIRCUIT_BREAKER_LIMITS,
  LlmCircuitBreakersManager,
  ReasoningBudgetLedger,
} from '../src/security/llm-circuit-breakers.js'

const silentLog = { info() {}, warn() {}, debug() {}, error() {} }

function managerWithLedger(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `aurabot-repair-budget-${name}-`))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const ledger = new ReasoningBudgetLedger({ filePath: path.join(dir, 'ledger.json'), log: silentLog, rollingBudgetMode: 'observe' })
  return { ledger, manager: new LlmCircuitBreakersManager({ log: silentLog, budgetLedger: ledger, rollingBudgetMode: 'observe' }) }
}

test('预算保留 470K/500K 与原生输出常量，不在请求层截断真实 maxTokens', () => {
  assert.equal(CIRCUIT_BREAKER_LIMITS.COMPACTION_TRIGGER_TOKENS, 470000)
  assert.equal(CIRCUIT_BREAKER_LIMITS.MAX_TURN_INPUT_TOKENS, 500000)
  assert.equal(CIRCUIT_BREAKER_LIMITS.MAX_OUTPUT_TOKENS_PER_CALL, 4096)
})

test('同一 session/turn/step 的重复请求钩子只保留一次预留，完整输入与有效输出进入账本', (t) => {
  const { ledger, manager } = managerWithLedger(t, 'single-reserve')
  const first = manager.reserveModelCall({ sessionId: 'synthetic', turn: 1, step: 0, inputTokens: 12345, maxTokens: 8192 })
  const duplicate = manager.reserveModelCall({ sessionId: 'synthetic', turn: 1, step: 0, inputTokens: 99999, maxTokens: 4096 })
  assert.equal(first.allowed, true)
  assert.equal(duplicate.allowed, true)
  assert.equal(duplicate.duplicate, true)
  assert.equal(duplicate.reservationId, first.reservationId)
  assert.equal(duplicate.reservedInputTokens, 12345)
  assert.equal(duplicate.effectiveMaxOutputTokens, 8192)
  assert.equal(ledger.state.records.length, 1)
  assert.equal(ledger.state.records[0].reservedTokens, 20537)
  assert.equal(ledger.state.records[0].modelCallId, first.modelCallId)
})

test('step=0 关联不会被 truthy 过滤吞掉，attemptId 最终写入同一结算记录', (t) => {
  const { ledger, manager } = managerWithLedger(t, 'correlation')
  const stepZero = manager.reserveModelCall({ sessionId: 'synthetic', turn: 1, step: 0, inputTokens: 100, maxTokens: 4096 })
  const stepOne = manager.reserveModelCall({ sessionId: 'synthetic', turn: 1, step: 1, inputTokens: 200, maxTokens: 4096 })
  manager.bindModelCall({ sessionId: 'synthetic', turn: 1, step: 0, attemptId: 'attempt-zero' })
  manager.onModelResponse({ sessionId: 'synthetic', turn: 1, step: 0, attemptId: 'attempt-zero', usage: { inputTokens: 90, outputTokens: 12, totalTokens: 999999 } })
  assert.equal(manager.modelCalls.has(stepZero.modelCallId), false)
  assert.equal(manager.modelCalls.has(stepOne.modelCallId), true)
  const settled = ledger.state.records.find((record) => record.id === stepZero.reservationId)
  assert.equal(settled.status, 'SETTLED')
  assert.equal(settled.attemptId, 'attempt-zero')
  assert.equal(settled.modelCallId, stepZero.modelCallId)
  assert.equal(settled.totalTokens, 102)
  assert.equal(settled.inputTokens, 90)
  assert.equal(settled.outputTokens, 12)
})

test('无回执 UNKNOWN 按预留输入/输出保守结算，重复结算不放大用量', (t) => {
  const { ledger, manager } = managerWithLedger(t, 'unknown-settle')
  const call = manager.reserveModelCall({ sessionId: 'synthetic', turn: 1, step: 0, inputTokens: 3000, maxTokens: 5000 })
  manager.bindModelCall({ sessionId: 'synthetic', turn: 1, step: 0, attemptId: 'attempt-unknown' })
  const first = manager.onModelResponse({ sessionId: 'synthetic', turn: 1, step: 0, attemptId: 'attempt-unknown', usage: null, status: 'UNKNOWN' })
  assert.deepEqual(first, { totalTokens: 8000, inputTokens: 3000, outputTokens: 5000 })
  const record = ledger.state.records[0]
  assert.equal(record.status, 'UNKNOWN')
  assert.equal(record.attemptId, 'attempt-unknown')
  const duplicate = ledger.settle({ reservationId: call.reservationId, reservedTokens: 8000, actualUsage: { inputTokens: 1, outputTokens: 1 }, status: 'SETTLED' })
  assert.equal(duplicate.totalTokens, 8000)
  assert.equal(ledger.getUsage().rolling10m, 8000)
})

test('完整输入=DSH 上下文 + 待追加消息，压缩后复计使用同一口径', async (t) => {
  const { manager } = managerWithLedger(t, 'full-input')
  const check = await manager.beforeStep({
    sessionId: 'synthetic',
    messages: [{ role: 'user', content: 'ignored heuristic' }],
    contextTokens: 460000,
    pendingInputTokens: 5000,
    reserve: false,
    turn: 1,
    step: 0,
  })
  assert.equal(check.allowed, true)
  assert.equal(check.estimatedInputTokens, 465000)
  assert.equal(manager.getTurnState('synthetic').turnInputTokens, 465000)
})

test('assistant/message 与 assistant/attempt 的真实 stream usage 均可提取', (t) => {
  const { manager } = managerWithLedger(t, 'usage-stream')
  const usage = { inputTokens: 11, outputTokens: 7, totalTokens: 18 }
  assert.deepEqual(manager.usageFromAssistantEvent({ data: { usage } }), usage)
  assert.deepEqual(manager.usageFromAssistantEvent({ data: { stream: [{ chunk: { type: 'text-delta', text: 'x' } }, { chunk: { type: 'usage', usage } }] } }), usage)
  assert.equal(manager.usageFromAssistantEvent({ data: { stream: [] } }), null)
})

test('压缩执行失败 Fail-Closed，且不产生模型预算预留', async (t) => {
  const { ledger, manager } = managerWithLedger(t, 'compaction-failed')
  const check = await manager.beforeStep({
    sessionId: 'synthetic',
    messages: [],
    contextTokens: 475000,
    pendingInputTokens: 0,
    compactionHandler: async () => { throw new Error('synthetic compaction failure') },
    reserve: false,
    turn: 1,
    step: 0,
  })
  assert.equal(check.allowed, false)
  assert.equal(check.reason, 'TURN_CONTEXT_LIMIT_EXCEEDED')
  assert.equal(check.subReason, 'COMPACTION_FAILED')
  assert.equal(ledger.state.records.length, 0)
})

test('重试后迟到的旧 attemptId 不得结算同回合新调用', (t) => {
  const { ledger, manager } = managerWithLedger(t, 'retry-correlation')
  manager.reserveModelCall({ sessionId: 'synthetic', turn: 1, step: 0, inputTokens: 100, maxTokens: 20 })
  manager.bindModelCall({ sessionId: 'synthetic', turn: 1, step: 0, attemptId: 'attempt-old' })
  manager.onModelResponse({ sessionId: 'synthetic', turn: 1, step: 0, attemptId: 'attempt-old', usage: { inputTokens: 90, outputTokens: 10 }, status: 'FAILED' })

  const retry = manager.reserveModelCall({ sessionId: 'synthetic', turn: 1, step: 0, inputTokens: 120, maxTokens: 30 })
  manager.bindModelCall({ sessionId: 'synthetic', turn: 1, step: 0, attemptId: 'attempt-new' })
  assert.equal(manager.onModelResponse({ sessionId: 'synthetic', turn: 1, step: 0, attemptId: 'attempt-old', usage: { inputTokens: 1, outputTokens: 1 } }), null)
  assert.equal(ledger.state.records.find((record) => record.id === retry.reservationId).status, 'RESERVED')
  manager.onModelResponse({ sessionId: 'synthetic', turn: 1, step: 0, attemptId: 'attempt-new', usage: { inputTokens: 110, outputTokens: 12 } })
  assert.equal(ledger.state.records.find((record) => record.id === retry.reservationId).status, 'SETTLED')
})
