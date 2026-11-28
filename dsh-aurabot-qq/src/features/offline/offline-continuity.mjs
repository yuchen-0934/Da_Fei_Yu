// CLOUD-005：QQ Adapter 离线连续性（Continuity 缓存 + 主动刷新 + Outbox 接线）
//
// 设计约束（与任务书一致）：
//   - 只复用现有契约：GET /v1/continuity/note、POST /v1/propose、POST /v1/event；
//   - 不新增云端 API、不改 M6 Schema；
//   - 读：3000ms 超时；失败立即用最近一次成功缓存，并标注 DEGRADED + 新鲜度；
//   - 恢复：single-flight 主动刷新，校验通过才替换旧缓存；
//   - 写：先 fsync 落 Outbox，再异步补推；只有服务端确认（ok 或 deduped/duplicate）才 ack；
//   - 事件按 ts 顺序补推；重复补推由服务端 propose 去重 / event 幂等吸收。
//
// 事件类型：
//   evidence  -> POST /v1/event   （服务端按 ref+text 幂等，重复返回 duplicate）
//   propose   -> POST /v1/propose （服务端按同域同文去重，重复返回 deduped）
//   mood      -> POST /v1/endocrine/trigger（服务端 eventId 幂等，CLOUD-005 新增）

import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { Outbox, stableEventId } from './outbox.mjs'
import { createIdentityResolver } from '../../identity-scope.js'

export const NOTE_CACHE_TTL_MS = 60_000

const DEFAULTS = {
  timeoutMs: 3000,
  staleMs: NOTE_CACHE_TTL_MS,
  refreshMinIntervalMs: 5_000,
}

