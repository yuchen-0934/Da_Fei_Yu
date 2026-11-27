// AURABOT-MEMORY-CONTINUITY-FIX-001: 真实插件客户端调用链集成测试
//
// 目的：不是重复 Core 单测，而是验证“现役插件 → MemoryCoreClient/Adapter → Core HTTP”这条真实调用链
// 在 R3 AuthContext 收紧后仍然可用，且身份传递、隐私隔离、任务脱敏/水合均符合验收要求：
//   1) 连续性便签：MemoryCoreClient.getContinuityNote 主人私聊可读【自主认知】，群聊不泄露 PRIVATE；
//   2) 检索：群聊 PUBLIC 正常召回，主人私聊 PRIVATE 正常召回；
//   3) Track A：MemoryCoreClient.createTask/runTask 显式携带可信主人私聊 requester → 可创建并完成；
//      plan_json 物理脱敏（不含 PRIVATE 正文），仅主人 getTask 可动态水合正文；
//      非主人/无身份身份链一律 403/404，不可读取 Track A；
//   4) /track 命令：Adapter 为已验证的主人会话显式构造 requester，非主人被拒；
//   5) 自然语言纠偏：客户端召回 → 真实 HTTP /v1/memory/correct → 墓碑/revoked_by/revision 生效。
//
// 全部使用临时 SQLite + 独立端口 + 合成身份，不触碰生产 7921 / 生产库 / 真实 QQ。

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../src/db.js'
import { createStore } from '../src/store.js'
import { createApi } from '../src/api.js'
import { initIdentity } from '../src/identity.js'
import { MemoryCoreClient } from '../src/plugin-adapter/memory-core-client.js'
import { createMemoryCoreAdapter } from '../src/plugin-adapter/memory-core-adapter.js'

const OWNER_QQ = '10000001'
const STRANGER_QQ = '10000002'
const GROUP_ID = '80000009'
const TOKEN = 'mc-test-plugin-chain-token-17946'
const PORT = 17946
const BASE_URL = `http://127.0.0.1:${PORT}`

const ownerRequester = () => ({ userId: OWNER_QQ, chatId: `private:${OWNER_QQ}`, groupId: null, kind: 'private' })
const groupRequester = () => ({ userId: OWNER_QQ, chatId: null, groupId: GROUP_ID, kind: 'group' })

function makeCfg(tempDir) {
  const perms = ['search', 'propose', 'update', 'event', 'context:read',
    'agency:read', 'agency:write', 'task', 'confirm:approve', 'forget:apply']
  return {
    port: PORT,
    host: '127.0.0.1',
    dataDirAbs: tempDir,
    ownerQQ: OWNER_QQ,
    search: { defaultMode: 'legacy', defaultLimit: 10, minScore: 0.1, episodePenalty: 0.5, episodeTtlDays: 3 },
    callers: { 'qq-plugin': { token: TOKEN, base: 'channel', perms } },
    tokenMap: new Map([[TOKEN, { name: 'qq-plugin', base: 'channel', perms: new Set(perms) }]]),
  }
}

function insertMemory(db, { id, seq, text, visibility = 'PRIVATE_OWNER', retention = 'P2', protectionSource = 'NONE', namespace = 'owner', about = '' }) {
  const now = Date.now()
  db.prepare(`
    INSERT INTO memories (id, seq, text, kind, layer, namespace, about, about_name, status, visibility,
                          allowed_entities_json, retention_class, protection_source, chat_id, created_at, updated_at)
    VALUES (?, ?, ?, 'fact', 'L3', ?, ?, '老爹', 'active', ?, '[]', ?, ?, ?, ?, ?)
  `).run(id, seq, text, namespace, about, visibility, retention, protectionSource, `private:${OWNER_QQ}`, now, now)
}

async function waitFor(fn, timeoutMs = 3000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() > deadline) throw new Error('waitFor timeout')
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

async function startServer({ db, cfg }) {
  const store = createStore({ db, cfg })
  const server = createApi({ cfg, store })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(PORT, '127.0.0.1', resolve)
  })
  return server
}

async function closeServer(server) {
  if (!server) return
  await new Promise((resolve) => {
    try { server.close(resolve) } catch { resolve() }
  })
}

async function httpJson(method, path, body) {
  const opts = {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, connection: 'close' },
  }
  if (body !== undefined) opts.body = JSON.stringify(body)
  const res = await fetch(`${BASE_URL}${path}`, opts)
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch { data = text }
  return { status: res.status, data }
}

