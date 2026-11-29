// CLOUD-005：Resilient Client —— 以"装饰器"方式给现有 MemoryCoreClient 接上离线连续性
//
// 为什么用装饰器而不是改 Adapter：
//   `createMemoryCoreAdapter({ client })` 本来就支持注入 client；装饰器只需在构造处包一层，
//   适配器 600+ 行逻辑零改动，回滚 = 去掉一层包装（一行）。这是最小侵入的接线方式。
//
// 行为：
//   - getContinuityNote：3000ms 超时；失败返回最近一次成功缓存（带 state/fetchedAt/ageMs/version）；
//   - propose：先 fsync 写入 Outbox，再异步补推；离线时立即返回 {ok:true, queued:true}；
//   - 事实类（fact/rule/project/todo）：自动先补一条 evidence 事件（同 ref），保证重放顺序正确；
//   - appendEvent：走 /v1/event 的幂等补推；
//   - triggerEndocrine（Mood）：同样先落 Outbox，再用服务端 eventId 幂等提交；
//   - 其余方法全部透传，保持插件原有行为。

import { createOfflineContinuity } from './offline-continuity.mjs'
import { stableEventId } from './outbox.mjs'
import { createIdentityResolver } from '../../identity-scope.js'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, renameSync, openSync, fsyncSync, closeSync, mkdirSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { acquireFileLock } from './file-lock.mjs'

const FACT_KINDS = new Set(['fact', 'rule', 'project', 'todo'])

