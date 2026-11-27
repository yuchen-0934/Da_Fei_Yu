import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../src/db.js'
import { initIdentity } from '../src/identity.js'
import { backfillLegacyEvidence } from '../src/backfill-legacy-evidence.mjs'
import { exportPortable } from '../src/portable-export.js'
import { restorePortable } from '../src/portable-restore.js'
import { verifyPortable } from '../src/portable-verify.js'

const now = 1794300000000

function makeEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f04-provenance-'))
  const dbPath = path.join(dir, 'memory-core.db')
  const db = openDb(dbPath)
  initIdentity(db, { identityId: 'f04-test-identity', creator: 'test-owner', now })
  t.after(() => {
    try { db.close() } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return { dir, dbPath, db }
}

function addEvidence(db, { id, ref, chat = 'private:test-owner', text = '合成证据', at = now } = {}) {
  db.prepare(`INSERT INTO evidence (id, kind, ref, chat_id, speaker, text, occurred_at, captured_at)
    VALUES (?, 'chatline', ?, ?, 'test-owner', ?, ?, ?)`).run(id, ref, chat, text, at, at)
}

function addMemory(db, { id, seq, text, eventId = '', sourceMsgId = '', chat = 'private:test-owner', at = now } = {}) {
  db.prepare(`INSERT INTO memories (id, seq, text, kind, namespace, origin, source, chat_id, occurred_at, status, retention_class, evidence_json, event_id, source_msg_id, created_at, updated_at)
    VALUES (?, ?, ?, 'fact', 'owner', 'legacy', 'auto', ?, ?, 'active', 'P1', '[]', ?, ?, ?, ?)`)
    .run(id, seq, text, chat, at, eventId, sourceMsgId, now, now)
}

test('F-04 links only explicit event or source-message provenance', (t) => {
  const { db } = makeEnv(t)
  addEvidence(db, { id: 'ev-event', ref: 'chatlog/event.jsonl#1' })
  addEvidence(db, { id: 'ev-source', ref: 'chatlog/source.jsonl#2' })
  addMemory(db, { id: 'mem-event', seq: 1, text: '事件来源记忆', eventId: 'ev-event' })
  addMemory(db, { id: 'mem-source', seq: 2, text: '消息来源记忆', sourceMsgId: 'chatlog/source.jsonl#2' })

  const result = backfillLegacyEvidence(db, { now, apply: true })
  assert.equal(result.matched.length, 2)
  assert.deepEqual(JSON.parse(db.prepare('SELECT evidence_json FROM memories WHERE id = ?').get('mem-event').evidence_json).map((x) => x.id), ['ev-event'])
  assert.deepEqual(JSON.parse(db.prepare('SELECT evidence_json FROM memories WHERE id = ?').get('mem-source').evidence_json).map((x) => x.id), ['ev-source'])
})

test('F-04 weather text, time and chat similarity remain unresolved', (t) => {
  const { db } = makeEnv(t)
  addEvidence(db, { id: 'ev-weather', ref: 'chatlog/wechat.jsonl#9', text: '微信那边说天气不错' })
  addMemory(db, { id: 'mem-weather', seq: 1, text: '今天天气不错', at: now - 1000 })

  const result = backfillLegacyEvidence(db, { now, apply: true })
  assert.equal(result.matched.length, 0)
  assert.deepEqual(result.unresolved.map((x) => x.id), ['mem-weather'])
  assert.equal(db.prepare('SELECT evidence_json FROM memories WHERE id = ?').get('mem-weather').evidence_json, '[]')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM evidence').get().n, 1)
})

test('F-04 cross-chat provenance and swapped id/ref fields remain unresolved', (t) => {
  const { db } = makeEnv(t)
  addEvidence(db, { id: 'ev-other-chat', ref: 'chatlog/other.jsonl#1', chat: 'group:999888' })
  addMemory(db, { id: 'mem-cross-chat', seq: 1, text: '跨会话错挂反例', eventId: 'ev-other-chat', chat: 'private:test-owner' })
  // event_id 填了别人的 ref、source_msg_id 填了别人的 id：字段语义不符，不得关联
  addEvidence(db, { id: 'ev-field-swap', ref: 'chatlog/swap.jsonl#2' })
  addMemory(db, { id: 'mem-eventid-is-ref', seq: 2, text: 'event_id 误填 ref', eventId: 'chatlog/swap.jsonl#2' })
  addMemory(db, { id: 'mem-msgid-is-id', seq: 3, text: 'source_msg_id 误填 id', sourceMsgId: 'ev-field-swap' })

  const result = backfillLegacyEvidence(db, { now, apply: true })
  assert.equal(result.matched.length, 0)
  assert.deepEqual(result.unresolved.map((x) => x.id).sort(), ['mem-cross-chat', 'mem-eventid-is-ref', 'mem-msgid-is-id'])
})

test('F-04 tombstoned evidence and tombstoned memories are never linked', (t) => {
  const { db } = makeEnv(t)
  addEvidence(db, { id: 'ev-tomb', ref: 'chatlog/tomb.jsonl#1' })
  db.prepare('UPDATE evidence SET tombstone = 1 WHERE id = ?').run('ev-tomb')
  addMemory(db, { id: 'mem-wants-tomb', seq: 1, text: '想挂墓碑证据', eventId: 'ev-tomb' })
  addEvidence(db, { id: 'ev-live', ref: 'chatlog/live.jsonl#1' })
  addMemory(db, { id: 'mem-tombstoned', seq: 2, text: '自身已墓碑', eventId: 'ev-live' })
  db.prepare('UPDATE memories SET tombstone = 1 WHERE id = ?').run('mem-tombstoned')

  const result = backfillLegacyEvidence(db, { now, apply: true })
  assert.equal(result.matched.length, 0)
  assert.equal(db.prepare('SELECT evidence_json FROM memories WHERE id = ?').get('mem-wants-tomb').evidence_json, '[]')
  assert.equal(db.prepare('SELECT evidence_json FROM memories WHERE id = ?').get('mem-tombstoned').evidence_json, '[]')
})

test('F-04 defaults to dry-run and apply is repeatable without duplicate links', (t) => {
  const { db } = makeEnv(t)
  addEvidence(db, { id: 'ev-repeat', ref: 'chatlog/repeat.jsonl#1' })
  addMemory(db, { id: 'mem-repeat', seq: 1, text: '可重复执行', eventId: 'ev-repeat' })
  addMemory(db, { id: 'mem-unresolved', seq: 2, text: '无法溯源' })

  const preview = backfillLegacyEvidence(db, { now })
  assert.equal(preview.dryRun, true)
  assert.equal(preview.matched.length, 1)
  assert.equal(db.prepare('SELECT evidence_json FROM memories WHERE id = ?').get('mem-repeat').evidence_json, '[]')
  assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'f04_evidence_unresolved'").get(), undefined)

  backfillLegacyEvidence(db, { now, apply: true })
  const first = db.prepare('SELECT evidence_json, updated_at FROM memories WHERE id = ?').get('mem-repeat')
  const second = backfillLegacyEvidence(db, { now: now + 1, apply: true })
  const after = db.prepare('SELECT evidence_json, updated_at FROM memories WHERE id = ?').get('mem-repeat')
  assert.equal(second.matched.length, 0)
  assert.deepEqual(second.unresolved.map((x) => x.id), ['mem-unresolved'])
  assert.equal(after.evidence_json, first.evidence_json)
  assert.equal(after.updated_at, first.updated_at)
  assert.equal(JSON.parse(after.evidence_json).length, 1)
})

test('F-04 evidence links survive portable export, restore and integrity verification', (t) => {
  const { db, dbPath, dir } = makeEnv(t)
  addEvidence(db, { id: 'ev-portable', ref: 'chatlog/portable.jsonl#1' })
  addMemory(db, { id: 'mem-portable', seq: 1, text: '便携恢复证据', eventId: 'ev-portable' })
  backfillLegacyEvidence(db, { now, apply: true })

  const cfg = {
    identityId: 'f04-test-identity',
    ownerQQ: 'test-owner',
    host: '127.0.0.1',
    port: 17931,
    callers: { admin: { base: 'admin', perms: ['*'] } },
  }
  const packageDir = path.join(dir, 'portable')
  exportPortable({ db, dbPath, cfg, outDir: packageDir, label: 'F-04 isolated test' })
  const verified = verifyPortable(packageDir, 'f04-test-identity')
  assert.equal(verified.ok, true)
  assert.equal(verified.integrity, 'ok')

  const target = path.join(dir, 'restored')
  const restored = restorePortable({ packageDir, targetDataDir: target, expectedIdentityId: 'f04-test-identity', cfg })
  assert.equal(restored.ok, true)
  const restoredDb = openDb(path.join(target, 'memory-core.db'))
  try {
    const row = restoredDb.prepare('SELECT evidence_json FROM memories WHERE id = ?').get('mem-portable')
    assert.deepEqual(JSON.parse(row.evidence_json).map((x) => x.id), ['ev-portable'])
    assert.equal(restoredDb.prepare('SELECT COUNT(*) AS n FROM evidence WHERE id = ?').get('ev-portable').n, 1)
    assert.equal(restoredDb.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  } finally {
    restoredDb.close()
  }
})
