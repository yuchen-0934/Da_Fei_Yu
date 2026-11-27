// AURABOT-REV3.1.2 / TASK-01：单 Client ForgetIntent 渠道鉴权回归（真实 HTTP + 真实临时 SQLite）
//
// 背景缺陷：features/memory-core-client.js 的 forgetIntent()/forgetCancel()/forgetFailure()
// 使用 `this.adminToken || this.token`。而 memory-core-r3 的 /v1/forget/intent 要求
// 【渠道令牌】+【已验证主人私聊上下文】；admin 令牌按设计无法冒充主人私聊（policy.js
// resolveTrustedRequester 对 base=admin 返回 anonymous）。结果真实产品（单 Client：渠道
// 令牌 + 管理令牌）登记删除意图被 403，只能退回 local-only，Core 侧屏障无法建立。
//
// 本测试**只使用一个 MemoryCoreClient 实例**（token=渠道令牌, adminToken=管理令牌），
// 不构造第二个渠道 Client 绕过产品鉴权；所有断言都核对 Core SQLite 实际状态。
//
// 用例：
//   0. 种子记忆可被主人私聊检索到（为 ③ 提供“登记前可见”的真实基线）
//   ① 主人 /v1/forget/intent → 200，pending_deletes +1（state=pending），同步事件 PENDING_DELETE 落账
//   ② 同 args 重复 intent → 幂等，pending_deletes 计数不变
//   ③ intent 后同一主人私聊 search → 目标立即不可见（Core 全局读屏障）
//   ④ 非主人私聊 / 主人群聊登记 intent → 403，pending_deletes 不增加，不产生成功回执
//   ⑤ Core 离线（已关闭端口）→ forgetIntent 返回 ok:false（网络错误），不假报登记成功
//   ⑥ 同一单 Client 用 adminToken 执行 forget approve → status=forgotten / pending=confirmed / tombstone 存在
//   ⑦ 渠道令牌 cancel 生效（pending state=cancelled、无墓碑、搜索恢复可见、Core 屏障解除）
//
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createServer } from 'node:net'

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const coreRoot = resolve(pluginRoot, '..', 'memory-core-r3')
const coreSrc = (...segments) => resolve(coreRoot, 'src', ...segments)
const { openDb } = await import(pathToFileURL(coreSrc('db.js')).href)
const { initIdentity } = await import(pathToFileURL(coreSrc('identity.js')).href)
const { createStore } = await import(pathToFileURL(coreSrc('store.js')).href)
const { createApi } = await import(pathToFileURL(coreSrc('api.js')).href)
const { initP0ValueAxioms } = await import(pathToFileURL(coreSrc('value-guard.js')).href)
const { applySyncEvents, getLatestSequence, pullSyncEvents } = await import(pathToFileURL(coreSrc('sync-ledger.js')).href)
import { MemoryCoreClient } from '../src/features/memory-core-client.js'
import memoryModule from '../src/modules/memory/index.js'

const OWNER_QQ = '90001'                       // 合成主人身份（禁止使用真实 QQ）
const FRIEND_QQ = '90002'
const GROUP_ID = '90003'
const ownerChat = { kind: 'private', userId: OWNER_QQ, chatId: `private:${OWNER_QQ}` }
const friendChat = { kind: 'private', userId: FRIEND_QQ, chatId: `private:${FRIEND_QQ}` }
const ownerGroupChat = { kind: 'group', groupId: GROUP_ID, userId: OWNER_QQ, chatId: `group:${GROUP_ID}` }
const ownerRequester = ownerChat

// 完全合成的渠道权限，不读取研发或生产 Config。
const channelPerms = ['search', 'context:read', 'traits:read', 'propose', 'event', 'update', 'archive', 'forget:apply', 'forget:cancel', 'forget:read']
const channelToken = 'rev312-synthetic-channel-token'
const adminToken = 'rev312-synthetic-admin-token'
const restrictedToken = 'rev315-synthetic-channel-without-cancel'
const admin = { name: 'admin', base: 'admin', perms: new Set(['*']) }
const channel = { name: 'qq-plugin', base: 'channel', perms: new Set(channelPerms) }
const cfg = {
  ownerQQ: OWNER_QQ,
  identityId: 'aurabot-rev312-core',
  recallLogKeep: 100,
  search: { defaultMode: 'core', defaultLimit: 6, minScore: 0.2 },
  tokenMap: new Map([[adminToken, admin], [channelToken, channel],
    [restrictedToken, { ...channel, perms: new Set(channelPerms.filter((perm) => perm !== 'forget:cancel')) }]]),
}

const results = []
async function test(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`  PASS  ${name}`) }
  catch (e) { results.push({ name, ok: false, error: e?.message || String(e) }); console.log(`  FAIL  ${name}\n        ${e?.message || e}`) }
}

const root = mkdtempSync(join(tmpdir(), 'rev312-forget-single-'))
const db = openDb(join(root, 'core.db'))
initIdentity(db, { identityId: cfg.identityId, creator: cfg.ownerQQ, now: 1700000000000 })
const store = createStore({ db, cfg })
const server = createApi({ cfg, store })
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const baseUrl = 'http://127.0.0.1:' + server.address().port

// 单个 Client 实例：渠道令牌负责 intent/cancel/failure，adminToken 只用于 forget approve 等管理动作。
const client = new MemoryCoreClient({ baseUrl, token: channelToken, adminToken, timeoutMs: 1500, log: () => {} })

// ---- Core SQLite 观测 ----
function memoryStatus(id) {
  return db.prepare('SELECT status FROM memories WHERE id = ?').get(id)?.status
}
function pendingRow(eventId) {
  return db.prepare('SELECT * FROM pending_deletes WHERE event_id = ?').get(eventId)
}
function pendingCount() {
  return db.prepare('SELECT COUNT(*) AS n FROM pending_deletes').get().n
}
function tombstoneFor(targetId) {
  return db.prepare('SELECT * FROM tombstones WHERE target_type = ? AND target_id = ?').get('memory', targetId)
}
function syncEventCount(eventType) {
  return db.prepare('SELECT COUNT(*) AS n FROM sync_events WHERE event_type = ?').get(eventType).n
}
function makeMemory(text, refs = []) {
  const p = store.propose({
    caller: admin,
    body: {
      text, kind: 'fact', layer: 'L3', namespace: 'owner', chat: ownerChat,
      evidence: refs.length ? refs.map(ref => ({ kind: 'manual', ref, ts: Date.now() })) : [{ kind: 'manual', ref: 'rev312-fixture', ts: Date.now() }],
    },
  })
  assert.ok(p.id, `提案创建失败：${JSON.stringify(p)}`)
  const c = store.confirm({ caller: admin, body: { id: p.id, decision: 'APPROVE_NEW' } })
  assert.ok(c.memoryId, `提案确认失败：${JSON.stringify(c)}`)
  return c.memoryId
}
async function searchIds(query) {
  const res = await client.search({ query, limit: 10, mode: 'core', requester: ownerRequester })
  assert.equal(res.ok, true, `search 失败：${JSON.stringify(res)}`)
  return (res.data?.hits || []).map((h) => h.id)
}

