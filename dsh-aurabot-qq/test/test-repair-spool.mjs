import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DELIVERY_STATUS,
  InboundDedupManager,
  InboundSpoolManager,
  SPOOL_STATUS,
} from '../src/chat/spool.js'

const log = { info() {}, warn() {}, error() {}, debug() {} }
const root = mkdtempSync(join(tmpdir(), 'repair-spool-'))

function paths(name) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  return {
    dir,
    spool: join(dir, 'inbound.jsonl'),
    dedup: join(dir, 'inbound-dedup.json'),
  }
}

function open({ spool, dedup }) {
  return new InboundSpoolManager({
    filePath: spool,
    dedup: new InboundDedupManager({ filePath: dedup, log }),
    log,
  })
}

function event(messageId, time = Date.now()) {
  return {
    post_type: 'message',
    message_type: 'private',
    user_id: 91001,
    message_id: messageId,
    time: Math.floor(time / 1000),
    raw_message: 'synthetic-message',
  }
}

function records(file) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
}

test('Spool 三态终态冻结，delivery_status 与重启恢复一致', async () => {
  const p = paths('terminal')
  const spool = open(p)
  const unknownKey = 'private:91001:unknown'
  const completedKey = 'private:91001:completed'
  const failedKey = 'private:91001:failed'

  await spool.appendMessage(event('unknown'))
  assert.equal(await spool.markDispatched(unknownKey), true)
  assert.equal(await spool.markDeliveryUnknown(unknownKey, 'SYNTHETIC_LOST_RECEIPT'), true)
  assert.equal(spool.entries.get(unknownKey).delivery_status, DELIVERY_STATUS.UNKNOWN)
  assert.equal(await spool.markCompleted(unknownKey), false)
  assert.equal(await spool.markFailed(unknownKey, 'late-failure'), false)
  assert.equal(await spool.markDispatched(unknownKey), false)
  assert.equal(await spool.markDeliveryUnknown(unknownKey, 'late-unknown'), false)

  await spool.appendMessage(event('completed'))
  assert.equal(await spool.markCompleted(completedKey), true)
  assert.equal(spool.entries.get(completedKey).delivery_status, DELIVERY_STATUS.DELIVERED)
  assert.equal(await spool.markFailed(completedKey, 'late-failure'), false)
  assert.equal(await spool.markDeliveryUnknown(completedKey, 'late-unknown'), false)
  assert.equal(await spool.markDispatched(completedKey), false)

  await spool.appendMessage(event('failed'))
  assert.equal(await spool.markFailed(failedKey, 'SYNTHETIC_PRE_SEND_REJECTION'), true)
  assert.equal(spool.entries.get(failedKey).delivery_status, DELIVERY_STATUS.FAILED)
  assert.equal(await spool.markCompleted(failedKey), false)
  assert.equal(await spool.markDeliveryUnknown(failedKey, 'late-unknown'), false)
  assert.equal(await spool.appendMessage(event('failed')), null)
  assert.equal(spool.entries.get(failedKey).status, SPOOL_STATUS.FAILED)

  await spool._writeQueue
  const restarted = open(p)
  await restarted._writeQueue
  assert.equal(restarted.entries.get(unknownKey).status, SPOOL_STATUS.DELIVERY_UNKNOWN)
  assert.equal(restarted.entries.get(unknownKey).delivery_status, DELIVERY_STATUS.UNKNOWN)
  assert.equal(restarted.entries.get(completedKey).status, SPOOL_STATUS.COMPLETED)
  assert.equal(restarted.entries.get(completedKey).delivery_status, DELIVERY_STATUS.DELIVERED)
  assert.equal(restarted.entries.get(failedKey).status, SPOOL_STATUS.FAILED)
  assert.equal(restarted.entries.get(failedKey).delivery_status, DELIVERY_STATUS.FAILED)
  assert.equal(restarted.dedup.has(completedKey), true)
  assert.equal(restarted.dedup.has(unknownKey), false)
  assert.equal(restarted.dedup.has(failedKey), false)
  assert.deepEqual(restarted.getPendingEntries(), [])
  assert.deepEqual(restarted.getDeliveryUnknownEntries().map((entry) => entry.key), [unknownKey])
})

