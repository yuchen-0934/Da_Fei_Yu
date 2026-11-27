// B4.2-R3 (B-13) 定向测试：连续性便签（Continuity Note）【自主认知】区块
// 覆盖：
//   1) 主人私聊可读 PRIVATE_OWNER 自主认知；群聊只读 PUBLIC/PUBLIC_PERSONA/本群 SHARED，严禁泄漏主人私有文本；
//   2) 空库不出现【自主认知】行，也不得标记 degraded；
//   3) 重启持久化：关闭 server+db 后重开同一库，自主认知区块仍可读；
//   4) SQL 读取故障：显式 degraded 状态 + errors.auto_cognition + anomaly_log 落库 + 绝不伪造【自主认知】行。
// 全部使用合成脱敏身份（owner 10000001 / group 80000001），不触及真实 QQ、真实库、生产端口。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../src/db.js'
import { createStore } from '../src/store.js'
import { createApi } from '../src/api.js'
import { initIdentity } from '../src/identity.js'
import { generateContinuityNote } from '../src/continuity.js'

const PORT = 17941
const OWNER_QQ = '10000001'
const STRANGER_QQ = '10000002'
const CHANNEL_TOKEN = 'mc-test-continuity-autocognition-token'
const IDENTITY_ID = 'aurabot-dafeiyu-continuity-test'

const CHANNEL_CALLER = { name: 'qq-plugin', base: 'channel', perms: new Set(['search', 'context:read']) }

function makeCfg(dataDir) {
  return {
    port: PORT,
    host: '127.0.0.1',
    dataDirAbs: dataDir,
    ownerQQ: OWNER_QQ,
    identityId: IDENTITY_ID,
    search: {
      defaultMode: 'legacy',
      defaultLimit: 10,
      minScore: 0.1,
      episodePenalty: 0.5,
      episodeTtlDays: 3,
    },
    callers: {
      'qq-plugin': { token: CHANNEL_TOKEN, base: 'channel', perms: ['search', 'context:read'] },
    },
    tokenMap: new Map([
      [CHANNEL_TOKEN, { name: 'qq-plugin', base: 'channel', perms: new Set(['search', 'context:read']) }],
    ]),
  }
}

function openStack(dir, dbPath) {
  const cfg = makeCfg(dir)
  const db = openDb(dbPath)
  initIdentity(db, { identityId: IDENTITY_ID, name: '测试大肥鱼', creator: OWNER_QQ })
  const store = createStore({ db, cfg })
  const server = createApi({ cfg, store })
  return { cfg, db, store, server }
}

function listenServer(server) {
  return new Promise((resolve, reject) => {
    const onError = (err) => { server.off('listening', onListening); reject(err) }
    const onListening = () => { server.off('error', onError); resolve() }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(PORT, '127.0.0.1')
  })
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server || !server.listening) return resolve()
    server.close(() => resolve())
  })
}

let seq = 0
function insertMemory(db, { text, visibility, retention = 'P3', protection = 'NONE', allowed = [], about = '', createdAt, tombstone = 0, status = 'active' }) {
  seq += 1
  db.prepare(`
    INSERT INTO memories (
      id, seq, text, kind, layer, namespace, about, tags_json, importance, source, origin, chat_id,
      occurred_at, extracted_at, status, visibility, allowed_entities_json, slot_key, normalized_value,
      retention_class, decay_exempt, protection_source, protection_status, tombstone, created_at, updated_at
    ) VALUES (?, ?, ?, 'fact', 'L3', 'self', ?, '[]', 0.5, 'synthetic_test', 'test', '',
      ?, ?, ?, ?, ?, '', '', ?, 0, ?, 'NONE', ?, ?, ?)
  `).run(
    `mem_syn_${String(seq).padStart(3, '0')}`, seq, text, about,
    createdAt, createdAt, status, visibility, JSON.stringify(allowed),
    retention, protection, tombstone, createdAt, createdAt,
  )
}

