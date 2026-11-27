// AURABOT-M1-REMEDIATION-007 / F-1：/forget-retry 真实命令入口与恢复状态专项
//
// 所有命令用例都从 **真实文本** 开始：
//   parseCommand('/forget-retry <eventId>') → runCommand → memory adapter
//     → resilient-client → offline-continuity → Outbox → Core 契约
// 不允许直接构造 { name, arg } 命令对象绕过入口。
//
// 覆盖 R7 验收要求：
//   1 真实命令解析与注册
//   2 未知 eventId → NOT_FOUND
//   3 Core 离线
//   4 本地 Outbox 解锁失败不得误报成功
//   5 Core 重置成功但本地解锁失败 → 同一 eventId 安全重试
//   6 投递失败不解除屏障
//   7 Core 已提交但响应丢失 → 重试幂等并取得同一墓碑回执
//   8 重复重试
//   9 进程重启（重新打开同一 Outbox/屏障文件）
//  10 无参数重试只影响遗忘事件
//  11 非主人 / 群聊调用
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, existsSync, renameSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createResilientClient } from '../src/features/offline/resilient-client.mjs'
import { createMemoryCoreAdapter } from '../src/features/memory-core-adapter.js'
import { parseCommand, runCommand, commandList, helpText } from '../src/chat/commands.js'
import { AgentSecurityGateway, ROLES } from '../src/security/agent-security-gateway.js'
import { createIdentityResolver } from '../src/identity-scope.js'

const OWNER_QQ = '10001'
const owner = { kind: 'private', chatId: `private:${OWNER_QQ}`, userId: OWNER_QQ }
const friend = { kind: 'private', chatId: 'private:10002', userId: '10002' }
const group = { kind: 'group', chatId: 'group:10003', groupId: '10003', userId: OWNER_QQ }
const resolveIdentityScope = createIdentityResolver(() => ({ ownerQQ: OWNER_QQ }))

const results = []
async function test(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`  PASS  ${name}`) }
  catch (e) { results.push({ name, ok: false, error: e?.message || String(e) }); console.log(`  FAIL  ${name}\n        ${e?.message || e}`) }
}

