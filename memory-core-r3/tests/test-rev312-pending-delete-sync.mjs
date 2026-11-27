// AURABOT-REV3.1.2 / TASK-02 独立验证：
// PENDING_DELETE 业务载荷随增量账本同步到副本后必须建立同等遗忘屏障。
//
// 测试原则（按验收规范第三章）：只认真实链路与真实 SQLite 表状态——
//   - 主库/副本各自使用真实 openDb 临时库 + createStore；
//   - 主库通过 store 层完成 propose/confirm/registerForgetIntent/cancelForget/forget 审批；
//   - 同步通过 pullSyncEvents → applySyncEvents（副本侧真实账本写入）；
//   - 每步断言直接查询 pending_deletes / memories / tombstones / sync_events，
//     不接受“只看 API 返回值”的自证。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../src/db.js'
import { createStore } from '../src/store.js'
import { initIdentity } from '../src/identity.js'
import { initP0ValueAxioms } from '../src/value-guard.js'
import { createAuthContext } from '../src/policy.js'
import { pullSyncEvents, applySyncEvents, getLatestSequence, recordSyncEvent } from '../src/sync-ledger.js'

const OWNER_QQ = '10000001'
const MASTER_NODE = 'test-master-core'
const CHAT_OWNER = Object.freeze({ kind: 'private', userId: OWNER_QQ, chatId: `private:${OWNER_QQ}` })

// 合成调用方：admin 用于 propose/confirm（审核通道），qq-plugin（受信渠道）用于遗忘/取消/审批。
const ADMIN_CALLER = Object.freeze({ name: 'admin', base: 'admin', perms: new Set(['*']) })
const OWNER_CHANNEL_CALLER = Object.freeze({
  name: 'qq-plugin',
  base: 'channel',
  perms: new Set(['search', 'propose', 'confirm:approve', 'forget:apply', 'forget:approve', 'forget:cancel', 'forget:read', 'context:read']),
})

function createEnv() {
  const dataDir = mkdtempSync(join(tmpdir(), 'aurabot-rev312-sync-'))
  const masterPath = join(dataDir, 'master.db')
  const replicaPath = join(dataDir, 'replica.db')
  const cfgMaster = { ownerQQ: OWNER_QQ, identityId: MASTER_NODE }
  const cfgReplica = { ownerQQ: OWNER_QQ, identityId: MASTER_NODE }

  const mdb = openDb(masterPath)
  initIdentity(mdb, { identityId: MASTER_NODE })
  const master = createStore({ db: mdb, cfg: cfgMaster })
  initP0ValueAxioms(mdb, cfgMaster)

  let rdb = openDb(replicaPath)
  let replica = createStore({ db: rdb, cfg: cfgReplica })

  // 真实策略链推导出的“主人私聊” AuthContext（qq-plugin 受信渠道 + 主人私聊 requester）
  const authCtx = createAuthContext({ caller: OWNER_CHANNEL_CALLER, rawRequester: CHAT_OWNER, cfg: cfgMaster })

  return {
    dataDir, masterPath, replicaPath, cfgMaster, cfgReplica, master, masterDb: mdb, rdb, replica, authCtx,
    get replicaDb() { return rdb },
    get replicaStore() { return replica },
    reopenReplica() {
      try { rdb.close() } catch {}
      rdb = openDb(replicaPath)
      replica = createStore({ db: rdb, cfg: cfgReplica })
      return { db: rdb, store: replica }
    },
    closeReplica() { try { rdb.close() } catch {} },
    cleanup() {
      try { mdb.close() } catch {}
      try { rdb.close() } catch {}
      try { rmSync(dataDir, { recursive: true, force: true }) } catch {}
    },
  }
}

function getOne(db, sql, ...params) {
  return db.prepare(sql).get(...params)
}
function getAll(db, sql, ...params) {
  return db.prepare(sql).all(...params)
}
function count(db, sql, ...params) {
  return Number(getOne(db, sql, ...params)?.n || 0)
}

function ownerSearchIds(store, query) {
  const res = store.search({
    caller: OWNER_CHANNEL_CALLER,
    query,
    requester: CHAT_OWNER,
    recordHits: false,
  })
  return res.hits.map((h) => h.id)
}

function detectIntent(env, { id, eventId, reason = 'REV3.1.2 合成遗忘请求' }) {
  return env.master.registerForgetIntent({
    caller: OWNER_CHANNEL_CALLER,
    body: { id, eventId, reason, chat: CHAT_OWNER },
    authCtx: env.authCtx,
  })
}

