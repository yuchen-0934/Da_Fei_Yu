import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  RealCollector,
  BehaviorGateTap,
  QZoneTap,
  PromptTap,
  ToolsTap,
  HubTap
} from '../system-health/observer/index.mjs'

const TEST_DIR = resolve('D:/DS/dev/aurabot-b4-integration/tests/.tmp-b4-a-test')

test.beforeEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true })
  mkdirSync(TEST_DIR, { recursive: true })
})

test.afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true })
})

test('B4-A-1: restoreFromLog 恢复后所有审计与诊断报告正常无异常且计数准确', () => {
  const logFile = resolve(TEST_DIR, 'events.jsonl')
  const ev1 = {
    eventId: 'ev-test-1',
    at: Date.now(),
    occurredAt: Date.now(),
    source: 'TEST',
    stage: 'VERIFIED'
  }
  writeFileSync(logFile, JSON.stringify(ev1) + '\n', 'utf8')

  const collector = new RealCollector({ logFilePath: logFile })
  const res = collector.restoreFromLog()
  assert.equal(res.restoredCount, 1)

  // 1. SpeakUp 阻塞报告
  const speakup = collector.getSpeakUpDiagnosisReport()
  assert.equal(speakup.totalBlockingEvents, 0)
  assert.equal(speakup.activeLocksCount, 0)

  // 2. Closure 因果归因报告
  const closure = collector.getClosureReport()
  assert.equal(closure.totalClosureObserved, 0)

  // 3. Prompt 结构完整性报告
  const prompt = collector.getPromptStructureReport()
  assert.equal(prompt.observedPromptCount, 0)

  // 4. 综合审计报告（内部调用全部子报告）
  const audit = collector.getAuditReport()
  assert.ok(audit)
  assert.equal(audit.totalObservedEvents, 1)
})

test('B4-A-2: 五个 Tap 独立异常隔离与 Fail-Safe 保证 (不向业务抛错且记录 OBSERVER_TAP_ERROR)', () => {
  const collector = new RealCollector()
  const gateTap = new BehaviorGateTap(collector)
  const qzoneTap = new QZoneTap(collector)
  const promptTap = new PromptTap(collector)
  const toolsTap = new ToolsTap(collector)
  const hubTap = new HubTap(collector)

  // 1. GateTap: 传入 null / 畸形对象
  assert.doesNotThrow(() => {
    const res = gateTap.onCanAct(null, null)
    assert.equal(res.allowed, false)
  })
  assert.doesNotThrow(() => {
    gateTap.onCommitAct(null)
  })

  // 2. QZoneTap: 传入非可迭代对象或 null
  assert.doesNotThrow(() => {
    const res = qzoneTap.onExcerpt(null, '12345')
    assert.equal(res.draftId, null)
  })
  assert.doesNotThrow(() => {
    const res = qzoneTap.onPost(null, 'test', { audience: null })
    assert.equal(res.potentialRisk, false)
  })

  // 3. PromptTap: 传入异常 getter 对象
  assert.doesNotThrow(() => {
    const res = promptTap.inspectSerializedPayload({ get messages() { throw new Error('prompt boom') } })
    assert.equal(res.isCompliant, false)
  })

  // 4. ToolsTap: 传入 Proxy 爆炸对象
  assert.doesNotThrow(() => {
    const revoked = new Proxy({}, {
      ownKeys() { throw new Error('revoked') }
    })
    const res = toolsTap.onToolInvoke('test_tool', revoked)
    assert.ok(res.callId)
  })

  // 5. HubTap: 传入异常 getter 消息
  assert.doesNotThrow(() => {
    const res = hubTap.onEnqueue({ get chatId() { throw new Error('chat boom') } })
    assert.ok(res.correlationId)
  })
  assert.doesNotThrow(() => {
    const res = hubTap.onTurnEnd(null, null)
    assert.ok(res.correlationId)
  })

  // 核对 Collector 中记录的 OBSERVER_TAP_ERROR 事件
  const tapErrors = collector.events.filter(e => e.metadata?.errorCategory === 'OBSERVER_TAP_ERROR')
  assert.ok(tapErrors.length >= 5, `Expected >= 5 tap error events, got ${tapErrors.length}`)
})

test('B4-A-3: 日志路径专用护栏与轮转安全性校验', () => {
  // 1. 非 .jsonl 后缀被拒绝
  const c1 = new RealCollector({ logFilePath: resolve(TEST_DIR, 'test.txt') })
  assert.equal(c1.logFilePath, null)
  assert.equal(c1.stats.diskWriteErrors, 1)

  // 2. 指向数据库被拒绝
  const c2 = new RealCollector({ logFilePath: resolve(TEST_DIR, 'test.db') })
  assert.equal(c2.logFilePath, null)
  assert.equal(c2.stats.diskWriteErrors, 1)

  // 3. 指向根目录或 Vault 路径被拒绝
  const c3 = new RealCollector({ logFilePath: 'D:\\Vault\\logs\\test.jsonl' })
  assert.equal(c3.logFilePath, null)

  // 4. 若已有文件不是合法 JSONL，拒绝写入避免破坏非系统文件
  const nonJsonFile = resolve(TEST_DIR, 'existing-binary.jsonl')
  writeFileSync(nonJsonFile, Buffer.from([0x00, 0xFF, 0xEE, 0xDD]))
  const c4 = new RealCollector({ logFilePath: nonJsonFile })
  assert.equal(c4.logFilePath, null)
  assert.equal(c4.stats.diskWriteErrors, 1)

  // 5. 合法路径正常接受
  const validLog = resolve(TEST_DIR, 'valid.jsonl')
  const c5 = new RealCollector({ logFilePath: validLog })
  assert.equal(c5.logFilePath, validLog)
  c5.observe({
    source: 'TEST',
    stage: 'VERIFIED',
    occurredAt: Date.now()
  })
  assert.ok(existsSync(validLog))
})
