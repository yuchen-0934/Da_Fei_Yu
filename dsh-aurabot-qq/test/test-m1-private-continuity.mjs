import assert from 'node:assert/strict'
import { createResilientClient } from '../src/features/offline/resilient-client.mjs'
import { runCommand } from '../src/chat/commands.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOfflineContinuity } from '../src/features/offline/offline-continuity.mjs'
import { createMemoryCoreAdapter } from '../src/features/memory-core-adapter.js'
import { createIdentityResolver } from '../src/identity-scope.js'

const dir = mkdtempSync(join(tmpdir(), 'm1-private-continuity-'))
const canary = 'CANARY_PRIVATE_OWNER_001'
const owner = { kind: 'private', chatId: 'private:10001', userId: '10001' }
const friend = { kind: 'private', chatId: 'private:10002', userId: '10002' }
const other = { kind: 'private', chatId: 'private:10003', userId: '10003' }
const group = { kind: 'group', chatId: 'group:10004', groupId: '10004', userId: '10001' }
const resolveIdentityScope = createIdentityResolver(() => ({ ownerQQ: owner.userId }))
let status = 200
let clock = 1000
const client = {
  async fetchWithTimeout(_path, _method, _body, requester) {
    if (status !== 200) return { ok: false, status, error: status === 0 ? 'TIMEOUT' : 'AUTH' }
    const noteText = requester.chatId === owner.chatId ? canary : requester.chatId
    return { ok: true, data: { noteText } }
  },
}
const open = () => createOfflineContinuity({
  client, outboxFile: join(dir, 'outbox.jsonl'), cacheFile: join(dir, 'continuity.json'),
  now: () => clock, staleMs: 100, resolveIdentityScope,
})
try {
  let continuity = open()
  assert.equal((await continuity.getContinuityNote(owner)).noteText, canary)
  assert.equal((await continuity.getContinuityNote(friend)).noteText, friend.chatId)
  status = 0
  continuity = open()
  assert.equal((await continuity.getContinuityNote(owner)).noteText, canary)
  assert.equal((await continuity.getContinuityNote(friend)).noteText, friend.chatId)
  assert.equal((await continuity.getContinuityNote(group)).noteText, null)
  assert.equal((await continuity.getContinuityNote(other)).noteText, null)
  status = 403
  assert.equal((await continuity.getContinuityNote(owner)).noteText, null)
  status = 0
  assert.equal((await open().getContinuityNote(owner)).noteText, null)
  clock += 100
  assert.equal((await continuity.getContinuityNote(friend)).noteText, null)

  const calls = []
  const adapter = createMemoryCoreAdapter({ resolveIdentityScope, getConfig: () => ({ ownerQQ: owner.userId }), client: {
    contextPack: async () => ({ ok: false }),
    getAgencyStatus: async () => ({ ok: false }),
    getContinuityNote: async (requester) => ({ ok: true, data: await continuity.getContinuityNote(requester) }),
    search: async (args) => { calls.push(args); return { ok: true, data: { hits: [] } } },
  } })
  for (const chat of [owner, friend, group]) {
    await adapter.recall('test', { chat })
    assert.equal(calls.at(-1).requester.chatId, chat.chatId)
    assert.equal(calls.at(-1).requester.kind, chat.kind)
    assert.equal(calls.at(-1).requester.groupId, chat.groupId || null)
  }
  assert.ok(!(await adapter.contextFor(group, 'synthetic-group')).includes(canary))
  assert.ok(!adapter.contextForSync(group, 'synthetic-group').includes(canary))
  console.log('M1 continuity scope, restart, expiry, authorization, and requester forwarding passed')
} finally {
  rmSync(dir, { recursive: true, force: true })
}


const replayDir = mkdtempSync(join(tmpdir(), 'm1-outbox-'))
try {
  const requests = []
  let online = false
  const inner = {
    async fetchWithTimeout(path, _method, body) {
      if (!online) return { ok: false, status: 0, error: 'TIMEOUT' }
      requests.push({ path, body })
      if (path === '/v1/propose') {
        return { ok: true, data: { ok: true, status: 'pending',
          receipt: { operation: 'propose', status: 'pending', eventId: body.eventId, targetId: 'fixture-proposal' } } }
      }
      return { ok: true, data: { ok: true } }
    },
  }
  const openClient = () => createResilientClient({
    inner, outboxFile: join(replayDir, 'pending.jsonl'), cacheFile: join(replayDir, 'notes.json'),
    autoFlush: false, resolveIdentityScope,
  })
  let writer = openClient()
  const queued = await writer.propose({
    eventId: 'stable-test-event', text: 'synthetic write', kind: 'fact', chat: owner, isOwnerExplicit: true,
  })
  assert.equal(queued.data.state, 'PERSISTED_LOCAL')
  assert.equal(queued.data.syncState, 'SYNC_PENDING')
  assert.equal((await writer.flushOutbox()).acked, 0)
  writer = openClient()
  online = true
  assert.equal((await writer.flushOutbox()).acked, 2)
  assert.equal(requests[1].body.eventId, 'stable-test-event')
  assert.equal(requests[1].body.isOwnerExplicit, true)
  assert.equal((await openClient().flushOutbox()).attempted, 0)

  const rememberCalls = []
  const remember = (result) => runCommand({ name: 'remember', arg: 'synthetic' }, owner, {
    getConfig: () => ({ ownerQQ: owner.userId }),
    memory: {
      addEvent: async (payload) => { rememberCalls.push(payload); return result },
      add: async () => { throw new Error('/remember 不得调用直接长期记忆写入') },
    },
  })
  assert.match(await remember(queued.data), /待同步.*L1/)
  assert.match(await remember({ ok: true, status: 'pending' }), /L1.*等待 Core/)
  assert.match(await remember({ ok: true }), /L1.*Core 后续决定/)
  assert.match(await remember({ ok: false, state: 'FAILED' }), /没有记上/)
  assert.equal(rememberCalls.length, 4)
  assert.ok(rememberCalls.every((payload) => payload.text === 'synthetic' && payload.chat === owner))
  console.log('M1 synthetic Outbox reconnect, restart, ack and L1 remember receipts passed')
} finally {
  rmSync(replayDir, { recursive: true, force: true })
}
