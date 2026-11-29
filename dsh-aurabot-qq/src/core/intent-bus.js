import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'

const VERSION = 1
const AUDIT_LIMIT = 500
const ACTION_RE = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)*$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const REASON_RE = /^[a-z][a-z0-9_]{0,60}$/
const INTENT_KEYS = ['intentId', 'actor', 'action', 'input', 'purpose', 'evidenceRefs', 'expiresAt', 'createdAt']
const AUDIT_KEYS = ['auditId', 'intentId', 'action', 'decision', 'reason', 'epoch', 'createdAt', 'durationMs', 'errorType']
const ERROR_TYPES = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'TimeoutError'])
let lastTimestamp = 0

function monotonicTimestamp() {
  lastTimestamp = Math.max(Date.now(), lastTimestamp + 1)
  return lastTimestamp
}

function busError(code) {
  return Object.assign(new Error(code), { code })
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isPlainObject(value) {
  if (!isObject(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function exactKeys(value, keys) {
  if (!isPlainObject(value)) return false
  const actual = Object.keys(value)
  return actual.length === keys.length && actual.every((key) => keys.includes(key))
}

function isJsonValue(value, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'object' || seen.has(value)) return false
  seen.add(value)
  const valid = Array.isArray(value)
    ? value.every((item) => isJsonValue(item, seen))
    : isPlainObject(value) && Object.values(value).every((item) => isJsonValue(item, seen))
  seen.delete(value)
  return valid
}

function cloneAuthority(authority) {
  return {
    revision: authority.revision,
    epoch: authority.epoch,
    grants: Object.fromEntries(Object.entries(authority.grants).map(([action, grant]) => [action, { ...grant }])),
    revocations: authority.revocations.map((item) => ({ ...item })),
  }
}

function emptyAuthority() {
  return { revision: 0, epoch: 0, grants: Object.create(null), revocations: [] }
}

function validateState(value) {
  if (!exactKeys(value, ['version', 'revision', 'epoch', 'grants', 'revocations', 'audit'])) throw busError('state_corrupt')
  if (value.version !== VERSION || !Number.isSafeInteger(value.revision) || value.revision < 0) throw busError('state_corrupt')
  if (!Number.isSafeInteger(value.epoch) || value.epoch < 0 || !isPlainObject(value.grants)) throw busError('state_corrupt')
  if (!Array.isArray(value.revocations) || !Array.isArray(value.audit)) throw busError('state_corrupt')

  for (const [action, grant] of Object.entries(value.grants)) {
    if (!ACTION_RE.test(action) || !exactKeys(grant, ['enabled', 'expiresAt', 'grantedAt', 'reason'])) throw busError('state_corrupt')
    if (typeof grant.enabled !== 'boolean' || !Number.isFinite(grant.expiresAt) || !Number.isFinite(grant.grantedAt)) throw busError('state_corrupt')
    if (typeof grant.reason !== 'string' || grant.reason.length > 500) throw busError('state_corrupt')
  }

  for (const item of value.revocations) {
    if (!exactKeys(item, ['target', 'epoch', 'revokedAt', 'reason'])) throw busError('state_corrupt')
    if (!ACTION_RE.test(item.target) || !Number.isSafeInteger(item.epoch) || item.epoch < 1 || item.epoch > value.epoch) throw busError('state_corrupt')
    if (!Number.isFinite(item.revokedAt) || typeof item.reason !== 'string' || item.reason.length > 500) throw busError('state_corrupt')
  }

  for (const event of value.audit) {
    if (!exactKeys(event, AUDIT_KEYS)) throw busError('state_corrupt')
    if (!UUID_RE.test(event.auditId) || (event.intentId !== null && !UUID_RE.test(event.intentId))) throw busError('state_corrupt')
    if (event.action !== null && !ACTION_RE.test(event.action)) throw busError('state_corrupt')
    if (!['allowed', 'denied', 'granted', 'revoked'].includes(event.decision) || !REASON_RE.test(event.reason)) throw busError('state_corrupt')
    if (!Number.isSafeInteger(event.epoch) || event.epoch < 0 || !Number.isFinite(event.createdAt)) throw busError('state_corrupt')
    if (!Number.isFinite(event.durationMs) || event.durationMs < 0) throw busError('state_corrupt')
    if (event.errorType !== null && !ERROR_TYPES.has(event.errorType)) throw busError('state_corrupt')
  }

  return {
    version: VERSION,
    revision: value.revision,
    epoch: value.epoch,
    grants: Object.fromEntries(Object.entries(value.grants).map(([action, grant]) => [action, { ...grant }])),
    revocations: value.revocations.map((item) => ({ ...item })),
    audit: value.audit.slice(-AUDIT_LIMIT).map((event) => ({ ...event })),
  }
}

function loadState(stateFile) {
  try {
    return { state: validateState(JSON.parse(readFileSync(stateFile, 'utf8'))), trusted: true, error: null }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { state: { version: VERSION, ...emptyAuthority(), audit: [] }, trusted: true, error: null }
    }
    const code = error?.code === 'state_corrupt' || error instanceof SyntaxError ? 'state_corrupt' : 'state_unreadable'
    return { state: { version: VERSION, ...emptyAuthority(), audit: [] }, trusted: false, error: code }
  }
}

async function writeTemp(temp, text) {
  const handle = await open(temp, 'wx', 0o600)
  try {
    await handle.writeFile(text, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function defaultPersist(stateFile, state) {
  const text = JSON.stringify(state)
  await mkdir(dirname(stateFile), { recursive: true })
  let previous = null
  try {
    previous = await readFile(stateFile)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }

  const temp = `${stateFile}.${process.pid}.${randomUUID()}.tmp`
  let renamed = false
  try {
    await writeTemp(temp, text)
    if (JSON.stringify(JSON.parse(await readFile(temp, 'utf8'))) !== text) throw busError('readback_failed')
    await rename(temp, stateFile)
    renamed = true
    if (JSON.stringify(JSON.parse(await readFile(stateFile, 'utf8'))) !== text) throw busError('readback_failed')
  } catch (error) {
    if (renamed) {
      const restore = `${stateFile}.${process.pid}.${randomUUID()}.restore`
      try {
        if (previous === null) await rm(stateFile, { force: true })
        else {
          await writeTemp(restore, previous.toString('utf8'))
          await rename(restore, stateFile)
        }
      } catch {
        // Runtime remains degraded even if the best-effort rollback fails.
      } finally {
        await rm(restore, { force: true }).catch(() => {})
      }
    }
    throw error
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

function normalizeAdapters(adapters) {
  const values = adapters instanceof Map
    ? [...adapters.values()]
    : Array.isArray(adapters)
      ? adapters
      : isPlainObject(adapters)
        ? Object.values(adapters)
        : null
  if (!values) throw new TypeError('adapters must be an array, object, or Map')
  const normalized = new Map()
  for (const adapter of values) {
    if (!isObject(adapter) || typeof adapter.action !== 'string' || !ACTION_RE.test(adapter.action)) throw new TypeError('invalid adapter action')
    if (typeof adapter.execute !== 'function' || normalized.has(adapter.action)) throw new TypeError('invalid or duplicate adapter')
    const maxConcurrent = adapter.maxConcurrent === undefined ? 1 : adapter.maxConcurrent
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new TypeError('invalid adapter concurrency')
    normalized.set(adapter.action, { action: adapter.action, maxConcurrent: 1, execute: adapter.execute })
  }
  return normalized
}

function validateIntent(intent) {
  if (!exactKeys(intent, INTENT_KEYS)) return 'invalid_intent_schema'
  if (!exactKeys(intent.actor, ['kind', 'id']) || intent.actor.kind !== 'self' || intent.actor.id !== 'aurabot') return 'actor_forged'
  if (!UUID_RE.test(intent.intentId)) return 'invalid_intent_id'
  if (typeof intent.action !== 'string' || !ACTION_RE.test(intent.action)) return 'invalid_action'
  if (!Object.hasOwn(intent, 'input') || !isJsonValue(intent.input)) return 'invalid_input'
  if (typeof intent.purpose !== 'string' || !intent.purpose.length || intent.purpose.length > 1000) return 'invalid_purpose'
  if (!Array.isArray(intent.evidenceRefs) || intent.evidenceRefs.length > 50) return 'invalid_evidence_refs'
  if (intent.evidenceRefs.some((ref) => typeof ref !== 'string' || !ref.length || ref.length > 500)) return 'invalid_evidence_refs'
  if (!Number.isFinite(intent.expiresAt) || !Number.isFinite(intent.createdAt)) return 'invalid_intent_time'
  return null
}

function normalizeReason(value, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || value.length > 500) throw busError('invalid_reason')
  return value
}

export function createFirstPersonKernel({ observe, now = monotonicTimestamp }) {
  if (typeof observe !== 'function' || typeof now !== 'function') throw new TypeError('observe and now must be functions')
  const actor = Object.freeze({ kind: 'self', id: 'aurabot' })
  return Object.freeze({
    observe() {
      return observe()
    },
    propose(proposal) {
      if (!isPlainObject(proposal)) throw new TypeError('proposal must be an object')
      const refs = Array.isArray(proposal.evidenceRefs) ? [...proposal.evidenceRefs] : proposal.evidenceRefs ?? []
      return Object.freeze({
        intentId: randomUUID(),
        actor,
        action: proposal.action,
        input: proposal.input,
        purpose: proposal.purpose,
        evidenceRefs: Object.freeze(refs),
        expiresAt: proposal.expiresAt,
        createdAt: now(),
      })
    },
  })
}

export function createIntentBus({ stateFile, adapters, now = monotonicTimestamp, persist } = {}) {
  if (typeof stateFile !== 'string' || !stateFile) throw new TypeError('stateFile is required')
  if (typeof now !== 'function' || (persist !== undefined && typeof persist !== 'function')) throw new TypeError('invalid clock or persist function')
  const adapterMap = normalizeAdapters(adapters)
  const save = persist ?? defaultPersist
  const loaded = loadState(stateFile)
  let authority = {
    revision: loaded.state.revision,
    epoch: loaded.state.epoch,
    grants: loaded.state.grants,
    revocations: loaded.state.revocations,
  }
  let audit = loaded.state.audit
  let trusted = loaded.trusted
  let degraded = !loaded.trusted
  let error = loaded.error
  let disposed = false
  let mutationTail = Promise.resolve()
  const inFlight = new Map()
  const admittedIntents = new Map()

  function readNow() {
    const value = now()
    if (!Number.isFinite(value)) throw busError('clock_invalid')
    return value
  }

  function checkRequest(request, keys) {
    if (!isPlainObject(request)) throw busError('invalid_request')
    const allowed = new Set([...keys, 'reason'])
    if (keys.some((key) => !Object.hasOwn(request, key)) || Object.keys(request).some((key) => !allowed.has(key))) {
      throw busError('invalid_request')
    }
  }

  function checkRevision(expectedRevision) {
    if (!Number.isSafeInteger(expectedRevision)) throw busError('revision_required')
    if (expectedRevision !== authority.revision) throw busError('revision_conflict')
  }

  function knownAction(action) {
    if (typeof action !== 'string' || !adapterMap.has(action)) throw busError('unknown_action')
    return action
  }

  function snapshot(nextAuthority) {
    return { version: VERSION, ...cloneAuthority(nextAuthority), audit: audit.map((event) => ({ ...event })) }
  }

  async function writeSnapshot(nextAuthority) {
    const state = snapshot(nextAuthority)
    if (save.length === 1) await save(state)
    else await save(stateFile, state)
  }

  function enqueue(work) {
    const result = mutationTail.then(work, work)
    mutationTail = result.catch(() => {})
    return result
  }

  function currentActionEpoch(action) {
    let epoch = 0
    for (const item of authority.revocations) {
      if (item.target === action && item.epoch > epoch) epoch = item.epoch
    }
    return epoch
  }

  function revocationTime(action) {
    let revokedAt = -Infinity
    for (const item of authority.revocations) {
      if (item.target === action && item.revokedAt > revokedAt) revokedAt = item.revokedAt
    }
    return revokedAt
  }

  function isStale(intent, epoch) {
    return currentActionEpoch(intent.action) !== epoch || intent.createdAt <= revocationTime(intent.action)
  }

  function abortTarget(target) {
    for (const [action, entry] of inFlight) {
      if (target === undefined || action === target) entry.controller.abort()
    }
  }

  function addAudit(event) {
    audit.push(Object.freeze(event))
    if (audit.length > AUDIT_LIMIT) audit.splice(0, audit.length - AUDIT_LIMIT)
  }

  function addAuthorityAudit(action, decision, epoch, createdAt) {
    const event = {
      auditId: randomUUID(),
      intentId: null,
      action,
      decision,
      reason: `authority_${decision}`,
      epoch,
      createdAt,
      durationMs: 0,
      errorType: null,
    }
    addAudit(event)
    return event.auditId
  }

  function removeAudit(auditId) {
    audit = audit.filter((event) => event.auditId !== auditId)
  }

  async function grant(request) {
    checkRequest(request, ['action', 'ttlHours', 'expectedRevision'])
    const action = knownAction(request.action)
    if (typeof request.ttlHours !== 'number' || !Number.isFinite(request.ttlHours) || request.ttlHours < 1 || request.ttlHours > 24) {
      throw busError('invalid_ttl')
    }
    const reason = normalizeReason(request.reason, 'granted')
    return enqueue(async () => {
      if (disposed) throw busError('disposed')
      if (!trusted) throw busError('state_unavailable')
      checkRevision(request.expectedRevision)
      const grantedAt = readNow()
      const next = cloneAuthority(authority)
      next.revision += 1
      next.grants[action] = { enabled: true, expiresAt: grantedAt + request.ttlHours * 3_600_000, grantedAt, reason }
      const auditId = addAuthorityAudit(action, 'granted', next.epoch, grantedAt)
      try {
        await writeSnapshot(next)
      } catch {
        removeAudit(auditId)
        degraded = true
        error = 'persist_failed'
        throw busError('persist_failed')
      }
      authority = next
      degraded = false
      error = null
      return { ok: true, revision: authority.revision, epoch: authority.epoch }
    })
  }

  async function revoke(request) {
    checkRequest(request, ['target', 'expectedRevision'])
    const target = knownAction(request.target)
    const reason = normalizeReason(request.reason, 'revoked')
    return enqueue(async () => {
      if (disposed) throw busError('disposed')
      checkRevision(request.expectedRevision)
      const revokedAt = readNow()
      const next = cloneAuthority(authority)
      next.revision += 1
      next.epoch += 1
      if (Object.hasOwn(next.grants, target)) next.grants[target].enabled = false
      next.revocations.push({ target, epoch: next.epoch, revokedAt, reason })
      addAuthorityAudit(target, 'revoked', next.epoch, revokedAt)
      if (!trusted) {
        authority = next
        abortTarget(target)
        degraded = true
        error = 'state_unavailable'
        return { ok: false, revision: authority.revision, epoch: authority.epoch, degraded: true, error }
      }
      try {
        await writeSnapshot(next)
      } catch {
        authority = next
        abortTarget(target)
        degraded = true
        error = 'persist_failed'
        return { ok: false, revision: authority.revision, epoch: authority.epoch, degraded: true, error }
      }
      authority = next
      abortTarget(target)
      degraded = false
      error = null
      return { ok: true, revision: authority.revision, epoch: authority.epoch }
    })
  }

  async function submit(intent) {
    let started = 0
    try {
      started = readNow()
    } catch {
      started = 0
    }
    const auditId = randomUUID()
    let intentId = null
    let action = null
    let extractionFailed = false
    try {
      if (isObject(intent) && UUID_RE.test(intent.intentId)) intentId = intent.intentId
      if (isObject(intent) && typeof intent.action === 'string' && adapterMap.has(intent.action)) action = intent.action
    } catch {
      extractionFailed = true
    }
    const base = { auditId, intentId, action, epoch: authority.epoch, createdAt: started }

    function denied(reason, errorCode, cause) {
      let durationMs = 0
      try {
        durationMs = Math.max(0, readNow() - started)
      } catch {
        durationMs = 0
      }
      const errorType = cause === undefined ? null : ERROR_TYPES.has(cause?.name) ? cause.name : 'Error'
      addAudit({ ...base, decision: 'denied', reason, durationMs, errorType })
      const response = { ok: false, intentId, decision: 'denied', reason, auditId }
      if (errorCode) response.error = errorCode
      return response
    }

    if (disposed) return denied('disposed')
    if (extractionFailed) return denied('invalid_intent_schema')
    const invalid = validateIntent(intent)
    if (invalid) return denied(invalid)
    if (!adapterMap.has(intent.action)) return denied('unknown_action')
    if (degraded) return denied('degraded')
    const grant = Object.hasOwn(authority.grants, intent.action) ? authority.grants[intent.action] : null
    if (!grant?.enabled) return denied('not_granted')
    let currentTime
    try {
      currentTime = readNow()
    } catch {
      return denied('clock_invalid')
    }
    if (grant.expiresAt <= currentTime) return denied('grant_expired')
    if (intent.expiresAt <= currentTime) return denied('intent_expired')

    const epoch = currentActionEpoch(intent.action)
    if (isStale(intent, epoch)) return denied('intent_stale')
    if (admittedIntents.has(intent.intentId)) {
      return denied(admittedIntents.get(intent.intentId) === epoch ? 'intent_replay' : 'intent_stale')
    }
    if (inFlight.has(intent.action)) return denied('concurrency_limit')

    const adapter = adapterMap.get(intent.action)
    const controller = new AbortController()
    const entry = { controller, intentId: intent.intentId, epoch }
    inFlight.set(intent.action, entry)
    admittedIntents.set(intent.intentId, epoch)
    try {
      const result = await adapter.execute(intent.input, { signal: controller.signal })
      if (disposed) return denied('disposed', 'aborted')
      if (controller.signal.aborted || isStale(intent, epoch)) return denied('revoked', 'aborted')
      let durationMs = 0
      try {
        durationMs = Math.max(0, readNow() - started)
      } catch {
        durationMs = 0
      }
      addAudit({ ...base, decision: 'allowed', reason: 'completed', durationMs, errorType: null })
      return { ok: true, intentId, decision: 'allowed', result, auditId }
    } catch (cause) {
      if (disposed) return denied('disposed', 'aborted', cause)
      if (controller.signal.aborted || isStale(intent, epoch)) return denied('revoked', 'aborted', cause)
      return denied('adapter_error', 'adapter_error', cause)
    } finally {
      if (inFlight.get(intent.action) === entry) inFlight.delete(intent.action)
    }
  }

  function status() {
    return {
      ok: !disposed && !degraded,
      revision: authority.revision,
      epoch: authority.epoch,
      grants: cloneAuthority(authority).grants,
      revocations: cloneAuthority(authority).revocations,
      audit: audit.map((event) => ({ ...event })),
      degraded,
      error,
      capabilities: Object.fromEntries([...adapterMap].map(([name, adapter]) => [name, { maxConcurrent: adapter.maxConcurrent }])),
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    degraded = true
    error = 'disposed'
    abortTarget()
  }

  return Object.freeze({ status, grant, revoke, submit, dispose })
}