const memIntent = makeMemory('REV312-CANARY-ALPHA intent-target')
const memDenied = makeMemory('REV312-CANARY-BRAVO denied-target')
const memOffline = makeMemory('REV312-CANARY-CHARLIE offline-target')
const memCancel = makeMemory('REV312-CANARY-DELTA cancel-target')

const intentEventId = 'rev312-intent-alpha-1'
let pendingCountAtStart = 0

await test('0. 登记前：主人私聊 search 能看到种子记忆（真实检索基线）', async () => {
  pendingCountAtStart = pendingCount()
  const ids = await searchIds('rev312 canary alpha')
  assert.ok(ids.includes(memIntent), `登记前应检索到目标：${JSON.stringify(ids)}`)
  const idsDenied = await searchIds('rev312 canary bravo')
  assert.ok(idsDenied.includes(memDenied), `登记前应检索到 denied 目标：${JSON.stringify(idsDenied)}`)
})

await test('1. ① 单 Client 主人私聊 intent → 200 且 pending_deletes +1、PENDING_DELETE 同步事件落账', async () => {
  const syncBefore = syncEventCount('PENDING_DELETE')
  const res = await client.forgetIntent({ id: memIntent, eventId: intentEventId, reason: 'rev312 owner forget', chat: ownerChat })
  assert.equal(res.ok, true, `forgetIntent 必须成功：${JSON.stringify(res)}`)
  assert.equal(res.status, 200)
  assert.equal(res.data?.ok, true, JSON.stringify(res.data))
  assert.equal(res.data?.eventId, intentEventId)
  assert.equal(res.data?.created, true)
  assert.equal(res.data?.duplicate, false)

  const row = pendingRow(intentEventId)
  assert.ok(row, 'Core SQLite 必须存在 pending_deletes 行')
  assert.equal(row.state, 'pending')
  assert.equal(row.target_id, memIntent)
  assert.equal(row.target_type, 'memory')
  assert.equal(pendingCount(), pendingCountAtStart + 1, 'pending_deletes 计数必须 +1')
  assert.equal(syncEventCount('PENDING_DELETE'), syncBefore + 1, '必须落一条 PENDING_DELETE 同步事件')
  assert.equal(memoryStatus(memIntent), 'active', '登记意图阶段不得提前改业务状态')
})

await test('2. ② 同 args 重复 intent 幂等 → 计数不变、状态仍 pending', async () => {
  const before = pendingCount()
  const res = await client.forgetIntent({ id: memIntent, eventId: intentEventId, reason: 'rev312 owner forget', chat: ownerChat })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.data?.duplicate, true)
  assert.equal(res.data?.created, false)
  assert.equal(pendingCount(), before, '幂等重复登记不得新增 pending_deletes 行')
  assert.equal(pendingRow(intentEventId).state, 'pending')
})

await test('3. ③ intent 后同一主人私聊 search：目标立即不可见（Core 全局读屏障）', async () => {
  const ids = await searchIds('rev312 canary alpha')
  assert.ok(!ids.includes(memIntent), `登记意图后目标必须立即不可见：${JSON.stringify(ids)}`)
  // 屏障来自真实 SQLite 的 pending 行，而不是 API 返回自说自话
  assert.equal(pendingRow(intentEventId).state, 'pending')
  assert.equal(memoryStatus(memIntent), 'active', '读屏障生效时业务行仍为 active（屏障在读取层）')
})

await test('4. ④ 非主人私聊 / 主人群聊 intent → 403，pending 不增加、无成功回执', async () => {
  const before = pendingCount()
  const friendRes = await client.forgetIntent({ id: memDenied, eventId: 'rev312-denied-friend', chat: friendChat })
  assert.equal(friendRes.ok, false, `非主人私聊必须失败：${JSON.stringify(friendRes)}`)
  assert.ok([401, 403].includes(friendRes.status), `HTTP 状态应为 401/403，实际 ${friendRes.status}`)
  assert.notEqual(friendRes.data?.ok, true, '不得产生成功回执')
  assert.equal(pendingRow('rev312-denied-friend'), undefined, '非主人身份不得写入 pending_deletes')

  const groupRes = await client.forgetIntent({ id: memDenied, eventId: 'rev312-denied-group', chat: ownerGroupChat })
  assert.equal(groupRes.ok, false, `主人群聊必须失败：${JSON.stringify(groupRes)}`)
  assert.ok([401, 403].includes(groupRes.status), `HTTP 状态应为 401/403，实际 ${groupRes.status}`)
  assert.notEqual(groupRes.data?.ok, true)
  assert.equal(pendingRow('rev312-denied-group'), undefined, '群聊上下文不得写入 pending_deletes')
  assert.equal(pendingCount(), before, '被拒绝的登记不得改变 pending_deletes 计数')
})

await test('5. ⑤ Core 离线（已关闭端口）→ forgetIntent 明确失败，不假报登记成功', async () => {
  const deadPort = await new Promise((resolvePort) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolvePort(p)) })
  })
  const offlineClient = new MemoryCoreClient({ baseUrl: `http://127.0.0.1:${deadPort}`, token: channelToken, adminToken, timeoutMs: 800, log: () => {} })
  const before = pendingCount()
  const res = await offlineClient.forgetIntent({ id: memOffline, eventId: 'rev312-offline-1', chat: ownerChat })
  assert.equal(res.ok, false, `Core 离线必须返回失败：${JSON.stringify(res)}`)
  assert.equal(res.status, 0, '网络层失败 status 应为 0')
  assert.notEqual(res.data?.ok, true, '不得假报 Core 登记成功')
  assert.ok(String(res.error || '').length > 0, '必须带明确网络/超时错误')
  assert.equal(pendingRow('rev312-offline-1'), undefined, '离线时 Core 不可能写入 pending_deletes')
  assert.equal(pendingCount(), before)
})