function makeMasterMemory(env, { text, aboutName = '老爹' }) {
  const proposed = env.master.propose({
    caller: ADMIN_CALLER,
    body: {
      text, kind: 'fact', layer: 'L3', namespace: 'owner', about: OWNER_QQ, aboutName,
      chat: CHAT_OWNER,
      // manual 证据仅管理员可提交，避免测试依赖产物证据库播种
      evidence: [{ kind: 'manual', ts: Date.now(), ref: `synthetic:${text.slice(0, 12)}` }],
    },
  })
  assert.equal(proposed.ok, true, `主库 propose 失败：${JSON.stringify(proposed)}`)
  const decided = env.master.confirm({ caller: ADMIN_CALLER, body: { id: proposed.id, decision: 'APPROVE_NEW' } })
  assert.equal(decided.ok, true, `主库 confirm 失败：${JSON.stringify(decided)}`)
  return decided.memoryId
}

/** 从副本当前 sequence 之后拉取主库增量并应用（真实 pull→apply 链路）。 */
function syncNew(env) {
  const from = getLatestSequence(env.replicaDb)
  const pulled = pullSyncEvents(env.masterDb, { fromSeq: from, limit: 500 })
  const applied = applySyncEvents(env.replicaDb, pulled.events, { expectedSourceNode: MASTER_NODE })
  return { pulled, applied }
}

