import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../src/db.js'
import { createStore } from '../src/store.js'
import { createTraitsManager, TRAIT_CATEGORIES } from '../src/traits.js'
import { evaluateInShadow } from '../src/shadow.js'
import { applySyncEvents, pullSyncEvents } from '../src/sync-ledger.js'
import { backfillLegacyEvidence, restoreAnchorTraitsIfVerified } from '../src/backfill-legacy-evidence.mjs'

function makeEnv(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const dbPath = path.join(dir, 'memory-core.db')
  const db = openDb(dbPath)
  const cfg = {
    identityId: 'test-core-node',
    ownerQQ: '10000001',
    callers: {
      'qq-plugin': {
        token: 'tok-qq',
        base: 'channel',
        perms: ['search', 'propose', 'event', 'update', 'archive', 'forget:apply', 'forget:cancel', 'confirm:approve', 'confirm:auto', 'audit:self', 'context:read'],
      },
      admin: { token: 'tok-admin', base: 'admin', perms: ['*'] },
    },
  }
  const store = createStore({ db, cfg })
  return { dir, db, cfg, store, cleanup: () => { try { db.close() } catch {}; try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} } }
}

const qqCaller = { name: 'qq-plugin', base: 'channel', perms: new Set(['search', 'propose', 'event', 'update', 'archive', 'forget:apply', 'forget:cancel', 'confirm:approve', 'confirm:auto', 'audit:self', 'context:read']) }
const adminCaller = { name: 'admin', base: 'admin', perms: new Set(['*']) }
const ownerChat = { kind: 'private', userId: '10000001', chatId: 'private:10000001' }

test('F-02: pre-archive intent -> archive -> approveForget -> full chain tombstones', () => {
  const { db, store, cleanup } = makeEnv('f02-')
  try {
    store.appendEvent({ caller: qqCaller, body: { event: 'tool_remember', ref: 'tool/private:10000001', text: '老爹喜欢喝乌龙茶', chat: ownerChat } })
    const p1 = store.propose({ caller: qqCaller, body: { text: '老爹喜欢喝乌龙茶', kind: 'fact', namespace: 'owner', visibility: 'PRIVATE_OWNER', evidence: [{ kind: 'tool_remember', ref: 'tool/private:10000001', ts: Date.now() }], chat: ownerChat } })
    assert.equal(p1.ok, true, JSON.stringify(p1))
    const c1 = store.confirm({ caller: adminCaller, body: { id: p1.id, decision: 'APPROVE_NEW' } })
    assert.equal(c1.ok, true, JSON.stringify(c1))
    const memId = c1.memoryId || c1.id || p1.memoryId || p1.id

    const intent = store.registerForgetIntent({ caller: qqCaller, body: { id: memId, eventId: 'evt-f02-1', reason: 'user-forget', chat: ownerChat } })
    assert.equal(intent.ok, true)

    const arch = store.archive({ caller: qqCaller, body: { id: memId, chat: ownerChat, reason: 'auto-archive' } })
    assert.equal(arch.ok, true)

    const app = store.forget({ caller: adminCaller, body: { id: memId, action: 'approve', eventId: 'evt-f02-1', reason: 'approve-after-archive' } })
    assert.equal(app.ok, true)
    assert.equal(app.status, 'forgotten')

    const dup = store.forget({ caller: adminCaller, body: { id: memId, action: 'approve', eventId: 'evt-f02-1', reason: 'approve-after-archive' } })
    assert.equal(dup.ok, true, JSON.stringify(dup))
    assert.equal(dup.duplicate, true)

    const tomb = db.prepare('SELECT id FROM tombstones WHERE target_id = ?').get(memId)
    assert.ok(tomb)
  } finally {
    cleanup()
  }
})

test('F-03: /v1/unarchive archived->active, blocks tombstones, syncs to replica', () => {
  const primary = makeEnv('f03-pri-')
  const replica = makeEnv('f03-rep-')
  try {
    primary.store.appendEvent({ caller: qqCaller, body: { event: 'tool_remember', ref: 'tool/private:10000001', text: '老爹养了一只橘猫', chat: ownerChat } })
    const p1 = primary.store.propose({ caller: qqCaller, body: { text: '老爹养了一只橘猫', kind: 'fact', namespace: 'owner', visibility: 'PRIVATE_OWNER', evidence: [{ kind: 'tool_remember', ref: 'tool/private:10000001', ts: Date.now() }], chat: ownerChat } })
    assert.equal(p1.ok, true, JSON.stringify(p1))
    const c1 = primary.store.confirm({ caller: adminCaller, body: { id: p1.id, decision: 'APPROVE_NEW' } })
    assert.equal(c1.ok, true, JSON.stringify(c1))
    const memId = c1.memoryId || c1.id || p1.memoryId || p1.id

    // Archive it
    const arch = primary.store.archive({ caller: qqCaller, body: { id: memId, chat: ownerChat } })
    assert.equal(arch.ok, true)

    // Unarchive it
    const unarch = primary.store.unarchive({ caller: qqCaller, body: { id: memId, chat: ownerChat, reason: 'needed-again' } })
    assert.equal(unarch.ok, true)
    assert.equal(unarch.status, 'active')

    // Unarchiving active again -> 409
    const unarchActive = primary.store.unarchive({ caller: qqCaller, body: { id: memId, chat: ownerChat } })
    assert.equal(unarchActive.ok, false)
    assert.equal(unarchActive.http, 409)

    // Sync to replica and verify active on replica
    const { events } = pullSyncEvents(primary.db, { fromSeq: 0, limit: 100 })
    const applied = applySyncEvents(replica.db, events)
    assert.equal(applied.ok, true)
    const repRow = replica.db.prepare('SELECT status FROM memories WHERE id = ?').get(memId)
    assert.equal(repRow.status, 'active')

    // Tombstoned memory cannot be unarchived
    primary.store.forget({ caller: adminCaller, body: { id: memId, action: 'approve', reason: 'forget-it' } })
    const unarchTomb = primary.store.unarchive({ caller: qqCaller, body: { id: memId, chat: ownerChat } })
    assert.equal(unarchTomb.ok, false)
    assert.equal(unarchTomb.http, 403)
  } finally {
    primary.cleanup()
    replica.cleanup()
  }
})

