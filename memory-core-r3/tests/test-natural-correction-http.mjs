// AURABOT-B4.2-R3 / AUTO-MEM-001: 自然语言纠偏（/v1/memory/correct）真实 HTTP 链路 E2E 测试
//
// 覆盖链路（全部走真实 http server.listen + fetch，不使用 mock）：
//   1) 主人私聊 /v1/search 召回 → 短期召回窗口记录可信 requester 键 private:<ownerQQ>；
//   2) POST /v1/memory/correct → 200 + action REVOKED_WITH_TOMBSTONE；
//      DB：memories.status=superseded / tombstone=1 / superseded_by=natural_correction；
//      tombstones.revoked_by=主人 QQ（绝不能是 undefined）；
//      sync_events MEMORY_STATUS_UPDATE 落账 → /v1/memory/revision 推进；
//      旧记忆不再被召回；新写入的“更正后记忆”可正常召回；
//   3) 关闭 server/db 后重新 openDb 同路径 + 重建 store/api（同端口）→ 墓碑持久、旧记忆不可召回、revision 稳定；
//   4) 失败矩阵：无目标 → 404 + ok:false + NO_TARGET_FOUND；陌生人/伪造 callerId/无身份 → 403；
//      P0 核心锚点受保护 → 409 + ok:false + PROTECTED_BLOCKED；已审批 P1/PRIVATE_OWNER 主人私聊纠偏 → 200 REVOKED_WITH_TOMBSTONE；目标已失活 → 409 + ALREADY_INACTIVE；
//      SQL 故障（DROP TABLE tombstones / 破坏 memories.text）→ 500 + ok:false + CORRECTION_FAILED（绝不伪报成功）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../src/db.js'
import { initIdentity } from '../src/identity.js'
import { createStore } from '../src/store.js'
import { createApi } from '../src/api.js'
import { clearRecallHistory } from '../src/natural-correct.js'

const OWNER_QQ = '10000001'
const STRANGER_QQ = '10000002'
const CHANNEL_TOKEN = 'mc-test-natural-correct-token-17943'

const PORT_MAIN = 17943
const PORT_FAILURE = 17944
const PORT_SQL_FAULT = 17945

function makeCfg(tempDir, port) {
  return {
    port,
    host: '127.0.0.1',
    dataDirAbs: tempDir,
    identityId: 'natural-correction-test',
    ownerQQ: OWNER_QQ,
    search: {
      defaultMode: 'legacy',
      defaultLimit: 10,
      minScore: 0.1,
      episodePenalty: 0.5,
      episodeTtlDays: 3,
    },
    callers: {
      'qq-plugin': {
        token: CHANNEL_TOKEN,
        base: 'channel',
        perms: ['search', 'update', 'context:read'],
      },
    },
    tokenMap: new Map([
      [CHANNEL_TOKEN, {
        name: 'qq-plugin',
        base: 'channel',
        perms: new Set(['search', 'update', 'context:read']),
      }],
    ]),
  }
}

async function startServer({ db, cfg, port }) {
  const store = createStore({ db, cfg })
  const server = createApi({ cfg, store })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  return server
}

