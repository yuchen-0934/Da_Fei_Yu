// B4.2-R3 Lane B 定向验收：群聊 PUBLIC 召回 + 双轨身份传递 + 隐私隔离矩阵
// 覆盖：
//   1) 身份解析：群聊主人不得私聊提权、旧版 qq-plugin 标量 requester 兼容、二次解析不降级；
//   2) 检索矩阵：主人私聊 / 主人群聊 / 普通群成员 / 无身份后台 / Admin，PUBLIC 正常、PRIVATE_OWNER 硬隔离；
//   3) Track A：主人私聊创建 + 执行召回 + plan_json 脱敏 + 仅主人 getTask 动态水合 + 非主人全动作 403/404；
//   4) Track B：后台匿名 requester 仅召回 PUBLIC，plan_json 无私有正文；
//   5) 遗忘/墓碑后的历史任务不得再水合私密正文。
// 全部使用合成脱敏数据（owner 10000001 / stranger 10000002 / group 80000001），独立临时 DB 与 17942 端口。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../src/db.js'
import { createStore } from '../src/store.js'
import { createApi } from '../src/api.js'
import { initIdentity } from '../src/identity.js'
import { search as bm25, buildIndex, rowToItem } from '../src/search.js'
import { resolveTrustedRequester, createAuthContext } from '../src/policy.js'

const PORT = 17942
const BASE_URL = `http://127.0.0.1:${PORT}`
const OWNER = '10000001'
const STRANGER = '10000002'
const GROUP = '80000001'

const CHANNEL_TOKEN = 'synthetic-laneb-channel-token'
const ADMIN_TOKEN = 'synthetic-laneb-admin-token'

const PRIV_ID = 'mem_priv_laneb'
const PUB_ID = 'mem_pub_laneb'
const SHARED_ID = 'mem_shared_laneb'
const PRIV_MARKER = 'PRIV-SECRET-X'
const PUB_MARKER = 'PUBLIC-PANDA'

// 不包含任何 marker 原文的检索词，确保 plan_json 断言只针对记忆正文
const QUERY_BOTH = '主人独享私密档案 公开百科常识'
const QUERY_PRIV = '主人独享私密档案'
const QUERY_PUB = '公开百科常识 高山竹子'
const QUERY_SHARED = '群组内部共享约定 周末聚会'