export function createOfflineContinuity({
  client,
  outboxFile,
  cacheFile,
  timeoutMs = DEFAULTS.timeoutMs,
  staleMs = DEFAULTS.staleMs,
  refreshMinIntervalMs = DEFAULTS.refreshMinIntervalMs,
  autoFlush = true,
  log = () => {},
  now = () => Date.now(),
  onAlert = null,
  onForgetAck = null,
  onForgetCancelled = null,
  resolveIdentityScope = createIdentityResolver(),
} = {}) {
  if (!client || typeof client.fetchWithTimeout !== 'function') {
    throw new Error('createOfflineContinuity 需要 client.fetchWithTimeout(path, method, body, query, timeoutMs)')
  }
  if (!outboxFile || !cacheFile) throw new Error('需要 outboxFile 与 cacheFile')

  const outbox = new Outbox({ file: outboxFile, timeoutMs, log })
  mkdirSync(dirname(cacheFile), { recursive: true })

  const notes = client.requiresFreshMemory ? new Map() : loadCache()
  let cache = null
  let state = cache ? 'NORMAL' : 'EMPTY'
  let lastAttemptAt = 0
  let lastError = null
  const flights = new Map()
  if (client.requiresFreshMemory && existsSync(cacheFile)) invalidateNotes()
  const stats = { noteHits: 0, noteMisses: 0, degraded: 0, refreshes: 0, refreshFailures: 0, enqueued: 0, acked: 0, duplicates: 0, flushFailures: 0 }
  // 本客户端已核实取消的 eventId 不得再次登记或补投；跨进程仍由 Core 的 cancelled 状态兜底。
  const cancelledForgetEvents = new Set()

  function loadCache() {
    try {
      const data = JSON.parse(readFileSync(cacheFile, 'utf8'))
      if (data.format !== 3 || !Array.isArray(data.notes)) return new Map()
      return new Map(data.notes.filter(([scope, item]) => typeof scope === 'string' && scope.includes('"v":1')
        && item && typeof item.noteText === 'string'))
    } catch { return new Map() }
  }

  function freshNote(scope) {
    const item = scope ? notes.get(scope) : null
    const age = now() - item?.fetchedAt
    return typeof item?.noteText === 'string' && age >= 0 && age < staleMs ? item : null
  }

  function persistNotes() {
    for (const key of notes.keys()) if (!freshNote(key)) notes.delete(key)
    try { saveCacheAtomic({ format: 3, notes: [...notes] }) } catch (e) {
      log(`[continuity] 缓存写入失败：${e.message}`)
    }
  }

  function saveCacheAtomic(next) {
    const tmp = `${cacheFile}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, cacheFile)
  }

  const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16)

  /** 读取 Continuity Note：超时→缓存降级；成功→更新缓存 */
  async function getContinuityNote(requester) {
    const boundary = resolveIdentityScope(requester)
    if (!boundary?.valid) return { ok: false, state: 'EMPTY', noteText: null, errorKind: 'INVALID_SCOPE', fresh: false }
    const scope = boundary.scope
    lastAttemptAt = now()
    const res = await client.fetchWithTimeout('/v1/continuity/note', 'GET', null, boundary.requester, timeoutMs).catch((e) => ({ ok: false, error: e?.message || 'NETWORK' }))
    if (res && res.ok && res.data && typeof res.data.noteText === 'string' && res.data.noteText) {
      const text = res.data.noteText
      const version = sha(text)
      const fetchedAt = now()
      cache = { noteText: text, fetchedAt, version, source: 'core' }
      if (scope && !client.requiresFreshMemory) {
        notes.set(scope, cache)
        persistNotes()
      }
      state = 'NORMAL'
      lastError = null
      stats.noteHits++
      return { ok: true, state: 'NORMAL', noteText: text, fetchedAt, ageMs: 0, version, source: 'core', fresh: true, memoryRevision: res.data.memoryRevision }
    }
    // 失败：区分错误类型
    const kind = classify(res)
    lastError = { kind, at: now(), detail: String(res?.error || '').slice(0, 160) }
    const offline = ['NETWORK', 'TIMEOUT', 'SERVER'].includes(kind)
    if (!offline && scope && notes.delete(scope)) persistNotes()
    cache = offline && !client.requiresFreshMemory ? freshNote(scope) : null
    if (cache) {
      const ageMs = now() - cache.fetchedAt
      state = 'DEGRADED'
      stats.degraded++
      return {
        ok: true,                  // 有可用缓存 → 对话可继续
        state: 'DEGRADED',
        degraded: true,
        errorKind: kind,
        noteText: cache.noteText,
        fetchedAt: cache.fetchedAt,
        ageMs,
        version: cache.version,
        source: cache.source,
        fresh: ageMs <= staleMs,
      }
    }
    state = 'EMPTY'
    stats.noteMisses++
    return { ok: true, state: 'EMPTY', degraded: true, errorKind: kind, noteText: null, fetchedAt: 0, ageMs: null, version: null, source: null, fresh: false }
  }

  function classify(res) {
    if (!res) return 'NETWORK'
    if (res.error === 'TIMEOUT') return 'TIMEOUT'
    if (res.error === 'AUTH' || res.status === 401 || res.status === 403) return 'AUTH'
    if (res.error && !res.status) return 'NETWORK'
    if (res.status >= 500) return 'SERVER'
    if (res.status >= 400) return 'HTTP'
    if (res.ok === false) return 'BIZ'
    return 'UNKNOWN'
  }

  /** 网络恢复后的主动刷新（single-flight；失败保留旧缓存） */
  async function refreshIfNeeded(requester, { force = false } = {}) {
    const boundary = resolveIdentityScope(requester)
    if (!boundary?.valid) return { ok: false, error: 'INVALID_SCOPE' }
    const scope = boundary.scope
    if (flights.has(scope)) return flights.get(scope)
    if (!force && freshNote(scope)) return { ok: true, skipped: true, state }
    if (!force && now() - lastAttemptAt < refreshMinIntervalMs) {
      return { ok: true, skipped: true, state, reason: 'throttled' }
    }
    const flight = getContinuityNote(requester).then((result) => {
      if (result.state === 'NORMAL') {
        stats.refreshes++
        return { ok: true, refreshed: true, version: result.version, fetchedAt: result.fetchedAt, state }
      }
      stats.refreshFailures++
      return { ok: false, refreshed: false, state, error: result.errorKind || 'BAD_RESPONSE' }
    }).finally(() => flights.delete(scope))
    flights.set(scope, flight)
    return flight
  }

  /**
   * 记录需要持久化的经历/认知事件：先落 Outbox（fsync），再异步补推。
   * kind: 'evidence' | 'propose' | 'mood'
   * 返回 { queued:boolean, id, duplicate, pending }
   */
  function recordEvent(kind, payload, { id, ts, chat, type } = {}) {
    if (!['evidence', 'propose', 'mood', 'forget'].includes(kind)) throw new Error(`不支持的事件类型：${kind}`)
    const boundary = resolveIdentityScope(chat)
    if (!boundary?.valid || (kind === 'forget' && boundary.mode !== 'owner-private')) {
      return { ok: false, queued: false, error: 'INVALID_IDENTITY' }
    }
    const canonicalChat = boundary.requester
    const eventId = id || stableEventId({ type: type || kind, chat: canonicalChat, scope: boundary.scope, ts, text: payload?.text || payload?.reason })
    if (kind === 'forget' && cancelledForgetEvents.has(eventId)) {
      return { ok: false, queued: false, error: 'FORGET_CANCELLED', id: eventId, cancelled: true }
    }
    const r = outbox.enqueue({
      id: eventId,
      type: type || (kind === 'evidence' ? 'chat_message' : kind === 'mood' ? 'mood' : 'episode'),
      ts: ts || now(),
      chat: canonicalChat,
      payload: { ...(payload || {}), __kind: kind },
    })
    if (r.ok && !r.duplicate) stats.enqueued++
    // 异步补推：不阻塞 QQ 回复；失败保留队列
    if (r.ok && autoFlush) scheduleFlush()
    return { ...r, queued: Boolean(r.ok && !r.duplicate), kind }
  }

  let flushing = null
  let scheduled = false
  let flushAgain = false
  const forgetLocks = new Map()
  const cancellingForgetEvents = new Set()

  /** 同一 eventId 的 flush 提交/回执/ack 与取消收尾必须串行，避免 claim 与 ack 竞态。 */
  function withForgetLock(eventId, fn) {
    const key = String(eventId || '')
    const previous = forgetLocks.get(key) || Promise.resolve()
    const run = previous.catch(() => {}).then(fn)
    const tail = run.then(() => undefined, () => undefined)
    forgetLocks.set(key, tail)
    void tail.then(() => {
      if (forgetLocks.get(key) === tail) forgetLocks.delete(key)
    })
    return run
  }

  function forgetStatusMatches(response, rec) {
    const data = response?.data
    const pending = data?.pending
    return response?.ok === true && data?.ok === true && data.found === true
      && data.eventId === rec.id
      && pending?.eventId === rec.id
      && String(pending.targetId) === String(rec.payload?.id)
      && String(pending.targetType || rec.payload?.targetType || 'memory') === String(rec.payload?.targetType || 'memory')
  }

  /** 合并触发：同一时刻只允许一个 flush 在跑 */
  function scheduleFlush() {
    if (flushing) { flushAgain = true; return }
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      void flush().catch(() => {})
    })
  }

  /** 按 ts 顺序补推；服务端确认后才 ack（并发调用会复用同一次执行） */
  function flush({ max = Infinity } = {}) {
    if (flushing) return flushing
    flushing = doFlush({ max }).finally(() => {
      flushing = null
      if (flushAgain) {
        flushAgain = false
        scheduleFlush()
      }
    })
    return flushing
  }

  async function doFlush({ max = Infinity } = {}) {
    let attempted = 0, acked = 0, duplicates = 0, failed = 0, cancelled = 0, lastError = null
    const receipts = []

    const settleCancelled = async (rec, claimOptions) => {
      const ack = outbox.ack(rec.id, claimOptions)
      if (!ack.ok) throw new Error(`OUTBOX_ACK_FAILED:${ack.error || 'UNKNOWN'}`)
      cancelledForgetEvents.add(rec.id)
      invalidateNotes()
      let barrierPersisted = true
      try {
        barrierPersisted = onForgetCancelled?.({ eventId: rec.id, targetId: rec.payload?.id || '', targetType: rec.payload?.targetType || 'memory' }) !== false
      } catch (error) {
        barrierPersisted = false
        log(`[forget-cancel] 屏障收尾失败：${error?.message || error}`)
      }
      acked++
      if (barrierPersisted) cancelled++
      else {
        failed++
        lastError = 'FORGET_BARRIER_DELETE_PERSIST_FAILED'
      }
    }

    while (attempted < max) {
      const claim = outbox.claimNext({ leaseMs: Math.max(30000, timeoutMs * 4) })
      if (!claim.event) break
      const rec = claim.event
      const claimOptions = { claimId: claim.claimId, token: claim.token }
      const kind = rec.payload?.__kind === 'forget' ? 'forget'
        : rec.payload?.__kind === 'propose' ? 'propose'
          : rec.payload?.__kind === 'mood' ? 'mood'
            : 'evidence'

      // cancelForget 与投递共用同一 eventId 锁。取消先持锁时，flush 不得一边等待
      // 锁一边占着 claim，否则取消将因拿不到该 claim token 而无法收敛 Outbox。
      if (kind === 'forget' && cancellingForgetEvents.has(rec.id)) {
        const released = outbox.releaseClaim(rec.id, claimOptions)
        if (!released.ok) {
          failed++
          lastError = released.error || 'OUTBOX_RELEASE_FAILED'
        }
        break
      }
      attempted++

      const execute = async () => {
        const boundary = resolveIdentityScope(rec.chat)
        if (!boundary?.valid || (kind === 'forget' && boundary.mode !== 'owner-private')) {
          outbox.markRetry(rec.id, 'INVALID_IDENTITY', { ...claimOptions, rejected: true })
          failed++
          lastError = 'INVALID_IDENTITY'
          return
        }

        if (kind === 'forget') {
          if (cancelledForgetEvents.has(rec.id)) {
            await settleCancelled(rec, claimOptions)
            return
          }
          // claim 后、任何 forgetIntent/forget 提交前核对 Core 真实状态。
          // 已取消事件只做带 claim token 的 ack，绝不重新登记或补投。
          if (typeof client.forgetStatus === 'function') {
            const status = await Promise.resolve()
              .then(() => client.forgetStatus({ eventId: rec.id }))
              .catch(() => null)
            if (status?.ok === true && status.data?.ok === true && status.data.found === true) {
              if (!forgetStatusMatches(status, rec)) {
                throw new Error('FORGET_STATUS_TARGET_MISMATCH')
              }
              if (status.data.pending.state === 'cancelled') {
                await settleCancelled(rec, claimOptions)
                return
              }
            }
          }
        }

        const body = kind === 'propose' ? buildProposeBody(rec)
          : kind === 'mood' ? buildMoodBody(rec)
            : { event: rec.type, evidenceRef: rec.id, ts: rec.ts, chat: rec.chat || undefined, payload: stripKind(rec.payload) }
        const path = kind === 'propose' ? '/v1/propose' : kind === 'mood' ? '/v1/endocrine/trigger' : '/v1/event'
        let intentOk = true
        if (kind === 'forget' && typeof client.forgetIntent === 'function') {
          const intent = await Promise.resolve()
            .then(() => client.forgetIntent({ id: rec.payload?.id, eventId: rec.id, reason: rec.payload?.reason || '', chat: rec.chat }))
            .catch(() => null)
          intentOk = intent?.ok === true && intent.data?.ok === true && intent.data.eventId === rec.id
        }
        const send = kind === 'forget'
          ? () => client.forget({ ...stripKind(rec.payload), chat: rec.chat, eventId: rec.id })
          : () => client.fetchWithTimeout(path, 'POST', body, null, timeoutMs)
        const res = await Promise.resolve().then(send).catch((error) => ({ ok: false, error: error?.message || 'NETWORK' }))
        let verified = null
        if (kind === 'forget') {
          verified = typeof client.verifyForgetReceipt === 'function'
            ? await client.verifyForgetReceipt({ eventId: rec.id, targetId: rec.payload?.id, targetType: rec.payload?.targetType || 'memory', response: res }).catch(() => null)
            : null
        }
        const receipt = verified?.receipt || res?.data?.receipt
        const validForgetReceipt = receipt?.receiptVersion === 2
          && receipt.issuer === 'memory-core'
          && receipt.operation === 'forget'
          && receipt.status === 'forgotten'
          && receipt.eventId === rec.id
          && String(receipt.targetId) === String(rec.payload?.id)
          && String(receipt.targetType || rec.payload?.targetType || 'memory') === String(rec.payload?.targetType || 'memory')
          && typeof receipt.tombstoneId === 'string' && receipt.tombstoneId.trim() !== ''
        const confirmed = kind !== 'forget' && (
          kind !== 'propose' || (receipt?.eventId === rec.id && receipt.operation === kind && receipt.status === res.data.status)
        )
        const ok = kind === 'forget'
          ? verified?.ok === true && intentOk && validForgetReceipt
          : res?.ok === true && res.data?.ok === true && confirmed
        const dup = Boolean(res?.data?.duplicate || res?.data?.deduped)
        if (ok) {
          let ackReceipt = null
          if (kind === 'forget') {
            ackReceipt = {
              receiptVersion: receipt.receiptVersion,
              issuer: receipt.issuer,
              eventId: rec.id,
              targetId: receipt.targetId,
              targetType: receipt.targetType || 'memory',
              tombstoneId: receipt.tombstoneId,
              operation: receipt.operation,
              status: receipt.status,
              duplicate: dup,
              at: now(),
            }
            let barrierPersisted = false
            try { barrierPersisted = onForgetAck?.(ackReceipt) === true } catch (error) { log(`[forget-ack] 屏障确认写入失败：${error?.message || error}`) }
            if (!barrierPersisted) {
              const retry = outbox.markRetry(rec.id, 'FORGET_BARRIER_PERSIST_FAILED', claimOptions)
              failed++
              lastError = retry.error || 'FORGET_BARRIER_PERSIST_FAILED'
              return
            }
            invalidateNotes()
          }
          const ack = outbox.ack(rec.id, claimOptions)
          if (!ack.ok) {
            failed++
            lastError = ack.error
            return
          }
          if (ackReceipt) receipts.push(ackReceipt)
          acked++
          if (dup) duplicates++
        } else {
          const isClientError = typeof res?.status === 'number' && [400, 401, 403, 404, 409, 422].includes(res.status)
          const deterministicReject = res?.data?.ok === false && isClientError
          const retry = outbox.markRetry(rec.id, String(res?.error || res?.data?.error || verified?.error || res?.status || 'FORGET_NOT_VERIFIED').slice(0, 120), {
            ...claimOptions,
            rejected: deterministicReject,
          })
          if (!retry.ok) {
            failed++
            lastError = retry.error
            return
          }
          failed++
          lastError = res?.error || res?.data?.error || verified?.error || res?.status || 'FORGET_NOT_VERIFIED'
          if (kind === 'forget') {
            const errorText = String(lastError).slice(0, 160)
            if (typeof client.forgetFailure === 'function') {
              Promise.resolve().then(() => client.forgetFailure({ eventId: rec.id, error: errorText, quarantined: retry.quarantined })).catch(() => {})
            }
            if (retry.attempts === 1 || retry.quarantined || retry.attempts % 3 === 0) {
              try {
                onAlert?.({ type: 'forget_delivery_failed', eventId: rec.id, targetId: rec.payload?.id || '', attempts: retry.attempts,
                  quarantined: retry.quarantined, rejected: retry.rejected, error: errorText, barrierHeld: true, at: now() })
              } catch {}
            }
            stats.forgetFailures = (stats.forgetFailures || 0) + 1
            return
          }
          if (!retry.rejected && !retry.quarantined) return
        }
      }

      const failedBeforeAttempt = failed
      try {
        if (kind === 'forget') await withForgetLock(rec.id, execute)
        else await execute()
      } catch (error) {
        try { outbox.releaseClaim(rec.id, claimOptions) } catch {}
        failed++
        lastError = error?.message || 'FLUSH_FAILED'
        break
      }
      // markRetry 会释放 claim，但事件仍可投递；本轮不得立刻重新 claim 同一事件
      // 形成隐式重试循环。失败现场保留到下一次显式 flush/重连。
      if (failed > failedBeforeAttempt) break
    }
    if (acked) outbox.compact()
    stats.acked += acked
    stats.duplicates += duplicates
    if (failed) stats.flushFailures++
    return { attempted, acked, duplicates, failed, cancelled, lastError, pending: outbox.stats().pending, receipts }
  }

  function buildProposeBody(rec) {
    const p = stripKind(rec.payload)
    return {
      eventId: rec.id,
      text: p.text,
      kind: p.kind || 'fact',
      isOwnerExplicit: p.isOwnerExplicit === true,
      source: p.source,
      about: p.about,
      aboutName: p.aboutName,
      layer: p.layer,
      namespace: p.namespace,
      tags: p.tags,
      importance: p.importance,
      ...(Array.isArray(p.evidence) && p.evidence.length ? { evidence: p.evidence } : {}),
      chat: rec.chat || undefined,
    }
  }

  function buildMoodBody(rec) {
    const p = stripKind(rec.payload)
    return {
      eventId: rec.id,                       // 服务端幂等键（CLOUD-005 新增，可选）
      eventType: p.eventType || p.event || 'POSITIVE_INTERACTION',
      delta: p.delta || p.deltas || {},
      reason: String(p.reason || '').slice(0, 120),
    }
  }

  const stripKind = (p) => { const { __kind, ...rest } = p || {}; return rest }

  /**
   * 所有尚未被 Core 墓碑确认的删除事件（**包含**已隔离/已拒绝的）。
   * 隐私屏障的判定必须用它，而不是 deliverable()——隔离不等于删除完成。
   */
  function forgetEntries() {
    try {
      return outbox.pending().filter((e) => e.payload?.__kind === 'forget')
    } catch { return [] }
  }

  /** 仍未完成、且**确实需要**屏障的删除事件（排除“目标不存在”的确定终态） */
  function unfinishedForgetEntries() {
    return forgetEntries().filter((e) => outbox.getRetry(e.id)?.notApplicable !== true)
  }

  /** 删除事件是否仍处于未完成状态（屏障是否仍然必须生效） */
  function hasUnfinishedForget() {
    return unfinishedForgetEntries().length > 0
  }

  function pendingForgetIds() {
    return unfinishedForgetEntries().map((e) => e.id)
  }

  /** 只有收到匹配的墓碑确认（ack）或主人显式取消，才允许从 Outbox 清除 */
  function ackForget(eventId, options = {}) {
    const rec = forgetEntries().find((e) => e.id === eventId)
    if (!rec) return false
    const { cancelled = false, ...claimOptions } = options
    const acked = outbox.ack(eventId, claimOptions).ok
    if (acked) {
      if (cancelled) cancelledForgetEvents.add(eventId)
      try { invalidateNotes() } catch {}
    }
    return acked
  }

  function isForgetCancelled(eventId) {
    return cancelledForgetEvents.has(String(eventId || ''))
  }

  function beginForgetCancellation(eventId) {
    cancellingForgetEvents.add(String(eventId || ''))
  }

  function endForgetCancellation(eventId) {
    cancellingForgetEvents.delete(String(eventId || ''))
  }

  function markForgetCancelled(eventId) {
    cancelledForgetEvents.add(String(eventId || ''))
  }

  function snapshot() {
    return {
      state,
      cache: cache ? { version: cache.version, fetchedAt: cache.fetchedAt, ageMs: now() - cache.fetchedAt, source: cache.source, chars: cache.noteText.length } : null,
      lastAttemptAt,
      lastError,
      outbox: outbox.stats(),
      privacyBarrier: {
        active: hasUnfinishedForget(),
        pendingForgets: forgetEntries().map((e) => ({ eventId: e.id, targetId: e.payload?.id || '', ts: e.ts })),
      },
      stats: { ...stats },
    }
  }

  function invalidateNotes() {
    cache = null
    notes.clear()
    persistNotes()
  }

  return {
    getContinuityNote, refreshIfNeeded, recordEvent, flush, snapshot, invalidateNotes,
    withForgetLock, isForgetCancelled, markForgetCancelled,
    beginForgetCancellation, endForgetCancellation,
    retryQuarantined: (id, opts) => outbox.retryQuarantined(id, opts),
    forgetEntries, unfinishedForgetEntries, hasUnfinishedForget, pendingForgetIds, ackForget,
    _outbox: outbox,
  }
}





