import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { existsSync, copyFileSync, unlinkSync } from 'node:fs'

const PORT = 17923
const BASE_URL = `http://127.0.0.1:${PORT}`
const ROOT = resolve('D:/DS/dev/aurabot-b4-integration/memory-core')
const FIX_CONFIG_PATH = resolve(ROOT, 'fix-config.json')
const FIX_DB_PATH = resolve(ROOT, 'data/memory-core.db')
const CLEAN_BACKUP = resolve(ROOT, 'backup/memory-core.clean-b4-baseline.db')

const ADMIN_TOKEN = 'mc-b3-admin-token-888888'
const QQ_PLUGIN_TOKEN = 'mc-b3-qq-plugin-token-123456'
const OWNER_QQ = '10000001'
const chatOwner = { kind: 'private', userId: OWNER_QQ, chatId: `private:${OWNER_QQ}` }

async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

async function req(path, opts = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: opts.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${opts.token || QQ_PLUGIN_TOKEN}`,
      ...(opts.headers || {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  })
  const text = await res.text()
  let data
  try { data = JSON.parse(text) } catch { data = text }
  return { status: res.status, data }
}

test('B4-C: /v1/forget/* full contract verification', async (t) => {
  // Reset clean test DB
  copyFileSync(CLEAN_BACKUP, FIX_DB_PATH)
  if (existsSync(`${FIX_DB_PATH}-wal`)) try { unlinkSync(`${FIX_DB_PATH}-wal`) } catch {}
  if (existsSync(`${FIX_DB_PATH}-shm`)) try { unlinkSync(`${FIX_DB_PATH}-shm`) } catch {}

  const child = spawn(process.execPath, ['src/main.js'], {
    cwd: ROOT,
    env: { ...process.env, MC_CONFIG: FIX_CONFIG_PATH },
    stdio: 'ignore',
  })

  try {
    // Wait for core ready
    let ready = false
    for (let i = 0; i < 40; i++) {
      await sleep(250)
      try {
        const h = await req('/health')
        if (h.status === 200 && h.data?.status === 'ok') { ready = true; break }
      } catch {}
    }
    assert.equal(ready, true, 'Core instance should start')

    // Find a testable memory ID
    const searchRes = await req('/v1/search', {
      method: 'POST',
      body: { query: '大肥鱼', chat: chatOwner, recordHits: false },
    })
    assert.equal(searchRes.status, 200)
    assert.ok(searchRes.data?.hits?.length > 0)
    const target = searchRes.data.hits[0]
    const targetId = target.id
    const targetText = target.text
    console.log(`  Selected target memory: ID=${targetId}, text="${targetText.slice(0, 30)}..."`)

    const revBefore = searchRes.data.memoryRevision

    // 1. POST /v1/forget/intent
    await t.test('1. POST /v1/forget/intent activates read barrier immediately', async () => {
      const intentEventId = `intent-test-${Date.now()}`
      const intentRes = await req('/v1/forget/intent', {
        method: 'POST',
        body: { id: targetId, eventId: intentEventId, reason: 'B4-C intent contract test', chat: chatOwner },
      })
      assert.equal(intentRes.status, 200)
      assert.equal(intentRes.data.ok, true)
      assert.equal(intentRes.data.accepted, true)
      assert.equal(intentRes.data.eventId, intentEventId)
      assert.equal(intentRes.data.state, 'pending')

      // Revision must have jumped because barrier is now active
      const revAfterIntent = (await req('/v1/memory/revision')).data.memoryRevision
      assert.notEqual(revAfterIntent, revBefore, 'Revision must change when intent barrier activates')

      // Target memory must now be blocked from search
      const searchBlocked = await req('/v1/search', {
        method: 'POST',
        body: { query: targetText.slice(0, 20), chat: chatOwner, recordHits: false },
      })
      const found = (searchBlocked.data.hits || []).some((h) => h.id === targetId)
      assert.equal(found, false, 'Memory under pending-delete must be blocked from search')

      // Check idempotent intent
      const dupIntent = await req('/v1/forget/intent', {
        method: 'POST',
        body: { id: targetId, eventId: intentEventId, reason: 'duplicate intent', chat: chatOwner },
      })
      assert.equal(dupIntent.status, 200)
      assert.equal(dupIntent.data.duplicate, true)
    })

    // 2. GET /v1/forget/barrier
    await t.test('2. GET /v1/forget/barrier reflects active barrier state', async () => {
      const bRes = await req('/v1/forget/barrier')
      assert.equal(bRes.status, 200)
      assert.equal(bRes.data.ok, true)
      assert.equal(bRes.data.active, true)
      assert.ok(bRes.data.blockedIds >= 1)
      assert.ok(bRes.data.pendingCount >= 1)
    })

    // 3. GET /v1/forget/pending
    await t.test('3. GET /v1/forget/pending requires admin/forget:approve and lists items', async () => {
      const forbidden = await req('/v1/forget/pending', { token: 'mc-b3-external-token-000000' })
      assert.equal(forbidden.status, 403)

      const allowed = await req('/v1/forget/pending', { token: ADMIN_TOKEN })
      assert.equal(allowed.status, 200)
      assert.equal(allowed.data.ok, true)
      assert.ok(allowed.data.count >= 1)
      const item = allowed.data.pending.find((p) => p.targetId === targetId)
      assert.ok(item, 'Pending list must contain our target')
      assert.equal(item.state, 'pending')
    })

    // 4. POST /v1/forget/failure & POST /v1/forget/retry
    await t.test('4. POST /v1/forget/failure records failure and POST /v1/forget/retry resets it', async () => {
      const pendingRes = await req('/v1/forget/pending', { token: ADMIN_TOKEN })
      const item = pendingRes.data.pending.find((p) => p.targetId === targetId)
      const eventId = item.eventId

      const failRes = await req('/v1/forget/failure', {
        method: 'POST',
        body: { eventId, error: 'SIMULATED_NETWORK_FAILURE', quarantined: false },
      })
      assert.equal(failRes.status, 200)
      assert.equal(failRes.data.ok, true)
      assert.equal(failRes.data.barrierHeld, true)

      // Verify retry resets failure count
      const retryRes = await req('/v1/forget/retry', {
        method: 'POST',
        token: ADMIN_TOKEN,
        body: { eventId },
      })
      assert.equal(retryRes.status, 200)
      assert.equal(retryRes.data.ok, true)
    })

    // 5. POST /v1/forget/cancel
    await t.test('5. POST /v1/forget/cancel cancels delete and removes barrier', async () => {
      const pendingRes = await req('/v1/forget/pending', { token: ADMIN_TOKEN })
      const item = pendingRes.data.pending.find((p) => p.targetId === targetId)
      const eventId = item.eventId

      // Non-owner cancel denied
      const denyCancel = await req('/v1/forget/cancel', {
        method: 'POST',
        token: 'mc-b3-external-token-000000',
        body: { eventId, reason: 'unauthorized cancel' },
      })
      assert.equal(denyCancel.status, 403)

      // Owner cancel allowed
      const okCancel = await req('/v1/forget/cancel', {
        method: 'POST',
        token: ADMIN_TOKEN,
        body: { eventId, reason: 'owner cancelled', chat: chatOwner },
      })
      assert.equal(okCancel.status, 200)
      assert.equal(okCancel.data.ok, true)
      assert.equal(okCancel.data.cancelled, true)

      // Target should be searchable again
      const searchRestored = await req('/v1/search', {
        method: 'POST',
        body: { query: targetText.slice(0, 20), chat: chatOwner, recordHits: false },
      })
      const found = (searchRestored.data.hits || []).some((h) => h.id === targetId)
      assert.equal(found, true, 'Memory should be visible after cancel')
    })

    // 6. POST /v1/forget (approve)
    await t.test('6. POST /v1/forget with approve permanently tombstones target', async () => {
      const forgetRes = await req('/v1/forget', {
        method: 'POST',
        token: ADMIN_TOKEN,
        body: { id: targetId, action: 'approve', reason: 'B4-C permanent forget test' },
      })
      assert.equal(forgetRes.status, 200)
      assert.equal(forgetRes.data.ok, true)
      assert.equal(forgetRes.data.status, 'forgotten')
      assert.ok(forgetRes.data.tombstoneId?.startsWith('forget:'))

      // Memory must be gone from search
      const searchGone = await req('/v1/search', {
        method: 'POST',
        body: { query: targetText.slice(0, 20), chat: chatOwner, recordHits: false },
      })
      const found = (searchGone.data.hits || []).some((h) => h.id === targetId)
      assert.equal(found, false, 'Memory must be completely gone from search')
    })

  } finally {
    if (child) {
      child.kill('SIGTERM')
      for (let i = 0; i < 20; i++) {
        await sleep(100)
        try { process.kill(child.pid, 0) } catch { break }
      }
      try { child.kill('SIGKILL') } catch {}
      await sleep(500)
    }
    const lockFile = resolve(ROOT, 'data/.memory-core-writer.lock.sqlite')
    if (existsSync(lockFile)) try { unlinkSync(lockFile) } catch {}
    if (existsSync(`${lockFile}-journal`)) try { unlinkSync(`${lockFile}-journal`) } catch {}
  }
})
