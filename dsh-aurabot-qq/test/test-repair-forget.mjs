import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as waitImmediate } from 'node:timers/promises'
import { createResilientClient } from '../src/features/offline/resilient-client.mjs'
import { createIdentityResolver } from '../src/identity-scope.js'

const OWNER_QQ = '91001'
const owner = { kind: 'private', userId: OWNER_QQ, chatId: `private:${OWNER_QQ}` }
const resolveIdentityScope = createIdentityResolver(() => ({ ownerQQ: OWNER_QQ }))
const root = mkdtempSync(join(tmpdir(), 'repair-forget-'))

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

function workspace(name) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  return {
    outbox: join(dir, 'outbox.jsonl'),
    cache: join(dir, 'continuity.json'),
    barrier: join(dir, 'forget-barrier.json'),
  }
}

function makeInner() {
  const statuses = new Map()
  const inner = {
    statuses,
    forgetCalls: 0,
    forgetIntentCalls: 0,
    forgetCancelCalls: 0,
    forgetHook: null,
    cancelHook: null,
    forgetOutcome: 'success',
    statusTargetOverride: null,
    async fetchWithTimeout() {
      return { ok: true, data: { ok: true, noteText: 'synthetic-note' } }
    },
    async forgetIntent({ id, eventId, targetType = 'memory' }) {
      inner.forgetIntentCalls++
      if (!statuses.has(eventId)) {
        statuses.set(eventId, { eventId, targetId: String(id), targetType, state: 'pending' })
      }
      return { ok: true, data: { ok: true, eventId, id: statuses.get(eventId).targetId, targetType: statuses.get(eventId).targetType } }
    },
    async forget({ id, eventId, targetType = 'memory' }) {
      inner.forgetCalls++
      if (inner.forgetHook) await inner.forgetHook()
      const status = statuses.get(eventId)
      if (!status || status.state === 'cancelled') {
        return { ok: false, status: 409, data: { ok: false, error: 'FORGET_CANCELLED_OR_MISSING' } }
      }
      if (inner.forgetOutcome === 'failure') {
        return { ok: false, status: 409, data: { ok: false, error: 'SYNTHETIC_FORGET_REJECTED' } }
      }
      const tombstoneId = `synthetic-tombstone-${eventId}`
      Object.assign(status, { state: 'confirmed', tombstoneId, memoryStatus: 'forgotten', verified: true })
      return {
        ok: true,
        data: {
          ok: true,
          id,
          status: 'forgotten',
          tombstoneId,
          receipt: {
            receiptVersion: 2,
            issuer: 'memory-core',
            operation: 'forget',
            status: 'forgotten',
            eventId,
            targetId: String(id),
            targetType,
            tombstoneId,
          },
        },
      }
    },
    async forgetCancel({ eventId }) {
      inner.forgetCancelCalls++
      if (inner.cancelHook) await inner.cancelHook()
      const status = statuses.get(eventId)
      if (!status) return { ok: false, status: 404, data: { ok: false, error: 'NOT_FOUND' } }
      if (status.state === 'confirmed') {
        return { ok: false, status: 409, data: { ok: false, error: 'ALREADY_CONFIRMED' } }
      }
      status.state = 'cancelled'
      return {
        ok: true,
        data: { ok: true, cancelled: true, eventId, targetId: status.targetId, targetType: status.targetType },
      }
    },
    async forgetStatus({ eventId }) {
      const status = statuses.get(eventId)
      if (!status) {
        return { ok: true, data: { ok: true, found: false, eventId, pending: null, tombstone: null, memoryStatus: null, verified: false } }
      }
      return {
        ok: true,
        data: {
          ok: true,
          found: true,
          eventId,
          memoryStatus: status.memoryStatus || null,
          verified: status.verified === true,
          pending: {
            eventId,
            targetId: inner.statusTargetOverride || status.targetId,
            targetType: status.targetType,
            state: status.state,
            tombstoneId: status.tombstoneId || '',
          },
          tombstone: status.tombstoneId ? { id: status.tombstoneId, target_id: status.targetId, target_type: status.targetType } : null,
        },
      }
    },
    async verifyForgetReceipt({ eventId, targetId, targetType = 'memory' }) {
      const response = await inner.forgetStatus({ eventId })
      const status = response.data
      if (!status.found || !status.verified || status.pending.targetId !== String(targetId) || status.pending.targetType !== targetType) {
        return { ok: false, error: 'FORGET_RECEIPT_NOT_VERIFIED' }
      }
      return {
        ok: true,
        receipt: {
          receiptVersion: 2,
          issuer: 'memory-core',
          operation: 'forget',
          status: 'forgotten',
          eventId,
          targetId: String(targetId),
          targetType,
          tombstoneId: status.tombstone.id,
        },
      }
    },
    async forgetFailure() {},
    async retryForget({ eventId }) {
      return { ok: true, data: { ok: true, reset: 1, found: statuses.has(eventId), eventId } }
    },
  }
  return inner
}