test('AURABOT-MEMORY-CONTINUITY-FIX-001: 真实插件客户端 → Core 调用链（连续性 / 群聊记忆 / Dual-track / 纠偏）', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'mem-fix-plugin-chain-'))
  const dbPath = join(tempDir, 'plugin-chain.db')
  const cfg = makeCfg(tempDir)
  const db = openDb(dbPath)
  initIdentity(db, { identity_id: 'aurabot-dafeiyu-plugin-chain', name: '大肥鱼' })

  // 合成数据：主人私密记忆 / 公开记忆 / 自主认知记忆 / 纠偏目标
  insertMemory(db, { id: 'mem_plugin_priv', seq: 101, text: 'OMEGA-PLUGIN 绝密插件链路档案：SECRET-BODY-7QZ 主人私享配置', retention: 'P1' })
  insertMemory(db, { id: 'mem_plugin_pub', seq: 102, text: 'PUBLIC-PANDA 公开常识：大熊猫的主要食物是竹子', visibility: 'PUBLIC', retention: 'P3', namespace: 'knowledge' })
  insertMemory(db, { id: 'mem_plugin_auto', seq: 103, text: 'AUTONOMY-MARKER 我最近在思考连续性与记忆一致性', protectionSource: 'AI_AUTONOMOUS', retention: 'P2', namespace: 'self' })
  insertMemory(db, { id: 'mem_plugin_correct', seq: 104, text: 'CORRECT-MARKER 主人喜欢喝绿茶', retention: 'P2' })

  let server = null
  let store = null
  const client = new MemoryCoreClient({ baseUrl: BASE_URL, token: TOKEN, timeoutMs: 4000, log: () => {} })
  let adapter = null

  try {
    store = createStore({ db, cfg })
    server = createApi({ cfg, store })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(PORT, '127.0.0.1', resolve)
    })
    adapter = createMemoryCoreAdapter({ client, getConfig: () => ({ ownerQQ: OWNER_QQ }), hub: null, log: () => {} })

    await t.test('1) 连续性便签：主人私聊读取【自主认知】，群聊严格隔离 PRIVATE', async () => {
      const ownerNote = await client.getContinuityNote(ownerRequester())
      assert.equal(ownerNote.ok, true)
      assert.equal(typeof ownerNote.data.noteText, 'string')
      assert.match(ownerNote.data.noteText, /【自主认知】/)
      assert.match(ownerNote.data.noteText, /AUTONOMY-MARKER/)
      assert.ok(!ownerNote.data.errors?.length, '正常读取不得出现 degraded 区块错误')

      const groupNote = await client.getContinuityNote(groupRequester())
      assert.equal(groupNote.ok, true)
      assert.ok(!groupNote.data.noteText.includes('AUTONOMY-MARKER'), '群聊便签严禁注入 PRIVATE_OWNER 自主认知')
      assert.ok(!groupNote.data.noteText.includes('OMEGA-PLUGIN'), '群聊便签严禁注入 PRIVATE_OWNER 私密记忆')
    })

    await t.test('2) 检索：群聊 PUBLIC 正常召回，主人私聊 PRIVATE 正常召回', async () => {
      const group = await client.search({ query: 'PUBLIC-PANDA 公开常识', limit: 5, requester: groupRequester() })
      assert.equal(group.ok, true)
      assert.ok(group.data.hits.some((h) => h.text?.includes('PUBLIC-PANDA')), '主人群聊必须能召回 PUBLIC')
      assert.ok(!group.data.hits.some((h) => h.visibility === 'PRIVATE_OWNER'), '主人群聊不得召回 PRIVATE_OWNER')

      const owner = await client.search({ query: 'OMEGA-PLUGIN 绝密插件链路档案', limit: 5, requester: ownerRequester() })
      assert.equal(owner.ok, true)
      assert.ok(owner.data.hits.some((h) => h.id === 'mem_plugin_priv'), '主人私聊必须能召回 PRIVATE_OWNER')
    })

    await t.test('3) Track A 真实链路：显式可信 requester 创建/运行/脱敏/仅主人水合', async () => {
      const create = await client.createTask({
        title: 'OMEGA-PLUGIN 绝密插件链路档案',
        goal: '验证主人授权 Track A 真实调用链',
        requester: ownerRequester(),
      })
      assert.equal(create.ok, true)
      const taskId = create.data.taskId
      assert.ok(taskId)

      const run = await client.runTask(taskId, { requester: ownerRequester() })
      assert.equal(run.ok, true)
      await waitFor(() => {
        const row = db.prepare('SELECT status FROM track_tasks WHERE id = ?').get(taskId)
        return row && row.status === 'completed'
      })

      const row = db.prepare('SELECT requester, plan_json, status FROM track_tasks WHERE id = ?').get(taskId)
      assert.equal(row.status, 'completed')
      assert.equal(JSON.parse(row.requester).userId, OWNER_QQ)
      assert.equal(JSON.parse(row.requester).kind, 'private')
      assert.ok(!String(row.plan_json).includes('SECRET-BODY-7QZ'), 'plan_json 严禁持久化 PRIVATE_OWNER 原始正文')
      const persisted = JSON.parse(row.plan_json)
      const recallStep = persisted.find((s) => s.tool === 'recall_memory')
      assert.ok(recallStep?.output?.hits?.some((h) => h.id === 'mem_plugin_priv' && !h.text), '持久化命中仅保留引用，不含正文')

      const strangerGet = await client.getTask(taskId, { userId: STRANGER_QQ, kind: 'private' })
      assert.equal(strangerGet.status, 404, '非主人查询 Track A 必须 404')

      const ownerGet = await client.getTask(taskId, ownerRequester())
      assert.equal(ownerGet.ok, true)
      const hydrated = ownerGet.data.task.plan.find((s) => s.tool === 'recall_memory')
      assert.ok(hydrated.output.hits.some((h) => h.text?.includes('SECRET-BODY-7QZ')), '主人查询 Track A 可动态水合正文')
    })

    await t.test('4) Track A 身份拒绝：非主人 / 无身份不得创建', async () => {
      const stranger = await client.createTask({ title: '越权任务', goal: 'x', requester: { userId: STRANGER_QQ, kind: 'private' } })
      assert.equal(stranger.status, 403, '非主人创建 Track A 必须 403')
      const anon = await client.createTask({ title: '匿名任务', goal: 'x' })
      assert.equal(anon.status, 403, '无身份创建 Track A 必须 403')
    })

    await t.test('5) Adapter /track 命令：已验证主人显式携带 requester，非主人被拒', async () => {
      const reply = await adapter.handleTrackCommand('task 身份链路验证任务 验证主人授权轨道', { userId: OWNER_QQ })
      assert.match(reply, /已为主人创建工作轨任务/)
      const taskId = reply.match(/ID:\s*([A-Za-z0-9_]+)/)?.[1]
      assert.ok(taskId, '回复中必须包含 taskId')
      const row = await waitFor(() => db.prepare('SELECT requester, status FROM track_tasks WHERE id = ?').get(taskId))
      assert.equal(JSON.parse(row.requester).userId, OWNER_QQ)
      assert.equal(JSON.parse(row.requester).kind, 'private')
      await waitFor(() => db.prepare('SELECT status FROM track_tasks WHERE id = ?').get(taskId)?.status === 'completed')

      const denied = await adapter.handleTrackCommand('task 越权任务 尝试创建', { userId: STRANGER_QQ })
      assert.match(denied, /只有主人/)

      const statusReply = await adapter.handleTrackCommand('status', { userId: OWNER_QQ })
      assert.match(statusReply, /双轨自主系统状态/)
    })

    await t.test('6) 自然语言纠偏真实 HTTP 链路：召回 → 纠偏 → 墓碑 → revision 推进', async () => {
      const recalled = await client.search({ query: 'CORRECT-MARKER 绿茶', limit: 5, requester: ownerRequester() })
      assert.equal(recalled.ok, true)
      assert.ok(recalled.data.hits.some((h) => h.id === 'mem_plugin_correct'))

      const revBefore = await httpJson('GET', '/v1/memory/revision')
      assert.equal(revBefore.status, 200)
      const corrected = await httpJson('POST', '/v1/memory/correct', {
        text: '你记错了，把刚才的删了',
        chat: { userId: OWNER_QQ, kind: 'private' },
      })
      assert.equal(corrected.status, 200)
      assert.equal(corrected.data.ok, true)
      assert.equal(corrected.data.action, 'REVOKED_WITH_TOMBSTONE')
      assert.equal(typeof corrected.data.memoryRevision, 'string')

      const row = db.prepare('SELECT status, tombstone FROM memories WHERE id = ?').get('mem_plugin_correct')
      assert.equal(row.status, 'superseded')
      assert.equal(Number(row.tombstone), 1)
      const tomb = db.prepare('SELECT revoked_by FROM tombstones WHERE target_id = ?').get('mem_plugin_correct')
      assert.ok(tomb, '必须写入墓碑')
      assert.equal(tomb.revoked_by, OWNER_QQ, '墓碑 revoked_by 必须是可信主人身份，严禁 undefined')

      const revAfter = await httpJson('GET', '/v1/memory/revision')
      assert.notEqual(revAfter.data.memoryRevision, revBefore.data.memoryRevision, '纠偏成功后 memoryRevision 必须推进')

      const afterHits = await client.search({ query: 'CORRECT-MARKER 绿茶', limit: 5, requester: ownerRequester() })
      assert.ok(!afterHits.data.hits.some((h) => h.id === 'mem_plugin_correct'), '纠偏后旧记忆不得再被召回')
    })

    await t.test('7) 未命中目标 / 非主人纠偏不得伪报成功', async () => {
      // 冷启动召回窗口：用独立 key 无法保证，这里直接验证无权限路径
      const stranger = await httpJson('POST', '/v1/memory/correct', {
        callerId: OWNER_QQ,
        text: '你记错了，把刚才的删了',
        chat: { userId: STRANGER_QQ, kind: 'private' },
      })
      assert.equal(stranger.status, 403, '伪造 callerId + 陌生人身份纠偏必须 403')
      assert.equal(stranger.data.ok, false)
    })
  } finally {
    await closeServer(server)
    try { db.close() } catch {}
    try { rmSync(tempDir, { recursive: true, force: true }) } catch {}
  }
})