await test('6. ⑥ 同一单 Client 用 adminToken 执行 forget approve → forgotten / confirmed / tombstone', async () => {
  const res = await client.forget({ id: memIntent, eventId: intentEventId, reason: 'rev312 owner forget', chat: ownerChat })
  assert.equal(res.ok, true, `approve 必须成功：${JSON.stringify(res)}`)
  assert.equal(res.status, 200)
  assert.equal(res.data?.status, 'forgotten')
  assert.equal(res.data?.id, memIntent)
  assert.ok(res.data?.tombstoneId, 'approve 必须返回墓碑 id')
  assert.equal(res.data?.receipt?.eventId, intentEventId, '回执 eventId 必须匹配')
  assert.equal(res.data?.receipt?.tombstoneId, res.data.tombstoneId)

  assert.equal(memoryStatus(memIntent), 'forgotten', '业务行状态必须为 forgotten')
  const pending = pendingRow(intentEventId)
  assert.equal(pending.state, 'confirmed', 'pending_deletes 必须闭合为 confirmed')
  assert.equal(pending.tombstone_id, res.data.tombstoneId, 'pending_deletes 必须记录同一墓碑 id')
  const tomb = tombstoneFor(memIntent)
  assert.ok(tomb, 'tombstones 表必须存在该目标的墓碑')
  assert.equal(tomb.id, res.data.tombstoneId)
  const ids = await searchIds('rev312 canary alpha')
  assert.ok(!ids.includes(memIntent), '墓碑确认后目标仍不可见')
})

await test('7. ⑦ 渠道令牌 cancel 生效：state=cancelled、无墓碑、搜索恢复可见、Core 屏障解除', async () => {
  const eid = 'rev312-intent-delta-cancel'
  const intent = await client.forgetIntent({ id: memCancel, eventId: eid, reason: 'rev312 cancel fixture', chat: ownerChat })
  assert.equal(intent.ok, true, JSON.stringify(intent))
  assert.equal(pendingRow(eid).state, 'pending')
  let ids = await searchIds('rev312 canary delta')
  assert.ok(!ids.includes(memCancel), 'cancel 前屏障必须生效')

  const cancelledSyncBefore = syncEventCount('PENDING_DELETE_CANCELLED')
  const res = await client.forgetCancel({ eventId: eid, reason: 'rev312 owner cancel', chat: ownerChat })
  assert.equal(res.ok, true, `渠道令牌 cancel 应成功：${JSON.stringify(res)}`)
  assert.equal(res.data?.cancelled, true)
  assert.equal(res.data?.eventId, eid)

  const row = pendingRow(eid)
  assert.equal(row.state, 'cancelled', 'pending_deletes 必须转为 cancelled')
  assert.equal(tombstoneFor(memCancel), undefined, '取消删除不得产生墓碑')
  assert.equal(syncEventCount('PENDING_DELETE_CANCELLED'), cancelledSyncBefore + 1, '必须落 PENDING_DELETE_CANCELLED 同步事件')
  ids = await searchIds('rev312 canary delta')
  assert.ok(ids.includes(memCancel), `cancel 后目标必须恢复可见：${JSON.stringify(ids)}`)
  assert.equal(memoryStatus(memCancel), 'active', '取消删除不得改动业务行状态')

  const barrier = await client.forgetBarrier()
  assert.equal(barrier.ok, true, `Core 屏障查询失败：${JSON.stringify(barrier)}`)
  const blockedIds = (barrier.data?.pending || []).map((p) => p.eventId)
  assert.ok(!blockedIds.includes(eid), '取消后该删除必须退出 Core 屏障')
  assert.equal(barrier.data?.pendingCount, 0, `取消后不得再有 pending 删除，实际 ${JSON.stringify(barrier.data)}`)
  // 注：此前的 ⑥ 已产生真实墓碑，tombstones 会持续参与全局读屏障（纵深防御），
  // 因此这里不断言全局 active=false；对“取消”的正确断言是：该目标恢复可见、无 pending 行、无新墓碑。
})

await test('真实 Core 便签与 Memory Adapter 在遗忘登记、取消、审批后保持一致', async () => {
  const text = '合成静态金丝雀正文'
  const id = makeMemory(text)
  db.prepare("UPDATE memories SET retention_class = 'P2' WHERE id = ?").run(id)
  initP0ValueAxioms(db, cfg)
  const traitMarker = '合成身份衍生标记'
  db.prepare(`INSERT INTO self_traits
    (id, name, description, strength, evidence_count, confidence, evidence_ids_json, created_at, updated_at)
    VALUES ('rev314-trait', ?, ?, 0.9, 2, 0.9, ?, 1, 1)`)
    .run(traitMarker, traitMarker, JSON.stringify([id]))
  let identityProvider
  let promptHook
  const noop = () => {}
  const adapter = memoryModule.setup({
    core: { hub: { setIdentityProvider: (fn) => { identityProvider = fn } } },
    config: () => ({ ...cfg, memory: { useCore: true, enabled: true, resilient: false,
      coreUrl: baseUrl, coreToken: channelToken, adminToken } }),
    log: noop, context: noop, every: noop, tool: noop, route: noop,
    on: (event, fn) => { if (event === 'prompt') promptHook = fn },
  })
  const note = async () => (await client.getContinuityNote(ownerChat)).data?.noteText || ''
  const context = async () => {
    const parts = await promptHook([{ type: 'text', text: '合成提问' }], { chat: ownerChat, sessionId: 'synthetic-forget-session' })
    return [identityProvider(ownerChat), ...parts.map((part) => part.text)].join('\n')
  }
  const intent = (eventId) => client.forgetIntent({ id, eventId, chat: ownerChat })

  assert.ok((await note()).includes(text))
  assert.ok((await context()).includes(text))
  assert.ok(identityProvider(ownerChat).includes(traitMarker))
  assert.equal((await intent('rev314-note-cancel')).ok, true)
  assert.equal(pendingRow('rev314-note-cancel').state, 'pending')
  assert.ok(!(await note()).includes(text))
  const contextPack = adapter.client.contextPack.bind(adapter.client)
  adapter.client.contextPack = async () => ({ ok: false })
  assert.ok(!(await context()).includes(text))
  assert.ok(!identityProvider(ownerChat).includes(traitMarker), 'Core revision 已变时不能复用旧 LKG')
  adapter.client.contextPack = contextPack
  assert.ok(!(await context()).includes(traitMarker))
  assert.ok(!(await searchIds(text)).includes(id))
  assert.equal((await client.forgetCancel({ eventId: 'rev314-note-cancel', chat: ownerChat })).ok, true)
  assert.ok((await context()).includes(text))
  assert.ok(identityProvider(ownerChat).includes(traitMarker))

  assert.equal((await intent('rev314-note-approve')).ok, true)
  assert.equal((await client.forget({ id, eventId: 'rev314-note-approve', chat: ownerChat })).ok, true)
  assert.equal(memoryStatus(id), 'forgotten')
  assert.equal(pendingRow('rev314-note-approve').tombstone_id, tombstoneFor(id).id)
  assert.ok(!(await context()).includes(text))
})