function openClient(inner, files) {
  return createResilientClient({
    inner,
    outboxFile: files.outbox,
    cacheFile: files.cache,
    forgetBarrierFile: files.barrier,
    autoFlush: false,
    resolveIdentityScope,
  })
}

async function queueForget(client, eventId, targetId = `synthetic-memory-${eventId}`) {
  const result = await client.forget({ id: targetId, eventId, chat: owner, reason: 'synthetic' })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.durable, true)
  return result
}

test('取消先持 eventId 锁：flush 让出 claim 且不提交 forget，取消后禁止再次登记', async () => {
  const files = workspace('cancel-wins')
  const inner = makeInner()
  const client = openClient(inner, files)
  const eventId = 'synthetic-event-cancel-wins'
  await queueForget(client, eventId)

  const started = deferred()
  const gate = deferred()
  inner.cancelHook = async () => {
    started.resolve()
    await gate.promise
  }
  const cancelPromise = client.cancelForget({ eventId, chat: owner, reason: 'synthetic cancel' })
  await started.promise

  const flushed = await client.flushOutbox()
  assert.equal(flushed.attempted, 0)
  assert.equal(inner.forgetCalls, 0)
  assert.equal(client.offline._outbox.stats().pending, 1)
  assert.equal(client.hasPendingForget(), true)

  gate.resolve()
  const cancelled = await cancelPromise
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled))
  assert.equal(cancelled.cancelled, true)
  assert.equal(cancelled.durable, true)
  assert.equal(client.offline._outbox.stats().pending, 0)
  assert.equal(client.hasPendingForget(), false)
  assert.equal(inner.forgetCalls, 0)

  const duplicate = await client.forget({ id: `synthetic-memory-${eventId}`, eventId, chat: owner })
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.error, 'FORGET_CANCELLED')
  const requeued = client.offline.recordEvent('forget', { id: `synthetic-memory-${eventId}` }, { id: eventId, chat: owner, type: 'forget' })
  assert.equal(requeued.ok, false)
  assert.equal(requeued.error, 'FORGET_CANCELLED')
  assert.equal(inner.forgetIntentCalls, 1)
  assert.deepEqual(JSON.parse(readFileSync(files.barrier, 'utf8')).entries, [])
})

test('取消等待在途 forget 释放 claim：失败后可取消，成功后不得伪称取消成功', async () => {
  {
    const files = workspace('cancel-after-failure')
    const inner = makeInner()
    const client = openClient(inner, files)
    const eventId = 'synthetic-event-cancel-after-failure'
    await queueForget(client, eventId)
    inner.forgetOutcome = 'failure'
    const started = deferred()
    const gate = deferred()
    inner.forgetHook = async () => {
      started.resolve()
      await gate.promise
    }

    const flushPromise = client.flushOutbox()
    await started.promise
    const cancelPromise = client.cancelForget({ eventId, chat: owner })
    let cancelSettled = false
    cancelPromise.then(() => { cancelSettled = true })
    await waitImmediate()
    assert.equal(cancelSettled, false, '取消不得越过在途 claim 提前返回')

    gate.resolve()
    const flushed = await flushPromise
    assert.equal(flushed.attempted, 1)
    assert.equal(flushed.failed, 1)
    const cancelled = await cancelPromise
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled))
    assert.equal(inner.forgetCalls, 1)
    assert.equal(client.offline._outbox.stats().pending, 0)
    assert.equal(client.hasPendingForget(), false)
  }

  {
    const files = workspace('cancel-after-confirm')
    const inner = makeInner()
    const client = openClient(inner, files)
    const eventId = 'synthetic-event-cancel-after-confirm'
    await queueForget(client, eventId)
    const started = deferred()
    const gate = deferred()
    inner.forgetHook = async () => {
      started.resolve()
      await gate.promise
    }

    const flushPromise = client.flushOutbox()
    await started.promise
    const cancelPromise = client.cancelForget({ eventId, chat: owner })
    gate.resolve()
    const flushed = await flushPromise
    assert.equal(flushed.acked, 1)
    const cancelled = await cancelPromise
    assert.equal(cancelled.ok, false)
    assert.equal(cancelled.error, 'ALREADY_CONFIRMED')
    assert.equal(client.hasPendingForget(), false)
    const entry = JSON.parse(readFileSync(files.barrier, 'utf8')).entries.find((item) => item.eventId === eventId)
    assert.equal(entry.state, 'confirmed')
    assert.equal(entry.tombstoneId, `synthetic-tombstone-${eventId}`)
  }
})

