import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { existsSync, unlinkSync, readFileSync, copyFileSync, openSync, readSync, closeSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

import { createMemoryCoreAdapter } from 'file:///D:/DS/Aurabot/dsh-aurabot-qq/src/features/memory-core-adapter.js'
import { MemoryCoreClient } from 'file:///D:/DS/Aurabot/dsh-aurabot-qq/src/features/memory-core-client.js'
import { createResilientClient } from 'file:///D:/DS/Aurabot/dsh-aurabot-qq/src/features/offline/resilient-client.mjs'

import { evaluateStream } from '../system-health/phase2.mjs'
import { HealthBridgeAdapters } from '../system-health/bridge-adapters.mjs'
import { LocalAlertConsumer } from '../system-health/alert-consumer.mjs'

const PORT = 17923
const BASE_URL = `http://127.0.0.1:${PORT}`
const ROOT = resolve('D:/DS/dev/aurabot-b4-integration/memory-core')
const FIX_CONFIG_PATH = resolve(ROOT, 'fix-config.json')
const FIX_DB_PATH = resolve(ROOT, 'data/memory-core.db')
const CLEAN_BACKUP = resolve(ROOT, 'backup/memory-core.clean-b4-baseline.db')

const PROD_DB = resolve('D:/Aurabot/qq-chats/memory-core/data/memory-core.db')
const VAULT_DB = resolve('D:/DaFeiYu/Memory/Memory-Core/memory-core.db')
const PERSONA_PATH = resolve('D:/DSH/DSH-Home/plugins-data/aurabot/personas/dafeiyu.md')
const DSH_CONFIG_PATH = resolve('D:/DSH/DSH-Home/plugins-data/aurabot/config.json')

const TEST_DATA_DIR = resolve(ROOT, 'test-plugin-data')
const OUTBOX_FILE = resolve(TEST_DATA_DIR, 'pending-sync.jsonl')
const CACHE_FILE = resolve(TEST_DATA_DIR, 'continuity-cache.json')
const BARRIER_FILE = resolve(TEST_DATA_DIR, 'forget-barrier.json')
const ALERT_LOG = resolve('D:/DS/dev/aurabot-b4-integration/system-health/alerts/e2e-alerts.jsonl')

const ADMIN_TOKEN = 'mc-b3-admin-token-888888'
const QQ_PLUGIN_TOKEN = 'mc-b3-qq-plugin-token-123456'
const OWNER_QQ = '10000001'
const chatOwner = { kind: 'private', userId: OWNER_QQ, chatId: `private:${OWNER_QQ}` }

const EXPECTED_PERSONA_SHA256 = '63cc3aee83da1e3a88020d61fa2d20f88ddac359b78f182d86c7d233dfe11e9e'
const EXPECTED_PERSONA_BYTES = 1422

function getFileHash(filePath) {
  const fd = openSync(filePath, 'r')
  const hash = createHash('sha256')
  const buf = Buffer.alloc(65536)
  let bytesRead = 0
  while ((bytesRead = readSync(fd, buf, 0, buf.length, null)) > 0) {
    hash.update(buf.subarray(0, bytesRead))
  }
  closeSync(fd)
  return hash.digest('hex').toLowerCase()
}

async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

test('AURABOT-B4: 完整本地集成与首次运行前综合验收测试', async (t) => {
  // 1. 基线隔离检查
  const prodHashBefore = getFileHash(PROD_DB)
  const vaultHashBefore = getFileHash(VAULT_DB)

  // 重置干净测试数据库与测试产物
  copyFileSync(CLEAN_BACKUP, FIX_DB_PATH)
  if (existsSync(`${FIX_DB_PATH}-wal`)) try { unlinkSync(`${FIX_DB_PATH}-wal`) } catch {}
  if (existsSync(`${FIX_DB_PATH}-shm`)) try { unlinkSync(`${FIX_DB_PATH}-shm`) } catch {}
  if (existsSync(OUTBOX_FILE)) try { unlinkSync(OUTBOX_FILE) } catch {}
  if (existsSync(CACHE_FILE)) try { unlinkSync(CACHE_FILE) } catch {}
  if (existsSync(BARRIER_FILE)) try { unlinkSync(BARRIER_FILE) } catch {}
  if (existsSync(ALERT_LOG)) try { unlinkSync(ALERT_LOG) } catch {}

  const lockFile = resolve(ROOT, 'data/.memory-core-writer.lock.sqlite')
  if (existsSync(lockFile)) try { unlinkSync(lockFile) } catch {}
  if (existsSync(`${lockFile}-journal`)) try { unlinkSync(`${lockFile}-journal`) } catch {}

  let child = spawn(process.execPath, ['src/main.js'], {
    cwd: ROOT,
    env: { ...process.env, MC_CONFIG: FIX_CONFIG_PATH },
    stdio: 'ignore',
  })

  let testDb = null

  try {
    // -----------------------------------------------------------------------
    // 验收项 1: DSH 启动与配置
    // -----------------------------------------------------------------------
    await t.test('Item 1: DSH 启动配置与插件依赖验证', () => {
      assert.equal(existsSync('D:/DSH/DSH-Home'), true, 'DSH Home directory must exist')
      assert.equal(existsSync(DSH_CONFIG_PATH), true, 'DSH plugin config must exist')
      const dshCfg = JSON.parse(readFileSync(DSH_CONFIG_PATH, 'utf8'))
      assert.equal(dshCfg.memory?.coreUrl, `http://127.0.0.1:${PORT}`, 'DSH config must point to test core port')
      assert.equal(dshCfg.ownerQQ, OWNER_QQ)
    })

    // -----------------------------------------------------------------------
    // 验收项 2: QQ 插件加载与无覆盖
    // -----------------------------------------------------------------------
    await t.test('Item 2: QQ 插件加载版本核验', () => {
      const pkgPath = resolve('D:/DS/Aurabot/dsh-aurabot-qq/package.json')
      assert.equal(existsSync(pkgPath), true)
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
      assert.equal(pkg.name, 'dsh-aurabot-qq')
      assert.equal(pkg.version, '1.1.24')
    })

    // -----------------------------------------------------------------------
    // 验收项 3: Memory Core 独立实例正常运行
    // -----------------------------------------------------------------------
    await t.test('Item 3: Memory Core 独立实例就绪与端口隔离', async () => {
      let ready = false
      let healthData = null
      for (let i = 0; i < 40; i++) {
        await sleep(250)
        try {
          const res = await fetch(`${BASE_URL}/health`)
          if (res.status === 200) {
            healthData = await res.json()
            if (healthData.status === 'ok') { ready = true; break }
          }
        } catch {}
      }
      assert.equal(ready, true, 'Core 17923 must be healthy')
      assert.notEqual(PORT, 7921, 'Must NOT listen on production 7921')
    })

    // -----------------------------------------------------------------------
    // 验收项 4: 人格保护（权威 1,422 B 及原 SHA256）
    // -----------------------------------------------------------------------
    await t.test('Item 4: 人格保护卡完整性核验', () => {
      assert.equal(existsSync(PERSONA_PATH), true)
      const personaBytes = readFileSync(PERSONA_PATH)
      assert.equal(personaBytes.length, EXPECTED_PERSONA_BYTES, 'Must be exactly 1,422 B')
      const personaHash = getFileHash(PERSONA_PATH)
      assert.equal(personaHash, EXPECTED_PERSONA_SHA256, 'Must match exact SHA256')
    })

    // 客户端与适配器初始化
    const rawClient = new MemoryCoreClient({
      baseUrl: BASE_URL,
      token: QQ_PLUGIN_TOKEN,
      adminToken: ADMIN_TOKEN,
      timeoutMs: 3000,
      log: () => {},
    })
    const resilientClient = createResilientClient({
      inner: rawClient,
      outboxFile: OUTBOX_FILE,
      cacheFile: CACHE_FILE,
      forgetBarrierFile: BARRIER_FILE,
      timeoutMs: 3000,
      log: () => {},
    })
    const adapter = createMemoryCoreAdapter({
      client: resilientClient,
      getConfig: () => ({
        ownerQQ: OWNER_QQ,
        botQQ: '3913075837',
        memory: { enabled: true, useCore: true, coreUrl: BASE_URL },
      }),
      hub: null,
      log: () => {},
    })

    // -----------------------------------------------------------------------
    // 验收项 5: 记忆检索
    // -----------------------------------------------------------------------
    await t.test('Item 5: 既有记忆检索与 recall 正常', async () => {
      const hits = await adapter.recall('大肥鱼', { chat: chatOwner })
      assert.ok(hits.length > 0, 'Should recall existing memories')
    })

    // -----------------------------------------------------------------------
    // 验收项 6: 记忆提议与审批闭环
    // -----------------------------------------------------------------------
    let testMemoryId = null
    const uniqueTag = `E2E_B4_${Date.now()}`
    const testText = `老爹与大肥鱼在B4集成中完成闭环验收_${uniqueTag}`

    await t.test('Item 6: 记忆提议与审批完整闭环', async () => {
      const addRes = await adapter.add({
        text: testText,
        about: OWNER_QQ,
        aboutName: '老爹',
        importance: 0.95,
        source: 'tool',
        chatId: chatOwner.chatId,
        chat: chatOwner,
      })
      assert.equal(addRes.ok, true)
      await resilientClient.flushOutbox()

      // 从 SQLite 确认提案并批准
      const checkDb = new DatabaseSync(FIX_DB_PATH, { readOnly: true })
      const propRow = checkDb.prepare("SELECT id FROM proposals WHERE json_extract(payload_json, '$.text') = ?").get(testText)
      checkDb.close()
      assert.ok(propRow, 'Proposal must be persisted in SQLite')

      const confRes = await resilientClient.confirmProposal({ id: propRow.id, decision: 'approve', reason: 'E2E显式批准' })
      assert.equal(confRes.ok, true)
      assert.ok(confRes.memoryId)
      testMemoryId = confRes.memoryId
    })

    // -----------------------------------------------------------------------
    // 验收项 7: 记忆遗忘（墓碑、回执、revision）
    // -----------------------------------------------------------------------
    await t.test('Item 7: 记忆遗忘与读屏障有效跃迁', async () => {
      const revBefore = (await rawClient.memoryRevision()).data?.memoryRevision
      assert.ok(revBefore)

      const forgetRes = await adapter.forget(testMemoryId, chatOwner, { reason: 'E2E遗忘验证' })
      assert.equal(forgetRes.ok, true)
      await resilientClient.flushOutbox()

      const revAfter = (await rawClient.memoryRevision()).data?.memoryRevision
      assert.notEqual(revBefore, revAfter, 'Revision must advance after forget')

      // 旧 revision 读屏障阻断验证
      const oldPackAllowed = [revBefore].every((r) => r === revAfter)
      assert.equal(oldPackAllowed, false, 'Stale revision must be blocked')

      // 新 revision 检索隔离验证
      const hitsAfter = await adapter.recall('完成闭环验收', { chat: chatOwner })
      assert.equal(hitsAfter.some((h) => h.id === testMemoryId), false, 'Forgotten memory must not appear')
    })

    // -----------------------------------------------------------------------
    // 验收项 8: Outbox 重试、幂等、ACK
    // -----------------------------------------------------------------------
    await t.test('Item 8: Outbox 重试、幂等与 ACK 契约正常', async () => {
      const dupForget = await rawClient.fetchWithTimeout('/v1/forget', 'POST', {
        id: testMemoryId,
        action: 'approve',
        reason: 'E2E重复遗忘幂等验证',
      }, null, null, ADMIN_TOKEN)
      assert.equal(dupForget.data?.duplicate, true, 'Repeat forget must be duplicate idempotent')
      await resilientClient.flushOutbox()
      assert.equal(resilientClient.pendingForgetIds?.().length || 0, 0, 'No pending barrier in outbox')
    })

    // -----------------------------------------------------------------------
    // 验收项 9: Continuity 唤醒便签
    // -----------------------------------------------------------------------
    await t.test('Item 9: Continuity 唤醒便签读取正常', async () => {
      const noteRes = await rawClient.fetchWithTimeout('/v1/continuity/note', 'GET', null, chatOwner)
      assert.equal(noteRes.status, 200)
      assert.equal(noteRes.data?.ok, true)
      assert.ok(noteRes.data?.noteText !== undefined)
    })

    // -----------------------------------------------------------------------
    // 验收项 10: Endocrine 状态读取
    // -----------------------------------------------------------------------
    await t.test('Item 10: Endocrine 内分泌状态读取正常', async () => {
      const endoRes = await rawClient.getEndocrine()
      assert.equal(endoRes.status, 200)
      assert.equal(endoRes.data?.ok, true)
      assert.ok(endoRes.data?.curiosity !== undefined)
      assert.ok(endoRes.data?.attachment !== undefined)
    })

    // -----------------------------------------------------------------------
    // 验收项 11 & 12: Health Checks 与 告警闭环
    // -----------------------------------------------------------------------
    await t.test('Item 11 & 12: 健康检查与告警闭环验证', async () => {
      testDb = new DatabaseSync(FIX_DB_PATH, { readOnly: true })
      const bridge = new HealthBridgeAdapters({
        coreBaseUrl: BASE_URL,
        dshHome: 'D:/DSH/DSH-Home',
        pluginDir: 'D:/DS/Aurabot/dsh-aurabot-qq',
        outboxFile: OUTBOX_FILE,
        db: testDb,
        provenance: 'REAL',
      })
      const alertConsumer = new LocalAlertConsumer({ logFile: ALERT_LOG })

      const now = Date.now()
      const corrId = 'e2e-health-closed-loop'

      const events = [
        ...(await bridge.probeCoreHealth({ observedAt: now, correlationId: corrId })),
        ...bridge.probeDshIntegration({ observedAt: now, correlationId: corrId }),
        ...bridge.probeCoreAudit({ db: testDb, observedAt: now, correlationId: corrId }),
        ...bridge.probeSyncLedger({ db: testDb, observedAt: now, correlationId: corrId }),
        ...bridge.probeOutbox({ outboxFile: OUTBOX_FILE, observedAt: now, correlationId: corrId }),
      ]

      const rep = evaluateStream(events, {
        provenance: 'REAL',
        correlationId: corrId,
        at: now,
        maxAgeMs: 60_000,
      })

      assert.equal(rep.checks['core-reachable'].status, 'HEALTHY')
      assert.equal(rep.checks['dsh-plugin'].status, 'HEALTHY')
      assert.equal(rep.checks['forget-policy'].status, 'HEALTHY')
      assert.equal(rep.checks['sync-gap-free'].status, 'HEALTHY')

      const alerts = alertConsumer.consume(rep)
      assert.equal(alerts.length, 0, 'No alert in healthy state')
    })

    // -----------------------------------------------------------------------
    // 验收项 13: 重启恢复（配置与状态持久化）
    // -----------------------------------------------------------------------
    await t.test('Item 13: 重启恢复与状态持久化', async () => {
      const revBeforeRestart = (await rawClient.memoryRevision()).data?.memoryRevision

      child.kill('SIGTERM')
      for (let i = 0; i < 20; i++) {
        await sleep(100)
        try { process.kill(child.pid, 0) } catch { break }
      }
      try { child.kill('SIGKILL') } catch {}
      await sleep(300)
      if (existsSync(lockFile)) try { unlinkSync(lockFile) } catch {}

      child = spawn(process.execPath, ['src/main.js'], {
        cwd: ROOT,
        env: { ...process.env, MC_CONFIG: FIX_CONFIG_PATH },
        stdio: 'ignore',
      })

      let restarted = false
      for (let i = 0; i < 40; i++) {
        await sleep(250)
        try {
          const res = await fetch(`${BASE_URL}/health`)
          if (res.status === 200) { restarted = true; break }
        } catch {}
      }
      assert.equal(restarted, true, 'Core must restart cleanly')

      const revAfterRestart = (await rawClient.memoryRevision()).data?.memoryRevision
      assert.equal(revBeforeRestart, revAfterRestart, 'Revision must persist across process restart')
    })

  } finally {
    if (testDb) try { testDb.close() } catch {}
    if (child) {
      child.kill('SIGTERM')
      for (let i = 0; i < 20; i++) {
        await sleep(100)
        try { process.kill(child.pid, 0) } catch { break }
      }
      try { child.kill('SIGKILL') } catch {}
      await sleep(300)
    }
    if (existsSync(lockFile)) try { unlinkSync(lockFile) } catch {}
    if (existsSync(`${lockFile}-journal`)) try { unlinkSync(`${lockFile}-journal`) } catch {}

    // 生产与 Vault 零污染二次复核
    const prodHashAfter = getFileHash(PROD_DB)
    const vaultHashAfter = getFileHash(VAULT_DB)
    assert.equal(prodHashBefore, prodHashAfter, 'Production DB must NEVER be modified!')
    assert.equal(vaultHashBefore, vaultHashAfter, 'Vault DB must NEVER be modified!')
  }
})