function makeEnv() {
  const env = {
    online: true,
    lostNextForget: false,
    coreDeliveries: [],
    intents: [],
    coreRetries: [],
    committed: new Map(),
  }
  const receiptFor = (id, eventId) => ({
    ok: true,
    status: 200,
    data: {
      ok: true,
      id,
      status: 'forgotten',
      tombstoneId: `tb-${eventId}`,
      duplicate: env.committed.has(eventId),
      receipt: {
        receiptVersion: 2, issuer: 'memory-core', operation: 'forget', status: 'forgotten', eventId,
        targetId: id, targetType: 'memory', tombstoneId: `tb-${eventId}`,
      },
    },
  })
  env.inner = {
    async fetchWithTimeout() { return env.online ? { ok: true, data: { ok: true } } : { ok: false, status: 0, error: 'TIMEOUT' } },
    async forgetIntent({ id, eventId }) {
      env.intents.push({ id, eventId })
      if (!env.online) return { ok: false, status: 0, error: 'TIMEOUT' }
      return { ok: true, status: 200, data: { ok: true, eventId } }
    },
    async forget({ id, eventId }) {
      if (!env.online) return { ok: false, status: 0, error: 'TIMEOUT' }
      if (!env.committed.has(eventId)) {
        env.committed.set(eventId, { id, tombstoneId: `tb-${eventId}` })
        if (env.lostNextForget) {
          env.lostNextForget = false
          // Core 已提交，但响应在网络上丢失
          return { ok: false, status: 0, error: 'TIMEOUT' }
        }
      }
      env.coreDeliveries.push(eventId)
      return receiptFor(id, eventId)
    },
    async retryForget({ eventId }) {
      env.coreRetries.push(eventId)
      if (!env.online) return { ok: false, status: 0, error: 'TIMEOUT' }
      if (!eventId) return { ok: true, status: 200, data: { ok: true, reset: 0, found: null } }
      const hit = env.committed.get(eventId)
      if (hit) {
        return {
          ok: true,
          status: 200,
          data: { ok: true, reset: 0, found: true, state: 'confirmed', eventId, targetId: hit.id, tombstoneId: hit.tombstoneId },
        }
      }
      // 本夹具中，已被 /forget 登记的事件都视为 pending；其余 eventId 一律不存在。
      const intent = env.intents.find((x) => x.eventId === eventId)
      if (!intent) return { ok: true, status: 200, data: { ok: true, reset: 0, found: false, state: null } }
      return { ok: true, status: 200, data: { ok: true, reset: 1, found: true, state: 'pending', eventId, targetId: intent.id } }
    },
    async forgetStatus({ eventId }) {
      const hit = env.committed.get(eventId)
      if (!hit) {
        const intent = env.intents.find((x) => x.eventId === eventId)
        if (!intent) return { ok: true, data: { ok: true, found: false, eventId, pending: null, tombstone: null, memoryStatus: null, verified: false } }
        return { ok: true, data: { ok: true, found: true, eventId, pending: { eventId, targetId: intent.id, targetType: 'memory', state: 'pending' }, tombstone: null, memoryStatus: 'active', verified: false } }
      }
      return {
        ok: true,
        data: {
          ok: true, found: true, eventId, memoryStatus: 'forgotten', verified: true,
          pending: { eventId, targetId: hit.id, targetType: 'memory', state: 'confirmed', tombstoneId: hit.tombstoneId },
          tombstone: { id: hit.tombstoneId, target_id: hit.id, target_type: 'memory' },
        },
      }
    },
    async verifyForgetReceipt({ eventId, targetId, targetType = 'memory' }) {
      const status = (await env.inner.forgetStatus({ eventId })).data
      if (!status.found || !status.verified || status.pending.targetId !== String(targetId) || status.pending.targetType !== targetType) return { ok: false }
      return {
        ok: true,
        receipt: {
          receiptVersion: 2, issuer: 'memory-core', operation: 'forget', status: 'forgotten', eventId,
          targetId: String(targetId), targetType, tombstoneId: status.tombstone.id,
          memoryStatus: status.memoryStatus, pendingState: status.pending.state, tombstone: status.tombstone,
        },
      }
    },
    async forgetBarrier() { return { ok: true, data: { pending: [] } } },
  }
  return env
}