async function call(port, method, path, body) {
  const opts = {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${CHANNEL_TOKEN}`,
      // 重启场景下避免 undici 复用旧 server 的 keep-alive 连接导致 ECONNRESET
      connection: 'close',
    },
  }
  if (body !== undefined) opts.body = JSON.stringify(body)
  const res = await fetch(`http://127.0.0.1:${port}${path}`, opts)
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch { data = text }
  return { status: res.status, data }
}

const ownerChat = () => ({ userId: OWNER_QQ, kind: 'private' })
const strangerChat = () => ({ userId: STRANGER_QQ, kind: 'private' })
const ownerGroupChat = (groupId = '20000001') => ({ userId: OWNER_QQ, groupId, kind: 'group' })

function insertMemory(db, {
  id,
  seq,
  text,
  retention = 'P2',
  visibility = 'PRIVATE_OWNER',
  status = 'active',
  protectionStatus = 'NONE',
  createdAt = Date.now(),
}) {
  const ts = Date.now()
  db.prepare(`
    INSERT INTO memories (id, seq, text, kind, layer, namespace, about, status, visibility, chat_id,
                          retention_class, decay_exempt, protection_status, created_at, updated_at)
    VALUES (?, ?, ?, 'fact', 'L3', 'owner', ?, ?, ?, ?, ?, 0, ?, ?, ?)
  `).run(id, seq, text, OWNER_QQ, status, visibility, `private:${OWNER_QQ}`, retention, protectionStatus, createdAt, ts)
}

async function ownerSearch(port, query) {
  return call(port, 'POST', '/v1/search', { query, limit: 10, chat: ownerChat() })
}

async function closeServer(server) {
  if (!server) return
  await new Promise((resolve) => {
    try { server.close(resolve) } catch { resolve() }
  })
}

// ---------------------------------------------------------------------------
// 主链路：真实纠偏成功 + 上下文失效 + 重启持久化
// ---------------------------------------------------------------------------
test('E2E-1 主人私聊自然语言纠偏成功链路：墓碑设立、revision 推进、旧记忆失效、重启持久化', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'b4-2-nat-correct-main-'))
  const dbPath = join(tempDir, 'main.db')
  let db = null
  let server = null
  try {
    clearRecallHistory()
    db = openDb(dbPath)
    const cfg = makeCfg(tempDir, PORT_MAIN)
    initIdentity(db, { identityId: cfg.identityId, creator: OWNER_QQ })
    server = await startServer({ db, cfg, port: PORT_MAIN })

    // (a) 插入合成 P2 私聊记忆并通过真实 /v1/search 填充召回窗口
    const text = '老爹随口提了一句喜欢喝草莓味酸奶粉色标记记忆 NAT_A1'
    insertMemory(db, { id: 'mem_correct_p2', seq: 880, text, retention: 'P2' })

    const rSearch1 = await ownerSearch(PORT_MAIN, text)
    assert.equal(rSearch1.status, 200, '主人私聊召回必须 200')
    assert.ok((rSearch1.data.hits || []).some((h) => h.id === 'mem_correct_p2'),
      '纠偏前应能真实召回目标记忆（召回窗口已填充）')

    // (b) 纠偏前 revision
    const rRevBefore = await call(PORT_MAIN, 'GET', '/v1/memory/revision')
    assert.equal(rRevBefore.status, 200)
    const revBefore = rRevBefore.data.memoryRevision
    assert.ok(revBefore)

    // (c) 真实 HTTP 纠偏
    const rCorrect = await call(PORT_MAIN, 'POST', '/v1/memory/correct', {
      text: '你记错了，把刚才的删了',
      chat: ownerChat(),
    })
    assert.equal(rCorrect.status, 200, '合法主人私聊纠偏必须 200')
    assert.equal(rCorrect.data.ok, true, '纠偏成功必须显式 ok:true')
    assert.equal(rCorrect.data.handled, true)
    assert.equal(rCorrect.data.action, 'REVOKED_WITH_TOMBSTONE', 'canonical 成功契约不得改名')
    assert.equal(rCorrect.data.memoryId, 'mem_correct_p2')
    assert.ok(rCorrect.data.tombstoneId, '必须返回墓碑 ID')
    assert.equal(typeof rCorrect.data.memoryRevision, 'string')
    assert.notEqual(rCorrect.data.memoryRevision, revBefore, '成功响应必须回传纠偏后 revision')

    // (d) DB 落盘断言
    const memRow = db.prepare('SELECT status, tombstone, superseded_by FROM memories WHERE id = ?').get('mem_correct_p2')
    assert.equal(memRow.status, 'superseded', '原记忆必须置为 superseded')
    assert.equal(memRow.tombstone, 1, '原记忆必须置 tombstone=1')
    assert.equal(memRow.superseded_by, 'natural_correction')

    const tomb = db.prepare('SELECT * FROM tombstones WHERE target_id = ?').get('mem_correct_p2')
    assert.ok(tomb, '必须写入墓碑记录')
    assert.equal(tomb.revoked_by, OWNER_QQ, '墓碑 revoked_by 必须是可信主人 QQ，绝不能是 undefined')
    assert.equal(tomb.target_type, 'memory')

    const syncEvent = db.prepare(`
      SELECT * FROM sync_events
      WHERE event_type = 'MEMORY_STATUS_UPDATE'
        AND json_extract(payload_json, '$.tombstoneId') = ?
    `).get(tomb.id)
    assert.ok(syncEvent, '必须写入 MEMORY_STATUS_UPDATE 同步账本事件（供 memoryRevision 推进）')
    const payload = JSON.parse(syncEvent.payload_json)
    assert.equal(payload.status, 'forgotten')
    assert.equal(payload.memoryId, 'mem_correct_p2')
    assert.equal(payload.revokedBy, OWNER_QQ)
    assert.equal(payload.tombstone.revoked_by, OWNER_QQ)

    // (e) revision 必须真实推进
    const rRevAfter = await call(PORT_MAIN, 'GET', '/v1/memory/revision')
    assert.equal(rRevAfter.status, 200)
    const revAfter = rRevAfter.data.memoryRevision
    assert.notEqual(revAfter, revBefore, '纠偏后 memoryRevision 必须推进')

    // (f) 旧记忆不再被召回
    const rSearch2 = await ownerSearch(PORT_MAIN, text)
    assert.equal(rSearch2.status, 200)
    assert.ok(!(rSearch2.data.hits || []).some((h) => h.id === 'mem_correct_p2'),
      '纠偏后旧记忆严禁再被召回')

    // (g) 写入“更正后的新记忆”，仍可正常召回（证明纠偏不是粗暴关闭检索）
    const fixedText = '老爹其实喜欢喝原味酸奶蓝色标记记忆 NAT_B1'
    insertMemory(db, { id: 'mem_correct_p2_fixed', seq: 881, text: fixedText, retention: 'P2', createdAt: Date.now() + 1 })
    const rSearchFixed = await ownerSearch(PORT_MAIN, fixedText)
    assert.equal(rSearchFixed.status, 200)
    assert.ok((rSearchFixed.data.hits || []).some((h) => h.id === 'mem_correct_p2_fixed'),
      '更正后的新记忆必须可正常召回')

    // (h) 重启：关闭 server/db → 同路径 reopenDb + 重建 store/api（同端口）
    await closeServer(server)
    server = null
    db.close()
    db = null

    db = openDb(dbPath)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tombstones WHERE target_id = ?').get('mem_correct_p2').n, 1,
      '重启后墓碑记录必须持久存在')
    const tombAfterRestart = db.prepare('SELECT * FROM tombstones WHERE target_id = ?').get('mem_correct_p2')
    assert.equal(tombAfterRestart.revoked_by, OWNER_QQ)
    const memRowAfterRestart = db.prepare('SELECT status, tombstone FROM memories WHERE id = ?').get('mem_correct_p2')
    assert.equal(memRowAfterRestart.status, 'superseded')
    assert.equal(memRowAfterRestart.tombstone, 1)

    server = await startServer({ db, cfg: makeCfg(tempDir, PORT_MAIN), port: PORT_MAIN })

    const rSearchRestart = await ownerSearch(PORT_MAIN, text)
    assert.equal(rSearchRestart.status, 200)
    assert.ok(!(rSearchRestart.data.hits || []).some((h) => h.id === 'mem_correct_p2'),
      '重启后旧记忆依然不可被召回（墓碑防死灰复燃）')

    const rRevRestart = await call(PORT_MAIN, 'GET', '/v1/memory/revision')
    assert.equal(rRevRestart.status, 200)
    assert.equal(rRevRestart.data.memoryRevision, revAfter, '重启后 memoryRevision 应与纠偏后保持一致（无伪报/回退）')
    assert.notEqual(rRevRestart.data.memoryRevision, revBefore)
  } finally {
    await closeServer(server)
    if (db) { try { db.close() } catch {} }
    try { rmSync(tempDir, { recursive: true, force: true }) } catch {}
  }
})