test('活动 claim 无 token 时取消不得 ack；释放 claim 后可重试收敛', async () => {
  const files = workspace('claim-token')
  const inner = makeInner()
  const client = openClient(inner, files)
  const eventId = 'synthetic-event-claim-token'
  await queueForget(client, eventId)
  const claim = client.offline._outbox.claimNext()
  assert.equal(claim.event.id, eventId)

  const failed = await client.cancelForget({ eventId, chat: owner })
  assert.equal(failed.ok, false)
  assert.equal(failed.error, 'FORGET_LOCAL_PERSIST_FAILED')
  assert.equal(failed.cancelled, false)
  assert.equal(client.offline._outbox.stats().pending, 1)
  assert.equal(client.hasPendingForget(), true)

  const suppressed = await client.forget({ id: `synthetic-memory-${eventId}`, eventId, chat: owner })
  assert.equal(suppressed.error, 'FORGET_CANCELLED')
  assert.equal(inner.forgetIntentCalls, 1)

  const released = client.offline._outbox.releaseClaim(eventId, { claimId: claim.claimId, token: claim.token })
  assert.equal(released.ok, true)
  const retried = await client.cancelForget({ eventId, chat: owner })
  assert.equal(retried.ok, true, JSON.stringify(retried))
  assert.equal(client.offline._outbox.stats().pending, 0)
  assert.equal(client.hasPendingForget(), false)
})

test('flush 在 claim 后发现 Core 已取消：只带 token ack，不重新登记或提交', async () => {
  const files = workspace('pre-cancelled')
  const inner = makeInner()
  const client = openClient(inner, files)
  const eventId = 'synthetic-event-pre-cancelled'
  await queueForget(client, eventId)
  const coreCancel = await inner.forgetCancel({ eventId })
  assert.equal(coreCancel.ok, true)

  const flushed = await client.flushOutbox()
  assert.equal(flushed.attempted, 1)
  assert.equal(flushed.acked, 1)
  assert.equal(flushed.cancelled, 1)
  assert.equal(flushed.failed, 0)
  assert.equal(inner.forgetCalls, 0)
  assert.equal(inner.forgetIntentCalls, 1)
  assert.equal(client.offline._outbox.stats().pending, 0)
  assert.equal(client.hasPendingForget(), false)
})

test('同一 eventId 并发取消幂等，状态目标不一致则保持 claim 与屏障', async () => {
  {
    const files = workspace('concurrent-cancel')
    const inner = makeInner()
    const client = openClient(inner, files)
    const eventId = 'synthetic-event-concurrent-cancel'
    await queueForget(client, eventId)
    const results = await Promise.all([
      client.cancelForget({ eventId, chat: owner }),
      client.cancelForget({ eventId, chat: owner }),
    ])
    assert.equal(results.every((result) => result.ok && result.cancelled), true)
    assert.equal(inner.forgetCancelCalls, 2)
    assert.equal(client.offline._outbox.stats().pending, 0)
    assert.equal(client.hasPendingForget(), false)
  }

  {
    const files = workspace('status-mismatch')
    const inner = makeInner()
    const client = openClient(inner, files)
    const eventId = 'synthetic-event-status-mismatch'
    await queueForget(client, eventId)
    inner.statusTargetOverride = 'synthetic-other-target'
    const flushed = await client.flushOutbox()
    assert.equal(flushed.attempted, 1)
    assert.equal(flushed.acked, 0)
    assert.equal(flushed.lastError, 'FORGET_STATUS_TARGET_MISMATCH')
    assert.equal(inner.forgetCalls, 0)
    assert.equal(client.offline._outbox.stats().pending, 1)
    assert.equal(client.hasPendingForget(), true)
  }
})