test('Spool 启动对账将 dispatched 收敛为 unknown，并忽略所有状态回退', async () => {
  const p = paths('reconcile')
  const lines = [
    { key: 'private:91001:a', status: 'pending', time: 1 },
    { key: 'private:91001:a', status: 'dispatched', time: 2 },
    { key: 'private:91001:a', status: 'pending', time: 3 },
    { key: 'private:91001:b', status: 'completed', delivery_status: 'unknown', time: 4 },
    { key: 'private:91001:b', status: 'failed', time: 5 },
    { key: 'private:91001:c', status: 'failed', time: 6 },
    { key: 'private:91001:c', status: 'completed', time: 7 },
    { key: 'private:91001:d', status: 'delivery_unknown', time: 8 },
    { key: 'private:91001:d', status: 'dispatched', time: 9 },
  ]
  const warnings = []
  writeFileSync(p.spool, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n{"key":"private:91001:broken","raw_message":"synthetic-private-secret"`, 'utf8')

  const spool = new InboundSpoolManager({
    filePath: p.spool,
    dedup: new InboundDedupManager({ filePath: p.dedup, log }),
    log: { ...log, warn: (message) => warnings.push(message) },
  })
  await spool._writeQueue

  assert.equal(spool.entries.get('private:91001:a').status, SPOOL_STATUS.DELIVERY_UNKNOWN)
  assert.equal(spool.entries.get('private:91001:a').delivery_status, DELIVERY_STATUS.UNKNOWN)
  assert.equal(spool.entries.get('private:91001:a').reason, 'STARTUP_DISPATCHED_UNCONFIRMED')
  assert.equal(spool.entries.get('private:91001:b').status, SPOOL_STATUS.COMPLETED)
  assert.equal(spool.entries.get('private:91001:b').delivery_status, DELIVERY_STATUS.DELIVERED)
  assert.equal(spool.entries.get('private:91001:c').status, SPOOL_STATUS.FAILED)
  assert.equal(spool.entries.get('private:91001:d').status, SPOOL_STATUS.DELIVERY_UNKNOWN)
  assert.equal(spool.dedup.has('private:91001:b'), true)
  assert.equal(spool.dedup.has('private:91001:a'), false)
  assert.equal(spool.dedup.has('private:91001:c'), false)
  assert.equal(warnings.some((message) => message.includes('synthetic-private-secret')), false)
  assert.equal(readFileSync(p.spool, 'utf8').split('\n').filter((line) => line.trim()).some((line) => {
    try {
      const record = JSON.parse(line)
      return record.key === 'private:91001:a' && record.status === 'delivery_unknown'
    } catch {
      return false
    }
  }), true)

  const restarted = open(p)
  await restarted._writeQueue
  assert.equal(restarted.entries.get('private:91001:a').status, SPOOL_STATUS.DELIVERY_UNKNOWN)
  assert.equal(restarted.entries.get('private:91001:b').status, SPOOL_STATUS.COMPLETED)
  assert.equal(restarted.entries.get('private:91001:c').status, SPOOL_STATUS.FAILED)
  assert.equal(restarted.entries.get('private:91001:d').status, SPOOL_STATUS.DELIVERY_UNKNOWN)
})

test('Spool 过期 pending 是 failed 而非 delivered，压缩保留 unknown/pending/dispatched', async () => {
  const p = paths('stale-compact')
  const spool = open(p)
  const old = Date.now() - 60_000
  await spool.appendMessage(event('stale', old))
  assert.deepEqual(spool.getPendingEntries(10), [])
  await spool._writeQueue
  assert.equal(spool.entries.get('private:91001:stale').status, SPOOL_STATUS.FAILED)
  assert.equal(spool.entries.get('private:91001:stale').delivery_status, DELIVERY_STATUS.FAILED)
  assert.equal(spool.dedup.has('private:91001:stale'), false)

  await spool.appendMessage(event('unknown'))
  await spool.markDeliveryUnknown('private:91001:unknown', 'SYNTHETIC_LOST_RECEIPT')
  await spool.appendMessage(event('pending'))
  await spool.appendMessage(event('dispatched'))
  await spool.markDispatched('private:91001:dispatched')
  for (let i = 0; i < 105; i++) {
    const id = `settled-${i}`
    await spool.appendMessage(event(id, Date.now() - 200_000 + i))
    await spool.markCompleted(`private:91001:${id}`)
  }

  await spool.compact()
  const compacted = records(p.spool)
  assert.equal(compacted.some((record) => record.key === 'private:91001:unknown' && record.status === 'delivery_unknown'), true)
  assert.equal(compacted.some((record) => record.key === 'private:91001:pending' && record.status === 'pending'), true)
  assert.equal(compacted.some((record) => record.key === 'private:91001:dispatched' && record.status === 'dispatched'), true)
  assert.equal(compacted.filter((record) => record.status === 'completed').length, 100)
  assert.equal(compacted.filter((record) => record.status === 'completed' || record.status === 'failed').length, 100)
  assert.equal(compacted.some((record) => record.key === 'private:91001:settled-0'), false)
  assert.equal(compacted.some((record) => record.key === 'private:91001:settled-104'), true)
})

test('Spool 写入失败回滚内存终态且不登记 completed 去重', async () => {
  const p = paths('transition-write-failure')
  const spool = open(p)
  const key = 'private:91001:write-failure'
  await spool.appendMessage(event('write-failure'))
  await spool.markDispatched(key)

  const backup = join(p.dir, 'spool.backup')
  const obstruction = join(p.dir, 'spool-obstruction')
  renameSync(p.spool, backup)
  mkdirSync(p.spool)
  await assert.rejects(spool.markCompleted(key), /EISDIR|EPERM/)
  assert.equal(spool.entries.get(key).status, SPOOL_STATUS.DISPATCHED)
  assert.equal(spool.dedup.has(key), false)

  renameSync(p.spool, obstruction)
  renameSync(backup, p.spool)
  assert.equal(await spool.markCompleted(key), true)
  assert.equal(spool.entries.get(key).status, SPOOL_STATUS.COMPLETED)
  assert.equal(spool.dedup.has(key), true)
})

test('Spool append 落盘失败不留内存索引，并发重复 append 只写一条', async () => {
  const p = paths('append-idempotency')
  const obstruction = join(p.dir, 'parent-is-file')
  writeFileSync(obstruction, 'synthetic', 'utf8')
  const blockedSpool = join(obstruction, 'inbound.jsonl')
  const blocked = new InboundSpoolManager({
    filePath: blockedSpool,
    dedup: new InboundDedupManager({ filePath: p.dedup, log }),
    log,
  })
  await assert.rejects(blocked.appendMessage(event('blocked')), /EEXIST|ENOTDIR/)
  assert.equal(blocked.entries.size, 0)

  const moved = join(p.dir, 'parent-file-moved')
  renameSync(obstruction, moved)
  mkdirSync(obstruction)
  const same = event('blocked')
  const recovered = await blocked.appendMessage(same)
  assert.equal(recovered.status, SPOOL_STATUS.PENDING)
  assert.equal(records(blockedSpool).length, 1)

  const results = await Promise.all(Array.from({ length: 5 }, () => blocked.appendMessage(event('concurrent'))))
  assert.equal(results.filter(Boolean).length, 1)
  assert.equal(results.filter((result) => result === null).length, 4)
  assert.equal(records(blockedSpool).filter((record) => record.key === 'private:91001:concurrent').length, 1)
})