/**
 * 合成自主认知夹具（时间戳确定，保证 LIMIT 2 的窗口可预期）：
 *   T（最新）PUBLIC + tombstone=1 → 必须被墓碑过滤，任何上下文都不得出现；
 *   A（+4000）PRIVATE_OWNER / P2 / AI_AUTONOMOUS → 仅主人私聊可见；
 *   B（+3000）PUBLIC / P3 → 主人私聊、群聊、非主人私聊都可见；
 *   C（+2000）SHARED / 仅群 80000001 → 仅群 80000001 可见；
 *   D（+1000）SHARED / 仅群 80000002 → 仅群 80000002 可见。
 */
function seedAutoCognition(db, baseAt) {
  insertMemory(db, { text: '自主认知墓碑标记T', visibility: 'PUBLIC', retention: 'P3', createdAt: baseAt + 5000, tombstone: 1 })
  insertMemory(db, { text: '自主认知私有标记A', visibility: 'PRIVATE_OWNER', retention: 'P2', protection: 'AI_AUTONOMOUS', about: 'owner', createdAt: baseAt + 4000 })
  insertMemory(db, { text: '自主认知公开标记B', visibility: 'PUBLIC', retention: 'P3', createdAt: baseAt + 3000 })
  insertMemory(db, { text: '自主认知共享标记C', visibility: 'SHARED', retention: 'P2', allowed: ['group:80000001'], createdAt: baseAt + 2000 })
  insertMemory(db, { text: '自主认知共享标记D', visibility: 'SHARED', retention: 'P2', allowed: ['group:80000002'], createdAt: baseAt + 1000 })
}

// 使用一次性 HTTP 连接（agent: false）：避免 undici keep-alive 复用到已关闭 server 的旧 socket，
// 也保证每个用例的 server 生命周期完全独立。
function fetchNote(query) {
  const path = `/v1/continuity/note?${new URLSearchParams(query)}`
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port: PORT,
      path,
      method: 'GET',
      headers: { authorization: `Bearer ${CHANNEL_TOKEN}` },
      agent: false,
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        let body = null
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
        resolve({ status: res.statusCode, body })
      })
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