await test('默认渠道权限与真实 Prompt 上的多来源、三层派生遗忘', async () => {
  const rootId = makeMemory('合成源头砂砾')
  const otherId = makeMemory('合成另一来源贝壳')
  const first = makeMemory('合成派生第一层桐树', ['memory/' + rootId, 'memory/' + otherId])
  const second = makeMemory('合成派生第二层枫树', ['memory/' + first])
  const third = makeMemory('合成派生第三层松树', ['memory/' + second])
  const unknown = makeMemory('合成未知来源苔藓', ['memory/missing-source-fixture'])
  assert.match(db.prepare('SELECT evidence_json FROM memories WHERE id = ?').get(first).evidence_json, new RegExp(rootId))
  const traitText = '合成三层派生特质'
  db.prepare(`INSERT INTO self_traits
    (id, name, description, strength, evidence_count, confidence, evidence_ids_json, created_at, updated_at)
    VALUES ('rev315-trait', ?, ?, 0.99, 2, 0.9, ?, 1, 1)`)
    .run(traitText, traitText, JSON.stringify([third]))
  db.prepare("UPDATE memories SET retention_class = 'P2', created_at = ? WHERE id = ?").run(Date.now() + 1, third)
  let promptHook
  let identityProvider
  const noop = () => {}
  memoryModule.setup({
    core: { hub: { setIdentityProvider: (fn) => { identityProvider = fn } } },
    config: () => ({ ...cfg, memory: { useCore: true, enabled: true, resilient: false,
      coreUrl: baseUrl, coreToken: channelToken, adminToken } }),
    log: noop, context: noop, every: noop, tool: noop, route: noop,
    on: (event, fn) => { if (event === 'prompt') promptHook = fn },
  })
  const injected = async () => {
    const parts = await promptHook([], { chat: ownerChat, sessionId: 'rev315-source-fixture', queryText: '合成派生第三层松树' })
    return JSON.stringify([identityProvider(ownerChat), ...parts])
  }
  const note = async () => (await client.getContinuityNote(ownerChat)).data?.noteText || ''
  const intent = (id, eventId) => client.forgetIntent({ id, eventId, chat: ownerChat })
  const cancel = (eventId, chat = ownerChat) => client.forgetCancel({ eventId, chat })
  assert.ok((await injected()).includes('合成派生第三层松树'))
  assert.ok((await note()).includes('合成派生第三层松树'))
  assert.ok(identityProvider(ownerChat).includes(traitText))
  assert.ok(!(await searchIds('苔藓')).includes(unknown))
  assert.equal((await intent(rootId, 'rev315-root')).ok, true)
  assert.ok(!(await injected()).includes('合成派生第三层松树'))
  assert.ok(!(await note()).includes('合成派生第三层松树'))
  assert.ok(!identityProvider(ownerChat).includes(traitText))
  for (const [name, id] of [['桐树', first], ['枫树', second], ['松树', third], ['苔藓', unknown]]) {
    assert.ok(!(await searchIds(name)).includes(id))
  }
  assert.ok((await searchIds('贝壳')).includes(otherId))
  assert.equal((await cancel('rev315-root', friendChat)).status, 403)
  assert.equal((await cancel('rev315-root', ownerGroupChat)).status, 403)
  const restricted = new MemoryCoreClient({ baseUrl, token: restrictedToken, adminToken, log: () => {} })
  assert.equal((await restricted.forgetCancel({ eventId: 'rev315-root', chat: ownerChat })).status, 403)
  const approvalOnly = new MemoryCoreClient({ baseUrl, token: adminToken, adminToken, log: () => {} })
  assert.equal((await approvalOnly.forgetCancel({ eventId: 'rev315-root', chat: ownerChat })).status, 403)
  const channelOnly = new MemoryCoreClient({ baseUrl, token: channelToken, log: () => {} })
  assert.equal((await channelOnly.forget({ id: rootId, eventId: 'rev315-root' })).status, 403)
  assert.equal(pendingRow('rev315-root').state, 'pending')
  assert.equal((await intent(otherId, 'rev315-other')).ok, true)
  assert.equal((await cancel('rev315-root')).ok, true)
  assert.ok(!(await injected()).includes('合成派生第三层松树'), '另一来源仍待遗忘')
  assert.equal((await cancel('rev315-other')).ok, true)
  const restored = await injected()
  assert.ok(restored.includes('合成派生第三层松树'))
  assert.ok(restored.includes(traitText))
  assert.equal((await intent(rootId, 'rev315-approved-root')).ok, true)
  assert.equal((await client.forget({ id: rootId, eventId: 'rev315-approved-root', chat: ownerChat })).ok, true)
  assert.equal(memoryStatus(rootId), 'forgotten')
  const forgotten = await injected()
  assert.ok(!forgotten.includes('合成派生第三层松树'))
  assert.ok(!forgotten.includes(traitText))
  assert.ok(!(await note()).includes('合成派生第三层松树'))
})

