// AURABOT-M1-REMEDIATION-007 / F-1：真实命令解析 + 真实隔离 Core 的端到端回归
//
// 调用链（全部真实实现，无假 Core）：
//   parseCommand('/forget-retry <eventId>')
//     → runCommand → memory-core-adapter
//     → resilient-client → offline-continuity → Outbox
//     → MemoryCoreClient → HTTP → createApi → createStore → SQLite（墓碑回执）
//
// 覆盖：成功删除、未知事件、重复重试、进程重启（重开同一持久化文件）、
// Core 已提交但本地响应丢失后的幂等重放。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'

// AURABOT-REV3.1.1-MINIMAL-REPAIR-001 / P2.3：真实隔离 Core 必须指向研发隔离区 memory-core-r3，
// 不得再依赖生产旧路径 ../../../../Aurabot/dev-qq-chats/memory-core/src/*。
const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const coreSrc = (...segments) => resolve(pluginRoot, '..', 'memory-core-r3', 'src', ...segments)
const { openDb } = await import(pathToFileURL(coreSrc('db.js')).href)
const { initIdentity } = await import(pathToFileURL(coreSrc('identity.js')).href)
const { createStore } = await import(pathToFileURL(coreSrc('store.js')).href)
const { createApi } = await import(pathToFileURL(coreSrc('api.js')).href)
import { MemoryCoreClient } from '../src/features/memory-core-client.js'
import { createResilientClient } from '../src/features/offline/resilient-client.mjs'
import { createMemoryCoreAdapter } from '../src/features/memory-core-adapter.js'
import { parseCommand, runCommand } from '../src/chat/commands.js'
import { createIdentityResolver } from '../src/identity-scope.js'

const OWNER_QQ = '10001'
const owner = { kind: 'private', chatId: `private:${OWNER_QQ}`, userId: OWNER_QQ }
const ownerChat = { kind: 'private', userId: OWNER_QQ, chatId: `private:${OWNER_QQ}` }
const resolveIdentityScope = createIdentityResolver(() => ({ ownerQQ: OWNER_QQ }))
const adminToken = 'm1-007-admin-token'
const pluginToken = 'm1-007-plugin-token'
const admin = { name: 'admin', base: 'admin', perms: new Set(['*']) }
const plugin = { name: 'qq-plugin', base: 'channel', perms: new Set(['search', 'propose', 'event', 'update', 'archive', 'forget:apply', 'forget:read']) }
const cfg = {
  ownerQQ: OWNER_QQ,
  identityId: 'aurabot-dafeiyu-core',
  search: { defaultMode: 'core', defaultLimit: 6 },
  tokenMap: new Map([[adminToken, admin], [pluginToken, plugin]]),
}

const results = []
async function test(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`  PASS  ${name}`) }
  catch (e) { results.push({ name, ok: false, error: e?.message || String(e) }); console.log(`  FAIL  ${name}\n        ${e?.message || e}`) }
}

const root = mkdtempSync(join(tmpdir(), 'm1-007-e2e-'))
const childFixture = join(pluginRoot, 'test', 'fixtures', 'm1-007-retry-child.mjs')
const db = openDb(join(root, 'core.db'))
initIdentity(db, { identityId: cfg.identityId, creator: cfg.ownerQQ })
const store = createStore({ db, cfg })
const server = createApi({ cfg, store })
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const baseUrl = 'http://127.0.0.1:' + server.address().port