test('F-04: backfillLegacyEvidence links real evidence and marks unresolved without fabricating', () => {
  const { db, cleanup } = makeEnv('f04-')
  try {
    const now = 1794300000000
    db.prepare(`INSERT INTO evidence (id, kind, ref, chat_id, speaker, text, occurred_at, captured_at)
      VALUES ('ev-real-1', 'chatline', 'chatlog/2026-11-10.jsonl#1', 'private:10000001', 'owner', '石家庄那趟回来', ?, ?)`).run(now, now)
    db.prepare(`INSERT INTO memories (id, seq, text, kind, namespace, origin, source, chat_id, occurred_at, status, retention_class, evidence_json, event_id, created_at, updated_at)
      VALUES ('mem-has-ev', 1, '老大去了石家庄', 'fact', 'owner', 'legacy', 'auto', 'private:10000001', ?, 'active', 'P1', '[]', 'ev-real-1', ?, ?)`).run(now - 1000, now, now)
    db.prepare(`INSERT INTO memories (id, seq, text, kind, namespace, origin, source, chat_id, occurred_at, status, retention_class, evidence_json, created_at, updated_at)
      VALUES ('mem-no-ev', 2, '无法溯源的存量记忆', 'fact', 'owner', 'legacy', 'panel', '', ?, 'active', 'P1', '[]', ?, ?)`).run(now - 50000000, now, now)

    const res = backfillLegacyEvidence(db, { now, apply: true })
    assert.equal(res.matched.length, 1)
    assert.equal(res.matched[0].id, 'mem-has-ev')
    assert.equal(res.unresolved.length, 1)
    assert.equal(res.unresolved[0].id, 'mem-no-ev')

    const m1 = db.prepare('SELECT evidence_json FROM memories WHERE id = ?').get('mem-has-ev')
    assert.ok(JSON.parse(m1.evidence_json)[0].id === 'ev-real-1')
    const m2 = db.prepare('SELECT evidence_json FROM memories WHERE id = ?').get('mem-no-ev')
    assert.equal(m2.evidence_json, '[]')
  } finally {
    cleanup()
  }
})

test('F-05: applyDecay exempts trait_core_intent anchors, logs sync_events for non-anchors, and restores verified anchors', () => {
  const { db, cfg, cleanup } = makeEnv('f05-')
  try {
    const tm = createTraitsManager({ db, cfg })
    const t0 = 1794820382887
    tm.ensureAnchorTraits(t0)
    tm.upsertTrait({ name: '爱吃夜宵', description: '经常半夜聊吃的', dimension: 'habit', category: TRAIT_CATEGORIES.ATTITUDE, strengthDelta: 0.2, now: t0 })

    // Advance 10 days and run applyDecay
    const t10 = t0 + 10 * 86400000
    const dec = tm.applyDecay({ now: t10 })
    assert.equal(dec.ok, true)
    assert.equal(dec.decayedCount, 1) // Only non-anchor decayed

    const anchors = db.prepare("SELECT id, strength FROM self_traits WHERE id LIKE 'trait_anchor_%'").all()
    assert.equal(anchors.length, 3)
    const syncs = db.prepare("SELECT event_type, payload_json FROM sync_events WHERE event_type = 'TRAIT_DECAY'").all()
    assert.equal(syncs.length, 1)

    // Simulate historically decayed anchor and verify restoreAnchorTraitsIfVerified
    db.prepare("UPDATE self_traits SET strength = 0.631 WHERE id = 'trait_anchor_876a63606eff'").run()
    const rest = restoreAnchorTraitsIfVerified(db, { now: t10 })
    assert.equal(rest.restored.some((r) => r.id === 'trait_anchor_876a63606eff' && r.to === 0.95), true)
  } finally {
    cleanup()
  }
})

test('F-06: evaluateInShadow requires explicit ownerId (no hardcoded default)', () => {
  const { db, dir, cleanup } = makeEnv('f06-')
  try {
    assert.throws(
      () => evaluateInShadow({ mainDb: db, sourceType: 'chat_extract', callerId: '281907282', text: 'test', shadowDbPath: path.join(dir, 's.db') }),
      /ownerId/
    )
    const ok = evaluateInShadow({ mainDb: db, sourceType: 'chat_extract', callerId: '10000001', ownerId: '10000001', text: '我叫测试名', shadowDbPath: path.join(dir, 's.db') })
    assert.ok(ok && ok.evalId)
  } finally {
    cleanup()
  }
})
