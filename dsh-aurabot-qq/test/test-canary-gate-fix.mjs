// test/test-canary-gate-fix.mjs
// AURABOT-CANARY-FIX-001 隔离验证：470K compactionHandler 接线、500K fail-closed、OneBot 出站总闸、旁路封堵。
// 约束：0 真实 QQ 连接、0 真实 LLM 请求、仅隔离临时目录。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  CIRCUIT_BREAKER_LIMITS,
  FUSE_REASONS,
  ReasoningBudgetLedger,
  LlmCircuitBreakersManager,
} from '../src/security/llm-circuit-breakers.js'
import { createOneBotClient } from '../src/onebot/client.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

test('AURABOT-CANARY-FIX-001 压缩接线与出站总闸隔离验证', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canary-fix-'))
  let ledgerSeq = 0
  const newManager = () => new LlmCircuitBreakersManager({
    budgetLedger: new ReasoningBudgetLedger({ filePath: path.join(tempDir, `ledger-${++ledgerSeq}.json`) }),
  })

  await t.test('1. host.js 不再注入 canaryCompactionHandler，将 470K 压缩交还 DSH 原生压缩服务', () => {
    const host = read('src/host.js')
    assert.doesNotMatch(host, /canaryCompactionHandler/, 'host.js 不得残留 canaryCompactionHandler')
    assert.match(host, /hub\.setCompactionHandler\?\.\(null\)/, '必须清除插件侧 compactionHandler 接管')
    assert.match(host, /contextTokens:\s*measureContextTokens\(agent\)/, '必须把完整上下文 token 传给 beforeStep')
    assert.match(host, /const check = await hub\.circuitBreakers\.beforeStep/, '必须 await 熔断检查 Promise')
  })

  await t.test('2. 475K 触发 compactionHandler，压缩后重算 <500K 放行', async () => {
    const mgr = newManager()
    const sid = 'sess-475k'
    mgr.resetTurn(sid, 1)
    let calls = 0
    const res = await mgr.beforeStep({
      sessionId: sid,
      messages: [{ role: 'user', content: 'hi' }],
      contextTokens: 475000,
      agent: { cancel: () => {} },
      compactionHandler: async () => { calls++; return { newEstimatedTokens: 420000 } },
    })
    assert.equal(calls, 1, '>=470K 必须真实触发一次压缩回调')
    assert.equal(res.allowed, true, '压缩后 <500K 必须放行')
    assert.equal(res.compacted, true)
    assert.equal(res.projectedInput, 420000, '压缩后必须使用重算后的 token')
    assert.equal(mgr.getTurnState(sid).turnInputTokens, 420000, '回合状态必须更新为压缩后 token')
  })

  await t.test('3. 470000 精确水位即触发压缩', async () => {
    const mgr = newManager()
    const sid = 'sess-470k-exact'
    mgr.resetTurn(sid, 1)
    let calls = 0
    const res = await mgr.beforeStep({
      sessionId: sid,
      messages: [],
      contextTokens: 470000,
      agent: { cancel: () => {} },
      compactionHandler: async () => { calls++; return { newEstimatedTokens: 400000 } },
    })
    assert.equal(calls, 1)
    assert.equal(res.allowed, true)
  })

  await t.test('4. 压缩后仍 >=500000 必须 fail-closed 并取消请求', async () => {
    const mgr = newManager()
    const sid = 'sess-510k'
    mgr.resetTurn(sid, 1)
    let cancelled = false
    const res = await mgr.beforeStep({
      sessionId: sid,
      messages: [],
      contextTokens: 490000,
      agent: { cancel: () => { cancelled = true } },
      compactionHandler: async () => ({ newEstimatedTokens: 510000 }),
    })
    assert.equal(res.allowed, false)
    assert.equal(res.subReason, 'MAX_TURN_INPUT_TOKENS')
    assert.equal(cancelled, true)
  })

  await t.test('5. 压缩失败必须 fail-closed', async () => {
    const mgr = newManager()
    const sid = 'sess-compaction-fail'
    mgr.resetTurn(sid, 1)
    const res = await mgr.beforeStep({
      sessionId: sid,
      messages: [],
      contextTokens: 480000,
      agent: { cancel: () => {} },
      compactionHandler: async () => { throw new Error('compact engine down') },
    })
    assert.equal(res.allowed, false)
    assert.equal(res.subReason, 'COMPACTION_FAILED')
  })

  await t.test('6. 470K–500K 无插件侧 handler 时交还 DSH 原生压缩放行；>=500K 无压缩实现仍 Fail-Closed', async () => {
    const mgr = newManager()
    const sid = 'sess-no-compactor'
    mgr.resetTurn(sid, 1)
    const passRes = await mgr.beforeStep({
      sessionId: sid,
      messages: [],
      contextTokens: 475000,
      agent: { cancel: () => {} }, // 470K-500K 交还 DSH 原生 dsh-compaction-basic
    })
    assert.equal(passRes.allowed, true, '470K–500K 应放行交还 DSH 原生压缩')

    const sid500 = 'sess-no-compactor-500k'
    mgr.resetTurn(sid500, 1)
    const failRes = await mgr.beforeStep({
      sessionId: sid500,
      messages: [],
      contextTokens: 500000,
      agent: { cancel: () => {} },
    })
    assert.equal(failRes.allowed, false, '>=500K 无可用压缩实现时必须 Fail-Closed')
    assert.equal(failRes.subReason, 'COMPACTION_UNAVAILABLE')
  })

  await t.test('7. 469999 未达水位正常放行', async () => {
    const mgr = newManager()
    const sid = 'sess-under'
    mgr.resetTurn(sid, 1)
    const res = await mgr.beforeStep({
      sessionId: sid,
      messages: [],
      contextTokens: 469999,
      agent: { cancel: () => {} },
    })
    assert.equal(res.allowed, true)
  })

  await t.test('8. OneBot 客户端总闸：非主人私聊回复的写动作在联网前被 BLOCKED', async () => {
    const client = createOneBotClient({
      endpoint: () => ({ httpUrl: 'http://127.0.0.1:9', wsUrl: '', httpToken: '', wsToken: '' }),
      onEvent: () => {},
      log: { info() {}, warn() {}, debug() {} },
    })
    client.setCallGuard((action) => action === 'send_private_msg'
      ? { allowed: false, reason: 'NO_ACTIVE_OWNER_REPLY_CONTEXT' }
      : { allowed: false, reason: 'NON_REPLY_ONEBOB_WRITE_FORBIDDEN' })
    await assert.rejects(() => client.call('send_group_msg', { group_id: 1, message: 'x' }), /CanaryOutboundGate.*BLOCKED send_group_msg/)
    await assert.rejects(() => client.call('send_private_msg', { user_id: 1, message: 'x' }), /NO_ACTIVE_OWNER_REPLY_CONTEXT/)
    // 读动作不受影响（会走到网络层并因端口不可用失败，但不应是 CanaryOutboundGate 拦截）
    await assert.rejects(() => client.call('get_login_info', {}, { retries: 0 })).catch((error) => {
      assert.doesNotMatch(String(error.message), /CanaryOutboundGate/)
    })
  })

  await t.test('9. 旁路封堵源码断言：hub/modules/qzone/group-admin/companion/douyin 均含总闸', () => {
    assert.match(read('src/chat/hub.js'), /NON_REPLY_ONEBOB_WRITE_FORBIDDEN/)
    assert.match(read('src/chat/hub.js'), /String\(senderId \|\| ''\) === String\(cfg\.ownerQQ\)/, '只有真实主人入站才铸回复上下文')
    assert.match(read('src/chat/hub.js'), /canaryProactiveBlocked/)
    assert.match(read('src/core/modules.js'), /core\.hub\?\.guardOneBotCall\?\.\(action, params\)/, 'raw onebot 必须过总闸')
    assert.match(read('src/features/qzone.js'), /\[CanaryOutboundGate\] BLOCKED send_qzone_msg/)
    assert.match(read('src/modules/group-admin/index.js'), /\[CanaryOutboundGate\] BLOCKED qq_group_admin/)
    assert.match(read('src/features/companion.js'), /\[CanaryOutboundGate\] BLOCKED 主动搭话/)
    assert.match(read('src/douyin/duty.js'), /\[CanaryOutboundGate\] BLOCKED douyin 主动回报/)
  })

  await t.test('10. 上限常量保持 470K/500K/3M/12M/4096', () => {
    assert.equal(CIRCUIT_BREAKER_LIMITS.COMPACTION_TRIGGER_TOKENS, 470000)
    assert.equal(CIRCUIT_BREAKER_LIMITS.MAX_TURN_INPUT_TOKENS, 500000)
    assert.equal(CIRCUIT_BREAKER_LIMITS.ROLLING_10_MIN_MAX_TOKENS, 3000000)
    assert.equal(CIRCUIT_BREAKER_LIMITS.ROLLING_24_HR_MAX_TOKENS, 12000000)
    assert.equal(CIRCUIT_BREAKER_LIMITS.MAX_OUTPUT_TOKENS_PER_CALL, 4096)
    assert.equal(FUSE_REASONS.BUDGET_EXCEEDED, 'BUDGET_EXCEEDED')
  })
})