const files = {
  outbox: join(root, 'outbox.jsonl'),
  cache: join(root, 'continuity.json'),
  barrier: join(root, 'forget-barrier.json'),
}
let resilient = null
let adapter = null
// P2.3 最小适配：memory-core-r3 的鉴权模型区分【渠道令牌（qq-plugin，仅可对已验证主人私聊登记删除意图）】
// 与【管理令牌（forget:approve / retry）】。旧测试给单客户端同时传两个令牌，客户端内部优先用 adminToken，
// 导致 /v1/forget/intent 被 r3 正确地按“非主人私聊”拒绝。这里用真实 MemoryCoreClient 组合：
// 意图/取消走渠道令牌客户端，approve/retry 等管理动作走带 adminToken 的客户端。断言本身不变。
function makeInner() {
  const channel = new MemoryCoreClient({ baseUrl, token: pluginToken, timeoutMs: 1500, log: () => {} })
  const approval = new MemoryCoreClient({ baseUrl, token: pluginToken, adminToken, timeoutMs: 1500, log: () => {} })
  return new Proxy(approval, {
    get(target, prop) {
      if (prop === 'forgetIntent' || prop === 'forgetCancel') return channel[prop].bind(channel)
      const value = target[prop]
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
function openStack() {
  const inner = makeInner()
  resilient = createResilientClient({
    inner,
    outboxFile: files.outbox,
    cacheFile: files.cache,
    forgetBarrierFile: files.barrier,
    autoFlush: false,
    resolveIdentityScope,
  })
  adapter = createMemoryCoreAdapter({ client: resilient, getConfig: () => ({ ownerQQ: OWNER_QQ }), log: () => {} })
  return { inner, resilient, adapter }
}
openStack()

async function commandText(text) {
  const cmd = parseCommand(text)
  assert.ok(cmd, `真实解析器未能解析：${text}`)
  return runCommand(cmd, owner, { getConfig: () => ({ ownerQQ: OWNER_QQ }), memory: adapter })
}

function makeMemory(text) {
  const p = store.propose({
    caller: admin,
    body: {
      text, kind: 'fact', layer: 'L3', namespace: 'owner', chat: ownerChat,
      evidence: [{ kind: 'manual', ref: 'm1-007-e2e', ts: Date.now() }],
    },
  })
  assert.ok(p.id, `提案创建失败：${JSON.stringify(p)}`)
  const c = store.confirm({ caller: admin, body: { id: p.id, decision: 'APPROVE_NEW' } })
  assert.ok(c.memoryId, `提案确认失败：${JSON.stringify(c)}`)
  return c.memoryId
}

function tombstoneCount() {
  return db.prepare('SELECT COUNT(*) n FROM tombstones').get().n
}
function memoryStatus(id) {
  return db.prepare('SELECT status FROM memories WHERE id = ?').get(id)?.status
}

let firstEventId = null

await test('1. 真实/forget 文本命令产生删除意图，事件进入 Outbox', async () => {
  const mid = makeMemory('E2E-CANARY-ONE')
  const reply = await commandText(`/forget ${mid}`)
  assert.match(reply, /遗忘请求已登记/)
  const ids = resilient.pendingForgetIds()
  assert.equal(ids.length, 1)
  firstEventId = ids[0]
  assert.equal(resilient.hasPendingForget(), true)
  assert.equal(memoryStatus(mid), 'active', '登记意图阶段不得提前改业务状态')
  assert.ok(db.prepare("SELECT COUNT(*) n FROM pending_deletes WHERE event_id = ? AND state = 'pending'").get(firstEventId).n === 1)
})

await test('2. 真实子进程重启后，/forget-retry 文本命令完成删除并取得匹配墓碑回执', async () => {
  const child = spawn(process.execPath, ['--no-warnings', childFixture], {
    cwd: pluginRoot,
    env: {
      ...process.env,
      M1_007_BASE_URL: baseUrl,
      M1_007_PLUGIN_TOKEN: pluginToken,
      M1_007_ADMIN_TOKEN: adminToken,
      M1_007_OUTBOX: files.outbox,
      M1_007_CACHE: files.cache,
      M1_007_BARRIER: files.barrier,
      M1_007_OWNER_QQ: OWNER_QQ,
      M1_007_EVENT_ID: firstEventId,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (d) => { stdout += d })
  child.stderr.on('data', (d) => { stderr += d })
  const code = await new Promise((resolve) => child.on('close', resolve))
  assert.equal(code, 0, `子进程失败：${stderr || stdout}`)
  const line = String(stdout || '').trim().split('\n').filter(Boolean).pop()
  const out = JSON.parse(line)
  assert.match(out.reply, /墓碑确认/, `未收到墓碑确认：${out.reply}`)
  assert.deepEqual(out.pending, [])
  assert.equal(out.hasPending, false)
  // 父进程重新打开同一持久化文件（模拟父进程也经历重启）
  openStack()
  assert.equal(resilient.hasPendingForget(), false, '墓碑确认后屏障必须解除')
  assert.deepEqual(resilient.pendingForgetIds(), [])
  assert.equal(tombstoneCount(), 1)
  const ev = db.prepare('SELECT state, tombstone_id FROM pending_deletes WHERE event_id = ?').get(firstEventId)
  assert.equal(ev.state, 'confirmed')
  assert.ok(ev.tombstone_id, '墓碑回执必须持久化')
})

await test('3. 重复重试：识别本地墓碑回执，不再投递', async () => {
  const before = tombstoneCount()
  const reply = await commandText(`/forget-retry ${firstEventId}`)
  assert.match(reply, /此前已经完成/)
  assert.equal(tombstoneCount(), before)
})

await test('4. 进程重启（重开同一持久化文件）后重复重试仍识别已完成', async () => {
  openStack()
  assert.equal(resilient.hasPendingForget(), false)
  const reply = await commandText(`/forget-retry ${firstEventId}`)
  assert.match(reply, /此前已经完成/)
})

await test('5. 未知 eventId：真实 Core 返回 NOT_FOUND，命令明确反馈', async () => {
  const reply = await commandText('/forget-retry e2e-no-such-event')
  assert.match(reply, /NOT_FOUND/)
  assert.ok(!reply.includes('已经完成'))
})

await test('6. 非主人通过真实解析器无法执行恢复', async () => {
  const cmd = parseCommand(`/forget-retry ${firstEventId}`)
  assert.ok(cmd)
  const reply = await runCommand(cmd, { kind: 'private', chatId: 'private:10002', userId: '10002' }, {
    getConfig: () => ({ ownerQQ: OWNER_QQ }), memory: adapter,
  })
  assert.equal(reply, '重试删除只接受主人私聊。')
})

await test('7. Core 已提交但本地响应丢失：本地重放获得同一墓碑回执，幂等不重复删除', async () => {
  const mid = makeMemory('E2E-CANARY-LOST')
  const eventId = 'e2e-lost-event-1'
  // Core 侧先提交（等价于“请求已执行，但响应未到本地”）
  // P2.3 最小适配：意图必须由渠道令牌在主人私聊上下文登记；approve 需管理令牌（见 makeInner 说明）。
  const inner = makeInner()
  const queued = await resilient.forget({ id: mid, eventId, reason: 'lost-response-fixture', chat: ownerChat })
  assert.equal(queued.ok, true, JSON.stringify(queued))
  const committed = await inner.forget({ id: mid, eventId, reason: 'lost-response-fixture', chat: ownerChat })
  assert.equal(committed.data?.status, 'forgotten')
  assert.equal(tombstoneCount(), 2)
  assert.equal(memoryStatus(mid), 'forgotten')

  // 本地只留下“未 ack 的 Outbox 事件与 pending 屏障”，模拟响应丢失后崩溃/重启
  assert.equal(resilient.hasPendingForget(), true)

  const reply = await commandText(`/forget-retry ${eventId}`)
  assert.match(reply, /墓碑确认|Core 真实状态与匹配墓碑/, `重放后仍应取得匹配墓碑：${reply}`)
  assert.equal(resilient.hasPendingForget(), false)
  assert.equal(tombstoneCount(), 2, '幂等重放不得产生第二条墓碑')
  const ev = db.prepare('SELECT state, tombstone_id FROM pending_deletes WHERE event_id = ?').get(eventId)
  assert.equal(ev.state, 'confirmed')
})

const passed = results.filter((r) => r.ok).length
try { await new Promise((r) => server.close(r)) } catch {}
try { db.close() } catch {}
try { rmSync(root, { recursive: true, force: true }) } catch {}
console.log(`\nM1-007 Core E2E: ${passed}/${results.length} passed`)
if (passed !== results.length) {
  for (const r of results.filter((x) => !x.ok)) console.log(`  - ${r.name}: ${r.error}`)
  process.exit(1)
}