export function createResilientClient({
  inner,
  outboxFile,
  cacheFile,
  forgetBarrierFile = null,
  timeoutMs = 3000,
  staleMs = 60_000,
  autoFlush = true,
  log = () => {},
  onAlert = null,
  resolveIdentityScope = createIdentityResolver(),
} = {}) {
  if (!inner || typeof inner.fetchWithTimeout !== 'function') throw new Error('createResilientClient 需要 inner.fetchWithTimeout')

  const oc = createOfflineContinuity({
    client: inner, outboxFile, cacheFile, timeoutMs, staleMs, autoFlush, log, onAlert, resolveIdentityScope,
    // 墓碑回执校验通过后，把本地屏障条目从 pending 收敛为 confirmed（保留回执供重复重试核对）。
    onForgetAck: (receipt) => markBarrierConfirmed(receipt),
    // flush 在 claim 后发现 Core 已取消：只 ack，不补投；本地屏障也必须真实落盘后解除。
    onForgetCancelled: ({ eventId }) => removeCancelledBarrier(eventId),
  })
  const lastStates = { lastErrorKind: null, lastNoteState: null, lastNoteAgeMs: null }

  // ---------------------------------------------------------------------
  // M1-005 / P0-B：本地删除屏障（durable journal）
  //   - 删除意图先落本地（fsync），Core 离线/重启后继续重放；
  //   - 只有在收到匹配墓碑确认（Outbox ack）或主人显式取消后才清除；
  //   - Core 未能确认登记时标记 degraded=true（安全降级：不假装数据已安全删除）。
  //
  // AURABOT-REV3.1.2 / TASK-03：屏障文件是隐私保护的唯一本地持久化凭据，
  // 读取/写入失败都必须 Fail-Closed：
  //   - 读失败/JSON 损坏 → barrierLoadFailed=true，一律视为“仍有未完成删除”（阻断全部读取）；
  //   - 写失败 → 记录持久化健康状态，且调用方必须如实返回失败（不得假报 durable 成功/假确认）。
  // ---------------------------------------------------------------------
  const barrierPath = forgetBarrierFile || `${outboxFile}.forget-barrier.json`
  let barrierLoadFailed = false
  let lastPersistOk = true
  let lastPersistError = ''
  let persistFailures = 0
  let barrierBaseline = new Map()
  let barrier = loadBarrier()
  barrierBaseline = new Map([...barrier].map(([id, entry]) => [id, { ...entry }]))

  function recordPersistFailure(error) {
    lastPersistOk = false
    persistFailures++
    lastPersistError = String(error || 'UNKNOWN').slice(0, 200)
    try { log(`[forget-barrier] 持久化失败：${lastPersistError}`) } catch {}
  }

  function replaceBarrier(next) {
    barrier = next
    barrierBaseline = new Map([...next].map(([id, entry]) => [id, { ...entry }]))
  }

  function readBarrierFile() {
    if (!existsSync(barrierPath)) return new Map()
    const parsed = JSON.parse(readFileSync(barrierPath, 'utf8'))
    if (parsed?.v !== 1 || !Array.isArray(parsed.entries)) throw new Error('Invalid forget barrier file structure')
    const entries = new Map()
    for (const raw of parsed.entries) {
      const entry = { ...raw, targetType: raw?.targetType || 'memory' }
      if (typeof entry.eventId !== 'string' || !entry.eventId.trim()
        || typeof entry.targetId !== 'string' || !entry.targetId.trim()
        || !['memory', 'episode'].includes(entry.targetType)
        || !['pending', 'confirmed', 'not_applicable'].includes(entry.state)
        || (entry.state === 'confirmed' && (typeof entry.tombstoneId !== 'string' || !entry.tombstoneId.trim()))
        || entries.has(entry.eventId)) {
        throw new Error('Invalid forget barrier entry')
      }
      entries.set(entry.eventId, entry)
    }
    return entries
  }

  function loadBarrier() {
    let release
    try {
      release = acquireFileLock(oc._outbox.lockFile, { timeoutMs: oc._outbox.lockTimeoutMs })
      const entries = readBarrierFile()
      barrierLoadFailed = false
      return entries
    } catch (e) {
      barrierLoadFailed = true
      recordPersistFailure(`BARRIER_LOAD_FAILED: ${e?.message || e}`)
      return new Map()
    } finally {
      release?.()
    }
  }

  function writeBarrierFile(entries) {
    mkdirSync(dirname(barrierPath), { recursive: true })
    const payload = JSON.stringify({ v: 1, updatedAt: Date.now(), entries: [...entries.values()] })
    const tmp = `${barrierPath}.${process.pid}.${randomUUID()}.tmp`
    let fd
    try {
      fd = openSync(tmp, 'wx', 0o600)
      writeFileSync(fd, payload, 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      renameSync(tmp, barrierPath)
    } catch (error) {
      if (fd !== undefined) try { closeSync(fd) } catch {}
      try { unlinkSync(tmp) } catch {}
      throw error
    }
  }

  function saveBarrier() {
    let release
    try {
      release = acquireFileLock(oc._outbox.lockFile, { timeoutMs: oc._outbox.lockTimeoutMs })
      const latest = readBarrierFile()
      for (const [eventId, entry] of barrier) {
        const baseline = barrierBaseline.get(eventId)
        const changed = !baseline || JSON.stringify(baseline) !== JSON.stringify(entry)
        if (!changed) continue
        const current = latest.get(eventId)
        if (current?.state === 'confirmed' && entry.state === 'confirmed'
          && current.tombstoneId !== entry.tombstoneId) {
          throw new Error(`FORGET_BARRIER_CONFLICT:${eventId}`)
        }
        latest.set(eventId, { ...entry })
      }
      for (const eventId of barrierBaseline.keys()) {
        if (!barrier.has(eventId)) latest.delete(eventId)
      }
      writeBarrierFile(latest)
      replaceBarrier(latest)
      barrierLoadFailed = false
      lastPersistOk = true
      lastPersistError = ''
      return true
    } catch (e) {
      recordPersistFailure(e?.message || String(e))
      return false
    } finally {
      release?.()
    }
  }

  function markBarrierConfirmed(receipt) {
    const eventId = receipt?.eventId
    if (!eventId || receipt?.receiptVersion !== 2 || receipt?.issuer !== 'memory-core'
      || receipt?.operation !== 'forget' || receipt?.status !== 'forgotten'
      || typeof receipt.tombstoneId !== 'string' || !receipt.tombstoneId.trim()) return false
    const entry = barrier.get(eventId)
    if (!entry || String(receipt.targetId) !== entry.targetId
      || String(receipt.targetType || 'memory') !== (entry.targetType || 'memory')) return false
    const prev = { ...entry }
    entry.state = 'confirmed'
    entry.tombstoneId = receipt.tombstoneId
    entry.confirmedAt = Number(receipt.at) || Date.now()
    entry.updatedAt = Date.now()
    if (!saveBarrier()) {
      Object.assign(entry, prev)
      return false
    }
    return true
  }

  function reconcileBarrier(receipts = []) {
    let changed = false
    for (const receipt of receipts || []) {
      if (markBarrierConfirmed(receipt)) changed = true
    }
    return changed
  }

  /** 取消终态只解除隐私屏障，不伪造墓碑确认；写盘失败时恢复内存条目。 */
  function removeCancelledBarrier(eventId) {
    const previous = barrier.get(eventId)
    if (!previous) return true
    barrier.delete(eventId)
    if (!saveBarrier()) {
      barrier.set(eventId, previous)
      return false
    }
    oc.invalidateNotes()
    return true
  }

  function barrierUnfinishedIds() {
    const out = []
    for (const [eventId, entry] of barrier) {
      if (entry.state !== 'confirmed') out.push(eventId)
    }
    return out
  }

  function refreshBarrier() {
    if (barrierLoadFailed) return
    let release
    try {
      release = acquireFileLock(oc._outbox.lockFile, { timeoutMs: oc._outbox.lockTimeoutMs })
      const latest = readBarrierFile()
      for (const [eventId, entry] of barrier) {
        const baseline = barrierBaseline.get(eventId)
        if (!baseline || JSON.stringify(baseline) !== JSON.stringify(entry)) latest.set(eventId, { ...entry })
      }
      for (const eventId of barrierBaseline.keys()) {
        if (!barrier.has(eventId)) latest.delete(eventId)
      }
      replaceBarrier(latest)
      barrierLoadFailed = false
    } catch (e) {
      barrierLoadFailed = true
      recordPersistFailure(`BARRIER_REFRESH_FAILED: ${e?.message || e}`)
    } finally {
      release?.()
    }
  }

  function outboxUnfinishedIds() {
    return (oc.forgetEntries ? oc.forgetEntries() : [])
      .map((entry) => entry.id)
      .filter((id) => barrier.get(id)?.state !== 'confirmed')
  }

  function pendingForgetIds() {
    refreshBarrier()
    return [...new Set([...outboxUnfinishedIds(), ...barrierUnfinishedIds()])]
  }

  function quarantinedIds() {
    return (oc.forgetEntries ? oc.forgetEntries() : [])
      .filter((entry) => oc._outbox.getRetry(entry.id)?.quarantined === true)
      .map((entry) => entry.id)
  }

  async function fetchForgetStatus(eventId) {
    if (!eventId || typeof inner.forgetStatus !== 'function') return null
    try {
      const response = await inner.forgetStatus({ eventId })
      if (!response?.ok || response.data?.ok !== true || response.data.eventId !== eventId) return null
      return response.data
    } catch {
      return null
    }
  }

  function statusMatchesEntry(status, entry) {
    return Boolean(status?.found === true && status.pending?.eventId === entry?.eventId
      && String(status.pending.targetId) === entry.targetId
      && String(status.pending.targetType || entry.targetType || 'memory') === (entry.targetType || 'memory'))
  }

  function blockedRead(data = {}) {
    return { ok: false, status: 423, error: 'FORGET_BARRIER_ACTIVE', data: { ok: false, ...data } }
  }

  const wrap = {
    requiresFreshMemory: Boolean(inner.requiresFreshMemory),

    /**
     * 隐私屏障是否生效。判定必须包含**所有**未完成删除（含已隔离/已拒绝），
     * 隔离只代表“不再自动重试”，不代表删除完成。
     * 只有 Core 状态与真实墓碑核验通过后才能解除；旧 notApplicable 标记不得作为安全证据。
     * AURABOT-REV3.1.2 / TASK-03：屏障账本读取失败（损坏/不可读）时必须 Fail-Closed 返回 true。
     */
    hasPendingForget: () => Boolean(barrierLoadFailed || pendingForgetIds().length > 0),

    pendingForgetIds,
    forgetBarrierState: () => ({
      active: Boolean(barrierLoadFailed || pendingForgetIds().length > 0),
      entries: [...barrier.values()].filter((e) => e.state !== 'confirmed'),
      outbox: oc.snapshot().outbox,
      degraded: barrierLoadFailed || [...barrier.values()].some((e) => e.degraded === true),
      // 持久化健康状态：loadFailed=账本不可读（Fail-Closed）；persistOk=最近一次落盘是否成功。
      loadFailed: barrierLoadFailed,
      persistOk: !barrierLoadFailed && lastPersistOk,
      persistFailures,
      lastPersistError,
    }),

    /**
     * 主人合法遗忘：**先持久化删除意图**，再尝试让 Core 立即建立全局屏障，
     * 最后把正式 approve 事件排入 Outbox。整个过程不依赖任何无关提案是否成功。
     *
     * AURABOT-REV3.1.2 / TASK-03：每一次本地持久化都检查真实结果。
     * 屏障或 Outbox 落盘失败时，当前进程**保留内存屏障**继续阻断读取，但绝不返回
     * queued/SYNC_PENDING 的 durable 成功回执，而是返回 FORGET_LOCAL_PERSIST_FAILED。
     */
    async forget({ id, eventId, chat, reason = '', targetType = 'memory' }) {
      if (resolveIdentityScope(chat)?.mode !== 'owner-private') return { ok: false, error: 'INVALID_IDENTITY' }
      if (typeof inner.forget !== 'function') {
        return { ok: false, status: 403, error: 'FORGET_APPROVAL_UNAVAILABLE' }
      }
      const targetId = String(id || '')
      targetType = String(targetType || 'memory')
      if (!targetId || !['memory', 'episode'].includes(targetType)) return { ok: false, error: 'INVALID_FORGET_TARGET' }
      const eid = eventId || randomUUID()
      if (oc.isForgetCancelled?.(eid)) {
        return {
          ok: false, status: 409, error: 'FORGET_CANCELLED', eventId: eid, cancelled: true, duplicate: true, durable: true,
          barrier: { active: false, persisted: true },
          data: { ok: false, queued: false, eventId: eid, state: 'CANCELLED', cancelled: true, durable: true },
        }
      }
      refreshBarrier()
      const existing = barrier.get(eid)
      if (existing) {
        if (existing.targetId !== targetId || (existing.targetType || 'memory') !== targetType) {
          return { ok: false, error: 'FORGET_EVENT_CONFLICT', eventId: eid }
        }
        const outboxPersisted = oc.forgetEntries().some((entry) => entry.id === eid)
        if (existing.state !== 'confirmed' && !outboxPersisted) {
          return { ok: false, status: 503, error: 'FORGET_OUTBOX_MISSING', durable: false, eventId: eid, barrierPersisted: true, outboxPersisted: false }
        }
        return {
          ok: true, status: existing.state === 'confirmed' ? 200 : 202, durable: true, eventId: eid, duplicate: true,
          barrierPersisted: true, outboxPersisted,
          barrier: { scope: existing.intentRegistered ? 'core+local' : 'local', active: existing.state !== 'confirmed', degraded: existing.degraded === true, persisted: true },
          data: { ok: true, queued: existing.state !== 'confirmed', duplicate: true, eventId: eid, state: existing.state === 'confirmed' ? 'FORGOTTEN' : 'SYNC_PENDING', durable: true },
        }
      }
      const now = Date.now()
      barrier.set(eid, {
        eventId: eid,
        targetId,
        targetType,
        state: 'pending',
        intentRegistered: false,
        degraded: true,
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      })
      // ① 先落盘：即使进程立刻崩溃，重启后仍会重放删除。落盘结果必须真实检查。
      const barrierPersisted = saveBarrier()

      // ② 优先投递删除意图（独立、短超时；失败不影响本地屏障）
      let intent = null
      if (typeof inner.forgetIntent === 'function') {
        intent = await Promise.resolve()
          .then(() => inner.forgetIntent({ id, targetType, eventId: eid, reason, chat }))
          .catch(() => null)
      }
      const entry = barrier.get(eid)
      let barrierPersistedAfterIntent = barrierPersisted
      if (entry) {
        entry.intentRegistered = Boolean(intent?.ok)
        entry.degraded = !intent?.ok
        entry.updatedAt = Date.now()
        entry.lastError = intent?.ok ? '' : String(intent?.error || intent?.status || 'INTENT_UNAVAILABLE')
        // 意图结果也要落盘；失败时不得把上一次成功当作本次成功。
        barrierPersistedAfterIntent = saveBarrier() && barrierPersisted
      }

      // ③ 正式 approve 进入 Outbox（durable，按优先级补推）；写失败必须如实上报
      let queued = null
      let outboxError = null
      try {
        queued = oc.recordEvent('forget', { id, targetType, reason }, { id: eid, chat, type: 'forget' })
      } catch (e) {
        outboxError = e
      }
      oc.invalidateNotes()

      const localBarrierDurable = Boolean(barrierPersistedAfterIntent)
      const outboxDurable = Boolean(queued?.ok === true && !outboxError)
      const barrierScope = intent?.ok ? 'core+local' : 'local'
      if (!localBarrierDurable || !outboxDurable) {
        recordPersistFailure(outboxError
          ? `OUTBOX_WRITE_FAILED: ${outboxError?.message || outboxError}`
          : 'FORGET_BARRIER_WRITE_FAILED')
        return {
          ok: false,
          status: 503,
          error: 'FORGET_LOCAL_PERSIST_FAILED',
          durable: false,
          eventId: eid,
          barrierPersisted: localBarrierDurable,
          outboxPersisted: outboxDurable,
          barrier: { scope: barrierScope, active: true, degraded: true, persisted: localBarrierDurable },
          data: {
            ok: false,
            queued: false,
            eventId: eid,
            state: 'FORGET_LOCAL_PERSIST_FAILED',
            error: 'FORGET_LOCAL_PERSIST_FAILED',
            barrier: { scope: barrierScope, active: true, degraded: true, persisted: localBarrierDurable },
          },
        }
      }
      return {
        ok: true,
        status: 202,
        durable: true,
        eventId: eid,
        barrierPersisted: true,
        outboxPersisted: true,
        barrier: { scope: barrierScope, active: true, degraded: !intent?.ok, persisted: true },
        data: {
          ok: true,
          queued: true,
          eventId: eid,
          state: 'SYNC_PENDING',
          durable: true,
          barrier: {
            scope: barrierScope,
            active: true,
            degraded: !intent?.ok,
          },
        },
      }
    },

    /**
     * 主人显式取消删除（独立授权流程）；普通失败路径不会调用它。
     * AURABOT-REV3.1.2 / TASK-03：删除本地屏障条目必须真实落盘成功才可宣称解除；
     * 失败时返回错误、恢复内存条目，屏障继续生效。
     */
    async cancelForget({ eventId, chat, reason = '' }) {
      if (resolveIdentityScope(chat)?.mode !== 'owner-private') return { ok: false, error: 'INVALID_IDENTITY' }
      const eid = String(eventId || '')
      if (!eid) return { ok: false, error: 'MISSING_EVENT_ID' }
      if (typeof inner.forgetCancel !== 'function') return { ok: false, error: 'CANCEL_UNSUPPORTED' }
      // 与 flush 的 claim → status → submit → ack 共用同一 eventId 锁：取消要么先于
      // 投递令其停止，要么等待已提交的删除先收敛，绝不能越过 claim 擅自 ack。
      oc.beginForgetCancellation(eid)
      try {
        return await oc.withForgetLock(eid, async () => {
          const res = await Promise.resolve()
            .then(() => inner.forgetCancel({ eventId: eid, reason, chat }))
            .catch((e) => ({ ok: false, error: e?.message || 'NETWORK' }))
          const localEntry = barrier.get(eid)
          if (!res?.ok || res?.data?.ok !== true || res?.data?.cancelled !== true
            || res.data.eventId !== eid
            || (localEntry && (String(res.data.targetId) !== localEntry.targetId
              || String(res.data.targetType || localEntry.targetType || 'memory') !== (localEntry.targetType || 'memory')))) {
            return { ok: false, error: res?.data?.error || res?.error || 'CANCEL_NOT_VERIFIED', eventId: eid }
          }
          let status = null
          try {
            status = typeof inner.forgetStatus === 'function'
              ? await inner.forgetStatus({ eventId: eid })
              : null
          } catch (e) {
            status = { ok: false, error: e?.message || 'STATUS_UNAVAILABLE' }
          }
          const pending = status?.data?.pending
          if (!status?.ok || status.data?.ok !== true || status.data.found !== true
            || status.data.eventId !== eid || pending?.eventId !== eid || pending.state !== 'cancelled'
            || (localEntry && (String(pending.targetId) !== localEntry.targetId
              || String(pending.targetType || localEntry.targetType || 'memory') !== (localEntry.targetType || 'memory')))) {
            return { ok: false, error: 'CANCEL_STATUS_NOT_VERIFIED', eventId: eid, status }
          }
          // Core 已核实取消：即使随后本地持久化失败，也禁止本进程再次登记/补投。
          oc.markForgetCancelled(eid)
          // ① 先持久化 Outbox ack（删除 Outbox 中的删除事件）；失败即中止，不得只删本地屏障。
          try {
            const outboxEntry = oc.forgetEntries().find((entry) => entry.id === eid)
            if (outboxEntry && !oc.ackForget?.(eid, { cancelled: true })) throw new Error('OUTBOX_ACK_FAILED')
          } catch (e) {
            recordPersistFailure(`OUTBOX_ACK_FAILED: ${e?.message || e}`)
            return {
              ok: false,
              status: 503,
              error: 'FORGET_LOCAL_PERSIST_FAILED',
              cancelled: false,
              durable: false,
              eventId: eid,
              barrier: { active: true, persisted: false },
            }
          }
          // ② 删除屏障条目并落盘；失败则回滚内存，屏障继续生效。
          const prev = barrier.has(eid) ? { ...barrier.get(eid) } : null
          barrier.delete(eid)
          if (!saveBarrier()) {
            if (prev) barrier.set(eid, prev)
            recordPersistFailure('CANCEL_BARRIER_DELETE_PERSIST_FAILED')
            return {
              ok: false,
              status: 503,
              error: 'FORGET_LOCAL_PERSIST_FAILED',
              cancelled: false,
              durable: false,
              eventId: eid,
              barrier: { active: true, persisted: false },
            }
          }
          oc.invalidateNotes()
          return { ok: true, cancelled: true, eventId: eid, durable: true, data: res.data }
        })
      } finally {
        oc.endForgetCancellation(eid)
      }
    },

    /**
     * 人工恢复（M1-006 / F-1）：Core 侧重置重试计数 + 本地解除隔离，屏障保持。
     *
     * 顺序不可颠倒：**先**让 Core 清零重试计数，**再**解除本地 quarantine。
     * 这样隔离状态只会因为主人显式操作而解除，不会被自动 flush / 重连提前清掉。
     *
     * 语义边界（与命令层反馈一致）：
     *   - 重置成功 ≠ 删除成功；
     *   - 重新排队 ≠ 已投递；
     *   - 已投递 ≠ 墓碑确认；
     *   - 只有收到匹配墓碑确认（Outbox ack）后，reconcileBarrier 才允许移除屏障条目。
     * 其余任何结果（Core 不可达、投递失败、未确认）都继续持有 pending-delete 隐私屏障。
     *
     * 本函数只负责“恢复重试资格”，不代主人做投递：真正的补投由既有投递机制完成
     * （下一次 flush / tick / 重连补投）。这是有意的职责分离——
     * 单看本函数的返回值就能判断“是否恢复”，而“是否删除成功”必须另行查证。
     *
     * 幂等：本函数**绝不**重新生成 eventId —— 幂等键必须保持原值，否则 Core 会把它
     * 当成新的删除请求，既有墓碑与屏障就失去关联。
     */
    retryForget: async (arg = {}) => {
      // 兼容 retryForget(eventId) 与 retryForget({ eventId }) 两种调用
      const eventId = (typeof arg === 'string' ? arg : String(arg?.eventId || '')).trim()

      const beforePending = oc.pendingForgetIds ? oc.pendingForgetIds() : []
      const beforeQuarantined = quarantinedIds()
      let outboxEntry = null
      let outboxReadError = null
      if (eventId) {
        try { outboxEntry = oc._outbox.pending().find((entry) => entry.id === eventId && entry.payload?.__kind === 'forget') || null }
        catch (error) { outboxReadError = error }
      }
      const barrierEntry = eventId ? barrier.get(eventId) : null

      // ① Core 重置 / 按 eventId 核对真实状态（能力可选）。
      //    - 本地有原始 Outbox 事件时，离线不阻断本地恢复资格；
      //    - 本地没有原始事件时，绝不猜“已完成”，必须让 Core 回答 found/state。
      let core = null
      if (typeof inner.retryForget === 'function') {
        core = await Promise.resolve()
          .then(() => inner.retryForget({ eventId }))
          .catch((e) => ({ ok: false, error: e?.message || 'CORE_UNREACHABLE' }))
      }
      const coreOk = core ? (core.ok === true && core.data?.ok !== false) : null
      const coreReset = (coreOk && typeof core?.data?.reset === 'number') ? core.data.reset : null
      if (outboxReadError) {
        return {
          ok: false, error: 'OUTBOX_UNLOCK_FAILED', eventId, core, coreOk, coreReset,
          outbox: 0, outboxReset: 0, outboxError: outboxReadError?.message || String(outboxReadError),
          quarantinedBefore: beforeQuarantined, quarantinedAfter: quarantinedIds(),
          barrierActive: wrap.hasPendingForget(), stillPending: wrap.pendingForgetIds(), confirmed: false,
        }
      }

      if (eventId && barrierEntry) {
        const status = await fetchForgetStatus(eventId)
        if (status && statusMatchesEntry(status, barrierEntry) && status.pending.state === 'cancelled') {
          oc.markForgetCancelled(eventId)
          const outboxAck = outboxEntry ? oc.ackForget(eventId, { cancelled: true }) : true
          if (!outboxAck) {
            return { ok: false, error: 'OUTBOX_ACK_FAILED', eventId, core, coreOk, coreReset, barrierActive: wrap.hasPendingForget(), confirmed: false }
          }
          barrier.delete(eventId)
          if (!saveBarrier()) {
            barrier.set(eventId, barrierEntry)
            return { ok: false, error: 'FORGET_LOCAL_PERSIST_FAILED', eventId, core, coreOk, coreReset, barrierActive: true, confirmed: false }
          }
          return {
            ok: false, error: 'CANCELLED', eventId, core, coreOk, coreReset,
            outbox: 0, outboxReset: 0, quarantinedBefore: beforeQuarantined, quarantinedAfter: quarantinedIds(),
            barrierActive: wrap.hasPendingForget(), stillPending: wrap.pendingForgetIds(), confirmed: false,
          }
        }
        if (status && statusMatchesEntry(status, barrierEntry) && status.pending.state === 'confirmed'
          && status.verified === true && typeof status.tombstone?.id === 'string' && status.tombstone.id
          && ['forgotten', 'superseded', 'archived'].includes(status.memoryStatus)) {
          const wasConfirmed = barrierEntry.state === 'confirmed'
          const persisted = markBarrierConfirmed({
            receiptVersion: 2, issuer: 'memory-core', operation: 'forget', status: 'forgotten',
            eventId, targetId: barrierEntry.targetId, targetType: barrierEntry.targetType || 'memory',
            tombstoneId: status.tombstone.id, at: Date.now(),
          })
          if (!persisted) {
            return { ok: false, error: 'FORGET_BARRIER_PERSIST_FAILED', eventId, core, coreOk, coreReset, barrierActive: true, confirmed: false }
          }
          if (outboxEntry && !oc.ackForget(eventId)) {
            return { ok: false, error: 'OUTBOX_ACK_FAILED', eventId, core, coreOk, coreReset, barrierActive: false, confirmed: true, tombstoneId: status.tombstone.id }
          }
          return {
            ok: true, eventId, core, coreOk, coreReset, outbox: 0, outboxReset: 0,
            quarantinedBefore: beforeQuarantined, quarantinedAfter: quarantinedIds(),
            barrierActive: wrap.hasPendingForget(), stillPending: wrap.pendingForgetIds(),
            alreadyConfirmed: wasConfirmed, newlyConfirmed: !wasConfirmed,
            tombstoneId: status.tombstone.id, alreadySettled: true, confirmed: true,
          }
        }
      }

      if (eventId && !outboxEntry) {
        if (!core || coreOk === false) {
          return {
            ok: false,
            error: 'CORE_UNAVAILABLE',
            eventId,
            core,
            coreOk,
            coreReset,
            outbox: 0,
            outboxReset: 0,
            quarantinedBefore: beforeQuarantined,
            quarantinedAfter: quarantinedIds(),
            barrierActive: wrap.hasPendingForget(),
            stillPending: oc.pendingForgetIds ? oc.pendingForgetIds() : [],
            confirmed: false,
          }
        }
        const data = core?.data || {}
        if (data.found === false) {
          return {
            ok: false,
            error: 'NOT_FOUND',
            eventId,
            core,
            coreOk,
            coreReset,
            outbox: 0,
            outboxReset: 0,
            quarantinedBefore: beforeQuarantined,
            quarantinedAfter: quarantinedIds(),
            barrierActive: wrap.hasPendingForget(),
            stillPending: oc.pendingForgetIds ? oc.pendingForgetIds() : [],
            confirmed: false,
          }
        }
        if (data.state === 'cancelled' || data.state === 'confirmed'
          || (Boolean(data.tombstoneId) && data.state !== 'pending')) {
          return {
            ok: false,
            error: 'FORGET_STATUS_NOT_VERIFIED',
            eventId,
            core,
            coreOk,
            coreReset,
            outbox: 0,
            outboxReset: 0,
            quarantinedBefore: beforeQuarantined,
            quarantinedAfter: quarantinedIds(),
            barrierActive: wrap.hasPendingForget(),
            stillPending: wrap.pendingForgetIds(),
            confirmed: false,
          }
        }
        // Core 仍显示 pending，但本地已无原始 Outbox 事件：无法安全重投，保持屏障。
        if (data.state === 'pending' || typeof data.found === 'undefined') {
          if ((coreReset || 0) > 0 || data.state === 'pending') {
            return {
              ok: false,
              error: 'LOCAL_EVENT_MISSING',
              eventId,
              core,
              coreOk,
              coreReset,
              outbox: 0,
              outboxReset: 0,
              quarantinedBefore: beforeQuarantined,
              quarantinedAfter: quarantinedIds(),
              barrierActive: wrap.hasPendingForget(),
              stillPending: oc.pendingForgetIds ? oc.pendingForgetIds() : [],
              confirmed: false,
            }
          }
          // 旧版 Core 没有 found 字段，且 reset=0：明确按 NOT_FOUND 返回，不再谎报“已完成”。
          return {
            ok: false,
            error: 'NOT_FOUND',
            eventId,
            core,
            coreOk,
            coreReset,
            outbox: 0,
            outboxReset: 0,
            quarantinedBefore: beforeQuarantined,
            quarantinedAfter: quarantinedIds(),
            barrierActive: wrap.hasPendingForget(),
            stillPending: oc.pendingForgetIds ? oc.pendingForgetIds() : [],
            confirmed: false,
          }
        }
        return {
          ok: false,
          error: 'UNVERIFIED',
          eventId,
          core,
          coreOk,
          coreReset,
          outbox: 0,
          outboxReset: 0,
          quarantinedBefore: beforeQuarantined,
          quarantinedAfter: quarantinedIds(),
          barrierActive: wrap.hasPendingForget(),
          stillPending: oc.pendingForgetIds ? oc.pendingForgetIds() : [],
          confirmed: false,
        }
      }

      // ② 本地解除隔离（只改重试元数据：eventId/payload 原样保留）。
      //    写入失败必须如实返回失败，且内存与磁盘都不能假装已解锁。
      let outboxReset = 0
      try {
        outboxReset = oc.retryQuarantined(eventId || null, { onlyForget: true })
      } catch (e) {
        return {
          ok: false,
          error: 'OUTBOX_UNLOCK_FAILED',
          eventId: eventId || null,
          core,
          coreOk,
          coreReset,
          outbox: 0,
          outboxReset: 0,
          outboxError: e?.message || String(e),
          quarantinedBefore: beforeQuarantined,
          quarantinedAfter: quarantinedIds(),
          barrierActive: wrap.hasPendingForget(),
          stillPending: oc.pendingForgetIds ? oc.pendingForgetIds() : [],
          confirmed: false,
        }
      }

      const stillPending = oc.pendingForgetIds ? oc.pendingForgetIds() : []
      return {
        ok: true,
        eventId: eventId || null,
        core,
        coreOk,
        coreReset,
        outbox: outboxReset,      // 兼容旧字段
        outboxReset,
        outboxOk: true,
        quarantinedBefore: beforeQuarantined,
        quarantinedAfter: quarantinedIds(),
        barrierActive: wrap.hasPendingForget(),
        stillPending,
        alreadyConfirmed: false,
        alreadySettled: false,
        confirmed: false,
      }
    },

    // ---- 只读：身份裁决先于任何网络或缓存访问 ----
    async contextPack(requester) {
      const boundary = resolveIdentityScope(requester)
      if (!boundary?.valid) return { ok: false, status: 400, error: 'INVALID_IDENTITY' }
      if (wrap.hasPendingForget()) return blockedRead()
      return inner.contextPack(boundary.requester)
    },
    async search(args = {}) {
      const boundary = resolveIdentityScope(args.requester)
      if (!boundary?.valid) return { ok: false, status: 400, error: 'INVALID_IDENTITY', data: { hits: [] } }
      if (wrap.hasPendingForget()) return blockedRead({ hits: [] })
      return inner.search({ ...args, requester: boundary.requester })
    },
    async getPacts(opts = {}) {
      if (wrap.hasPendingForget()) return blockedRead({ pacts: [] })
      return inner.getPacts(opts)
    },
    async getBond(userId) {
      if (wrap.hasPendingForget()) return blockedRead()
      return inner.getBond(userId)
    },
    async getEndocrine() {
      if (wrap.hasPendingForget()) return blockedRead()
      return inner.getEndocrine()
    },
    async listProposals(opts = {}) {
      if (wrap.hasPendingForget()) return blockedRead({ proposals: [] })
      return inner.listProposals(opts)
    },
    async getProposalDetail(opts = {}) {
      if (wrap.hasPendingForget()) return blockedRead()
      return inner.getProposalDetail(opts)
    },
    async listTasks(opts = {}) {
      if (wrap.hasPendingForget()) return blockedRead({ tasks: [] })
      return inner.listTasks(opts)
    },
    async getTask(id) {
      if (wrap.hasPendingForget()) return blockedRead()
      return inner.getTask(id)
    },
    async getLifeIntent() {
      if (wrap.hasPendingForget()) return blockedRead()
      return inner.getLifeIntent()
    },
    async listDrafts(opts = {}) {
      if (wrap.hasPendingForget()) return blockedRead({ drafts: [] })
      return inner.listDrafts(opts)
    },
    async getAgencyStatus() {
      if (wrap.hasPendingForget()) return blockedRead()
      return inner.getAgencyStatus()
    },
    async getLifeGoals(opts = {}) {
      if (wrap.hasPendingForget()) return blockedRead({ goals: [] })
      return inner.getLifeGoals(opts)
    },
    async getAnchorTraits() {
      if (wrap.hasPendingForget()) return blockedRead({ traits: [] })
      return inner.getAnchorTraits()
    },
    async getContinuityNote(requester) {
      if (!resolveIdentityScope(requester)?.valid) return { ok: false, status: 400, error: 'INVALID_IDENTITY' }
      if (wrap.hasPendingForget()) return { ok: false, status: 423, error: 'FORGET_BARRIER_ACTIVE' }
      const r = await oc.getContinuityNote(requester)
      if (wrap.hasPendingForget()) return { ok: false, status: 423, error: 'FORGET_BARRIER_ACTIVE' }
      lastStates.lastNoteState = r.state
      lastStates.lastNoteAgeMs = r.ageMs
      if (r.errorKind) lastStates.lastErrorKind = r.errorKind
      // 接口形状与 MemoryCoreClient 对齐：{ ok, status, data }
      return {
        ok: true,
        status: 200,
        data: {
          ok: true,
          noteText: r.noteText || '',
          state: r.state,
          fetchedAt: r.fetchedAt,
          ageMs: r.ageMs,
          version: r.version,
          memoryRevision: r.memoryRevision,
          source: r.source,
          degraded: r.degraded || false,
          fresh: r.fresh,
        },
        meta: { state: r.state, errorKind: r.errorKind || null },
      }
    },

    // ---- 写入：先落盘，再异步补推 ----
    async propose(payload = {}) {
      const chat = payload.chat || (payload.chatId ? { kind: 'private', userId: String(payload.chatId), chatId: String(payload.chatId) } : null)
      const boundary = resolveIdentityScope(chat)
      if (!boundary?.valid) return { ok: false, status: 400, error: 'INVALID_IDENTITY', data: { ok: false, queued: false } }
      const ts = Date.now()
      const text = String(payload.text || '')
      const eventId = payload.eventId || randomUUID()
      const evidenceRef = 'ob/' + eventId

      // 事实类：先补证据事件（同一 Outbox、同一 ts，重放时先于 propose）
      if (FACT_KINDS.has(String(payload.kind || 'fact')) && !payload.evidence?.length) {
        oc.recordEvent('evidence', { text, source: payload.source || 'tool' }, {
          id: evidenceRef, ts, chat, type: 'tool_remember',
        })
        payload = { ...payload, evidence: payload.evidence && payload.evidence.length ? payload.evidence : [{ ref: evidenceRef, ts }] }
      }

      const queued = oc.recordEvent('propose', payload, { id: eventId, ts, chat, type: payload.kind === 'episode' ? 'episode' : 'proposal' })
      return {
        ok: true,
        status: 202,
        data: {
          ok: true, queued: true, buffered: true,
          id: queued.id, pending: queued.pending, duplicate: queued.duplicate,
          state: 'PERSISTED_LOCAL', syncState: 'SYNC_PENDING', note: '已本地持久化，等待 Core 确认',
        },
        meta: { offlineFirst: true },
      }
    },

    async appendEvent(body = {}) {
      const boundary = resolveIdentityScope(body.chat)
      if (!boundary?.valid) return { ok: false, status: 400, error: 'INVALID_IDENTITY', data: { ok: false, queued: false } }
      const ts = Number(body.ts) || Date.now()
      const chat = boundary.requester
      const ref = body.evidenceRef || body.ref || `ob/${stableEventId({ type: body.event || 'event', chat, scope: boundary.scope, ts, text: body.text || body.payload?.text })}`
      const r = oc.recordEvent('evidence', { ...(body.payload || {}), text: body.payload?.text ?? body.text ?? '' }, {
        id: ref, ts, chat, type: body.event || 'event',
      })
      return { ok: true, status: 202, data: { ok: true, queued: true, evidenceId: r.id, pending: r.pending } }
    },

    // ---- Mood：同样先落盘，再用服务端 eventId 幂等提交 ----
    async triggerEndocrine({ eventType, delta, deltas, reason } = {}) {
      const ts = Date.now()
      const payload = { eventType: eventType || 'POSITIVE_INTERACTION', delta: delta || deltas || {}, reason: reason || '' }
      const stableId = 'mood/' + stableEventId({ type: payload.eventType, chat: null, ts, text: payload.reason })
      const r = oc.recordEvent('mood', payload, { id: stableId, ts, type: 'mood' })
      if (!r.ok) return { ok: false, status: 400, error: r.error || 'OUTBOX_WRITE_FAILED', data: { ok: false, queued: false } }
      return { ok: true, status: 202, data: { ok: true, queued: true, eventId: r.id, duplicate: r.duplicate, pending: r.pending } }
    },

    // ---- 运维接口 ----
    offlineSnapshot: () => {
      const snap = oc.snapshot()
      return {
        ...snap,
        privacyBarrier: {
          ...(snap.privacyBarrier || {}),
          active: wrap.hasPendingForget(),
          pendingForgets: wrap.pendingForgetIds().map((eventId) => ({ eventId, targetId: barrier.get(eventId)?.targetId || '' })),
          localEntries: [...barrier.values()],
          degraded: barrierLoadFailed || [...barrier.values()].some((e) => e.degraded === true),
          // AURABOT-REV3.1.2 / TASK-03：屏障账本持久化健康状态
          loadFailed: barrierLoadFailed,
          persistOk: !barrierLoadFailed && lastPersistOk,
          persistFailures,
          lastPersistError,
        },
      }
    },
    offline: {
      _outbox: oc._outbox,
      recordEvent: oc.recordEvent,
      snapshot: oc.snapshot,
      invalidateNotes: oc.invalidateNotes,
      retryQuarantined: oc.retryQuarantined,
      forgetEntries: oc.forgetEntries,
      unfinishedForgetEntries: oc.unfinishedForgetEntries,
      hasUnfinishedForget: oc.hasUnfinishedForget,
      pendingForgetIds: oc.pendingForgetIds,
      ackForget: oc.ackForget,
    },
    flushOutbox: async (opts) => {
      const r = await oc.flush(opts)
      // 只有 Outbox 里该删除事件已被 ack（= 收到匹配墓碑确认）后，本地屏障才允许收敛为 confirmed
      reconcileBarrier(r?.receipts || [])
      return r
    },
    async fetchWithTimeout(path, method = 'GET', body = null, query = null, timeoutMs = 3000) {
      const identity = query?.chatId || query?.userId || query?.groupId ? query : body?.chat || body?.requester
      const boundary = resolveIdentityScope(identity)
      if (!boundary?.valid) return { ok: false, status: 400, error: 'INVALID_IDENTITY' }
      const pathname = new URL(path, 'http://127.0.0.1').pathname
      const barrierSafe = new Set(['/health', '/v1/forget/status', '/v1/forget/barrier', '/v1/forget/pending'])
      if (String(method).toUpperCase() === 'GET' && wrap.hasPendingForget() && !barrierSafe.has(pathname)) return blockedRead()
      return inner.fetchWithTimeout(path, method, body, boundary.requester, timeoutMs)
    },
    refreshContinuity: (requester, opts) => {
      if (!resolveIdentityScope(requester)?.valid) return { ok: false, error: 'INVALID_SCOPE' }
      if (wrap.hasPendingForget()) return { ok: false, status: 423, error: 'FORGET_BARRIER_ACTIVE' }
      return oc.refreshIfNeeded(requester, opts)
    },
    retryQuarantined: (id) => oc.retryQuarantined(id),
    _inner: inner,
  }

  // 其余方法透传（search / bond / endocrine / tasks / drafts / health …）
  const passthrough = new Set([
    'fetchWithTimeout', 'health', 'getConfig', 'updateConfig', 'memoryRevision', 'search', 'getPacts', 'createPact', 'updatePactStatus', 'getBond',
    'getEndocrine', 'contextPack', 'listProposals', 'getProposalDetail', 'confirmProposal',
    'createTask', 'executeStep', 'runTask', 'retryTask', 'pauseTask', 'resumeTask', 'cancelTask', 'listTasks',
    'getTask', 'getLifeIntent', 'createDraft', 'listDrafts', 'adjudicateDraft', 'resumeLife', 'cancelLife',
    'routeEvent', 'getAgencyStatus', 'getLifeGoals', 'triggerLifeExploration', 'getAnchorTraits', 'reviseTrait',
    // M1-005：屏障相关的只读/运维查询直接透传给 Core
    // M1-006 / F-1：**retryForget 不在此列** —— 它必须是本文件的包装实现
    // （Core 重置 + 本地解除隔离 + 补投），透传会把包装覆盖成 inner 的版本，
    // 导致 /forget-retry 只重置 Core 计数、永远不恢复 Outbox 重试资格。
    'forgetIntent', 'forgetCancel', 'forgetFailure', 'forgetBarrier', 'pendingForgets', 'forgetStatus', 'verifyForgetReceipt',
  ])
  for (const name of passthrough) {
    // M1-006 / F-1 防复发：显式实现优先。包装对象上已经定义的方法绝不被 inner 覆盖
    //（历史缺陷正是 'retryForget' 同时出现在 passthrough 与本对象里，被这里静默覆盖）。
    if (name in wrap) continue
    if (typeof inner[name] === 'function') wrap[name] = inner[name].bind(inner)
  }

  return wrap
}