await test('REV316: 更新前的 ID 仍可登记并审批当前版本', async () => {
  const id = makeMemory('合成待改写版本朝霞')
  const eventId = 'rev316-updated-before-intent'
  const update = await client.fetchWithTimeout('/v1/update', 'POST', {
    id, patch: { text: '合成改写完成晚霞' }, reason: 'synthetic revision', chat: ownerChat,
  }, null, null, adminToken)
  assert.equal(update.status, 200)
  const current = update.data.created
  assert.equal((await client.forgetIntent({ id, eventId, chat: ownerChat })).status, 200)
  const approve = await client.forget({ id, eventId, chat: ownerChat })
  const versions = db.prepare('SELECT id, seq, status, updated_at, superseded_by, evidence_json FROM memories WHERE id IN (?, ?) ORDER BY seq').all(id, current)
  console.log('  REV316 snapshot:', JSON.stringify({ versions, pending: pendingRow(eventId), http: approve.status, response: approve.data,
    cursor: db.prepare('SELECT MAX(sequence) AS seq FROM sync_events').get().seq }))
  assert.equal(approve.status, 200, JSON.stringify(approve.data))
  assert.equal(memoryStatus(id), 'forgotten')
  assert.equal(memoryStatus(current), 'forgotten')
  assert.equal(pendingRow(eventId).state, 'confirmed')
  assert.equal(tombstoneFor(id).id, pendingRow(eventId).tombstone_id)
  assert.ok(tombstoneFor(current))
})

await test('REV316: pending 改写、取消、审批并发及事务同步保留多层派生屏障', async () => {
  const oldText = '合成初始版本青石'
  const nextText = '合成取消后恢复青石版本'
  const futureText = '合成终态青石版本'
  const leafText = '合成三级观测：长颈鹿经过草地'
  const id = makeMemory(oldText)
  const other = makeMemory('合成并行来源雪松')
  const first = makeMemory('合成一级观测：灯塔旁有海鸥', [`memory/${id}`, `memory/${other}`])
  const second = makeMemory('合成二级观测：布谷鸟鸣于清晨', [`memory/${first}`])
  const third = makeMemory(leafText, [`memory/${second}`])
  const update = (target, patch) => client.fetchWithTimeout('/v1/update', 'POST', {
    id: target, patch, reason: 'synthetic revision', chat: ownerChat,
  }, null, null, adminToken)
  const intent = (target, eventId) => client.forgetIntent({ id: target, eventId, chat: ownerChat })
  const cancel = (eventId, chat = ownerChat) => client.forgetCancel({ eventId, chat })
  const approve = (target, eventId) => client.forget({ id: target, eventId, chat: ownerChat })
  const row = (handle, target) => handle.prepare('SELECT id, seq, text, status, updated_at, superseded_by, evidence_json FROM memories WHERE id = ?').get(target)
  const replica = openDb(join(root, 'rev316-replica.db'))
  initIdentity(replica, { identityId: cfg.identityId, creator: cfg.ownerQQ, now: 1700000000000 })
  const replicaServer = createApi({ cfg, store: createStore({ db: replica, cfg }) })
  await new Promise((done) => replicaServer.listen(0, '127.0.0.1', done))
  const replicaUrl = `http://127.0.0.1:${replicaServer.address().port}`
  function makePrompt(url) {
    let hook
    const noop = () => {}
    memoryModule.setup({
      core: { hub: { setIdentityProvider: noop } },
      config: () => ({ ...cfg, memory: { useCore: true, enabled: true, resilient: false,
        coreUrl: url, coreToken: channelToken, adminToken } }),
      log: noop, context: noop, every: noop, tool: noop, route: noop,
      on: (event, fn) => { if (event === 'prompt') hook = fn },
    })
    return async (queryText) => JSON.stringify(await hook([], { chat: ownerChat, sessionId: 'rev316-source-fixture', queryText }))
  }
  const prompts = [makePrompt(baseUrl), makePrompt(replicaUrl)]
  async function assertPrompt(text, visible) {
    for (const prompt of prompts) assert.equal((await prompt(text)).includes(text), visible, text)
  }
  function sync() {
    const { events } = pullSyncEvents(db, { fromSeq: getLatestSequence(replica), limit: 500 })
    const applied = applySyncEvents(replica, events)
    assert.equal(applied.ok, true, JSON.stringify(applied))
    assert.equal(getLatestSequence(replica), getLatestSequence(db))
    return events
  }
  function reconcile(ids, eventIds) {
    assert.deepEqual(replica.prepare('SELECT key, value FROM meta ORDER BY key').all(), db.prepare('SELECT key, value FROM meta ORDER BY key').all(), 'meta')
    for (const target of ids) {
      assert.deepEqual(row(replica, target), row(db, target))
      assert.deepEqual(replica.prepare('SELECT * FROM tombstones WHERE target_id = ?').all(target),
        db.prepare('SELECT * FROM tombstones WHERE target_id = ?').all(target))
    }
    for (const eventId of eventIds) {
      assert.deepEqual(replica.prepare('SELECT * FROM pending_deletes WHERE event_id = ?').get(eventId), pendingRow(eventId))
    }
  }
  try {
    sync()
    await assertPrompt(leafText, true)
    const cancelId = 'rev316-cancel-after-update'
    const original = row(db, id)
    assert.equal((await intent(id, cancelId)).status, 200)
    const revised = await update(id, { text: nextText })
    assert.equal(revised.status, 200, JSON.stringify(revised.data))
    const current = revised.data.created
    assert.equal(row(db, id).superseded_by, current)
    assert.equal(row(db, current).status, 'active')
    assert.equal(pendingRow(cancelId).state, 'pending')
    assert.deepEqual(JSON.parse(pendingRow(cancelId).evidence_json), [{ requestedRevision: { seq: original.seq, updatedAt: original.updated_at } }])
    const updates = sync()
    const edit = updates.find((event) => event.payload?.row?.id === current)
    assert.ok(edit.sequence > updates.find((event) => event.event_type === 'PENDING_DELETE').sequence)
    reconcile([id, current, third], [cancelId])
    await assertPrompt(nextText, false)
    await assertPrompt(leafText, false)

    assert.equal((await cancel(cancelId, friendChat)).status, 403)
    assert.equal((await intent(other, 'rev316-other-source')).status, 200)
    assert.equal((await cancel(cancelId)).status, 200)
    const beforeStaleApproval = getLatestSequence(db)
    assert.equal((await approve(id, cancelId)).status, 409)
    assert.equal(getLatestSequence(db), beforeStaleApproval)
    sync()
    reconcile([id, current, third], [cancelId, 'rev316-other-source'])
    await assertPrompt(nextText, true)
    await assertPrompt(leafText, false)
    assert.equal((await cancel('rev316-other-source')).status, 200)
    sync()
    await assertPrompt(leafText, true)

    // Pending against the latest version also hides descendants of earlier IDs.
    const currentIntent = 'rev316-latest-pending'
    const oldIntent = 'rev316-old-pending'
    assert.equal((await intent(current, currentIntent)).status, 200)
    sync()
    await assertPrompt(leafText, false)
    assert.equal((await intent(id, oldIntent)).status, 200)
    const beforeFault = getLatestSequence(db)
    db.exec(`CREATE TEMP TRIGGER rev316_fail_approval BEFORE INSERT ON sync_events
      WHEN NEW.event_type = 'MEMORY_STATUS_UPDATE' AND json_extract(NEW.payload_json, '$.status') = 'forgotten'
      BEGIN SELECT raise(ABORT, 'synthetic approval ledger fault'); END`)
    try {
      assert.equal((await approve(id, oldIntent)).status, 500)
    } finally {
      db.exec('DROP TRIGGER rev316_fail_approval')
    }
    assert.equal(getLatestSequence(db), beforeFault)
    assert.equal(memoryStatus(id), 'superseded')
    assert.equal(memoryStatus(current), 'active')
    assert.equal(pendingRow(oldIntent).state, 'pending')
    assert.equal(pendingRow(currentIntent).state, 'pending')
    assert.equal(tombstoneFor(id), undefined)
    assert.equal(tombstoneFor(current), undefined)
    const [racingEdit, decision] = await Promise.all([update(current, { text: futureText }), approve(id, oldIntent)])
    assert.equal(decision.status, 200, JSON.stringify(decision.data))
    assert.ok([200, 409].includes(racingEdit.status), JSON.stringify(racingEdit.data))
    const latest = racingEdit.ok ? racingEdit.data.created : current
    const ids = [...new Set([id, current, latest])]
    assert.ok(ids.every((target) => memoryStatus(target) === 'forgotten' && tombstoneFor(target)))
    assert.equal(pendingRow(oldIntent).state, 'confirmed')
    assert.equal(pendingRow(currentIntent).state, 'confirmed')
    assert.equal(pendingRow(currentIntent).tombstone_id, tombstoneFor(current).id)
    const finalEvents = pullSyncEvents(db, { fromSeq: getLatestSequence(replica) }).events
    const approval = finalEvents.find((event) => event.payload?.status === 'forgotten')
    assert.ok(approval.sequence > finalEvents.find((event) => event.payload?.row?.eventId === oldIntent).sequence)
    const beforeApproval = finalEvents.filter((event) => event.sequence < approval.sequence)
    assert.equal(applySyncEvents(replica, beforeApproval).ok, true)
    const invalid = structuredClone(approval)
    invalid.payload.versions[0].tombstone = null
    assert.equal(applySyncEvents(replica, [invalid]).error, 'APPLY_EVENT_FAILED')
    assert.equal(getLatestSequence(replica), approval.sequence - 1)
    assert.equal(row(replica, id).status, 'superseded')
    assert.equal(replica.prepare('SELECT state FROM pending_deletes WHERE event_id = ?').get(oldIntent).state, 'pending')
    assert.equal(replica.prepare('SELECT id FROM tombstones WHERE target_id = ?').get(id), undefined)
    sync()
    reconcile([...ids, third], [cancelId, currentIntent, oldIntent])
    await assertPrompt(nextText, false)
    await assertPrompt(futureText, false)
    await assertPrompt(leafText, false)

    const finalSequence = getLatestSequence(db)
    assert.equal((await update(latest, { text: '合成过期写入青石' })).status, 409)
    assert.equal((await cancel(oldIntent)).status, 409)
    assert.equal((await approve(id, oldIntent)).data.duplicate, true)
    assert.equal(getLatestSequence(db), finalSequence)
    assert.equal(applySyncEvents(replica, [edit, approval]).appliedCount, 0)
    assert.equal(getLatestSequence(replica), finalSequence)
    reconcile([...ids, third], [cancelId, currentIntent, oldIntent])
    // Re-delivery at a new sequence also cannot recreate the forgotten identity.
    const delayed = { ...edit, sequence: finalSequence + 1, event_id: 'rev316-synthetic-delayed-upsert' }
    assert.equal(applySyncEvents(replica, [delayed]).appliedCount, 1)
    assert.equal(getLatestSequence(replica), finalSequence + 1)
    reconcile([...ids, third], [cancelId, currentIntent, oldIntent])
    await assertPrompt(leafText, false)
    console.log('  REV316 replicated:', JSON.stringify({ ids, editSequence: edit.sequence, approvalSequence: approval.sequence,
      finalSequence, delayedSequence: delayed.sequence, racingEdit: racingEdit.status, state: pendingRow(oldIntent).state }))
  } finally {
    await new Promise((done) => replicaServer.close(done))
    replica.close()
  }
})