// ---------------------------------------------------------------------------
// 失败矩阵：404 / 403 / 409 且一律 ok:false，绝不伪报成功
// ---------------------------------------------------------------------------
test('E2E-2 纠偏失败矩阵：无目标 404、非法身份 403、受保护 409、已失活 409', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'b4-2-nat-correct-fail-'))
  const dbPath = join(tempDir, 'failure.db')
  let db = null
  let server = null
  try {
    clearRecallHistory()
    db = openDb(dbPath)
    const cfg = makeCfg(tempDir, PORT_FAILURE)
    server = await startServer({ db, cfg, port: PORT_FAILURE })

    // 1) 无目标：全新 DB 无任何记忆 + 清空召回窗口 → 404 NO_TARGET_FOUND（绝不是 200 成功）
    const rNoTarget = await call(PORT_FAILURE, 'POST', '/v1/memory/correct', {
      text: '你记错了，把刚才的删了',
      chat: ownerChat(),
    })
    assert.notEqual(rNoTarget.status, 200, '无目标纠偏绝不能返回 200')
    assert.equal(rNoTarget.status, 404, '无目标必须 404')
    assert.equal(rNoTarget.data.ok, false)
    assert.equal(rNoTarget.data.handled, true)
    assert.equal(rNoTarget.data.action, 'NO_TARGET_FOUND')

    // 2) 陌生人私聊 → 403
    const rStranger = await call(PORT_FAILURE, 'POST', '/v1/memory/correct', {
      text: '你记错了，把刚才的删了',
      chat: strangerChat(),
    })
    assert.equal(rStranger.status, 403, '陌生人私聊纠偏必须 403')
    assert.equal(rStranger.data.ok, false)

    // 3) 伪造 body.callerId=主人 + 真实陌生人 chat → 403（绝不信任 body.callerId 标量）
    const rForged = await call(PORT_FAILURE, 'POST', '/v1/memory/correct', {
      callerId: OWNER_QQ,
      text: '你记错了，把刚才的删了',
      chat: strangerChat(),
    })
    assert.equal(rForged.status, 403, '伪造 callerId 必须 403')
    assert.equal(rForged.data.ok, false)

    // 4) 无任何身份（缺 chat/requester）→ 403
    const rAnonymous = await call(PORT_FAILURE, 'POST', '/v1/memory/correct', {
      text: '你记错了，把刚才的删了',
    })
    assert.equal(rAnonymous.status, 403, '无身份纠偏必须 403')
    assert.equal(rAnonymous.data.ok, false)

    // 4.1) 群聊纠偏（即使带主人身份）→ 403（严禁在群聊中触发纠偏）
    const rOwnerGroup = await call(PORT_FAILURE, 'POST', '/v1/memory/correct', {
      text: '你记错了，把刚才的删了',
      chat: ownerGroupChat(),
    })
    assert.equal(rOwnerGroup.status, 403, '群聊中即使是主人纠偏也必须 403')
    assert.equal(rOwnerGroup.data.ok, false)

    // 5) P0 核心受保护记忆 → 409 PROTECTED_BLOCKED，且数据库不变、零墓碑
    const p0Text = '不可变人格核心公理锚点 P0 绝对保护标记'
    insertMemory(db, { id: 'mem_correct_p0', seq: 900, text: p0Text, retention: 'P0', protectionStatus: 'GRANTED', createdAt: Date.now() + 400 })
    const rSearchP0 = await ownerSearch(PORT_FAILURE, p0Text)
    assert.equal(rSearchP0.status, 200)
    assert.ok((rSearchP0.data.hits || []).some((h) => h.id === 'mem_correct_p0'))

    const rProtectedP0 = await call(PORT_FAILURE, 'POST', '/v1/memory/correct', {
      text: '你记错了，把刚才的删了',
      chat: ownerChat(),
    })
    assert.equal(rProtectedP0.status, 409, 'P0 核心受保护记忆必须 409')
    assert.equal(rProtectedP0.data.ok, false)
    assert.equal(rProtectedP0.data.handled, true)
    assert.equal(rProtectedP0.data.action, 'PROTECTED_BLOCKED')
    assert.equal(rProtectedP0.data.memoryId, 'mem_correct_p0')
    const p0Row = db.prepare('SELECT status, tombstone FROM memories WHERE id = ?').get('mem_correct_p0')
    assert.equal(p0Row.status, 'active', 'P0 核心受保护记忆必须保持 active')
    assert.equal(p0Row.tombstone, 0)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tombstones WHERE target_id = ?').get('mem_correct_p0').n, 0,
      'P0 核心受保护记忆不得写入墓碑')

    // 5.1) 主人私聊纠偏已审批 PRIVATE_OWNER 记忆（含 P1 / protection_status='GRANTED'）→ 200 REVOKED_WITH_TOMBSTONE 且旧记忆不再召回
    const p1ApprovedText = '主人私聊审批入库的私密事实 P1 GRANTED 标记'
    insertMemory(db, { id: 'mem_correct_p1_approved', seq: 901, text: p1ApprovedText, retention: 'P1', protectionStatus: 'GRANTED', createdAt: Date.now() + 500 })
    const rSearchP1 = await ownerSearch(PORT_FAILURE, p1ApprovedText)
    assert.equal(rSearchP1.status, 200)
    assert.ok((rSearchP1.data.hits || []).some((h) => h.id === 'mem_correct_p1_approved'))

    const rCorrectP1 = await call(PORT_FAILURE, 'POST', '/v1/memory/correct', {
      text: '你记错了，把刚才的删了',
      chat: ownerChat(),
    })
    assert.equal(rCorrectP1.status, 200, '主人私聊纠偏已审批 P1 记忆必须 200')
    assert.equal(rCorrectP1.data.ok, true)
    assert.equal(rCorrectP1.data.action, 'REVOKED_WITH_TOMBSTONE')
    assert.equal(rCorrectP1.data.memoryId, 'mem_correct_p1_approved')
    const p1Row = db.prepare('SELECT status, tombstone, superseded_by FROM memories WHERE id = ?').get('mem_correct_p1_approved')
    assert.equal(p1Row.status, 'superseded', '已审批 P1 记忆纠偏后必须置为 superseded')
    assert.equal(p1Row.tombstone, 1, '已审批 P1 记忆纠偏后必须置 tombstone=1')
    assert.equal(p1Row.superseded_by, 'natural_correction')
    const tombRow = db.prepare('SELECT revoked_by FROM tombstones WHERE target_id = ?').get('mem_correct_p1_approved')
    assert.equal(tombRow.revoked_by, OWNER_QQ, '墓碑必须记录可信主人 QQ')

    // 验证旧记忆不再被召回
    const rSearchP1After = await ownerSearch(PORT_FAILURE, p1ApprovedText)
    assert.ok(!rSearchP1After.data.hits.some((h) => h.id === 'mem_correct_p1_approved'), '纠偏后已审批记忆不得再被召回')

    // 6) 目标已失活 → 409 ALREADY_INACTIVE
    const inactiveText = '临时偏好记忆 D2 稍后会被直接置为失活'
    insertMemory(db, { id: 'mem_correct_inactive', seq: 902, text: inactiveText, retention: 'P2', createdAt: Date.now() + 600 })
    const rSearchD2 = await ownerSearch(PORT_FAILURE, inactiveText)
    assert.equal(rSearchD2.status, 200)
    assert.ok((rSearchD2.data.hits || []).some((h) => h.id === 'mem_correct_inactive'))
    db.prepare("UPDATE memories SET status = 'superseded', tombstone = 1 WHERE id = 'mem_correct_inactive'").run()

    const rInactive = await call(PORT_FAILURE, 'POST', '/v1/memory/correct', {
      text: '你记错了，把刚才的删了',
      chat: ownerChat(),
    })
    assert.equal(rInactive.status, 409, '已失活目标必须 409')
    assert.equal(rInactive.data.ok, false)
    assert.equal(rInactive.data.handled, true)
    assert.equal(rInactive.data.action, 'ALREADY_INACTIVE')
    assert.equal(rInactive.data.memoryId, 'mem_correct_inactive')
  } finally {
    await closeServer(server)
    if (db) { try { db.close() } catch {} }
    try { rmSync(tempDir, { recursive: true, force: true }) } catch {}
  }
})