function makeContext() {
  const dir = mkdtempSync(join(tmpdir(), 'm1-007-entry-'))
  const files = {
    outbox: join(dir, 'outbox.jsonl'),
    cache: join(dir, 'continuity.json'),
    barrier: join(dir, 'forget-barrier.json'),
  }
  const env = makeEnv()
  const openClient = () => createResilientClient({
    inner: env.inner,
    outboxFile: files.outbox,
    cacheFile: files.cache,
    forgetBarrierFile: files.barrier,
    autoFlush: false,
    resolveIdentityScope,
  })
  let resilient = openClient()
  const reopen = () => { resilient = openClient(); return resilient }
  const adapter = () => createMemoryCoreAdapter({
    client: resilient,
    getConfig: () => ({ ownerQQ: OWNER_QQ }),
    log: () => {},
  })
  const deps = () => ({ getConfig: () => ({ ownerQQ: OWNER_QQ }), memory: adapter() })
  const commandText = async (text, who = owner) => {
    const cmd = parseCommand(text)
    assert.ok(cmd, `真实解析器未能解析命令：${text}`)
    return runCommand(cmd, who, deps())
  }
  const enqueueForget = async (memoryId) => {
    const before = new Set(resilient.pendingForgetIds())
    const reply = await commandText(`/forget ${memoryId}`)
    const added = resilient.pendingForgetIds().filter((id) => !before.has(id))
    assert.equal(added.length, 1, `应新增 1 条删除，实际 ${added.length}（${reply}）`)
    return added[0]
  }
  const driveToQuarantine = async (eventId) => {
    const wasOnline = env.online
    env.online = false
    try {
      for (let i = 0; i < 8; i++) {
        await resilient.flushOutbox()
        if (resilient.offline._outbox.retries.get(eventId)?.quarantined === true) return
      }
    } finally { env.online = wasOnline }
    throw new Error('未能把事件推进到 quarantined')
  }
  const rawOutbox = () => existsSync(files.outbox)
    ? readFileSync(files.outbox, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    : []
  const liveIds = () => {
    const ids = new Set()
    for (const rec of rawOutbox()) {
      if (rec.kind === 'event' && rec.id) ids.add(rec.id)
      if (rec.kind === 'ack' && rec.id) ids.delete(rec.id)
    }
    return ids
  }
  return { env, files, get resilient() { return resilient }, reopen, adapter, deps, commandText, enqueueForget, driveToQuarantine, rawOutbox, liveIds, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

// ---------------------------------------------------------------------------
await test('1. 真实文本 /forget-retry 被解析并注册；非主人/群聊被 ACL 拒绝', async () => {
  const cmd = parseCommand('/forget-retry ev-abc')
  assert.deepEqual({ name: cmd.name, arg: cmd.arg }, { name: 'forget-retry', arg: 'ev-abc' })
  assert.equal(parseCommand('／forget-retry ev-fullwidth').name, 'forget-retry')
  const list = commandList()
  for (const name of ['forget-retry', 'forget-status', 'forget-cancel']) {
    assert.ok(list.some((c) => c.name === name), `命令列表缺少 /${name}`)
    assert.ok(helpText().includes('/' + name), `帮助文本缺少 /${name}`)
  }
  const gateway = new AgentSecurityGateway({ log: { warn() {}, info() {}, error() {} } })
  const denyFriend = gateway.authorizeCommand({ authenticatedRole: ROLES.FRIEND, channel: 'private' }, '/forget-retry ev-abc')
  assert.equal(denyFriend.allowed, false, '非主人命令必须被 ACL 拒绝')
  const denyGroup = gateway.authorizeCommand({ authenticatedRole: ROLES.OWNER, channel: 'group' }, '/forget-retry ev-abc')
  assert.equal(denyGroup.allowed, false, '主人群聊命令必须被 ACL 拒绝')
  const allowOwner = gateway.authorizeCommand({ authenticatedRole: ROLES.OWNER, channel: 'private' }, '/forget-retry ev-abc')
  assert.equal(allowOwner.allowed, true, '主人私聊必须放行')
})

// ---------------------------------------------------------------------------
await test('2. 未知 eventId 明确返回 NOT_FOUND，不产生投递/解锁副作用', async () => {
  const ctx = makeContext()
  try {
    const beforeOutbox = ctx.rawOutbox().length
    const reply = await ctx.commandText('/forget-retry never-existed')
    assert.match(reply, /NOT_FOUND/)
    assert.ok(!reply.includes('已经完成'), `不得把未知事件说成已完成：${reply}`)
    assert.equal(ctx.env.coreDeliveries.length, 0)
    assert.equal(ctx.rawOutbox().length, beforeOutbox, '未知事件不得写 Outbox')
    assert.equal(ctx.resilient.hasPendingForget(), false)
  } finally { ctx.cleanup() }
})

// ---------------------------------------------------------------------------
await test('3. Core 离线且本地无该事件：明确不可核对，不报 NOT_FOUND 也不报完成', async () => {
  const ctx = makeContext()
  try {
    ctx.env.online = false
    const reply = await ctx.commandText('/forget-retry offline-unknown')
    assert.match(reply, /Core 暂时不可达/)
    assert.ok(!reply.includes('NOT_FOUND'))
    assert.ok(!reply.includes('该删除完成'))
    assert.equal(ctx.env.coreDeliveries.length, 0)
  } finally { ctx.cleanup() }
})

// ---------------------------------------------------------------------------
await test('4. 本地 Outbox 解锁写入失败：不得误报成功，屏障保持', async () => {
  const ctx = makeContext()
  try {
    const eventId = await ctx.enqueueForget('mem-local-lock-fail')
    await ctx.driveToQuarantine(eventId)
    // 用目录顶替 Outbox 文件，制造真实的 append EISDIR
    renameSync(ctx.files.outbox, ctx.files.outbox + '.bak')
    mkdirSync(ctx.files.outbox)
    const reply = await ctx.commandText(`/forget-retry ${eventId}`)
    assert.match(reply, /本地 Outbox 解锁(写入)?失败/)
    assert.ok(!reply.includes('该删除完成'), `本地解锁失败不得报完成：${reply}`)
    assert.equal(ctx.resilient.offline._outbox.retries.get(eventId)?.quarantined, true, '内存状态不得被提前修改')
    assert.equal(ctx.resilient.hasPendingForget(), true, '屏障必须保持')
    assert.ok(ctx.resilient.pendingForgetIds().includes(eventId))
  } finally { ctx.cleanup() }
})

// ---------------------------------------------------------------------------
await test('5. Core 重置成功但本地失败后，可用同一 eventId 安全重试并取得墓碑', async () => {
  const ctx = makeContext()
  try {
    const eventId = await ctx.enqueueForget('mem-local-retry')
    await ctx.driveToQuarantine(eventId)
    renameSync(ctx.files.outbox, ctx.files.outbox + '.bak')
    mkdirSync(ctx.files.outbox)
    const failed = await ctx.commandText(`/forget-retry ${eventId}`)
    assert.match(failed, /本地 Outbox 解锁(写入)?失败/)
    // 恢复磁盘
    rmSync(ctx.files.outbox, { recursive: true, force: true })
    renameSync(ctx.files.outbox + '.bak', ctx.files.outbox)
    const ok = await ctx.commandText(`/forget-retry ${eventId}`)
    assert.match(ok, /墓碑确认/)
    assert.equal(ctx.resilient.hasPendingForget(), false)
    assert.deepEqual(ctx.env.coreRetries, [eventId, eventId], 'Core 重置必须幂等复用同一 eventId')
    assert.deepEqual([...new Set(ctx.env.coreDeliveries)], [eventId])
  } finally { ctx.cleanup() }
})

// ---------------------------------------------------------------------------
await test('6. 响应丢失后以 Core 真实状态核验同一墓碑，幂等且不重复投递', async () => {
  const ctx = makeContext()
  try {
    const eventId = await ctx.enqueueForget('mem-lost-response')
    ctx.env.lostNextForget = true
    const first = await ctx.commandText(`/forget-retry ${eventId}`)
    assert.match(first, /Core 真实状态与匹配墓碑|已收到匹配墓碑确认/)
    assert.equal(ctx.resilient.hasPendingForget(), false, 'Core 状态与墓碑已核实时可以解除屏障')
    assert.deepEqual(ctx.resilient.pendingForgetIds(), [])
    assert.equal(ctx.env.coreDeliveries.length, 0, '状态核验无需再次投递')

    const second = await ctx.commandText(`/forget-retry ${eventId}`)
    assert.match(second, /此前已经完成/)
    assert.equal(ctx.resilient.hasPendingForget(), false)
    assert.equal(ctx.env.coreDeliveries.length, 0, '重复核验不得产生新的可见投递')
    // 重复重试：本地已有匹配回执，不再投递
    const third = await ctx.commandText(`/forget-retry ${eventId}`)
    assert.match(third, /此前已经完成/)
    assert.equal(ctx.env.coreDeliveries.length, 0)
  } finally { ctx.cleanup() }
})

// ---------------------------------------------------------------------------
await test('7. 进程重启：同一 Outbox/屏障文件仍能识别已完成与未完成状态', async () => {
  const ctx = makeContext()
  try {
    const eventId = await ctx.enqueueForget('mem-restart')
    await ctx.driveToQuarantine(eventId)
    ctx.env.online = false
    const offline = await ctx.commandText(`/forget-retry ${eventId}`)
    assert.match(offline, /Core 暂时不可达/)
    assert.equal(ctx.resilient.hasPendingForget(), true)

    ctx.reopen()
    assert.equal(ctx.resilient.hasPendingForget(), true, '重启后屏障必须保持')
    assert.deepEqual(ctx.resilient.pendingForgetIds(), [eventId])
    ctx.env.online = true
    const reply = await ctx.commandText(`/forget-retry ${eventId}`)
    assert.match(reply, /墓碑确认/)
    assert.equal(ctx.resilient.hasPendingForget(), false)

    ctx.reopen()
    const again = await ctx.commandText(`/forget-retry ${eventId}`)
    assert.match(again, /此前已经完成/, '重启后重复重试仍应识别本地墓碑回执')
    assert.equal(ctx.env.coreDeliveries.filter((id) => id === eventId).length, 1)
  } finally { ctx.cleanup() }
})

// ---------------------------------------------------------------------------
await test('8. 无参数重试只解除遗忘事件，不碰其他隔离事件', async () => {
  const ctx = makeContext()
  try {
    const forgetId = await ctx.enqueueForget('mem-forget-only')
    await ctx.driveToQuarantine(forgetId)
    // 一条无关的提案事件，同样处于隔离状态
    ctx.resilient.offline.recordEvent('propose', { text: '无关提案' }, { id: 'prop-quarantined', chat: owner })
    ctx.resilient.offline._outbox.markRetry('prop-quarantined', 'HTTP 503', { quarantined: true })
    assert.equal(ctx.resilient.offline._outbox.retries.get('prop-quarantined')?.quarantined, true)

    const reply = await ctx.commandText('/forget-retry')
    assert.equal(ctx.resilient.offline._outbox.retries.get('prop-quarantined')?.quarantined, true, '提案事件不得被批量恢复')
    assert.deepEqual(ctx.resilient.pendingForgetIds(), [], '遗忘事件应完成')
    assert.match(reply, /墓碑确认|匹配墓碑回执/)
    assert.ok(!reply.includes('本次确认的遗忘事件已全部完成') || ctx.env.coreDeliveries.length >= 1)
  } finally { ctx.cleanup() }
})

// ---------------------------------------------------------------------------
await test('9. 非主人 / 群聊通过真实解析器也无法执行恢复', async () => {
  const ctx = makeContext()
  try {
    const eventId = await ctx.enqueueForget('mem-auth')
    await ctx.driveToQuarantine(eventId)
    const before = ctx.env.coreRetries.length
    assert.equal(await ctx.commandText(`/forget-retry ${eventId}`, friend), '重试删除只接受主人私聊。')
    assert.equal(await ctx.commandText(`/forget-retry ${eventId}`, group), '重试删除只接受主人私聊。')
    assert.equal(ctx.env.coreRetries.length, before)
    assert.equal(ctx.resilient.offline._outbox.retries.get(eventId)?.quarantined, true)
  } finally { ctx.cleanup() }
})

// ---------------------------------------------------------------------------
await test('10. 定向重试保留原始 eventId 与 payload（含 reason）', async () => {
  const ctx = makeContext()
  try {
    const eventId = await ctx.enqueueForget('mem-payload')
    const beforeLines = ctx.rawOutbox().filter((r) => r.kind === 'event' && r.id === eventId)
    assert.equal(beforeLines.length, 1)
    const beforePayload = JSON.stringify(beforeLines[0].payload)
    await ctx.driveToQuarantine(eventId)
    ctx.env.online = true
    await ctx.commandText(`/forget-retry ${eventId}`)
    const afterEvent = ctx.rawOutbox().filter((r) => r.kind === 'event' && r.id === eventId)
    if (afterEvent.length) assert.equal(JSON.stringify(afterEvent[0].payload), beforePayload, '重试不得改写 payload')
    assert.deepEqual([...new Set(ctx.env.coreDeliveries)], [eventId], '不得重新生成 eventId')
    assert.ok(ctx.env.intents.every((x) => x.eventId === eventId))
  } finally { ctx.cleanup() }
})

const passed = results.filter((r) => r.ok).length
console.log(`\nM1-007 command entry: ${passed}/${results.length} passed`)
if (passed !== results.length) {
  for (const r of results.filter((x) => !x.ok)) console.log(`  - ${r.name}: ${r.error}`)
  process.exit(1)
}