test('REV3.1.2 TASK-02: PENDING_DELETE 同步副本遗忘屏障（真实双库 SQLite）', async (t) => {
  const env = createEnv()
  const masterDb = env.masterDb
  let m1 = null
  let m2 = null
  let intent1 = null

  try {
    await t.test('a) 主库登记 PENDING_DELETE：pending_deletes 落行、search 立即不可见', () => {
      m1 = makeMasterMemory(env, { text: '合成记忆：老爹最喜欢喝茉莉花茶' })
      m2 = makeMasterMemory(env, { text: '合成记忆：老爹的生日是十一月二十三日' })

      assert.equal(getOne(masterDb, 'SELECT status FROM memories WHERE id = ?', m1).status, 'active')
      assert.equal(getOne(masterDb, 'SELECT status FROM memories WHERE id = ?', m2).status, 'active')
      assert.deepEqual(ownerSearchIds(env.master, '茉莉花茶'), [m1], '登记前主库应可召回目标记忆')

      intent1 = `intent-rev312-${Date.now()}-1`
      const res = detectIntent(env, { id: m1, eventId: intent1 })
      assert.equal(res.ok, true, `registerForgetIntent 失败：${JSON.stringify(res)}`)
      assert.equal(res.created, true)
      assert.equal(res.state, 'pending')

      // 真实 SQLite 断言：pending_deletes 必须恰好 1 行 pending
      assert.equal(count(masterDb, 'SELECT COUNT(*) AS n FROM pending_deletes'), 1)
      const row = getOne(masterDb, 'SELECT * FROM pending_deletes WHERE event_id = ?', intent1)
      assert.ok(row, '主库 pending_deletes 必须存在该 eventId 的真实行')
      assert.equal(row.state, 'pending')
      assert.equal(row.target_id, m1)
      assert.equal(row.target_type, 'memory')
      // 主库数据行仍在（屏障是读层拦截，不是删数据）
      assert.equal(getOne(masterDb, 'SELECT status FROM memories WHERE id = ?', m1).status, 'active')
      assert.deepEqual(ownerSearchIds(env.master, '茉莉花茶'), [], '登记删除意图后主库 search 必须立即不可见')
      assert.ok(ownerSearchIds(env.master, '老爹的生日').includes(m2), '未涉及的目标不应被误伤')
      // 主库账本必须产生 PENDING_DELETE 事件
      const evt = getOne(masterDb, "SELECT * FROM sync_events WHERE event_type = 'PENDING_DELETE' ORDER BY sequence DESC LIMIT 1")
      assert.ok(evt, '主库应写入 PENDING_DELETE 账本事件')
      assert.equal(JSON.parse(evt.payload_json).row.eventId, intent1)
    })

    await t.test('b) 副本先应用历史事件→目标可见；再应用 PENDING_DELETE→屏障立即生效（真实 SQLite）', () => {
      const rdb = env.replicaDb
      const replica = env.replicaStore
      assert.equal(count(rdb, 'SELECT COUNT(*) AS n FROM pending_deletes'), 0, '同步前副本屏障表应为空')

      const pulled = pullSyncEvents(env.masterDb, { fromSeq: 0, limit: 500 })
      assert.ok(pulled.count >= 2)
      const pendingIdx = pulled.events.findIndex((e) => e.event_type === 'PENDING_DELETE')
      assert.ok(pendingIdx > 0, '主库事件流中应存在 PENDING_DELETE')

      // 1) 先只应用历史事件（不含 PENDING_DELETE）→ 目标必须可见
      const history = pulled.events.slice(0, pendingIdx)
      const histRes = applySyncEvents(rdb, history, { expectedSourceNode: MASTER_NODE })
      assert.equal(histRes.ok, true)
      assert.equal(histRes.appliedCount, history.length)
      assert.equal(histRes.currentSeq, history[history.length - 1].sequence)
      assert.equal(getOne(rdb, 'SELECT status FROM memories WHERE id = ?', m1).status, 'active')
      assert.deepEqual(ownerSearchIds(replica, '茉莉花茶'), [m1], '应用历史 MEMORY_UPSERT 后副本目标应可见')
      assert.equal(count(rdb, 'SELECT COUNT(*) AS n FROM pending_deletes'), 0)
      const readNote = (store) => store.getContinuityNote({ caller: OWNER_CHANNEL_CALLER, requester: CHAT_OWNER }).noteText
      assert.ok(readNote(replica).includes('茉莉花茶'), '登记同步前副本便签正例')
      assert.ok(!readNote(env.master).includes('茉莉花茶'), '登记后主库便签不得返回目标正文')

      // 2) 再应用 PENDING_DELETE → 副本建立屏障
      const pendingEvent = pulled.events[pendingIdx]
      const applyRes = applySyncEvents(rdb, [pendingEvent], { expectedSourceNode: MASTER_NODE })
      assert.equal(applyRes.ok, true, `应用 PENDING_DELETE 失败：${JSON.stringify(applyRes)}`)
      assert.equal(applyRes.appliedCount, 1)

      // 真实 SQLite：pending_deletes 落行、sync_events 记账
      assert.equal(count(rdb, 'SELECT COUNT(*) AS n FROM pending_deletes'), 1)
      const row = getOne(rdb, 'SELECT * FROM pending_deletes WHERE event_id = ?', intent1)
      assert.ok(row, '副本 pending_deletes 必须存在真实行')
      assert.equal(row.state, 'pending')
      assert.equal(row.target_id, m1)
      assert.equal(row.target_type, 'memory')
      const ledger = getOne(rdb, 'SELECT * FROM sync_events WHERE sequence = ?', pendingEvent.sequence)
      assert.ok(ledger, '副本必须记录该事件到 sync_events')
      assert.equal(ledger.event_type, 'PENDING_DELETE')

      // 数据行保留（读屏障而非物理删除），但 search/contextPack 必须不可见
      assert.equal(getOne(rdb, 'SELECT status FROM memories WHERE id = ?', m1).status, 'active')
      assert.deepEqual(ownerSearchIds(replica, '茉莉花茶'), [], '副本 search 必须立即不可见被屏障目标')
      assert.ok(!readNote(replica).includes('茉莉花茶'), '同步屏障后副本便签不得返回目标正文')
      assert.deepEqual(ownerSearchIds(replica, '老爹的生日'), [m2], '副本其他记忆仍可见')
      const pack = replica.contextPack({ caller: OWNER_CHANNEL_CALLER, requester: CHAT_OWNER })
      assert.equal(pack.ok, true)
    })

    await t.test('非法 forgotten 不修改目标、屏障或账本', () => {
      const db = env.replicaDb
      const seq = getLatestSequence(db)
      const invalid = {
        ...pullSyncEvents(masterDb, { fromSeq: seq - 1 }).events[0],
        sequence: seq + 1,
        event_id: 'rev314-incomplete-tombstone',
        event_type: 'MEMORY_STATUS_UPDATE',
        payload: { table: 'memories', id: m1, status: 'forgotten' },
      }
      assert.equal(applySyncEvents(db, [invalid], { expectedSourceNode: MASTER_NODE }).error, 'APPLY_EVENT_FAILED')
      assert.equal(getLatestSequence(db), seq)
      assert.equal(getOne(db, 'SELECT status FROM memories WHERE id = ?', m1).status, 'active')
      assert.equal(getOne(db, 'SELECT state FROM pending_deletes WHERE event_id = ?', intent1).state, 'pending')
      assert.equal(count(db, 'SELECT COUNT(*) AS n FROM tombstones WHERE target_id = ?', m1), 0)
    })

    await t.test('b-2) contextPack 人物档案屏障：person 类型 PENDING_DELETE 后 contextPack 不返回该人物', () => {
      // 独立副本库：应用同一主库事件流后，追加一条 person 目标的合成 PENDING_DELETE（person 不在 store.findRow 范围内）
      const replica2Path = join(env.dataDir, 'replica2.db')
      const r2db = openDb(replica2Path)
      const replica2 = createStore({ db: r2db, cfg: env.cfgReplica })
      try {
        const all = pullSyncEvents(env.masterDb, { fromSeq: 0, limit: 500 })
        const res = applySyncEvents(r2db, all.events, { expectedSourceNode: MASTER_NODE })
        assert.equal(res.ok, true)

        const now = Date.now()
        r2db.prepare(`INSERT INTO persons(id, display_name, aliases_json, profile_text, profile_at, created_at, updated_at)
          VALUES(?, ?, '[]', ?, ?, ?, ?)`)
          .run('person-synthetic-1', '合成人物', '合成人物档案（测试用）', now, now, now)
        const packBefore = replica2.contextPack({ caller: OWNER_CHANNEL_CALLER, requester: CHAT_OWNER })
        assert.ok(packBefore.profiles.some((p) => p.qq === 'person-synthetic-1'), '屏障生效前 contextPack 应返回该人物档案')

        const seq = getLatestSequence(r2db) + 1
        const personEvent = {
          event_id: 'rev312-person-intent-evt',
          sequence: seq,
          schema_version: 1,
          event_type: 'PENDING_DELETE',
          source_node: MASTER_NODE,
          timestamp: now,
          payload: {
            row: {
              eventId: 'person-intent-1',
              targetType: 'person',
              targetId: 'person-synthetic-1',
              slotKey: '',
              normalizedValue: '',
              requester: 'qq-plugin',
              originNode: MASTER_NODE,
              reason: '合成人物遗忘',
              state: 'pending',
              createdAt: now,
              updatedAt: now,
            },
          },
        }
        const applyRes = applySyncEvents(r2db, [personEvent], { expectedSourceNode: MASTER_NODE })
        assert.equal(applyRes.ok, true, `person 目标 PENDING_DELETE 应用失败：${JSON.stringify(applyRes)}`)
        assert.equal(count(r2db, "SELECT COUNT(*) AS n FROM pending_deletes WHERE target_type = 'person' AND state = 'pending'"), 1)
        const packAfter = replica2.contextPack({ caller: OWNER_CHANNEL_CALLER, requester: CHAT_OWNER })
        assert.equal(packAfter.profiles.some((p) => p.qq === 'person-synthetic-1'), false, 'person 屏障生效后 contextPack 不得返回该人物档案')
      } finally {
        try { r2db.close() } catch {}
      }
    })

    await t.test('c) 关闭并重开副本 db：屏障仍持久生效，search 仍不可见', () => {
      env.closeReplica()
      const reopened = env.reopenReplica()
      assert.ok(reopened.db)
      assert.equal(count(reopened.db, 'SELECT COUNT(*) AS n FROM pending_deletes'), 1, '重开副本后屏障行仍存在')
      const row = getOne(reopened.db, 'SELECT * FROM pending_deletes WHERE event_id = ?', intent1)
      assert.equal(row.state, 'pending')
      assert.deepEqual(ownerSearchIds(reopened.store, '茉莉花茶'), [], '重开副本后 search 仍必须不可见')
      assert.deepEqual(ownerSearchIds(reopened.store, '老爹的生日'), [m2])
    })

    await t.test('d) 幂等：从 0 重拉同一批事件重复 apply → appliedCount=0 且不产生重复屏障', () => {
      const before = {
        pending: count(env.replicaDb, 'SELECT COUNT(*) AS n FROM pending_deletes'),
        ledger: count(env.replicaDb, 'SELECT COUNT(*) AS n FROM sync_events'),
        seq: getLatestSequence(env.replicaDb),
      }
      const pulled = pullSyncEvents(env.masterDb, { fromSeq: 0, limit: 500 })
      const res = applySyncEvents(env.replicaDb, pulled.events, { expectedSourceNode: MASTER_NODE })
      assert.equal(res.ok, true)
      assert.equal(res.appliedCount, 0, '重复应用已同步事件必须 appliedCount=0')
      assert.equal(res.currentSeq, before.seq)

      assert.equal(count(env.replicaDb, 'SELECT COUNT(*) AS n FROM pending_deletes'), before.pending)
      assert.equal(count(env.replicaDb, 'SELECT COUNT(*) AS n FROM pending_deletes'), 1)
      assert.equal(count(env.replicaDb, 'SELECT COUNT(*) AS n FROM sync_events'), before.ledger, '账本不得重复写入')
      assert.deepEqual(ownerSearchIds(env.replicaStore, '茉莉花茶'), [])
    })

    await t.test('h) 失序：跳过 PENDING_DELETE 直接应用 PENDING_DELETE_CANCELLED → GAP_DETECTED，屏障不变', () => {
      const currentSeq = getLatestSequence(env.replicaDb)
      const pendingBefore = count(env.replicaDb, "SELECT COUNT(*) AS n FROM pending_deletes WHERE state = 'pending'")
      const ledgerBefore = count(env.replicaDb, 'SELECT COUNT(*) AS n FROM sync_events')

      const gapEvent = {
        event_id: 'rev312-fake-cancel-gap',
        sequence: currentSeq + 2, // 故意跳号
        schema_version: 1,
        event_type: 'PENDING_DELETE_CANCELLED',
        source_node: MASTER_NODE,
        timestamp: Date.now(),
        payload: { eventId: intent1, cancelledBy: 'qq-plugin', cancelledAt: Date.now(), reason: '失序测试' },
      }
      const res = applySyncEvents(env.replicaDb, [gapEvent], { expectedSourceNode: MASTER_NODE })
      assert.equal(res.ok, false)
      assert.equal(res.error, 'GAP_DETECTED')
      assert.equal(res.expectedSeq, currentSeq + 1)
      assert.equal(res.receivedSeq, currentSeq + 2)

      assert.equal(count(env.replicaDb, "SELECT COUNT(*) AS n FROM pending_deletes WHERE state = 'pending'"), pendingBefore)
      assert.equal(count(env.replicaDb, 'SELECT COUNT(*) AS n FROM sync_events'), ledgerBefore, 'GAP 时不得写账本')
      assert.equal(getOne(env.replicaDb, 'SELECT state FROM pending_deletes WHERE event_id = ?', intent1).state, 'pending')
      assert.deepEqual(ownerSearchIds(env.replicaStore, '茉莉花茶'), [])
    })

    await t.test('e) 主库 cancelForget → 副本应用 PENDING_DELETE_CANCELLED → state=cancelled、search 恢复可见', () => {
      const cancelRes = env.master.cancelForget({
        caller: OWNER_CHANNEL_CALLER,
        body: { eventId: intent1, reason: '主人显式取消（测试）', chat: CHAT_OWNER },
        authCtx: env.authCtx,
      })
      assert.equal(cancelRes.ok, true, `主库 cancelForget 失败：${JSON.stringify(cancelRes)}`)
      assert.equal(cancelRes.cancelled, true)
      assert.equal(getOne(masterDb, 'SELECT state FROM pending_deletes WHERE event_id = ?', intent1).state, 'cancelled')

      const { pulled, applied } = syncNew(env)
      const cancelEvents = pulled.events.filter((e) => e.event_type === 'PENDING_DELETE_CANCELLED')
      assert.equal(cancelEvents.length, 1, '主库应产生 1 条 PENDING_DELETE_CANCELLED')
      assert.equal(applied.ok, true, `副本应用取消事件失败：${JSON.stringify(applied)}`)
      assert.equal(applied.appliedCount, pulled.count)

      const row = getOne(env.replicaDb, 'SELECT * FROM pending_deletes WHERE event_id = ?', intent1)
      assert.equal(row.state, 'cancelled')
      assert.equal(row.cancelled_by, 'qq-plugin')
      assert.equal(row.cancel_reason, '主人显式取消（测试）')
      assert.ok(Number(row.cancelled_at) > 0)
      assert.deepEqual(ownerSearchIds(env.replicaStore, '茉莉花茶'), [m1], '取消后副本 search 应恢复可见')
    })

    await t.test('f) 主库 approve → 副本应用 MEMORY_STATUS_UPDATE(forgotten) → 墓碑/pending=confirmed/读取不返回', () => {
      // 重新登记一次删除意图（真实链路：cancel 后再次申请），再走 approve
      const intent2 = `intent-rev312-${Date.now()}-2`
      const reIntent = detectIntent(env, { id: m1, eventId: intent2, reason: '再次申请遗忘（测试）' })
      assert.equal(reIntent.ok, true)
      let synced = syncNew(env)
      assert.equal(synced.applied.ok, true)
      assert.equal(count(env.replicaDb, 'SELECT COUNT(*) AS n FROM pending_deletes'), 2, '副本应有 cancelled + pending 两行')
      assert.deepEqual(ownerSearchIds(env.replicaStore, '茉莉花茶'), [], '新 pending 屏障必须立即生效')

      const approveRes = env.master.forget({
        caller: OWNER_CHANNEL_CALLER,
        body: { id: m1, action: 'approve', reason: '主人批准遗忘（测试）', chat: CHAT_OWNER },
      })
      assert.equal(approveRes.ok, true, `主库 approve 失败：${JSON.stringify(approveRes)}`)
      assert.equal(approveRes.status, 'forgotten')
      const tombstoneId = approveRes.tombstoneId
      assert.match(tombstoneId, /^forget:memories:/)
      assert.equal(getOne(masterDb, 'SELECT status FROM memories WHERE id = ?', m1).status, 'forgotten')
      assert.equal(count(masterDb, 'SELECT COUNT(*) AS n FROM tombstones WHERE target_id = ?', m1), 1)
      assert.equal(getOne(masterDb, 'SELECT state FROM pending_deletes WHERE event_id = ?', intent2).state, 'confirmed')

      synced = syncNew(env)
      const statusEvents = synced.pulled.events.filter((e) => e.event_type === 'MEMORY_STATUS_UPDATE')
      assert.equal(statusEvents.length, 1)
      const payload = statusEvents[0].payload
      assert.equal(payload.status, 'forgotten')
      assert.equal(payload.tombstoneId, tombstoneId)
      assert.ok(Array.isArray(payload.pending_delete_confirm) && payload.pending_delete_confirm.some((c) => c.eventId === intent2))
      assert.equal(synced.applied.ok, true, `副本应用遗忘终态失败：${JSON.stringify(synced.applied)}`)

      // 真实 SQLite 断言：memories.status / tombstones / pending_deletes 三表一致
      assert.equal(getOne(env.replicaDb, 'SELECT status FROM memories WHERE id = ?', m1).status, 'forgotten')
      assert.equal(count(env.replicaDb, 'SELECT COUNT(*) AS n FROM tombstones'), 1)
      const tomb = getOne(env.replicaDb, 'SELECT * FROM tombstones WHERE target_id = ?', m1)
      assert.equal(tomb.id, tombstoneId)
      assert.equal(tomb.target_type, 'memory')
      const pendingRow = getOne(env.replicaDb, 'SELECT * FROM pending_deletes WHERE event_id = ?', intent2)
      assert.equal(pendingRow.state, 'confirmed')
      assert.ok(Number(pendingRow.confirmed_at) > 0)
      assert.equal(pendingRow.tombstone_id, tombstoneId)
      assert.equal(count(env.replicaDb, "SELECT COUNT(*) AS n FROM pending_deletes WHERE state = 'pending'"), 0)
      assert.equal(count(env.replicaDb, "SELECT COUNT(*) AS n FROM pending_deletes WHERE state = 'cancelled'"), 1)
      assert.deepEqual(ownerSearchIds(env.replicaStore, '茉莉花茶'), [], 'forgotten 后副本 search 必须始终不可见')
      assert.equal(env.replicaStore.listPendingForgets({ state: 'pending' }).count, 0, '副本 pending 读取不得返回 confirmed 项')
    })

    await t.test('g) 旧 MEMORY_UPSERT 重放不得复活：墓碑存在时忽略数据写但仍记账', () => {
      const masterRow = getOne(masterDb, 'SELECT * FROM memories WHERE id = ?', m1)
      assert.equal(masterRow.status, 'forgotten')
      // 构造带新 sequence 的“旧 upsert”：payload.row 为同一目标且 status=active
      const replayRow = {
        ...masterRow,
        status: 'active',
        text: '复活尝试：旧 MEMORY_UPSERT 重放（不得生效）',
        updated_at: Date.now(),
      }
      const before = getLatestSequence(env.masterDb)
      const written = recordSyncEvent(env.masterDb, {
        eventType: 'MEMORY_UPSERT',
        sourceNode: MASTER_NODE,
        payload: { table: 'memories', row: replayRow },
      })
      assert.equal(written.sequence, before + 1, '重放事件必须带新的连续 sequence')

      const synced = syncNew(env)
      assert.equal(synced.pulled.events.length, 1)
      assert.equal(synced.pulled.events[0].event_type, 'MEMORY_UPSERT')
      assert.equal(synced.applied.ok, true, `副本应用重放 upsert 应成功但忽略数据：${JSON.stringify(synced.applied)}`)
      assert.equal(synced.applied.appliedCount, 1, '事件仍计入 applied 并写 sync_events')

      const after = getOne(env.replicaDb, 'SELECT * FROM memories WHERE id = ?', m1)
      assert.equal(after.status, 'forgotten', '重放 upsert 不得把 status 覆盖回 active')
      assert.notEqual(after.text, replayRow.text, '重放 upsert 的数据写入必须被忽略')
      assert.equal(count(env.replicaDb, 'SELECT COUNT(*) AS n FROM tombstones WHERE target_id = ?', m1), 1)
      const ledger = getOne(env.replicaDb, 'SELECT * FROM sync_events WHERE sequence = ?', written.sequence)
      assert.ok(ledger, '忽略数据写入也必须记账（账本一致）')
      assert.equal(ledger.event_id, written.event_id)
      assert.deepEqual(ownerSearchIds(env.replicaStore, '茉莉花茶'), [], '墓碑存在时 search 必须始终不可见')
    })

    await t.test('i) 故障注入：pending_deletes BEFORE INSERT RAISE(FAIL) → APPLY_EVENT_FAILED + 事务整体回滚', () => {
      assert.equal(getOne(env.replicaDb, 'SELECT status FROM memories WHERE id = ?', m2).status, 'active')
      assert.deepEqual(ownerSearchIds(env.replicaStore, '老爹的生日'), [m2])

      const intent3 = `intent-rev312-${Date.now()}-3`
      const reg = detectIntent(env, { id: m2, eventId: intent3, reason: '故障注入目标' })
      assert.equal(reg.ok, true)
      const pulled = pullSyncEvents(env.masterDb, { fromSeq: getLatestSequence(env.replicaDb), limit: 50 })
      assert.equal(pulled.count, 1)
      assert.equal(pulled.events[0].event_type, 'PENDING_DELETE')
      const failedSeq = pulled.events[0].sequence

      const ledgerBefore = count(env.replicaDb, 'SELECT COUNT(*) AS n FROM sync_events')
      const pendingBefore = count(env.replicaDb, 'SELECT COUNT(*) AS n FROM pending_deletes')
      env.replicaDb.exec(`
        CREATE TRIGGER rev312_fail_pending_insert
        BEFORE INSERT ON pending_deletes
        BEGIN
          SELECT RAISE(FAIL, 'SIMULATED_PENDING_DELETE_INSERT_FAILURE');
        END;
      `)
      try {
        const failed = applySyncEvents(env.replicaDb, pulled.events, { expectedSourceNode: MASTER_NODE })
        assert.equal(failed.ok, false)
        assert.equal(failed.error, 'APPLY_EVENT_FAILED')
        assert.equal(failed.failedSequence, failedSeq)
        assert.match(String(failed.message), /SIMULATED_PENDING_DELETE_INSERT_FAILURE/)

        // 原子性：该事件未写账本；未留下半应用屏障行；此前已应用状态不变
        assert.equal(count(env.replicaDb, 'SELECT COUNT(*) AS n FROM sync_events'), ledgerBefore, '失败事件不得写入 sync_events')
        assert.equal(getOne(env.replicaDb, 'SELECT * FROM sync_events WHERE sequence = ?', failedSeq), undefined)
        assert.equal(count(env.replicaDb, 'SELECT COUNT(*) AS n FROM pending_deletes'), pendingBefore, '失败事件不得留下屏障行')
        assert.equal(getOne(env.replicaDb, 'SELECT COUNT(*) AS n FROM pending_deletes WHERE event_id = ?', intent3).n, 0)
        assert.equal(getLatestSequence(env.replicaDb), failedSeq - 1, '失败事件不得推进副本 sequence')
        assert.deepEqual(ownerSearchIds(env.replicaStore, '老爹的生日'), [m2], '屏障未建立，目标仍可见')
      } finally {
        env.replicaDb.exec('DROP TRIGGER rev312_fail_pending_insert')
      }

      // 故障解除后同一事件可正常补齐（证明失败是事务级而非永久损坏）
      const retried = applySyncEvents(env.replicaDb, pulled.events, { expectedSourceNode: MASTER_NODE })
      assert.equal(retried.ok, true, `故障解除后重试失败：${JSON.stringify(retried)}`)
      assert.equal(retried.appliedCount, 1)
      assert.equal(getOne(env.replicaDb, 'SELECT state FROM pending_deletes WHERE event_id = ?', intent3).state, 'pending')
      assert.deepEqual(ownerSearchIds(env.replicaStore, '老爹的生日'), [], '补齐后副本 search 必须不可见')
    })

    await t.test('j) FORGET_DELIVERY_FAILURE / FORGET_RETRY 同步：副本 pending 列值与主库对齐且不解除屏障', () => {
      const intent3 = getOne(env.replicaDb, "SELECT event_id FROM pending_deletes WHERE target_id = ? AND state = 'pending'", m2).event_id
      const failRes = env.master.reportForgetFailure({
        caller: OWNER_CHANNEL_CALLER,
        body: { eventId: intent3, error: 'SIMULATED_DELIVERY_FAILURE', quarantined: true },
      })
      assert.equal(failRes.ok, true, `主库 reportForgetFailure 失败：${JSON.stringify(failRes)}`)
      const masterFailed = getOne(masterDb, 'SELECT * FROM pending_deletes WHERE event_id = ?', intent3)
      assert.equal(masterFailed.attempts, 1)
      assert.equal(masterFailed.degraded, 1)

      let synced = syncNew(env)
      assert.equal(synced.applied.ok, true, `副本同步 FORGET_DELIVERY_FAILURE 失败：${JSON.stringify(synced.applied)}`)
      const replicaFailed = getOne(env.replicaDb, 'SELECT * FROM pending_deletes WHERE event_id = ?', intent3)
      assert.equal(replicaFailed.state, 'pending', '投递失败不得解除屏障')
      assert.equal(replicaFailed.attempts, 1)
      assert.equal(replicaFailed.degraded, 1)
      assert.equal(replicaFailed.last_error, masterFailed.last_error)
      assert.equal(replicaFailed.updated_at, masterFailed.updated_at)
      assert.deepEqual(ownerSearchIds(env.replicaStore, '老爹的生日'), [], 'degraded 屏障仍必须阻断读取')

      const retryRes = env.master.retryPendingForget({ caller: ADMIN_CALLER, eventId: intent3 })
      assert.equal(retryRes.ok, true, `主库 retryPendingForget 失败：${JSON.stringify(retryRes)}`)
      synced = syncNew(env)
      assert.equal(synced.applied.ok, true, `副本同步 FORGET_RETRY 失败：${JSON.stringify(synced.applied)}`)
      const replicaRetried = getOne(env.replicaDb, 'SELECT * FROM pending_deletes WHERE event_id = ?', intent3)
      assert.equal(replicaRetried.attempts, 0)
      assert.equal(replicaRetried.degraded, 0)
      assert.equal(replicaRetried.last_error, '')
      assert.equal(replicaRetried.state, 'pending')
      assert.deepEqual(ownerSearchIds(env.replicaStore, '老爹的生日'), [], '重试后屏障仍必须阻断读取')
    })

    // 终态证据摘要：全部数值均来自真实 SQLite 查询（供交付报告引用）
    const summary = {
      master: {
        maxSeq: getLatestSequence(masterDb),
        pendingRows: count(masterDb, 'SELECT COUNT(*) AS n FROM pending_deletes'),
        pendingByState: getAll(masterDb, 'SELECT state, COUNT(*) AS n FROM pending_deletes GROUP BY state ORDER BY state'),
        tombstones: count(masterDb, 'SELECT COUNT(*) AS n FROM tombstones'),
        forgottenMemories: count(masterDb, "SELECT COUNT(*) AS n FROM memories WHERE status = 'forgotten'"),
      },
      replica: {
        maxSeq: getLatestSequence(env.replicaDb),
        pendingRows: count(env.replicaDb, 'SELECT COUNT(*) AS n FROM pending_deletes'),
        pendingByState: getAll(env.replicaDb, 'SELECT state, COUNT(*) AS n FROM pending_deletes GROUP BY state ORDER BY state'),
        tombstones: count(env.replicaDb, 'SELECT COUNT(*) AS n FROM tombstones'),
        forgottenMemories: count(env.replicaDb, "SELECT COUNT(*) AS n FROM memories WHERE status = 'forgotten'"),
        legacyMemories: getAll(env.masterDb, 'SELECT id, status FROM memories WHERE id IN (?, ?)', m1, m2),
        replicaMemories: getAll(env.replicaDb, 'SELECT id, status FROM memories WHERE id IN (?, ?)', m1, m2),
      },
    }
    console.log('[REV312-SYNC-SUMMARY] ' + JSON.stringify(summary))
  } finally {
    env.cleanup()
  }
})

