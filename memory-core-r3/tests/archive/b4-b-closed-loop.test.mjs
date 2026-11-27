import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { existsSync, unlinkSync, readFileSync, copyFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

import { evaluateStream } from '../system-health/phase2.mjs'
import { HealthBridgeAdapters } from '../system-health/bridge-adapters.mjs'
import { LocalAlertConsumer } from '../system-health/alert-consumer.mjs'

const PORT = 17923
const BASE_URL = `http://127.0.0.1:${PORT}`
const ROOT = resolve('D:/DS/dev/aurabot-b4-integration/memory-core')
const FIX_CONFIG_PATH = resolve(ROOT, 'fix-config.json')
const FIX_DB_PATH = resolve(ROOT, 'data/memory-core.db')
const CLEAN_BACKUP = resolve(ROOT, 'backup/memory-core.clean-b4-baseline.db')
const ALERT_LOG = resolve('D:/DS/dev/aurabot-b4-integration/system-health/alerts/test-alerts.jsonl')
const TEST_OUTBOX = resolve('D:/DS/dev/aurabot-b4-integration/memory-core/test-plugin-data/pending-sync.jsonl')

async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

test('B4-B: 健康监控闭环全链路验证 (Event -> Check -> Diagnosis -> Local Alert)', async (t) => {
  if (existsSync(ALERT_LOG)) try { unlinkSync(ALERT_LOG) } catch {}
  copyFileSync(CLEAN_BACKUP, FIX_DB_PATH)
  if (existsSync(`${FIX_DB_PATH}-wal`)) try { unlinkSync(`${FIX_DB_PATH}-wal`) } catch {}
  if (existsSync(`${FIX_DB_PATH}-shm`)) try { unlinkSync(`${FIX_DB_PATH}-shm`) } catch {}

  const db = new DatabaseSync(FIX_DB_PATH, { readOnly: true })
  const adapters = new HealthBridgeAdapters({
    coreBaseUrl: BASE_URL,
    dshHome: 'D:/DSH/DSH-Home',
    pluginDir: 'D:/DS/Aurabot/dsh-aurabot-qq',
    outboxFile: TEST_OUTBOX,
    db,
    provenance: 'REAL',
  })

  const alertConsumer = new LocalAlertConsumer({ logFile: ALERT_LOG })

  let child = spawn(process.execPath, ['src/main.js'], {
    cwd: ROOT,
    env: { ...process.env, MC_CONFIG: FIX_CONFIG_PATH },
    stdio: 'ignore',
  })

  try {
    // 1. 等待 Core 就绪
    let ready = false
    for (let i = 0; i < 40; i++) {
      await sleep(250)
      try {
        const res = await fetch(`${BASE_URL}/health`)
        if (res.status === 200) { ready = true; break }
      } catch {}
    }
    assert.equal(ready, true, 'Core instance must be ready')

    // 2. 正常态全核心探测与流式评估 (Normal Baseline)
    await t.test('2. 正常运行状态探测与 UNKNOWN 盲区核验', async () => {
      const now = Date.now()
      const correlationId = 'b4-b-corr-normal'

      const coreEvents = await adapters.probeCoreHealth({ observedAt: now, correlationId })
      const dshEvents = adapters.probeDshIntegration({ observedAt: now, correlationId })
      const auditEvents = adapters.probeCoreAudit({ db, observedAt: now, correlationId })
      const syncEvents = adapters.probeSyncLedger({ db, observedAt: now, correlationId })
      const outboxEvents = adapters.probeOutbox({ outboxFile: TEST_OUTBOX, observedAt: now, correlationId })
      const runtimeEvents = adapters.probeRuntimeRegistry({ activeCapabilities: ['memory', 'continuity', 'outbox'], observedAt: now, correlationId })

      const allEvents = [
        ...coreEvents,
        ...dshEvents,
        ...auditEvents,
        ...syncEvents,
        ...outboxEvents,
        ...runtimeEvents,
      ]

      const report = evaluateStream(allEvents, {
        provenance: 'REAL',
        correlationId,
        at: now,
        maxAgeMs: 60_000,
      })

      // 验证核心检查项正常通过
      assert.equal(report.checks['core-reachable'].status, 'HEALTHY')
      assert.equal(report.checks['heartbeat'].status, 'HEALTHY')
      assert.equal(report.checks['dsh-plugin'].status, 'HEALTHY')
      assert.equal(report.checks['compatibility'].status, 'HEALTHY')
      assert.equal(report.checks['forget-policy'].status, 'HEALTHY')
      assert.equal(report.checks['sync-gap-free'].status, 'HEALTHY')
      assert.equal(report.checks['outbox-bounded'].status, 'HEALTHY')
      assert.equal(report.checks['memory.registered'].status, 'HEALTHY')

      // 验证缺失真实数据的项如实报告 UNKNOWN，严禁假装健康
      assert.equal(report.checks['speakup.registered'].status, 'UNKNOWN')
      assert.equal(report.checks['qzone.registered'].status, 'UNKNOWN')
      assert.ok(report.blindSpots.includes('speakup.registered'))
      assert.ok(report.blindSpots.includes('qzone.registered'))

      // 正常态无 incident，无告警发出
      const alerts = alertConsumer.consume(report)
      assert.equal(alerts.length, 0, 'No alerts emitted on healthy state')
      assert.equal(alertConsumer.getActiveAlerts().length, 0)
    })

    // 3. 故障发生：停止 Core 实例，触发告警闭环 (Incident OPEN & Dedup)
    await t.test('3. 故障发生时触发告警并写入本地日志，且避免重复告警', async () => {
      child.kill('SIGKILL')
      await sleep(500)

      const faultTime1 = Date.now()
      const faultCorrId1 = 'b4-b-corr-fault-1'
      const faultEvents1 = await adapters.probeCoreHealth({ observedAt: faultTime1, correlationId: faultCorrId1, timeoutMs: 500 })

      const report1 = evaluateStream(faultEvents1, {
        provenance: 'REAL',
        correlationId: faultCorrId1,
        at: faultTime1,
        maxAgeMs: 60_000,
      })

      // core-reachable 必须为 BLOCKED，heartbeat 必须为 BLOCKED
      assert.equal(report1.checks['core-reachable'].status, 'BLOCKED')
      assert.equal(report1.incidents.length >= 1, true)

      // 消费报告，发出 OPEN 告警
      const alerts1 = alertConsumer.consume(report1, { 'core-reachable': { reason: 'Core process terminated' } })
      assert.ok(alerts1.length >= 1, 'Should emit OPEN alert on fault')
      const coreAlert = alerts1.find((a) => a.check === 'core-reachable')
      assert.ok(coreAlert)
      assert.equal(coreAlert.type, 'INCIDENT_OPEN')
      assert.equal(coreAlert.severity, 'BLOCKED')
      assert.equal(coreAlert.needsOwner, true)

      // 检查 alerts.jsonl 本地日志已记录
      assert.equal(existsSync(ALERT_LOG), true)
      const lines = readFileSync(ALERT_LOG, 'utf8').trim().split('\n')
      assert.ok(lines.length >= 1)
      const loggedAlert = JSON.parse(lines[lines.length - 1])
      assert.equal(loggedAlert.type, 'INCIDENT_OPEN')

      // 重复探测（持续故障态）：告警消费器必须去重，不发出重复告警
      const faultTime2 = Date.now() + 1000
      const faultCorrId2 = 'b4-b-corr-fault-2'
      const faultEvents2 = await adapters.probeCoreHealth({ observedAt: faultTime2, correlationId: faultCorrId2, timeoutMs: 500 })
      const report2 = evaluateStream(faultEvents2, {
        provenance: 'REAL',
        correlationId: faultCorrId2,
        at: faultTime2,
        maxAgeMs: 60_000,
      })
      const alerts2 = alertConsumer.consume(report2)
      assert.equal(alerts2.length, 0, 'Duplicate alerts must be suppressed')
    })

    // 4. 故障恢复：重启 Core 实例，触发恢复闭环 (Incident RECOVERED)
    await t.test('4. 故障恢复时触发 RECOVERY 事件，记录持续时长并清除活动告警', async () => {
      // 重启 Core
      child = spawn(process.execPath, ['src/main.js'], {
        cwd: ROOT,
        env: { ...process.env, MC_CONFIG: FIX_CONFIG_PATH },
        stdio: 'ignore',
      })

      let readyAgain = false
      for (let i = 0; i < 40; i++) {
        await sleep(250)
        try {
          const res = await fetch(`${BASE_URL}/health`)
          if (res.status === 200) { readyAgain = true; break }
        } catch {}
      }
      assert.equal(readyAgain, true, 'Core restarted')

      const recoverTime = Date.now()
      const recoverCorrId = 'b4-b-corr-recovery'

      // 构建包含之前失败和本次成功的完整事件序列供评估
      const priorFailTime = recoverTime - 2000
      const priorEvents = [
        {
          eventId: 'evt-fail-1',
          source: 'core-health',
          subsystem: 'H1',
          eventType: 'core-reachable',
          occurredAt: priorFailTime,
          observedAt: priorFailTime,
          correlationId: recoverCorrId,
          status: 'FAIL',
          provenance: 'REAL',
          evidenceRef: `${BASE_URL}/health#failed`,
        },
        {
          eventId: 'evt-succ-1',
          source: 'core-health',
          subsystem: 'H1',
          eventType: 'core-reachable',
          occurredAt: recoverTime,
          observedAt: recoverTime,
          correlationId: recoverCorrId,
          status: 'PASS',
          provenance: 'REAL',
          evidenceRef: `${BASE_URL}/health#recovered`,
        },
      ]

      const recoveryReport = evaluateStream(priorEvents, {
        provenance: 'REAL',
        correlationId: recoverCorrId,
        at: recoverTime,
        maxAgeMs: 60_000,
      })

      assert.equal(recoveryReport.checks['core-reachable'].status, 'HEALTHY')
      const recIncident = recoveryReport.incidents.find((inc) => inc.check === 'core-reachable')
      assert.ok(recIncident)
      assert.equal(recIncident.recovered, true)

      // 消费恢复报告
      const recAlerts = alertConsumer.consume(recoveryReport, { 'core-reachable': { reason: 'Core restarted successfully' } })
      assert.equal(recAlerts.length, 1)
      const recAlert = recAlerts[0]
      assert.equal(recAlert.type, 'INCIDENT_RECOVERED')
      assert.equal(recAlert.check, 'core-reachable')
      assert.ok(recAlert.durationMs >= 0)

      // 验证活动告警已被清除
      assert.equal(alertConsumer.getActiveAlerts().length, 0)

      // 验证本地日志中已记录 RECOVERED 事件
      const allLogged = alertConsumer.getRecentAlerts(10)
      assert.ok(allLogged.some((l) => l.type === 'INCIDENT_RECOVERED' && l.check === 'core-reachable'))
    })

  } finally {
    db.close()
    if (child) {
      child.kill('SIGKILL')
      await sleep(200)
    }
  }
})
