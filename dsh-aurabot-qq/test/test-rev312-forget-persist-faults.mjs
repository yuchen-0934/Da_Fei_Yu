// AURABOT-REV3.1.2 / TASK-03：本地遗忘持久化失败 Fail-Closed 回归
//
// 背景缺陷（src/features/offline/resilient-client.mjs）：
//   - loadBarrier() 读失败/JSON 损坏 → 返回空 Map，被解释为“没有待遗忘”；
//   - saveBarrier() 失败只 log + 返回 false，调用方全忽略；
//   - forget()/cancelForget() 忽略落盘结果，照常返回 queued/SYNC_PENDING 或“已取消”；
//   - markBarrierConfirmed()/reconcileBarrier() 忽略落盘结果，可能“假确认”解除隐私屏障。
//
// 本测试使用真实 fs + 临时目录 + 真实 createResilientClient + 可控 inner：
//   1. 正常：forget → 屏障文件存在 → 重启新 client hasPendingForget=true 且 ids 含 eventId
//   2. Core 离线：本地屏障仍持久、重启仍阻断（local-pending）
//   3. 屏障临时文件路径被目录占用（open/rename 必失败）→ forget 明确报错、durable!==true、进程内仍阻断
//   4. Outbox 路径被目录占用（真实 fs ENOTDIR/EISDIR）→ forget 明确报错、内存屏障保持
//   5. 屏障文件内容损坏 → 新 client hasPendingForget() 必须 true（Fail-Closed），且不得覆盖未知数据/假报成功
//   6. 屏障路径本身是目录（读取失败）→ hasPendingForget() true
//   7. cancelForget 删除条目落盘失败 → 不得宣称解除，屏障保持；恢复可写后才允许解除
//   8. 墓碑回执 markBarrierConfirmed/reconcileBarrier 落盘失败 → 保持 pending（重启后仍阻断），恢复后可收敛
//
// 物理边界（如实记录）：磁盘/目录完全不可写时，本地无法保证“跨进程重启”的持久化；
// 本实现的承诺是：绝不返回虚假 durable 成功回执，当前进程内始终保留内存屏障阻断读取。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createResilientClient } from '../src/features/offline/resilient-client.mjs'
import { createIdentityResolver } from '../src/identity-scope.js'

const OWNER_QQ = '90001'
const ownerChat = { kind: 'private', userId: OWNER_QQ, chatId: `private:${OWNER_QQ}` }
const resolveIdentityScope = createIdentityResolver(() => ({ ownerQQ: OWNER_QQ }))

const results = []
async function test(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`  PASS  ${name}`) }
  catch (e) { results.push({ name, ok: false, error: e?.message || String(e) }); console.log(`  FAIL  ${name}\n        ${e?.message || e}`) }
}

