import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createResilientClient } from '../src/features/offline/resilient-client.mjs'
import { createIdentityResolver } from '../src/identity-scope.js'

const OWNER_QQ = '91001'
const owner = { kind: 'private', userId: OWNER_QQ, chatId: `private:${OWNER_QQ}` }
const resolveIdentityScope = createIdentityResolver(() => ({ ownerQQ: OWNER_QQ }))

function makeInner() {
  const statuses = new Map()
  let reads = 0
  let tamperReceipt = false
  const inner = {
    statuses,
    get reads() { return reads },
    set tamperReceipt(value) { tamperReceipt = value },
    async fetchWithTimeout() { reads++; return { ok: true, data: { ok: true, noteText: 'synthetic-note' } } },
    async forgetIntent({ id, eventId, targetType = 'memory' }) {
      if (!statuses.has(eventId)) statuses.set(eventId, { eventId, targetId: id, targetType, state: 'pending' })
      return { ok: true, data: { ok: true, eventId, id: statuses.get(eventId).targetId, targetType } }
    },
    async forget({ id, eventId, targetType = 'memory' }) {
      const tombstoneId = `tomb-${eventId}`
      statuses.set(eventId, { eventId, targetId: id, targetType, state: 'confirmed', tombstoneId, memoryStatus: 'forgotten', verified: true })
      return {
        ok: true,
        data: {
          ok: true, id, status: 'forgotten', tombstoneId,
          receipt: { receiptVersion: 2, issuer: 'memory-core', operation: 'forget', status: 'forgotten', eventId, targetId: id, targetType, tombstoneId },
        },
      }
    },
    async forgetCancel({ eventId }) {
      const status = statuses.get(eventId)
      if (!status) return { ok: false, status: 404, data: { ok: false, error: 'NOT_FOUND' } }
      status.state = 'cancelled'
      return { ok: true, data: { ok: true, cancelled: true, eventId, targetId: status.targetId, targetType: status.targetType } }
    },
    async forgetStatus({ eventId }) {
      const status = statuses.get(eventId)
      if (!status) return { ok: true, data: { ok: true, found: false, eventId, pending: null, tombstone: null, memoryStatus: null, verified: false } }
      return {
        ok: true,
        data: {
          ok: true, found: true, eventId, memoryStatus: status.memoryStatus || null, verified: status.verified === true,
          pending: { eventId, targetId: status.targetId, targetType: status.targetType, state: status.state, tombstoneId: status.tombstoneId || '' },
          tombstone: status.tombstoneId ? { id: status.tombstoneId, target_id: status.targetId, target_type: status.targetType } : null,
        },
      }
    },
    async verifyForgetReceipt({ eventId, targetId, targetType = 'memory' }) {
      const status = (await inner.forgetStatus({ eventId })).data
      if (tamperReceipt || !status.found || !status.verified || status.pending.targetId !== String(targetId) || status.pending.targetType !== targetType) return { ok: false }
      return {
        ok: true,
        receipt: {
          receiptVersion: 2, issuer: 'memory-core', operation: 'forget', status: 'forgotten', eventId,
          targetId: String(targetId), targetType, tombstoneId: status.tombstone.id,
          memoryStatus: status.memoryStatus, pendingState: status.pending.state, tombstone: status.tombstone,
        },
      }
    },
    async retryForget({ eventId }) { return { ok: true, data: { ok: true, reset: 1, found: statuses.has(eventId), eventId } } },
    async getPacts() { reads++; return { ok: true, data: { ok: true, pacts: [] } } },
  }
  return inner
}

test('本地遗忘屏障跨进程合并不丢条目，读取门禁与严格墓碑核验生效', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'forget-barrier-concurrency-'))
  const files = {
    outbox: join(dir, 'outbox.jsonl'),
    cache: join(dir, 'continuity.json'),
    barrier: join(dir, 'forget-barrier.json'),
  }
  const inner = makeInner()
  const open = () => createResilientClient({ inner, outboxFile: files.outbox, cacheFile: files.cache, forgetBarrierFile: files.barrier, autoFlush: false, resolveIdentityScope })
  try {
    const first = open()
    const second = open()
    await Promise.all([
      first.forget({ id: 'synthetic-memory-a', eventId: 'synthetic-event-a', chat: owner }),
      second.forget({ id: 'synthetic-memory-b', eventId: 'synthetic-event-b', chat: owner }),
    ])
    const entries = JSON.parse(readFileSync(files.barrier, 'utf8')).entries
    assert.deepEqual(entries.map((entry) => entry.eventId).sort(), ['synthetic-event-a', 'synthetic-event-b'])
    assert.deepEqual(first.pendingForgetIds().sort(), ['synthetic-event-a', 'synthetic-event-b'])
    assert.deepEqual(second.pendingForgetIds().sort(), ['synthetic-event-a', 'synthetic-event-b'])

    const readsBefore = inner.reads
    assert.equal((await first.search({ query: 'synthetic', requester: owner })).status, 423)
    assert.equal((await first.contextPack(owner)).status, 423)
    assert.equal((await first.getContinuityNote(owner)).status, 423)
    assert.equal((await first.getPacts()).status, 423)
    assert.equal(inner.reads, readsBefore, '屏障生效时不得访问网络或离线缓存')

    const cancelled = await first.cancelForget({ eventId: 'synthetic-event-a', chat: owner })
    assert.equal(cancelled.ok, true)
    assert.deepEqual(second.pendingForgetIds(), ['synthetic-event-b'])

    const flushed = await second.flushOutbox()
    assert.equal(flushed.acked, 1)
    assert.equal(first.hasPendingForget(), false)
    const confirmed = JSON.parse(readFileSync(files.barrier, 'utf8')).entries.find((entry) => entry.eventId === 'synthetic-event-b')
    assert.equal(confirmed.state, 'confirmed')
    assert.equal(confirmed.tombstoneId, 'tomb-synthetic-event-b')

    await first.forget({ id: 'synthetic-memory-c', eventId: 'synthetic-event-c', chat: owner })
    inner.tamperReceipt = true
    const rejected = await first.flushOutbox()
    assert.equal(rejected.acked, 0)
    assert.equal(first.hasPendingForget(), true)
    assert.equal(first.pendingForgetIds().includes('synthetic-event-c'), true)
    inner.tamperReceipt = false
    const recovered = await first.retryForget({ eventId: 'synthetic-event-c' })
    assert.equal(recovered.confirmed, true)
    assert.equal(first.hasPendingForget(), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