test('B4.2-R3 Lane B: 群聊 PUBLIC 召回 + Dual-track 身份传递 + 隐私隔离矩阵', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'b4-2-r3-laneb-'))
  const dbPath = join(tempDir, 'lane-b.db')
  const cfg = {
    port: PORT,
    host: '127.0.0.1',
    dataDirAbs: tempDir,
    identityId: 'aurabot-dafeiyu-laneb-synthetic',
    ownerQQ: OWNER,
    search: {
      defaultMode: 'core',
      defaultLimit: 10,
      minScore: 0.1,
      episodePenalty: 0.5,
      episodeTtlDays: 3,
    },
    tokenMap: new Map([
      [CHANNEL_TOKEN, {
        name: 'qq-plugin',
        base: 'channel',
        perms: new Set([
          'search', 'propose', 'update', 'event', 'archive',
          'context:read', 'proposals:read', 'traits:read', 'forget:read',
          'agency:read', 'agency:write', 'task', 'confirm:approve',
        ]),
      }],
      [ADMIN_TOKEN, { name: 'admin', base: 'admin', perms: new Set(['*']) }],
    ]),
  }

  const db = openDb(dbPath)
  initIdentity(db, { identity_id: 'aurabot-dafeiyu-laneb-synthetic', name: '大肥鱼', creator: OWNER })
  const now = Date.now()

  const insertMemory = db.prepare(`
    INSERT INTO memories (
      id, seq, text, kind, layer, namespace, about, about_name, tags_json, importance,
      source, origin, chat_id, occurred_at, extracted_at, status, visibility,
      allowed_entities_json, retention_class, created_at, updated_at
    ) VALUES (?, ?, ?, 'fact', 'L3', ?, ?, ?, '[]', ?, 'synthetic_test', 'test', ?, ?, ?, 'active', ?, ?, ?, ?, ?)
  `)

  // 1) 主人私密记忆（PRIVATE_OWNER）
  insertMemory.run(
    PRIV_ID, 101, `主人独享私密档案 ${PRIV_MARKER} 仅主人私聊可见`, 'owner', OWNER, '老爹', 1.0,
    `private:${OWNER}`, now, now, 'PRIVATE_OWNER', '[]', 'P1', now, now,
  )
  // 2) 公开记忆（PUBLIC，任何上下文均可召回）
  insertMemory.run(
    PUB_ID, 102, `公开百科常识 ${PUB_MARKER} 高山竹子`, 'knowledge', '', '', 0.9,
    '', now, now, 'PUBLIC', '[]', 'P3', now, now,
  )
  // 3) 群组共享记忆（SHARED，仅 group:80000001 与白名单成员可见）
  insertMemory.run(
    SHARED_ID, 103, '群组内部共享约定 周末聚会', `group:${GROUP}`, '', '', 0.9,
    `group:${GROUP}`, now, now, 'SHARED', JSON.stringify([`group:${GROUP}`, STRANGER]), 'P3', now, now,
  )

  const store = createStore({ db, cfg })
  const server = createApi({ cfg, store })
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve))

  async function apiCall(method, path, token, body = null) {
    const opts = { method, headers: { 'Content-Type': 'application/json' } }
    if (token) opts.headers.Authorization = `Bearer ${token}`
    if (body !== null) opts.body = JSON.stringify(body)
    const res = await fetch(`${BASE_URL}${path}`, opts)
    const text = await res.text()
    let data = null
    try { data = JSON.parse(text) } catch { data = text }
    return { status: res.status, data }
  }

  const hitIds = (data) => new Set((data?.hits || []).map((h) => h.id))
  const searchBody = (body) => apiCall('POST', '/v1/search', CHANNEL_TOKEN, body)

  try {
    // -------------------------------------------------------------
    // 1. 身份解析单元矩阵（resolveTrustedRequester / AuthContext）
    // -------------------------------------------------------------
    await t.test('Lane B-1: 群聊主人不得私聊提权，groupId 永远优先；旧版标量 requester 仅受信渠道兼容', () => {
      const qqCaller = { name: 'qq-plugin', base: 'channel', perms: new Set(['search']) }
      const toolCaller = { name: 'tools', base: 'channel', perms: new Set(['search']) }
      const externalCaller = { name: 'external', base: 'external', perms: new Set(['search']) }
      const caseCfg = { ownerQQ: OWNER }

      // 1.1 旧版 qq-plugin 直接发送 requester: ownerQQ（标量字符串/数字）→ 归一化为显式私聊身份
      assert.deepEqual(
        resolveTrustedRequester(qqCaller, OWNER, caseCfg),
        { userId: OWNER, chatId: `private:${OWNER}`, groupId: null, kind: 'private' },
        '受信渠道标量 requester 应归一化为主人私聊身份',
      )
      assert.deepEqual(
        resolveTrustedRequester(qqCaller, Number(OWNER), caseCfg),
        { userId: OWNER, chatId: `private:${OWNER}`, groupId: null, kind: 'private' },
        '受信渠道数字标量 requester 同样归一化',
      )

      // 1.2 非白名单渠道 / 外部插件携带标量 requester 一律匿名（禁止兼容绕过）
      assert.equal(resolveTrustedRequester(toolCaller, OWNER, caseCfg).userId, null, 'tools 渠道标量 requester 必须匿名')
      assert.equal(resolveTrustedRequester(externalCaller, OWNER, caseCfg).userId, null, 'external 标量 requester 必须匿名')
      assert.equal(resolveTrustedRequester(externalCaller, { userId: OWNER, kind: 'private' }, caseCfg).userId, null, 'external 伪造结构化 requester 必须匿名')

      // 1.3 群聊上下文中的主人：kind='group'，AuthContext.isOwnerPrivate 必须为 false
      const groupOwner = resolveTrustedRequester(qqCaller, { userId: OWNER, kind: 'group', groupId: GROUP }, caseCfg)
      assert.equal(groupOwner.kind, 'group')
      assert.equal(groupOwner.groupId, GROUP)
      const groupCtx = createAuthContext({ caller: qqCaller, rawRequester: { userId: OWNER, kind: 'group', groupId: GROUP }, cfg: caseCfg })
      assert.equal(groupCtx.isOwnerPrivate, false, '主人群聊上下文不得判定为主人私聊')

      // 1.4 groupId 永远优先：即使 payload 自称 private，也必须按群聊处理
      const forged = resolveTrustedRequester(qqCaller, { userId: OWNER, kind: 'private', groupId: GROUP }, caseCfg)
      assert.equal(forged.kind, 'group', '带有 groupId 的 private 声明必须降级为 group')
      assert.equal(createAuthContext({ caller: qqCaller, rawRequester: { userId: OWNER, kind: 'private', groupId: GROUP }, cfg: caseCfg }).isOwnerPrivate, false)

      // 1.5 二次解析幂等：store 解析后再由检索层二次解析不得丢失身份（不降级）
      const first = resolveTrustedRequester(qqCaller, { userId: OWNER, kind: 'private', chatId: `private:${OWNER}` }, caseCfg)
      assert.deepEqual(resolveTrustedRequester(qqCaller, first, caseCfg), first, '同一可信渠道的二次解析结果必须保持不变')
    })

    // -------------------------------------------------------------
    // 2. HTTP 检索矩阵：群聊 PUBLIC 召回 / PRIVATE 隔离
    // -------------------------------------------------------------
    await t.test('Lane B-2a: 主人私聊可召回 PUBLIC + PRIVATE（含旧版标量 requester 兼容）', async () => {
      const res = await searchBody({ query: QUERY_BOTH, limit: 20, chat: { userId: OWNER, kind: 'private' } })
      assert.equal(res.status, 200)
      const ids = hitIds(res.data)
      assert.ok(ids.has(PUB_ID), '主人私聊必须召回 PUBLIC 记忆')
      assert.ok(ids.has(PRIV_ID), '主人私聊必须召回 PRIVATE_OWNER 记忆')
      assert.ok((res.data.hits || []).some((h) => h.id === PRIV_ID && String(h.text).includes(PRIV_MARKER)), '主人私聊命中应携带私密正文')

      // 旧版 qq-plugin 契约：requester 直接传 QQ 标量
      const legacy = await searchBody({ query: QUERY_PRIV, requester: OWNER, limit: 20 })
      assert.equal(legacy.status, 200)
      assert.ok(hitIds(legacy.data).has(PRIV_ID), '受信渠道旧版标量 requester 必须可召回 PRIVATE_OWNER')
    })

    await t.test('Lane B-2b: 主人在群聊中可召回 PUBLIC/SHARED，但严禁召回 PRIVATE_OWNER', async () => {
      const res = await searchBody({ query: QUERY_BOTH, limit: 20, chat: { userId: OWNER, kind: 'group', groupId: GROUP } })
      assert.equal(res.status, 200)
      const ids = hitIds(res.data)
      assert.ok(ids.has(PUB_ID), '主人群聊必须正常召回 PUBLIC')
      assert.ok(!ids.has(PRIV_ID), '主人群聊严禁召回 PRIVATE_OWNER')
      assert.equal((res.data.hits || []).filter((h) => h.visibility === 'PRIVATE_OWNER').length, 0)

      const shared = await searchBody({ query: QUERY_SHARED, limit: 20, chat: { userId: OWNER, kind: 'group', groupId: GROUP } })
      assert.equal(shared.status, 200)
      assert.ok(hitIds(shared.data).has(SHARED_ID), '本群成员可召回本群 SHARED 记忆')
    })

    await t.test('Lane B-2c: 普通群成员可召回 PUBLIC/SHARED，严禁召回 PRIVATE_OWNER', async () => {
      const res = await searchBody({ query: QUERY_BOTH, limit: 20, chat: { userId: STRANGER, kind: 'group', groupId: GROUP } })
      assert.equal(res.status, 200)
      const ids = hitIds(res.data)
      assert.ok(ids.has(PUB_ID), '普通群成员必须正常召回 PUBLIC')
      assert.ok(!ids.has(PRIV_ID), '普通群成员严禁召回 PRIVATE_OWNER')
      assert.ok(!JSON.stringify(res.data).includes(PRIV_MARKER), '普通群成员响应中不得出现私密正文标记')

      const shared = await searchBody({ query: QUERY_SHARED, limit: 20, chat: { userId: STRANGER, kind: 'group', groupId: GROUP } })
      assert.ok(hitIds(shared.data).has(SHARED_ID), '白名单群成员可召回本群 SHARED')
    })

    await t.test('Lane B-2d: 无身份后台检索只能召回 PUBLIC', async () => {
      const res = await searchBody({ query: QUERY_BOTH, limit: 20 })
      assert.equal(res.status, 200)
      const ids = hitIds(res.data)
      assert.ok(ids.has(PUB_ID), '无身份后台必须可召回 PUBLIC')
      assert.ok(!ids.has(PRIV_ID), '无身份后台严禁召回 PRIVATE_OWNER')
      const shared = await searchBody({ query: QUERY_SHARED, limit: 20 })
      assert.ok(!hitIds(shared.data).has(SHARED_ID), '无身份后台严禁召回 SHARED')
    })

    await t.test('Lane B-2e: Admin 令牌不得隐式继承主人私密权限', async () => {
      const res = await apiCall('POST', '/v1/search', ADMIN_TOKEN, { query: QUERY_BOTH, limit: 20 })
      assert.equal(res.status, 200)
      const ids = hitIds(res.data)
      assert.ok(ids.has(PUB_ID), 'Admin 可检索 PUBLIC')
      assert.ok(!ids.has(PRIV_ID), 'Admin 无主人私聊上下文不得召回 PRIVATE_OWNER')

      // Admin 携带伪造标量/结构化 requester 也不得提权
      const forged = await apiCall('POST', '/v1/search', ADMIN_TOKEN, { query: QUERY_PRIV, requester: OWNER, limit: 20 })
      assert.equal(forged.status, 200)
      assert.ok(!hitIds(forged.data).has(PRIV_ID), 'Admin 伪造标量 requester 不得召回 PRIVATE_OWNER')
    })

    await t.test('Lane B-2f: BM25 裸调用 fail-closed 且二次解析不降级', () => {
      const rows = db.prepare('SELECT * FROM memories').all()
      const idx = buildIndex(rows.map(rowToItem))
      const qqCaller = { name: 'qq-plugin', base: 'channel', perms: new Set(['search']) }
      const externalCaller = { name: 'external', base: 'external', perms: new Set(['search']) }

      const bare = bm25(idx, QUERY_PRIV, { mode: 'core' })
      assert.equal(bare.filter((h) => h.it.id === PRIV_ID).length, 0, '裸调用缺失身份必须 fail-closed')

      const forged = bm25(idx, QUERY_PRIV, {
        caller: externalCaller,
        requester: { userId: OWNER, kind: 'private' },
        mode: 'core',
        cfg,
      })
      assert.equal(forged.filter((h) => h.it.id === PRIV_ID).length, 0, 'external 伪造 requester 必须 fail-closed')

      const trustedReq = resolveTrustedRequester(qqCaller, { userId: OWNER, kind: 'private' }, cfg)
      const first = bm25(idx, QUERY_PRIV, { caller: qqCaller, requester: trustedReq, mode: 'core', cfg })
      assert.ok(first.some((h) => h.it.id === PRIV_ID), '可信渠道应可召回私密记忆')
      // store 二次传递已解析 requester：再次解析不得降级
      const second = bm25(idx, QUERY_PRIV, { caller: qqCaller, requester: trustedReq, authCtx: createAuthContext({ caller: qqCaller, rawRequester: trustedReq, cfg }), mode: 'core', cfg })
      assert.ok(second.some((h) => h.it.id === PRIV_ID), 'AuthContext 二次解析不得降级可信身份')
    })

    // -------------------------------------------------------------
    // 3. Track A：主人授权私密召回 + 脱敏持久化 + 动态水合 + 非主人封堵
    // -------------------------------------------------------------
    let trackATaskId = null

    await t.test('Lane B-3a: 主人私聊创建 Track A，plan_json 初始不落私密正文', async () => {
      const res = await apiCall('POST', '/v1/agency/task', CHANNEL_TOKEN, {
        title: 'Lane B 私密召回任务',
        goal: '验证 Track A 私密召回与动态水合',
        track: 'A',
        chat: { userId: OWNER, kind: 'private' },
        steps: [{ stepIndex: 0, action: 'recall', tool: 'recall_memory', params: { query: QUERY_PRIV } }],
      })
      assert.equal(res.status, 200, `主人私聊创建 Track A 必须 200，实际 ${res.status}: ${JSON.stringify(res.data)}`)
      assert.ok(res.data.taskId, '创建响应必须返回 taskId')
      trackATaskId = res.data.taskId

      const row = db.prepare('SELECT track, plan_json FROM track_tasks WHERE id = ?').get(trackATaskId)
      assert.equal(row.track, 'A', 'Track A 任务 track 列必须为 A')
      assert.ok(!row.plan_json.includes(PRIV_MARKER), '任务创建时 plan_json 不得包含私密正文标记')
    })

    await t.test('Lane B-3b: 执行 recall 步骤——命中 PRIVATE id，但本步输出与 plan_json 无私密正文', async () => {
      const res = await apiCall('POST', '/v1/agency/step', CHANNEL_TOKEN, {
        taskId: trackATaskId,
        stepIndex: 0,
        chat: { userId: OWNER, kind: 'private' },
      })
      assert.equal(res.status, 200, `主人执行 Track A 步骤必须 200，实际 ${res.status}: ${JSON.stringify(res.data)}`)

      const hits = res.data.step?.output?.hits || []
      assert.ok(hits.some((h) => h.id === PRIV_ID), 'Track A 主人私聊召回步骤必须命中 PRIVATE_OWNER id')
      assert.equal(hits.filter((h) => h.id === PRIV_ID).every((h) => !h.text && !h.content), true, 'PRIVATE_OWNER 命中不得携带正文')
      assert.ok(!JSON.stringify(res.data).includes(PRIV_MARKER), '步骤响应不得包含私密正文标记')

      const row = db.prepare('SELECT plan_json FROM track_tasks WHERE id = ?').get(trackATaskId)
      assert.ok(row.plan_json.includes(PRIV_ID), 'plan_json 应保留私密命中 id 作为引用')
      assert.ok(!row.plan_json.includes(PRIV_MARKER), 'plan_json 严禁持久化 PRIVATE_OWNER 原始正文')
    })

    await t.test('Lane B-3c: 仅主人 getTask 可动态水合正文，非主人 404 且列表不含 Track A', async () => {
      const ownerGet = await apiCall('GET', `/v1/agency/task?id=${trackATaskId}&userId=${OWNER}&kind=private`, CHANNEL_TOKEN)
      assert.equal(ownerGet.status, 200, '主人私聊 getTask 必须 200')
      const hydHits = ownerGet.data.task?.plan?.[0]?.output?.hits || []
      assert.ok(hydHits.some((h) => h.id === PRIV_ID && String(h.text).includes(PRIV_MARKER)), '主人 getTask 应动态水合私密正文')

      const strangerGet = await apiCall('GET', `/v1/agency/task?id=${trackATaskId}&userId=${STRANGER}&kind=private`, CHANNEL_TOKEN)
      assert.equal(strangerGet.status, 404, '非主人 getTask 必须 404（隐蔽过滤）')
      assert.ok(!JSON.stringify(strangerGet.data).includes(PRIV_MARKER), '非主人响应不得泄漏私密正文')

      const strangerList = await apiCall('GET', `/v1/agency/tasks?userId=${STRANGER}&kind=private`, CHANNEL_TOKEN)
      assert.equal(strangerList.status, 200)
      assert.ok(!(strangerList.data.tasks || []).some((x) => x.id === trackATaskId || x.track === 'A'), '非主人任务列表严禁出现 Track A')
      assert.ok(!JSON.stringify(strangerList.data).includes(PRIV_MARKER))

      const ownerList = await apiCall('GET', `/v1/agency/tasks?userId=${OWNER}&kind=private`, CHANNEL_TOKEN)
      assert.equal(ownerList.status, 200)
      assert.ok((ownerList.data.tasks || []).some((x) => x.id === trackATaskId), '主人任务列表应包含 Track A 任务')
    })

    await t.test('Lane B-3d: 非主人创建/执行/运行/暂停/恢复/重试/取消 Track A 全部 DENY', async () => {
      const createRes = await apiCall('POST', '/v1/agency/task', CHANNEL_TOKEN, {
        title: '越权任务',
        goal: '尝试创建 Track A',
        track: 'A',
        chat: { userId: STRANGER, kind: 'private' },
      })
      assert.equal(createRes.status, 403, '非主人创建 Track A 必须 403')

      const strangerChat = { userId: STRANGER, kind: 'private' }
      const actions = [
        ['POST', '/v1/agency/step', { taskId: trackATaskId, stepIndex: 0, chat: strangerChat }],
        ['POST', '/v1/agency/task/run', { taskId: trackATaskId, chat: strangerChat }],
        ['POST', '/v1/agency/task/pause', { taskId: trackATaskId, chat: strangerChat }],
        ['POST', '/v1/agency/task/resume', { taskId: trackATaskId, chat: strangerChat }],
        ['POST', '/v1/agency/task/retry', { taskId: trackATaskId, chat: strangerChat }],
        ['POST', '/v1/agency/task/cancel', { taskId: trackATaskId, chat: strangerChat }],
      ]
      for (const [method, path, body] of actions) {
        const r = await apiCall(method, path, CHANNEL_TOKEN, body)
        assert.equal(r.status, 403, `非主人 ${path} 必须 403`)
      }

      const statusRes = await apiCall('GET', `/v1/agency/status?userId=${STRANGER}&kind=private`, CHANNEL_TOKEN)
      assert.equal(statusRes.status, 200)
      assert.equal(statusRes.data.status?.trackA?.activeTaskId, null, '非主人状态接口 Track A 必须脱敏')
      assert.equal(statusRes.data.status?.trackA?.pendingTasks, 0)
      assert.equal(statusRes.data.status?.trackA?.runningTasks, 0)
    })

    await t.test('Lane B-3e: 遗忘/墓碑后的记忆不得通过历史任务水合正文', async () => {
      db.prepare("UPDATE memories SET status = 'superseded', tombstone = 1 WHERE id = ?").run(PRIV_ID)
      try {
        const after = await apiCall('GET', `/v1/agency/task?id=${trackATaskId}&userId=${OWNER}&kind=private`, CHANNEL_TOKEN)
        assert.equal(after.status, 200)
        assert.ok(!JSON.stringify(after.data).includes(PRIV_MARKER), '已墓碑/遗忘记忆不得再水合正文')
      } finally {
        db.prepare("UPDATE memories SET status = 'active', tombstone = 0 WHERE id = ?").run(PRIV_ID)
      }
      // 恢复后主人仍可正常水合（证明断言不是因缓存/时序偶然）
      const restored = await apiCall('GET', `/v1/agency/task?id=${trackATaskId}&userId=${OWNER}&kind=private`, CHANNEL_TOKEN)
      assert.ok(JSON.stringify(restored.data).includes(PRIV_MARKER), '记忆恢复后主人应可再次水合')
    })

    // -------------------------------------------------------------
    // 4. Track B：后台匿名轨道只能召回 PUBLIC，plan_json 无私有正文
    // -------------------------------------------------------------
    await t.test('Lane B-4a: createTask 必须持久化解析后的 track（Track B 不再被硬编码为 A）', () => {
      const bTask = store.dualTrack.createTask({ title: 'Lane B 后台学习任务', goal: '后台自主探索', track: 'B' })
      assert.equal(bTask.track, 'B')
      const row = db.prepare('SELECT track, requester FROM track_tasks WHERE id = ?').get(bTask.taskId)
      assert.equal(row.track, 'B', 'createTask(track:B) 必须写入 track=B')
      const req = JSON.parse(row.requester)
      assert.equal(req.userId, null, 'Track B requester 不得携带用户身份')
      assert.equal(req.kind, 'anonymous', 'Track B requester 必须为 anonymous')

      assert.throws(
        () => store.dualTrack.createTask({ title: '越权 A 任务', goal: '无主人身份创建 A' }),
        /SECURITY_VIOLATION/,
        '无主人私聊 AuthContext 创建 Track A 必须 SECURITY_VIOLATION',
      )
    })

    await t.test('Lane B-4b: Track B 自主探索仅召回 PUBLIC，plan_json 不含 PRIVATE 正文', async () => {
      const res = await store.dualTrack.exploreAndDraft({
        topic: QUERY_BOTH,
        title: 'Lane B 自主探索草稿',
        content: '合成测试内容，仅用于验证后台轨道隐私隔离',
      })
      assert.equal(res.ok, true)
      const row = db.prepare("SELECT plan_json FROM track_tasks WHERE track = 'B' ORDER BY created_at DESC LIMIT 1").get()
      const plan = JSON.parse(row.plan_json || '[]')
      const recallStep = plan.find((s) => s.tool === 'recall_memory')
      const hits = recallStep?.output?.hits || []
      assert.ok(!hits.some((h) => h.visibility === 'PRIVATE_OWNER' || h.id === PRIV_ID), 'Track B 后台召回严禁命中 PRIVATE_OWNER')
      assert.ok(!row.plan_json.includes(PRIV_MARKER), 'Track B plan_json 严禁包含私密正文标记')
      assert.ok(hits.every((h) => !String(h.text || '').includes(PRIV_MARKER)), 'Track B 命中不得携带私密正文')
    })

    await t.test('Lane B-4c: routeEvent 识别结构化 requester 中的主人身份', () => {
      const ownerRoute = store.dualTrack.routeEvent({ type: 'OWNER_MESSAGE', payload: {}, requester: { userId: OWNER, kind: 'private' } })
      assert.equal(ownerRoute.routeTo, 'TRACK_A', '结构化 requester.userId=ownerQQ 必须路由到 Track A')
      const strangerRoute = store.dualTrack.routeEvent({ type: 'OWNER_MESSAGE', payload: {}, requester: { userId: STRANGER, kind: 'private' } })
      assert.equal(strangerRoute.routeTo, 'NONE', '非主人结构化 requester 不得路由到 Track A')
      const legacyRoute = store.dualTrack.routeEvent({ type: 'OWNER_MESSAGE', payload: {}, requester: OWNER })
      assert.equal(legacyRoute.routeTo, 'TRACK_A', '旧版标量 requester 仍可识别主人')
    })
  } finally {
    await new Promise((resolve) => server.close(resolve))
    try { db.close() } catch {}
    try { rmSync(tempDir, { recursive: true, force: true }) } catch {}
  }
})