/** 可控假 inner：所有网络动作可切换在线/离线，且支持真实墓碑回执 */
function makeInner({ online = true } = {}) {
  const env = {
    online,
    intents: [],
    deliveries: [],
    cancels: [],
    retries: [],
    statuses: new Map(),
    async forgetIntent({ id, eventId }) {
      env.intents.push({ id, eventId })
      if (!env.online) return { ok: false, status: 0, error: 'TIMEOUT' }
      return { ok: true, status: 200, data: { ok: true, eventId } }
    },
    async forget({ id, eventId, targetType = 'memory' }) {
      env.deliveries.push({ id, eventId })
      if (!env.online) return { ok: false, status: 0, error: 'TIMEOUT' }
      const tombstoneId = `tb-${eventId}`
      env.statuses.set(eventId, {
        eventId, targetId: id, targetType, state: 'confirmed', tombstoneId, memoryStatus: 'forgotten', verified: true,
      })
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
    async forgetCancel({ eventId }) {
      env.cancels.push(eventId)
      if (!env.online) return { ok: false, status: 0, error: 'TIMEOUT' }
      const status = env.statuses.get(eventId) || { eventId, targetId: 'mem-cancel-1', targetType: 'memory' }
      status.state = 'cancelled'
      env.statuses.set(eventId, status)
      return { ok: true, status: 200, data: { ok: true, cancelled: true, eventId, targetId: status.targetId, targetType: status.targetType } }
    },
    async forgetFailure(payload) { return { ok: true, status: 200, data: { ok: true, ...payload } } },
    async retryForget({ eventId }) {
      env.retries.push(eventId)
      if (!env.online) return { ok: false, status: 0, error: 'TIMEOUT' }
      return {
        ok: true, status: 200,
        data: { ok: true, reset: 0, found: true, state: 'confirmed', eventId, tombstoneId: `tb-${eventId}` },
      }
    },
    async forgetStatus({ eventId }) {
      const status = env.statuses.get(eventId)
      if (!status) return { ok: true, status: 200, data: { ok: true, found: false, eventId, pending: null, tombstone: null, memoryStatus: null, verified: false } }
      return {
        ok: true, status: 200,
        data: {
          ok: true, found: true, eventId, memoryStatus: status.memoryStatus || null, verified: status.verified === true,
          pending: { eventId, targetId: status.targetId, targetType: status.targetType, state: status.state, tombstoneId: status.tombstoneId || '' },
          tombstone: status.tombstoneId ? { id: status.tombstoneId, target_id: status.targetId, target_type: status.targetType } : null,
        },
      }
    },
    async verifyForgetReceipt({ eventId, targetId, targetType = 'memory' }) {
      const status = (await env.inner.forgetStatus({ eventId })).data
      if (!status.found || !status.verified || status.pending.state !== 'confirmed'
        || status.pending.targetId !== String(targetId) || status.pending.targetType !== targetType) return { ok: false }
      return {
        ok: true,
        receipt: {
          receiptVersion: 2, issuer: 'memory-core', operation: 'forget', status: 'forgotten', eventId,
          targetId: String(targetId), targetType, tombstoneId: status.tombstone.id,
          memoryStatus: status.memoryStatus, pendingState: status.pending.state, tombstone: status.tombstone,
        },
      }
    },
    async forgetBarrier() { return { ok: true, status: 200, data: { ok: true, pending: [] } } },
    async fetchWithTimeout() { return { ok: true, status: 200, data: { ok: true } } },
  }
  return env
}

function makeWorkdir(label) {
  const dir = mkdtempSync(join(tmpdir(), `rev312-persist-${label}-`))
  return {
    dir,
    files: {
      outbox: join(dir, 'outbox.jsonl'),
      cache: join(dir, 'continuity.json'),
      barrier: join(dir, 'forget-barrier.json'),
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

function openClient(env, files, log = () => {}) {
  return createResilientClient({
    inner: env.inner,
    outboxFile: files.outbox,
    cacheFile: files.cache,
    forgetBarrierFile: files.barrier,
    autoFlush: false,
    resolveIdentityScope,
    log,
  })
}

function makeEnv(opts) {
  const env = makeInner(opts)
  env.inner = env
  return env
}

function barrierFileContent(files) {
  if (!existsSync(files.barrier)) return null
  return readFileSync(files.barrier, 'utf8')
}
function barrierFileEntries(files) {
  const raw = barrierFileContent(files)
  if (!raw) return []
  return JSON.parse(raw).entries || []
}
function blockBarrierWrite(files) {
  if (existsSync(files.barrier)) renameSync(files.barrier, `${files.barrier}.blocked`)
  mkdirSync(files.barrier, { recursive: true })
}
function unblockBarrierWrite(files) {
  rmSync(files.barrier, { recursive: true, force: true })
  if (existsSync(`${files.barrier}.blocked`)) renameSync(`${files.barrier}.blocked`, files.barrier)
}

// ---------------------------------------------------------------------------
await test('1. 正常：forget 落盘成功 → 屏障文件存在、重启新 client 仍阻断且 ids 含 eventId', async () => {
  const wd = makeWorkdir('normal')
  try {
    const env = makeEnv({ online: true })
    const eid = 'evt-normal-1'
    const client = openClient(env, wd.files)
    const res = await client.forget({ id: 'mem-normal-1', eventId: eid, chat: ownerChat, reason: '正常遗忘' })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.data?.queued, true)
    assert.equal(res.data?.state, 'SYNC_PENDING')
    assert.equal(res.durable, true, '正常路径必须明确 durable:true')
    assert.equal(res.barrier?.active, true)
    assert.equal(res.barrier?.degraded, false, 'Core 可达时不得标记 degraded')
    assert.ok(existsSync(wd.files.barrier), '屏障文件必须已落盘')
    const entries = barrierFileEntries(wd.files)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].eventId, eid)
    assert.equal(entries[0].state, 'pending')
    assert.equal(client.hasPendingForget(), true)
    assert.deepEqual(client.pendingForgetIds(), [eid])
    assert.equal(env.intents.length, 1, '必须先登记 Core 意图')

    // 模拟进程重启：同一屏障文件 + 同一 outbox 文件，新 client 必须继续阻断
    const restarted = openClient(env, wd.files)
    assert.equal(restarted.hasPendingForget(), true, '重启后屏障必须仍然生效')
    assert.ok(restarted.pendingForgetIds().includes(eid), '重启后 pendingForgetIds 必须含 eventId')
  } finally { wd.cleanup() }
})

await test('2. Core 离线：本地屏障仍持久，重启后保持 local-pending（不谎报完成）', async () => {
  const wd = makeWorkdir('offline')
  try {
    const env = makeEnv({ online: false })
    const eid = 'evt-offline-1'
    const client = openClient(env, wd.files)
    const res = await client.forget({ id: 'mem-offline-1', eventId: eid, chat: ownerChat })
    assert.equal(res.ok, true, 'Core 离线时本地可继续（屏障已本地持久化）')
    assert.equal(res.data?.state, 'SYNC_PENDING')
    assert.equal(res.data?.barrier?.scope, 'local', 'Core 未登记时 scope 必须如实为 local')
    assert.equal(res.data?.barrier?.degraded, true, 'Core 未登记时必须 degraded:true')
    assert.equal(res.durable, true, '本地屏障已真实落盘 → durable 指本地持久化成功')
    assert.ok(existsSync(wd.files.barrier))
    const restarted = openClient(env, wd.files)
    assert.equal(restarted.hasPendingForget(), true)
    assert.deepEqual(restarted.pendingForgetIds(), [eid])
    assert.equal(restarted.forgetBarrierState().degraded, true)
  } finally { wd.cleanup() }
})

await test('3. 屏障写入失败（tmp 路径被目录占用）→ 明确报错、durable!==true、进程内仍阻断', async () => {
  const wd = makeWorkdir('barrier-write-fail')
  try {
    const env = makeEnv({ online: true })
    const eid = 'evt-barrier-write-fail-1'
    const client = openClient(env, wd.files)
    blockBarrierWrite(wd.files)                        // open/rename 必失败
    const res = await client.forget({ id: 'mem-bwf-1', eventId: eid, chat: ownerChat })
    assert.equal(res.ok, false, `写盘失败不得返回成功：${JSON.stringify(res)}`)
    assert.equal(res.error, 'FORGET_LOCAL_PERSIST_FAILED')
    assert.notEqual(res.durable, true, '不得返回 durable 成功回执')
    assert.equal(res.data?.queued, false, '不得返回 queued:true')
    assert.notEqual(res.data?.state, 'SYNC_PENDING', '不得返回 SYNC_PENDING')
    assert.equal(res.barrier?.active, true, '当前进程必须仍以内存屏障阻断')
    assert.equal(res.barrierPersisted, false, '必须如实报告屏障未落盘')
    assert.equal(client.hasPendingForget(), true, '写盘失败后当前进程 hasPendingForget 必须仍为 true')
    assert.ok(client.pendingForgetIds().includes(eid), '内存屏障条目必须保留')
    assert.equal(client.forgetBarrierState().persistOk, false, '必须记录持久化不健康状态')
  } finally {
    unblockBarrierWrite(wd.files)
    wd.cleanup()
  }
})

await test('4. Outbox 写入失败（路径被目录占用）→ forget 明确报错、内存屏障保持', async () => {
  const wd = makeWorkdir('outbox-write-fail')
  try {
    const env = makeEnv({ online: true })
    const eid = 'evt-outbox-write-fail-1'
    const diagnostics = []
    const client = openClient(env, wd.files, (message) => diagnostics.push(message))
    mkdirSync(wd.files.outbox, { recursive: true })    // 真实 fs：open(...'a') 对目录失败
    const res = await client.forget({ id: 'mem-owf-1', eventId: eid, chat: ownerChat })
    assert.equal(res.ok, false, `Outbox 写失败不得返回成功：${JSON.stringify(res)}`)
    assert.equal(res.error, 'FORGET_LOCAL_PERSIST_FAILED')
    assert.notEqual(res.durable, true)
    assert.equal(res.data?.queued, false)
    assert.notEqual(res.data?.state, 'SYNC_PENDING')
    assert.equal(res.barrier?.active, true)
    assert.equal(res.barrierPersisted, true, `屏障本身已落盘，必须如实报告：${JSON.stringify({ res, diagnostics })}`)
    assert.equal(client.hasPendingForget(), true, 'Outbox 失败后内存屏障必须保持')
    assert.deepEqual(client.pendingForgetIds(), [eid])
    // 恢复路径：移除占位目录后模拟重启，屏障文件仍可解除阻断？——未收到墓碑确认前必须继续阻断
    rmSync(wd.files.outbox, { recursive: true, force: true })
    const restarted = openClient(env, wd.files)
    assert.equal(restarted.hasPendingForget(), true, '未取得墓碑确认前，重启后仍必须阻断')
  } finally { wd.cleanup() }
})

await test('5. 屏障文件损坏 → 新 client Fail-Closed（hasPendingForget=true），不覆盖未知数据、不假报成功', async () => {
  const wd = makeWorkdir('corrupt')
  try {
    const env = makeEnv({ online: true })
    mkdirSync(join(wd.dir), { recursive: true })
    writeFileSync(wd.files.barrier, '{ this is not json ][', 'utf8')
    const client = openClient(env, wd.files)
    assert.equal(client.hasPendingForget(), true, '损坏的屏障文件必须按“有未完成删除”处理')
    const state = client.forgetBarrierState()
    assert.equal(state.active, true)
    assert.equal(state.loadFailed, true, '必须暴露 barrierLoadFailed 状态')
    // 不得把损坏文件当作空屏障后覆盖（可能丢失未知的待删除意图）
    const res = await client.forget({ id: 'mem-corrupt-1', eventId: 'evt-corrupt-1', chat: ownerChat })
    assert.equal(res.ok, false, `屏障不可读时不得返回成功：${JSON.stringify(res)}`)
    assert.equal(res.error, 'FORGET_LOCAL_PERSIST_FAILED')
    assert.equal(readFileSync(wd.files.barrier, 'utf8'), '{ this is not json ][', '不得静默覆盖损坏的屏障文件')
    assert.equal(client.hasPendingForget(), true)
  } finally { wd.cleanup() }
})

await test('6. 屏障路径是目录（读取失败）→ hasPendingForget() 必须 true', async () => {
  const wd = makeWorkdir('read-fail')
  try {
    const env = makeEnv({ online: true })
    mkdirSync(wd.files.barrier, { recursive: true })
    const client = openClient(env, wd.files)
    assert.equal(client.hasPendingForget(), true, '读取失败必须 Fail-Closed，而不是视作空屏障')
    assert.equal(client.forgetBarrierState().loadFailed, true)
    assert.equal(client.forgetBarrierState().active, true)
  } finally { wd.cleanup() }
})

await test('7. cancelForget 落盘失败 → 不得宣称解除，屏障保持；恢复可写后才可解除', async () => {
  const wd = makeWorkdir('cancel-fail')
  try {
    const env = makeEnv({ online: true })
    const eid = 'evt-cancel-fail-1'
    const client = openClient(env, wd.files)
    const queued = await client.forget({ id: 'mem-cancel-1', eventId: eid, chat: ownerChat })
    assert.equal(queued.ok, true, JSON.stringify(queued))
    assert.equal(client.hasPendingForget(), true)

    blockBarrierWrite(wd.files)
    const failed = await client.cancelForget({ eventId: eid, chat: ownerChat, reason: '取消' })
    assert.equal(failed.ok, false, `删除条目落盘失败不得宣称取消成功：${JSON.stringify(failed)}`)
    assert.equal(failed.error, 'FORGET_LOCAL_PERSIST_FAILED')
    assert.notEqual(failed.cancelled, true)
    assert.equal(client.hasPendingForget(), true, '取消未落盘时屏障必须保持')
    assert.ok(client.pendingForgetIds().includes(eid), '屏障条目不得在未落盘时从内存删除')
    assert.equal(JSON.parse(readFileSync(`${wd.files.barrier}.blocked`, 'utf8')).entries.find((e) => e.eventId === eid)?.state, 'pending', '磁盘上仍必须是 pending')

    unblockBarrierWrite(wd.files)
    const ok = await client.cancelForget({ eventId: eid, chat: ownerChat, reason: '取消' })
    assert.equal(ok.ok, true, `恢复可写后取消应成功：${JSON.stringify(ok)}`)
    assert.equal(ok.cancelled, true)
    assert.equal(client.hasPendingForget(), false, '取消落盘成功后屏障才允许解除')
    assert.deepEqual(client.forgetBarrierState().entries, [])
    assert.equal(barrierFileEntries(wd.files).length, 0)
  } finally {
    unblockBarrierWrite(wd.files)
    wd.cleanup()
  }
})

await test('8. 墓碑回执确认落盘失败 → 保持 pending（不假确认），恢复可写后经 Core 核对收敛', async () => {
  const wd = makeWorkdir('confirm-fail')
  try {
    const env = makeEnv({ online: true })
    const eid = 'evt-confirm-fail-1'
    const client = openClient(env, wd.files)
    const queued = await client.forget({ id: 'mem-confirm-1', eventId: eid, chat: ownerChat })
    assert.equal(queued.ok, true, JSON.stringify(queued))
    assert.equal(client.hasPendingForget(), true)

    blockBarrierWrite(wd.files)
    const flushed = await client.flushOutbox()
    assert.equal(flushed.attempted, 1, '应真实尝试投递删除事件')
    assert.equal(flushed.acked, 0, '本地屏障未持久化前不得 ack Outbox')
    // 墓碑回执已到，但本地“已确认”状态落盘失败：严禁假确认解除屏障
    assert.equal(client.hasPendingForget(), true, '确认状态未落盘时屏障必须保持（重启后仍阻断）')
    const entries = client.forgetBarrierState().entries
    assert.equal(entries.length, 1)
    assert.equal(entries[0].state, 'pending', '内存中不得假确认')
    assert.equal(JSON.parse(readFileSync(`${wd.files.barrier}.blocked`, 'utf8')).entries[0]?.state, 'pending', '磁盘上仍必须是 pending')
    assert.equal(client.forgetBarrierState().persistOk, false)

    // 恢复可写后，通过 Core 真实状态核对（retryForget 返回 found/confirmed）允许收敛
    unblockBarrierWrite(wd.files)
    const retry = await client.retryForget({ eventId: eid })
    assert.equal(retry.confirmed, true, `恢复可写后应可收敛为已确认：${JSON.stringify(retry)}`)
    assert.equal(client.hasPendingForget(), false)
    assert.deepEqual(client.pendingForgetIds(), [])
    const rawEntry = barrierFileEntries(wd.files).find((e) => e.eventId === eid)
    assert.equal(rawEntry?.state, 'confirmed', '收敛结果必须真实落盘')
    assert.ok(rawEntry?.tombstoneId, '必须保留墓碑回执')
  } finally {
    unblockBarrierWrite(wd.files)
    wd.cleanup()
  }
})

await test('结构损坏的 JSON 屏障重启后保持 Fail-Closed', async () => {
  const wd = makeWorkdir('invalid-barrier-structure')
  try {
    for (const entry of [
      { state: 'pending', targetId: 'synthetic-memory' },
      { eventId: 'synthetic-event', state: 'confirmed', targetId: 'synthetic-memory' },
    ]) {
      const raw = JSON.stringify({ v: 1, entries: [entry] })
      writeFileSync(wd.files.barrier, raw)
      const restarted = openClient(makeEnv({ online: false }), wd.files)
      assert.equal(restarted.hasPendingForget(), true)
      assert.equal(restarted.forgetBarrierState().persistOk, false)
      assert.equal(barrierFileContent(wd.files), raw)
    }
  } finally {
    wd.cleanup()
  }
})

// ---------------------------------------------------------------------------
const passed = results.filter((r) => r.ok).length
console.log(`\nREV3.1.2 本地遗忘持久化故障: ${passed}/${results.length} passed`)
if (passed !== results.length) {
  for (const r of results.filter((x) => !x.ok)) console.log(`  - ${r.name}: ${r.error}`)
  process.exit(1)
}