function rev317Version(id, patch) {
  return client.fetchWithTimeout('/v1/update', 'POST', { id, patch, reason: 'synthetic rev317 edit', chat: ownerChat }, null, null, adminToken)
}

function rev317Archive(id) {
  return client.fetchWithTimeout('/v1/archive', 'POST', { id, chat: ownerChat }, null, null, adminToken)
}

await test('REV317 A/E: 归档最新版本后完整审批，关键写入失败原子回滚', async () => {
  const a = makeMemory('合成归档起点海湾钟声')
  const b = (await rev317Version(a, { text: '合成归档中段山谷鼓声' })).data.created
  const c = (await rev317Version(b, { text: '合成归档终段田野琴声' })).data.created
  const unrelated = makeMemory('合成无关松鼠穿过石墙')
  const eventId = 'rev317-archived-current'
  assert.equal((await client.forgetIntent({ id: a, eventId, chat: ownerChat })).status, 200)
  assert.equal((await rev317Archive(c)).status, 200)
  const ids = [a, b, c]
  const approval = () => client.forget({ id: a, eventId, chat: ownerChat })
  const snapshot = () => ({ states: ids.map(memoryStatus), tombstones: ids.map((id) => tombstoneFor(id) ?? null),
    intent: pendingRow(eventId), cursor: getLatestSequence(db) })
  const before = snapshot()
  assert.deepEqual(before.states, ['superseded', 'superseded', 'archived'])
  assert.equal((await client.forget({ id: a, eventId: 'rev317-unknown-intent' })).status, 409)
  assert.equal((await client.forget({ id: unrelated, eventId })).status, 409)
  const channelOnly = new MemoryCoreClient({ baseUrl, token: channelToken, log: () => {} })
  assert.equal((await channelOnly.forget({ id: a, eventId })).status, 403)
  for (const [write, condition, fault] of [
    ['INSERT ON tombstones', `NEW.target_id = '${c}'`, 'IGNORE'],
    ['UPDATE ON pending_deletes', `NEW.event_id = '${eventId}' AND NEW.state = 'confirmed'`, 'IGNORE'],
    ['INSERT ON sync_events', "NEW.event_type = 'MEMORY_STATUS_UPDATE' AND json_extract(NEW.payload_json, '$.status') = 'forgotten'", "ABORT, 'synthetic rev317 write fault'"],
  ]) {
    db.exec(`CREATE TEMP TRIGGER rev317_fault BEFORE ${write} WHEN ${condition}
      BEGIN SELECT raise(${fault}); END`)
    try {
      const result = await approval()
      console.log('  REV317 archived:', JSON.stringify({ ids, write, http: result.status, state: snapshot() }))
      assert.equal(result.status, 500, JSON.stringify(result.data))
      assert.deepEqual(snapshot(), before)
    } finally {
      db.exec('DROP TRIGGER rev317_fault')
    }
  }
  const approved = await approval()
  assert.equal(approved.status, 200, JSON.stringify(approved.data))
  assert.deepEqual(ids.map(memoryStatus), ['forgotten', 'forgotten', 'forgotten'])
  assert.equal(memoryStatus(unrelated), 'active')
  assert.ok(ids.every((id) => tombstoneFor(id)?.target_id === id), JSON.stringify(ids.map((id) => tombstoneFor(id))))
  assert.equal(pendingRow(eventId).state, 'confirmed')
  const final = snapshot()
  const repeated = await approval()
  assert.equal(repeated.data.duplicate, true, JSON.stringify(repeated))
  assert.deepEqual(snapshot(), final)
  const replica = openDb(join(root, 'rev317-archive-replica.db'))
  createStore({ db: replica, cfg })
  try {
    const { events } = pullSyncEvents(db, { limit: 500 })
    const decision = events.find((entry) => entry.payload?.tombstone?.target_id === a)
    const prefixResult = applySyncEvents(replica, events.filter((entry) => entry.sequence < decision.sequence))
    assert.equal(prefixResult.ok, true, JSON.stringify(prefixResult))
    replica.exec(`CREATE TEMP TRIGGER rev317_replica_fault BEFORE INSERT ON tombstones WHEN NEW.target_id = '${c}'
      BEGIN SELECT raise(ABORT, 'synthetic rev317 replica write fault'); END`)
    assert.equal(applySyncEvents(replica, [decision]).error, 'APPLY_EVENT_FAILED')
    assert.equal(getLatestSequence(replica), decision.sequence - 1)
    assert.deepEqual(ids.map((id) => replica.prepare('SELECT status FROM memories WHERE id = ?').get(id).status), before.states)
    assert.equal(replica.prepare('SELECT state FROM pending_deletes WHERE event_id = ?').get(eventId).state, 'pending')
    assert.equal(replica.prepare('SELECT COUNT(*) AS n FROM tombstones WHERE target_id IN (?, ?, ?)').get(...ids).n, 0)
    replica.exec('DROP TRIGGER rev317_replica_fault')
    const suffixResult = applySyncEvents(replica, events.filter((entry) => entry.sequence >= decision.sequence))
    assert.equal(suffixResult.ok, true, JSON.stringify(suffixResult))
    assert.equal(applySyncEvents(replica, [decision]).appliedCount, 0)
    assert.equal(getLatestSequence(replica), final.cursor)
    for (const [table, query, params] of [
      ['memories', 'SELECT id, status, superseded_by, seq, updated_at, history_json, evidence_json FROM memories WHERE id IN (?, ?, ?) ORDER BY seq', ids],
      ['relations', 'SELECT * FROM relations WHERE a_id IN (?, ?, ?) ORDER BY a_id', ids],
      ['tombstones', 'SELECT * FROM tombstones WHERE target_id IN (?, ?, ?) ORDER BY target_id', ids],
      ['pending_deletes', 'SELECT * FROM pending_deletes WHERE event_id = ?', [eventId]],
      ['sync_events', 'SELECT * FROM sync_events ORDER BY sequence', []],
    ]) assert.deepEqual(replica.prepare(query).all(...params), db.prepare(query).all(...params), table)
    console.log('  REV317 archive reconciled:', JSON.stringify({ ids, approvedSequence: decision.sequence, final }))
  } finally { replica.close() }
})