test('拒绝非法登记终态和同序不同事件或载荷', () => {
  const master = openDb(':memory:')
  const replica = openDb(':memory:')
  try {
    recordSyncEvent(master, {
      eventType: 'PENDING_DELETE',
      sourceNode: MASTER_NODE,
      payload: { eventId: 'synthetic-forget', targetId: 'synthetic-memory', state: 'pending' },
    })
    const [event] = pullSyncEvents(master).events
    const illegal = { ...event, payload: { ...event.payload, state: 'confirmed' } }
    assert.equal(applySyncEvents(replica, [illegal]).error, 'APPLY_EVENT_FAILED')
    assert.equal(getLatestSequence(replica), 0)
    assert.equal(count(replica, 'SELECT COUNT(*) AS n FROM pending_deletes'), 0)
    assert.equal(applySyncEvents(replica, [event]).appliedCount, 1)
    assert.equal(applySyncEvents(replica, [event]).appliedCount, 0)
    assert.equal(applySyncEvents(replica, [{ ...event, event_id: 'conflicting-event' }]).error, 'SEQUENCE_CONFLICT')
    assert.equal(applySyncEvents(replica, [illegal]).error, 'SEQUENCE_CONFLICT')
    assert.equal(getLatestSequence(replica), 1)
    assert.equal(replica.prepare('SELECT state FROM pending_deletes').get().state, 'pending')
  } finally {
    replica.close()
    master.close()
  }
})
