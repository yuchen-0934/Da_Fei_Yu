import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Outbox } from '../src/features/offline/outbox.mjs'

const CHILD = fileURLToPath(new URL('./fixtures/outbox-concurrency-child.mjs', import.meta.url))

function child(file, mode, id = '', payload = {}) {
  const proc = fork(CHILD, [file, mode, id, JSON.stringify(payload)], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  const messages = []
  proc.on('message', (message) => messages.push(message))
  const exited = new Promise((done, reject) => {
    proc.on('error', reject)
    proc.on('exit', (code) => done(code))
  })
  return { proc, messages, exited }
}

async function ready(handle) {
  for (let i = 0; i < 200; i++) {
    if (handle.messages.some((message) => message.ready)) return
    await new Promise((done) => setTimeout(done, 10))
  }
  throw new Error('child not ready')
}

test('多进程旧实例并发写入与 compact 不丢失已 fsync 事件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qq-outbox-concurrent-'))
  const file = resolve(dir, 'outbox.jsonl')
  try {
    const compactor = child(file, 'compactor')
    const writers = Array.from({ length: 4 }, (_, index) => child(file, 'writer', `event_${index}`, { text: `synthetic_${index}` }))
    await Promise.all([compactor, ...writers].map(ready))
    compactor.proc.send({ type: 'go' })
    writers.forEach((writer, index) => writer.proc.send({ type: 'go', ts: index + 1 }))
    const results = await Promise.all(writers.map(async (writer) => ({ code: await writer.exited, messages: writer.messages })))
    assert.equal((await compactor.exited), 0)
    for (const result of results) {
      assert.equal(result.code, 0)
      assert.equal(result.messages.find((message) => message.type === 'result')?.result.ok, true)
    }
    const restored = new Outbox({ file })
    assert.deepEqual(restored.pending().map((event) => event.id).sort(), ['event_0', 'event_1', 'event_2', 'event_3'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('同 eventId 并发只接受一个载荷，冲突方不得收到 durable 成功', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qq-outbox-conflict-'))
  const file = resolve(dir, 'outbox.jsonl')
  try {
    const writers = [child(file, 'writer', 'same_event', { text: 'a' }), child(file, 'writer', 'same_event', { text: 'b' })]
    await Promise.all(writers.map(ready))
    writers.forEach((writer) => writer.proc.send({ type: 'go', ts: 1 }))
    const outcomes = await Promise.all(writers.map(async (writer) => ({
      code: await writer.exited,
      result: writer.messages.find((message) => message.type === 'result')?.result,
    })))
    assert.equal(outcomes.filter((outcome) => outcome.result?.ok).length, 1)
    assert.equal(outcomes.filter((outcome) => outcome.result?.conflict).length, 1)
    assert.equal(new Outbox({ file }).pending().length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('claim 排他、租约重取与旧 token fencing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qq-outbox-claim-'))
  const file = resolve(dir, 'outbox.jsonl')
  try {
    const first = new Outbox({ file })
    const second = new Outbox({ file })
    first.enqueue({ id: 'claimed_event', type: 'chat_message', ts: 1, payload: { text: 'synthetic' } })
    const claim1 = first.claimNext({ leaseMs: 80 })
    assert.equal(claim1.ok, true)
    assert.equal(claim1.event.id, 'claimed_event')
    const blocked = second.claimNext({ leaseMs: 80 })
    assert.equal(blocked.ok, true)
    assert.equal(blocked.event, null)
    assert.equal(second.ack(claim1.event.id, { claimId: claim1.claimId, token: 'wrong' }).ok, false)
    await new Promise((done) => setTimeout(done, 150))
    const claim2 = second.claimNext({ leaseMs: 1000 })
    assert.equal(claim2.ok, true)
    assert.notEqual(claim2.claimId, claim1.claimId)
    assert.equal(first.ack(claim1.event.id, { claimId: claim1.claimId, token: claim1.token }).ok, false)
    assert.equal(second.ack(claim2.event.id, { claimId: claim2.claimId, token: claim2.token }).ok, true)
    assert.equal(new Outbox({ file }).pending().length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('崩溃半行在隔离后修复，后续成功入队重启后仍可解析', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qq-outbox-tail-'))
  const file = resolve(dir, 'outbox.jsonl')
  const corrupt = file + '.corrupt'
  try {
    writeFileSync(file, '{"v":1,"kind":"event"', 'utf8')
    const outbox = new Outbox({ file })
    assert.match(readFileSync(corrupt, 'utf8'), /"kind":"event"/)
    assert.equal(outbox.enqueue({ id: 'after_crash', type: 'chat_message', ts: 1, payload: { text: 'synthetic' } }).ok, true)
    const restored = new Outbox({ file })
    assert.deepEqual(restored.pending().map((event) => event.id), ['after_crash'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('重试计数在锁内基于最新状态递增并按阈值隔离', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qq-outbox-retry-'))
  const file = resolve(dir, 'outbox.jsonl')
  try {
    const first = new Outbox({ file })
    const stale = new Outbox({ file })
    first.enqueue({ id: 'retry_event', type: 'chat_message', ts: 1, payload: { text: 'synthetic' } })
    assert.equal(first.markRetry('retry_event', 'one', { maxAttempts: 2 }).attempts, 1)
    const second = stale.markRetry('retry_event', 'two', { maxAttempts: 2 })
    assert.equal(second.attempts, 2)
    assert.equal(second.quarantined, true)
    assert.equal(new Outbox({ file }).deliverable().length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