await test('REV317 B/C/D: 取消后旧格式事件保留版本及归档，支持重新遗忘', async () => {
  const oldText = '合成老版蓝鲸游于海沟'
  const middleText = '合成中版候鸟经过码头'
  const currentText = '合成新版竹林掩映石阶'
  const a = makeMemory(oldText)
  const b = (await rev317Version(a, { text: middleText })).data.created
  const firstIntent = 'rev317-first-cancel'
  assert.equal((await client.forgetIntent({ id: a, eventId: firstIntent, chat: ownerChat })).status, 200)
  const c = (await rev317Version(b, { text: currentText })).data.created
  const archivedText = '合成已归档柚树开花'
  const archivedId = makeMemory(archivedText)
  // Keep a real pre-archive metadata event, whose payload format already existed in REV3.1.6.
  assert.equal((await rev317Version(archivedId, { tags: ['synthetic'] })).status, 200)
  assert.equal((await rev317Archive(archivedId)).status, 200)
  const dependent = makeMemory('合成远山深处的泉眼', [`memory/${a}`, `memory/${archivedId}`])
  const otherIntent = 'rev317-other-source'
  const secondIntent = 'rev317-second-approve'
  assert.equal((await client.forgetIntent({ id: archivedId, eventId: otherIntent, chat: ownerChat })).status, 200)
  const replica = openDb(join(root, 'rev317-legacy-replica.db'))
  const replicaServer = createApi({ cfg, store: createStore({ db: replica, cfg }) })
  await new Promise((done) => replicaServer.listen(0, '127.0.0.1', done))
  const replicaClient = new MemoryCoreClient({ baseUrl: `http://127.0.0.1:${replicaServer.address().port}`, token: channelToken, adminToken, log: () => {} })
  try {
    const toLegacy = ({ payload: { table, row }, ...event }) => ({ ...event, payload: { table, row } })
    const edits = new Set([b, c])
    const { events } = pullSyncEvents(db, { limit: 500 })
    const prefix = events.map((event) => event.payload.previousVersion && edits.has(event.payload.row.id) ? toLegacy(event) : event)
    const priorEdit = prefix.find((event) => event.payload.row?.id === b)
    const registration = prefix.find((event) => event.payload.row?.eventId === firstIntent)
    const pendingEdit = prefix.find((event) => event.payload.row?.id === c)
    assert.ok(priorEdit.sequence < registration.sequence && registration.sequence < pendingEdit.sequence)
    assert.equal(applySyncEvents(replica, prefix.filter((event) => event.sequence < priorEdit.sequence)).ok, true)
    const ambiguous = structuredClone(priorEdit)
    ambiguous.payload.row.evidence_json = '[]'
    assert.equal(applySyncEvents(replica, [ambiguous]).error, 'APPLY_EVENT_FAILED')
    assert.equal(getLatestSequence(replica), priorEdit.sequence - 1)
    assert.equal(replica.prepare('SELECT status FROM memories WHERE id = ?').get(b), undefined)
    assert.equal(applySyncEvents(replica, prefix.filter((event) => event.sequence >= priorEdit.sequence)).ok, true)
    async function isVisible(api, text, id) {
      const res = await api.search({ query: text, mode: 'core', requester: ownerChat })
      assert.equal(res.status, 200, JSON.stringify(res.data))
      return res.data.hits.some((hit) => hit.id === id)
    }
    const queryStates = async () => Promise.all([[oldText, a], [middleText, b], [currentText, c], [archivedText, archivedId]]
      .map(([text, id]) => isVisible(replicaClient, text, id)))
    assert.deepEqual(await queryStates(), [false, false, false, false])
    assert.equal((await client.forgetCancel({ eventId: firstIntent, chat: ownerChat })).status, 200)
    const sync = () => applySyncEvents(replica, pullSyncEvents(db, { fromSeq: getLatestSequence(replica) }).events)
    assert.equal(sync().ok, true)
    const states = [a, b, c, archivedId].map((id) => replica.prepare('SELECT status, superseded_by FROM memories WHERE id = ?').get(id))
    const archivedUpsert = prefix.findLast((event) => event.payload.row?.id === archivedId)
    assert.equal(applySyncEvents(replica, [priorEdit, archivedUpsert]).appliedCount, 0)
    const replay = { ...archivedUpsert, event_id: 'rev317-delayed-archive-update', sequence: getLatestSequence(replica) + 1 }
    const conflict = applySyncEvents(replica, [replay])
    const visible = await queryStates()
    console.log('  REV317 legacy:', JSON.stringify({ ids: [a, b, c, archivedId], states, visible, oldEditSequence: priorEdit.sequence,
      replaySequence: replay.sequence, conflict, cursor: getLatestSequence(replica) }))
    assert.deepEqual(visible, [false, false, true, false])
    assert.deepEqual(states.map((row) => row.status), ['superseded', 'superseded', 'active', 'archived'])
    assert.equal(states[0].superseded_by, b)
    assert.equal(states[1].superseded_by, c)
    assert.equal(conflict.error, 'APPLY_EVENT_FAILED', JSON.stringify(conflict))
    assert.equal(getLatestSequence(replica), getLatestSequence(db))
    assert.equal(await isVisible(replicaClient, '泉眼', dependent), false)
    assert.deepEqual(applySyncEvents(replica, [replay]), conflict)
    const staleEdit = { ...priorEdit, event_id: 'rev317-delayed-superseded-edit', sequence: replay.sequence }
    assert.equal(applySyncEvents(replica, [staleEdit]).error, 'APPLY_EVENT_FAILED')
    assert.equal(getLatestSequence(replica), replay.sequence - 1)

    assert.equal((await client.forgetIntent({ id: a, eventId: secondIntent, chat: ownerChat })).status, 200)
    assert.equal((await client.forget({ id: a, eventId: secondIntent })).status, 200)
    assert.equal(sync().ok, true)
    assert.deepEqual(await queryStates(), [false, false, false, false])
    for (const [query, params] of [
      ['SELECT id, status, superseded_by, seq, updated_at, history_json, evidence_json FROM memories WHERE id IN (?, ?, ?, ?) ORDER BY seq', [a, b, c, archivedId]],
      ['SELECT * FROM relations WHERE a_id IN (?, ?) ORDER BY a_id', [a, b]],
      ['SELECT * FROM tombstones WHERE target_id IN (?, ?, ?, ?) ORDER BY target_id', [a, b, c, archivedId]],
      ['SELECT * FROM pending_deletes WHERE event_id IN (?, ?, ?) ORDER BY event_id', [firstIntent, secondIntent, otherIntent]],
    ]) assert.deepEqual(replica.prepare(query).all(...params), db.prepare(query).all(...params), query)
    assert.equal(pendingRow(firstIntent).state, 'cancelled')
    assert.equal(pendingRow(secondIntent).state, 'confirmed')
    assert.equal(pendingRow(otherIntent).state, 'pending')
    assert.equal((await client.forgetCancel({ eventId: otherIntent, chat: ownerChat })).status, 200)
    assert.equal(sync().ok, true)
    assert.equal(await isVisible(replicaClient, archivedText, archivedId), false)
    assert.equal(await isVisible(replicaClient, '泉眼', dependent), false)
    assert.equal(getLatestSequence(replica), getLatestSequence(db))
    const masterLog = pullSyncEvents(db, { limit: 500 }).events
    const replicaLog = pullSyncEvents(replica, { limit: 500 }).events
    const legacySequences = new Set([priorEdit.sequence, pendingEdit.sequence])
    assert.deepEqual(replicaLog, masterLog.map((event) => legacySequences.has(event.sequence) ? toLegacy(event) : event))
    console.log('  REV317 legacy reconciled:', JSON.stringify({ cursor: getLatestSequence(replica), legacySequences: [...legacySequences],
      firstIntent: pendingRow(firstIntent).state, secondIntent: pendingRow(secondIntent).state, tombstones: [a, b, c].map((id) => tombstoneFor(id).id) }))
  } finally {
    await new Promise((done) => replicaServer.close(done))
    replica.close()
  }
})

// ---- 汇总 ----
const passed = results.filter((r) => r.ok).length
try { await new Promise((r) => server.close(r)) } catch {}
try { db.close() } catch {}
try { rmSync(root, { recursive: true, force: true }) } catch {}
console.log(`\nREV3.1.2 单Client ForgetIntent: ${passed}/${results.length} passed`)
if (passed !== results.length) {
  for (const r of results.filter((x) => !x.ok)) console.log(`  - ${r.name}: ${r.error}`)
  process.exit(1)
}