test('B-13 自主认知：主人私聊 / 群聊 / 非主人私聊的权限隔离', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'b4-2-r3-autocog-'))
  const dbPath = join(dir, 'continuity-autocog.db')
  const { db, server } = openStack(dir, dbPath)
  try {
    seedAutoCognition(db, Date.now())
    await listenServer(server)

    // 1. 主人私聊：可读 PRIVATE_OWNER 自主认知，且墓碑行不复活
    const owner = await fetchNote({ userId: OWNER_QQ, kind: 'private' })
    assert.equal(owner.status, 200, '主人私聊连续性便签应返回 200')
    assert.equal(owner.body.ok, true, '便签主干应可用')
    assert.equal(owner.body.degraded, false, '正常读取不得标记 degraded')
    assert.deepEqual(owner.body.degradedSections, [], 'degradedSections 应为空')
    assert.deepEqual(owner.body.errors, [], 'errors 应为空')
    assert.ok(owner.body.noteText.includes('【自主认知】'), '主人私聊应包含【自主认知】区块')
    assert.ok(owner.body.noteText.includes('标记A'), '主人私聊应包含 PRIVATE_OWNER 自主认知文本')
    assert.ok(!owner.body.noteText.includes('标记T'), 'tombstone=1 的记忆严禁复活')

    // 2. 群聊：只能看到 PUBLIC 与本群 SHARED，严禁 PRIVATE_OWNER 文本
    const group = await fetchNote({ groupId: '80000001', kind: 'group' })
    assert.equal(group.status, 200, '群聊连续性便签应返回 200')
    assert.ok(group.body.noteText.includes('【自主认知】'), '群聊应包含【自主认知】区块')
    assert.ok(group.body.noteText.includes('标记B'), '群聊应包含 PUBLIC 自主认知文本')
    assert.ok(group.body.noteText.includes('标记C'), '群聊应包含本群授权 SHARED 自主认知文本')
    assert.ok(!group.body.noteText.includes('标记A'), '★群聊严禁泄漏 PRIVATE_OWNER 自主认知文本')
    assert.ok(!group.body.noteText.includes('标记T'), '群聊不得复活墓碑记忆')

    // 3. 其他群：不得跨群读取本群 SHARED
    const groupOther = await fetchNote({ groupId: '80000002', kind: 'group' })
    assert.equal(groupOther.status, 200)
    assert.ok(groupOther.body.noteText.includes('标记D'), '兄弟群应包含自己的 SHARED 自主认知文本')
    assert.ok(!groupOther.body.noteText.includes('标记C'), '★群 80000002 严禁读取群 80000001 的 SHARED 记忆')
    assert.ok(!groupOther.body.noteText.includes('标记A'), '★群 80000002 严禁泄漏 PRIVATE_OWNER 文本')

    // 4. 非主人私聊：仅 PUBLIC，不得读取主人私有与其他群的 SHARED
    const stranger = await fetchNote({ userId: STRANGER_QQ, kind: 'private' })
    assert.equal(stranger.status, 200)
    assert.ok(stranger.body.noteText.includes('标记B'), '非主人私聊可读 PUBLIC 自主认知文本')
    assert.ok(!stranger.body.noteText.includes('标记A'), '★非主人私聊严禁读取 PRIVATE_OWNER 自主认知文本')
    assert.ok(!stranger.body.noteText.includes('标记C'), '★非主人私聊严禁读取群 SHARED 自主认知文本')

    // 5. 外部调用方伪造主人 + 群身份：effReq 被网关剥离，只允许 PUBLIC，严禁 PRIVATE_OWNER / 群 SHARED
    const forged = generateContinuityNote(db, {
      ownerQQ: OWNER_QQ,
      requester: { userId: OWNER_QQ, groupId: '80000001', kind: 'group' },
      caller: { name: 'external', base: 'external', perms: new Set(['search']) },
      cfg: makeCfg(dir),
      now: Date.now(),
    })
    assert.equal(forged.degraded, false)
    assert.ok(!forged.noteText.includes('标记A'), '★外部调用方伪造身份严禁拿到 PRIVATE_OWNER 自主认知')
    assert.ok(!forged.noteText.includes('标记C'), '★外部调用方伪造群身份严禁拿到群 SHARED 自主认知')
    assert.ok(!forged.noteText.includes('主人:'), '★外部调用方伪造身份严禁拿到主人身份行')
  } finally {
    await closeServer(server)
    try { db.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('B-13 自主认知：空库不出现【自主认知】行且不标记 degraded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'b4-2-r3-autocog-empty-'))
  const dbPath = join(dir, 'continuity-autocog-empty.db')
  const { db, server } = openStack(dir, dbPath)
  try {
    await listenServer(server)

    const owner = await fetchNote({ userId: OWNER_QQ, kind: 'private' })
    assert.equal(owner.status, 200)
    assert.equal(owner.body.ok, true)
    assert.ok(!owner.body.degraded, '空库正常读取不得标记 degraded')
    assert.deepEqual(owner.body.degradedSections || [], [], '空库 degradedSections 应为空')
    assert.deepEqual(owner.body.errors || [], [], '空库 errors 应为空')
    assert.ok(!owner.body.noteText.includes('【自主认知】'), '无自主认知记录时严禁输出空区块或伪造区块')

    const group = await fetchNote({ groupId: '80000001', kind: 'group' })
    assert.equal(group.status, 200)
    assert.ok(!group.body.noteText.includes('【自主认知】'), '群聊空库同样不得输出【自主认知】区块')
  } finally {
    await closeServer(server)
    try { db.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('B-13 自主认知：重启（重开同一 DB + 重建 store/api）后区块仍持久可读', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'b4-2-r3-autocog-restart-'))
  const dbPath = join(dir, 'continuity-autocog-restart.db')
  let db1 = openStack(dir, dbPath)
  let db2 = null
  try {
    seedAutoCognition(db1.db, Date.now())
    await listenServer(db1.server)

    const before = await fetchNote({ userId: OWNER_QQ, kind: 'private' })
    assert.equal(before.status, 200)
    assert.ok(before.body.noteText.includes('标记A'), '重启前主人私聊应包含 PRIVATE_OWNER 自主认知文本')

    await closeServer(db1.server)
    try { db1.db.close() } catch {}

    // 重启：同一库路径重新 openDb + createStore + createApi（同端口复用）
    db2 = openStack(dir, dbPath)
    await listenServer(db2.server)
    const after = await fetchNote({ userId: OWNER_QQ, kind: 'private' })
    assert.equal(after.status, 200)
    assert.equal(after.body.degraded, false, '重启后正常读取不得降级')
    assert.ok(after.body.noteText.includes('【自主认知】'), '重启后仍应包含【自主认知】区块')
    assert.ok(after.body.noteText.includes('标记A'), '重启后自主认知文本必须持久化可读')
  } finally {
    await closeServer(db2?.server)
    try { db2?.db.close() } catch {}
    try { db1.db.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('B-13 自主认知：SQL 读取故障 → 显式 degraded + anomaly_log，且不伪造区块', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'b4-2-r3-autocog-fault-'))
  const dbPath = join(dir, 'continuity-autocog-fault.db')
  const { cfg, db } = openStack(dir, dbPath)
  try {
    seedAutoCognition(db, Date.now())

    // 破坏 memories.text 列：验证读取失败必须显式降级，而非静默吞掉
    try {
      db.exec('ALTER TABLE memories DROP COLUMN text')
    } catch {
      db.exec('DROP TABLE memories')
    }

    const originalConsoleError = console.error
    const logged = []
    let result = null
    try {
      console.error = (...args) => { logged.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' ')) }
      result = generateContinuityNote(db, {
        ownerQQ: OWNER_QQ,
        requester: { userId: OWNER_QQ, kind: 'private' },
        caller: CHANNEL_CALLER,
        cfg,
        now: Date.now(),
      })
    } finally {
      console.error = originalConsoleError
    }

    assert.ok(result, '自主认知读取失败不得导致便签生成整体崩溃')
    assert.equal(result.ok, true, '便签主干仍标记可用（base 部分未失败）')
    assert.equal(result.degraded, true, '读取失败必须显式标记 degraded=true')
    assert.deepEqual(result.degradedSections, ['auto_cognition'], 'degradedSections 必须指明 auto_cognition')
    assert.ok(Array.isArray(result.errors) && result.errors.length === 1, 'errors 必须包含且仅包含该区块错误')
    const [err] = result.errors
    assert.equal(err.section, 'auto_cognition')
    assert.equal(err.code, 'AUTO_COGNITION_READ_FAILED')
    assert.equal(typeof err.message, 'string')
    assert.ok(err.message.length > 0, '错误信息不得为空')
    assert.ok(!result.noteText.includes('【自主认知】'), '★读取失败时绝不允许伪造/部分输出【自主认知】行')
    assert.ok(
      logged.some((line) => line.includes('[continuity] auto-cognition read failed')),
      '必须通过 console.error 记录读取失败（禁止空 catch）',
    )

    const anomalies = db.prepare(
      "SELECT anomaly_type, severity, detail_json FROM anomaly_log WHERE anomaly_type = 'CONTINUITY_AUTO_COGNITION_READ_FAILED'",
    ).all()
    assert.ok(anomalies.length >= 1, 'anomaly_log 必须落一条 CONTINUITY_AUTO_COGNITION_READ_FAILED')
    assert.equal(anomalies[0].severity, 'WARN', '异常级别应为 WARN')
    const detail = JSON.parse(anomalies[0].detail_json)
    assert.equal(typeof detail.message, 'string')
    assert.ok(detail.message.length > 0, 'anomaly detail 必须携带错误信息')
    assert.equal(detail.scope, 'owner_private', 'owner 私聊故障应记录 scope=owner_private')
  } finally {
    try { db.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})
