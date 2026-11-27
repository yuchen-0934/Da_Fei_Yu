// M1-006 / F-1：/forget-retry 人工恢复闭环专项测试
//
// 全部用例走**真实调用链**：
//   runCommand('forget-retry') → memory-core-adapter.retryForget
//     → resilient-client(包装) → offline-continuity → outbox
// 只有"断言"层面才读取内部状态，绝不用 `client.retryQuarantined()` 直接证明通过。
//
// 覆盖任务书 12 项：
//   1 retryForget 不再被 passthrough 覆盖      7 重试多次不产生重复事件
//   2 命令真实调用底层方法                     8 其他隔离事件不受影响
//   3 quarantined 事件恢复重试资格             9 非主人不能调用
//   4 flush 确实重新投递                      10 命令反馈与真实状态一致
//   5 墓碑确认后 Outbox 清理、屏障解除        11 重启后仍能继续恢复
//   6 Core 离线时保持 pending-delete          12 并发重试不重复删除/错误确认

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createResilientClient } from '../src/features/offline/resilient-client.mjs'
import { createMemoryCoreAdapter } from '../src/features/memory-core-adapter.js'
import { parseCommand, runCommand } from '../src/chat/commands.js'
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

/** 可控的假 Core：所有失败都是“瞬时网络失败”，可切换在线/离线 */
function makeEnv() {
  const env = {
    online: true,
    coreDeliveries: [],   // 每次 forget 投递（含重投）的 eventId
    intents: [],
    coreRetries: [],      // Core 侧 /v1/forget/retry 调用
    statuses: new Map(),
    inner: null,
  }
  env.inner = {
    __coreOnly: true, // 标记：如果透传覆盖了包装，这个属性会出现在 wrap.retryForget 上
    async fetchWithTimeout() { return env.online ? { ok: true, data: { ok: true } } : { ok: false, status: 0, error: 'TIMEOUT' } },
    async forgetIntent({ id, eventId }) {
      env.intents.push({ id, eventId })
      if (!env.online) return { ok: false, status: 0, error: 'TIMEOUT' }
      return { ok: true, status: 200, data: { ok: true, eventId } }
    },
    async forget({ id, eventId, targetType = 'memory' }) {
      if (!env.online) return { ok: false, status: 0, error: 'TIMEOUT' }
      env.coreDeliveries.push(eventId)
      const tombstoneId = `tb-${eventId}`
      env.statuses.set(eventId, { eventId, targetId: id, targetType, state: 'confirmed', tombstoneId, memoryStatus: 'forgotten', verified: true })
      return {
        ok: true,
        status: 200,
        data: {
          ok: true,
          id,
          status: 'forgotten',
          tombstoneId,
          receipt: {
            receiptVersion: 2, issuer: 'memory-core', operation: 'forget', status: 'forgotten', eventId,
            targetId: id, targetType, tombstoneId,
          },
        },
      }
    },
    async retryForget({ eventId }) {
      env.coreRetries.push(eventId)
      if (!env.online) return { ok: false, status: 0, error: 'TIMEOUT' }
      return { ok: true, status: 200, data: { ok: true, reset: eventId ? 1 : 2 } }
    },
    async forgetStatus({ eventId }) {
      const status = env.statuses.get(eventId)
      if (!status) return { ok: true, data: { ok: true, found: false, eventId, pending: null, tombstone: null, memoryStatus: null, verified: false } }
      return {
        ok: true,
        data: {
          ok: true, found: true, eventId, memoryStatus: status.memoryStatus, verified: true,
          pending: { eventId, targetId: status.targetId, targetType: status.targetType, state: status.state, tombstoneId: status.tombstoneId },
          tombstone: { id: status.tombstoneId, target_id: status.targetId, target_type: status.targetType },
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
  const dir = mkdtempSync(join(tmpdir(), 'm1-006-forget-retry-'))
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
  // F-1：所有命令用例都必须经过真实文本解析器，不能直接构造命令对象绕过入口。
  const command = (name, arg, who = owner) => {
    const text = '/' + name + (arg ? ' ' + arg : '')
    const cmd = parseCommand(text)
    assert.ok(cmd, `真实解析器未能解析命令：${text}`)
    assert.equal(cmd.name, name)
    return runCommand(cmd, who, deps())
  }
  const rawOutboxLines = () => {
    if (!existsSync(files.outbox)) return []
    return readFileSync(files.outbox, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  }
  /** Outbox 中仍然留存的 forget 事件（按 JSONL 里的 append 记录去重后的事件 id 集合） */
  const liveForgetIds = () => {
    const ids = new Set()
    for (const rec of rawOutboxLines()) {
      if (rec.kind === 'event' && rec.payload?.__kind === 'forget') ids.add(rec.id)
      if (rec.kind === 'ack' && rec.id) ids.delete(rec.id)
    }
    return ids
  }
  const forgetEventLines = (eventId) => rawOutboxLines().filter((r) => r.kind === 'event' && r.id === eventId)
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  return { env, files, get resilient() { return resilient }, reopen, adapter, deps, command, liveForgetIds, forgetEventLines, cleanup }
}

/** 走真实命令把一条记忆遗忘（进入 Outbox），返回其 eventId */
async function enqueueForget(ctx, memoryId) {
  const before = new Set(ctx.resilient.pendingForgetIds())
  const reply = await ctx.command('forget', memoryId)
  const added = ctx.resilient.pendingForgetIds().filter((id) => !before.has(id))
  assert.equal(added.length, 1, `应新增 1 条未完成删除，实际 ${added.length}（命令回复：${reply}）`)
  return { eventId: added[0], reply }
}

/** 反复 flush 直到该删除事件被隔离（连续 5 次瞬时失败）；结束后恢复原在线状态 */
async function driveToQuarantine(ctx, eventId) {
  const wasOnline = ctx.env.online
  ctx.env.online = false
  try {
    for (let i = 0; i < 8; i++) {
      await ctx.resilient.flushOutbox()
      if (ctx.resilient.offline._outbox.retries.get(eventId)?.quarantined === true) return
    }
  } finally { ctx.env.online = wasOnline }
  throw new Error('未能把删除事件推进到 quarantined 状态')
}

// ---------------------------------------------------------------------------
// 1. retryForget 不再被 passthrough 覆盖
// ---------------------------------------------------------------------------
await test('1. retryForget 未被 passthrough 覆盖（结构 + 行为）', async () => {
  const ctx = makeContext()
  try {
    // 结构：包装实现里应有 retryQuarantined 调用；inner 版本没有
    assert.equal(ctx.resilient.__coreOnly, undefined, '包装对象不得被 inner 的标记污染')
    assert.ok(String(ctx.resilient.retryForget).includes('quarantinedIds()'), '应解析到包装实现')
    assert.ok(String(ctx.resilient.retryForget).includes('retryQuarantined'), '包装实现必须调用 retryQuarantined')

    // 行为：即使 inner.retryForget 存在，包装也必须返回结构化结果（透传版没有这些字段）
    const out = await ctx.resilient.retryForget({ eventId: 'none' })
    assert.equal(out.outboxReset, 0)
    assert.ok('coreOk' in out && 'stillPending' in out && 'confirmed' in out, '透传实现不会返回这些字段')
  } finally { ctx.cleanup() }
})

// ---------------------------------------------------------------------------
// 2. /forget-retry 真实调用底层方法
// ---------------------------------------------------------------------------
await test('2. /forget-retry 真实调用 inner.retryForget 与 outbox.retryQuarantined', async () => {
  const ctx = makeContext()
  try {
    const { eventId } = await enqueueForget(ctx, 'mem-real-call')
    await driveToQuarantine(ctx, eventId)
    const before = ctx.resilient.offline._outbox.retries.get(eventId)
    assert.equal(before.quarantined, true)

    const reply = await ctx.command('forget-retry', eventId)
    assert.equal(ctx.env.coreRetries.length, 1, '必须真实调用 Core 的重置接口')
    assert.equal(ctx.env.coreRetries[0], eventId, 'eventId 必须原样传给 Core')
    const after = ctx.resilient.offline._outbox.retries.get(eventId)
    assert.notEqual(after?.quarantined, true, '必须解除本地隔离')
    assert.match(reply, /重新排队|解除隔离/)
  } finally { ctx.cleanup() }
})

// ---------------------------------------------------------------------------
// 3. quarantined 事件成功解除重试限制
// ---------------------------------------------------------------------------
await test('3. quarantined 事件解除重试限制，原始 eventId 不变', async () => {
  const ctx = makeContext()
  try {
    const { eventId } = await enqueueForget(ctx, 'mem-unquarantine')
    await driveToQuarantine(ctx, eventId)
    // 隔离期间：Outbox 中该事件必须是原始 eventId，且只有一条
    const before = ctx.forgetEventLines(eventId)
    assert.equal(before.length, 1, 'Outbox 中该删除只应有 1 条事件记录')
    assert.equal(before[0].id, eventId, 'eventId 必须保持原值')

    const reply = await ctx.command('forget-retry', eventId)
    assert.ok(!reply.includes('没有处于隔离状态'), '应报告确实解除了隔离')
    // 恢复后投递给 Core 的 eventId 必须是同一个（不得重新生成）
    assert.ok(ctx.env.coreDeliveries.length >= 1)
    assert.ok(ctx.env.coreDeliveries.every((id) => id === eventId), '恢复投递不得更换 eventId')
    assert.deepEqual([...ctx.liveForgetIds()], [], '确认后应被清理')
  } finally { ctx.cleanup() }
})

// ---------------------------------------------------------------------------
// 4. flush 确实重新投递
// ---------------------------------------------------------------------------
await test('4. 解除隔离后 flush 确实重新投递该删除事件', async () => {
  const ctx = makeContext()
  try {
    const { eventId } = await enqueueForget(ctx, 'mem-redeliver')
    await driveToQuarantine(ctx, eventId)
    const deliveriesBefore = ctx.env.coreDeliveries.filter((id) => id === eventId).length
    assert.equal(deliveriesBefore, 0, '隔离期间不应再投递')

    await ctx.command('forget-retry', eventId)
    const deliveriesAfter = ctx.env.coreDeliveries.filter((id) => id === eventId).length
    assert.equal(deliveriesAfter, 1, '人工恢复后必须真实重投一次')
    // 直接 flush 也不应再有存量（已 ack）
    const again = await ctx.resilient.flushOutbox()
    assert.equal(again.attempted, 0)
  } finally { ctx.cleanup() }
})

// ---------------------------------------------------------------------------
// 5. Core 确认墓碑后 Outbox 正确清理、屏障解除
// ---------------------------------------------------------------------------
await test('5. 墓碑确认后 Outbox 清理、pending-delete 隐私屏障解除', async () => {
  const ctx = makeContext()
  try {
    const { eventId } = await enqueueForget(ctx, 'mem-tombstone')
    await driveToQuarantine(ctx, eventId)
    assert.equal(ctx.resilient.hasPendingForget(), true, '隔离期间屏障必须生效')

    const reply = await ctx.command('forget-retry', eventId)
    assert.match(reply, /墓碑确认/)
    assert.equal(ctx.resilient.hasPendingForget(), false, '墓碑确认后屏障应解除')
    assert.deepEqual(ctx.resilient.pendingForgetIds(), [])
    assert.deepEqual([...ctx.liveForgetIds()], [], 'Outbox 中该删除事件应被清理（ack）')
    assert.equal(ctx.resilient.forgetBarrierState().entries.length, 0, '本地屏障条目应被回收')
    // 已确认后不得重复投递
    await ctx.resilient.flushOutbox()
    assert.equal(ctx.env.coreDeliveries.filter((id) => id === eventId).length, 1)
  } finally { ctx.cleanup() }
})

// ---------------------------------------------------------------------------
// 6. Core 离线时仍保持 pending-delete
// ---------------------------------------------------------------------------
await test('6. Core 离线：本地恢复资格但屏障保持、不谎报完成', async () => {
  const ctx = makeContext()
  try {
    const { eventId } = await enqueueForget(ctx, 'mem-offline')
    await driveToQuarantine(ctx, eventId)
    ctx.env.online = false

    const reply = await ctx.command('forget-retry', eventId)
    assert.match(reply, /Core 暂时不可达/)
    assert.ok(!reply.includes('该删除完成'), `离线时不得报告删除完成：${reply}`)
    assert.match(reply, /隐私屏障保持/)
    assert.equal(ctx.resilient.hasPendingForget(), true, '屏障必须保持')
    assert.deepEqual(ctx.resilient.pendingForgetIds(), [eventId])
    assert.ok(ctx.liveForgetIds().has(eventId), '删除事件不得被清理')
    // 但重试资格已经恢复（Core 恢复后能自动补投）
    assert.notEqual(ctx.resilient.offline._outbox.retries.get(eventId)?.quarantined, true)
  } finally { ctx.cleanup() }
})

// ---------------------------------------------------------------------------
// 7. 重试多次不产生重复事件
// ---------------------------------------------------------------------------
await test('7. 连续多次重试不产生重复删除事件', async () => {
  const ctx = makeContext()
  try {
    const { eventId } = await enqueueForget(ctx, 'mem-nodup')
    await driveToQuarantine(ctx, eventId)
    ctx.env.online = false                       // 保持未投递，观察队列形态
    for (let i = 0; i < 3; i++) await ctx.command('forget-retry', eventId)
    assert.equal(ctx.forgetEventLines(eventId).length, 1, 'Outbox 只应有 1 条该事件')
    assert.deepEqual([...ctx.liveForgetIds()], [eventId])
    assert.deepEqual(ctx.resilient.pendingForgetIds(), [eventId])
    assert.equal(ctx.resilient.offline._outbox.retries.get(eventId)?.quarantined, false)
    // 恢复在线后只投递一次
    ctx.env.online = true
    await ctx.command('forget-retry', eventId)
    assert.deepEqual([...new Set(ctx.env.coreDeliveries)], [eventId], '不得出现第二个 eventId')
    assert.deepEqual([...ctx.liveForgetIds()], [])
  } finally { ctx.cleanup() }
})

// ---------------------------------------------------------------------------
// 8. 其他无关 quarantined 事件不受影响
// ---------------------------------------------------------------------------
await test('8. 定向重试只恢复指定事件，其他隔离事件不受影响', async () => {
  const ctx = makeContext()
  try {
    const a = await enqueueForget(ctx, 'mem-a')
    const b = await enqueueForget(ctx, 'mem-b')
    ctx.env.online = false
    await driveToQuarantine(ctx, a.eventId)
    await driveToQuarantine(ctx, b.eventId)
    ctx.env.online = true

    await ctx.command('forget-retry', a.eventId)
    // a 已恢复并投递（已确认则从隔离表移除）；b 必须仍然隔离
    assert.notEqual(ctx.resilient.offline._outbox.retries.get(a.eventId)?.quarantined, true)
    assert.ok(!ctx.resilient.pendingForgetIds().includes(a.eventId), 'a 应已完成')
    assert.equal(ctx.resilient.offline._outbox.retries.get(b.eventId)?.quarantined, true, 'b 不得被误恢复')
    assert.ok(ctx.resilient.pendingForgetIds().includes(b.eventId), 'b 的屏障必须仍然生效')
    assert.equal(ctx.resilient.hasPendingForget(), true)
    assert.equal(ctx.env.coreRetries.length, 1, '定向重试只应触达一次 Core')

    // 不带 eventId 时恢复全部（重试资格恢复；投递由下一次 flush 完成）
    const all = await ctx.resilient.retryForget({ eventId: '' })
    assert.ok(all.outboxReset >= 1, `全量恢复应至少解除 1 条，实际 ${all.outboxReset}`)
    assert.notEqual(ctx.resilient.offline._outbox.retries.get(b.eventId)?.quarantined, true)
    await ctx.resilient.flushOutbox()
    assert.deepEqual(ctx.resilient.pendingForgetIds(), [], '全部确认后不应再有未完成删除')
  } finally { ctx.cleanup() }
})

// ---------------------------------------------------------------------------
// 9. 非主人不能调用恢复命令
// ---------------------------------------------------------------------------
await test('9. 非主人 / 群聊不能调用恢复命令', async () => {
  const ctx = makeContext()
  try {
    const { eventId } = await enqueueForget(ctx, 'mem-auth')
    await driveToQuarantine(ctx, eventId)
    const callsBefore = ctx.env.coreRetries.length

    assert.equal(await ctx.command('forget-retry', eventId, friend), '重试删除只接受主人私聊。')
    assert.equal(await ctx.command('forget-retry', eventId, group), '重试删除只接受主人私聊。')
    assert.equal(ctx.env.coreRetries.length, callsBefore, '越权调用不得触达 Core')
    assert.equal(ctx.resilient.offline._outbox.retries.get(eventId)?.quarantined, true, '越权调用不得解除隔离')
  } finally { ctx.cleanup() }
})

// ---------------------------------------------------------------------------
// 10. 命令反馈与真实执行状态一致
// ---------------------------------------------------------------------------
await test('10. 命令反馈与真实执行状态一致（重置≠投递≠确认）', async () => {
  const ctx = makeContext()
  try {
    const { eventId } = await enqueueForget(ctx, 'mem-feedback')
    await driveToQuarantine(ctx, eventId)

    // ① 未确认时：必须同时出现"已重新排队"和"未确认 + 屏障保持"
    const reply = await ctx.command('forget-retry', eventId)
    assert.match(reply, /重新排队|解除隔离/)
    assert.match(reply, /本次投递 ack 1 条/)
    assert.match(reply, /墓碑确认，该删除完成/)
    assert.ok(!reply.includes('尚未收到墓碑确认'), '已确认时不应再说未确认')

    // ② 无事件可恢复时，不得谎称"已重置"
    const empty = await ctx.resilient.retryForget({ eventId: '' })
    assert.equal(empty.outboxReset, 0)
    assert.equal(empty.confirmed, false)
    const emptyReply = await ctx.command('forget-retry', '')
    assert.match(emptyReply, /本地没有处于隔离状态的删除/)
    assert.match(emptyReply, /尚未收到墓碑确认/)
  } finally { ctx.cleanup() }
})

// ---------------------------------------------------------------------------
// 11. 重启后仍能继续恢复
// ---------------------------------------------------------------------------
await test('11. 进程重启后仍能继续人工恢复', async () => {
  const ctx = makeContext()
  try {
    const { eventId } = await enqueueForget(ctx, 'mem-restart')
    await driveToQuarantine(ctx, eventId)
    ctx.env.online = false
    await ctx.command('forget-retry', eventId)     // 离线：恢复资格但未投递
    const fresh = ctx.reopen()                      // 模拟重启（同 Outbox/屏障文件）
    assert.equal(fresh.hasPendingForget(), true, '重启后屏障必须仍然生效')
    assert.deepEqual(fresh.pendingForgetIds(), [eventId])
    assert.equal(ctx.env.coreDeliveries.length, 0, '离线期间不得投递')

    ctx.env.online = true                           // Core 恢复
    const reply = await ctx.command('forget-retry', eventId)
    assert.match(reply, /墓碑确认/)
    assert.equal(fresh.hasPendingForget(), false)
    assert.deepEqual([...ctx.liveForgetIds()], [])
    assert.equal(ctx.env.coreDeliveries.filter((id) => id === eventId).length, 1, '重启后恢复必须真实投递且仅一次')
  } finally { ctx.cleanup() }
})

// ---------------------------------------------------------------------------
// 12. 并发重试不会产生重复删除或错误确认
// ---------------------------------------------------------------------------
await test('12. 并发重试不产生重复删除或错误确认', async () => {
  const ctx = makeContext()
  try {
    const { eventId } = await enqueueForget(ctx, 'mem-concurrent')
    await driveToQuarantine(ctx, eventId)
    const beforeIds = [...ctx.liveForgetIds()]
    assert.deepEqual(beforeIds, [eventId])

    const [a, b] = await Promise.all([
      ctx.command('forget-retry', eventId),
      ctx.command('forget-retry', eventId),
    ])
    assert.deepEqual([...ctx.liveForgetIds()], [], '并发重试后应恰好清理一次')
    assert.deepEqual([...new Set(ctx.env.coreDeliveries)], [eventId], '不得产生第二个 eventId')
    assert.equal(ctx.resilient.hasPendingForget(), false)
    assert.equal(ctx.env.coreDeliveries.length, 1, '同一 eventId 只应投递一次')
    for (const reply of [a, b]) {
      if (reply.includes('墓碑确认，该删除完成')) assert.ok(!reply.includes('尚未收到'))
    }
  } finally { ctx.cleanup() }
})

// ---------------------------------------------------------------------------
const passed = results.filter((r) => r.ok).length
console.log(`\nM1-006 forget-retry: ${passed}/${results.length} passed`)
if (passed !== results.length) {
  for (const r of results.filter((x) => !x.ok)) console.log(`  - ${r.name}: ${r.error}`)
  process.exit(1)
}