// ---------------------------------------------------------------------------
// SQL 故障：必须显式 CORRECTION_FAILED（绝不静默吞错/伪报成功）
// ---------------------------------------------------------------------------
test('E2E-3 SQL 故障（tombstones 表缺失 / memories.text 被破坏）→ 500 CORRECTION_FAILED 且事务回滚', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'b4-2-nat-correct-sqlfault-'))
  const dbPath = join(tempDir, 'sql-fault.db')
  let db = null
  let server = null
  try {
    clearRecallHistory()
    db = openDb(dbPath)
    const cfg = makeCfg(tempDir, PORT_SQL_FAULT)
    server = await startServer({ db, cfg, port: PORT_SQL_FAULT })

    const text = '老爹随口提过喜欢喝桂花酒酿绿色标记记忆 NAT_FAULT'
    insertMemory(db, { id: 'mem_correct_sqlfault', seq: 950, text, retention: 'P2' })

    // 用真实检索填充召回窗口，确保后续能定位到目标，从而真正走到撤销事务
    const rSearch = await ownerSearch(PORT_SQL_FAULT, text)
    assert.equal(rSearch.status, 200)
    assert.ok((rSearch.data.hits || []).some((h) => h.id === 'mem_correct_sqlfault'))

    // 场景 A：DROP TABLE tombstones → 事务内 INSERT 墓碑失败
    db.exec('DROP TABLE tombstones')
    const rFaultA = await call(PORT_SQL_FAULT, 'POST', '/v1/memory/correct', {
      text: '你记错了，把刚才的删了',
      chat: ownerChat(),
    })
    assert.equal(rFaultA.status, 500, 'SQL 故障必须 500，不得伪报成功')
    assert.equal(rFaultA.data.ok, false)
    assert.equal(rFaultA.data.action, 'CORRECTION_FAILED')
    assert.ok(rFaultA.data.error, '必须回传明确错误信息')
    const rowAfterFaultA = db.prepare('SELECT status, tombstone FROM memories WHERE id = ?').get('mem_correct_sqlfault')
    assert.equal(rowAfterFaultA.status, 'active', 'SQL 故障后事务必须回滚，原记忆不得被半改动')
    assert.equal(rowAfterFaultA.tombstone, 0)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM anomaly_log WHERE anomaly_type = 'NATURAL_CORRECTION_FAILED'").get().n, 1,
      'SQL 故障必须写入 anomaly_log')

    // 场景 B：破坏 memories.text 列 + 清空召回窗口 → DB 兜底查询失败也必须显式 CORRECTION_FAILED
    db.exec('ALTER TABLE memories RENAME COLUMN text TO text_broken')
    clearRecallHistory()
    const rFaultB = await call(PORT_SQL_FAULT, 'POST', '/v1/memory/correct', {
      text: '你记错了，把刚才的删了',
      chat: ownerChat(),
    })
    assert.equal(rFaultB.status, 500, 'DB 兜底 SQL 故障同样必须 500')
    assert.equal(rFaultB.data.ok, false)
    assert.equal(rFaultB.data.action, 'CORRECTION_FAILED')
    assert.ok(rFaultB.data.error)
    assert.ok(db.prepare("SELECT COUNT(*) AS n FROM anomaly_log WHERE anomaly_type = 'NATURAL_CORRECTION_DB_FALLBACK_ERROR'").get().n >= 1,
      'DB 兜底 SQL 失败必须显式记录异常（禁止空 catch）')
  } finally {
    await closeServer(server)
    if (db) { try { db.close() } catch {} }
    try { rmSync(tempDir, { recursive: true, force: true }) } catch {}
  }
})
