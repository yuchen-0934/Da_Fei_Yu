#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto'
import { openSync, writeSync, fsyncSync, closeSync, readFileSync, existsSync, renameSync, unlinkSync, statSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { acquireFileLock } from './file-lock.mjs'

const V = 1

export function stableEventId({ type, chat, scope = '', ts, text, payload }) {
  return createHash('sha256').update(JSON.stringify({
    type: String(type || ''),
    chat: chat || null,
    scope: String(scope || chat?.mode || ''),
    ts: Number(ts) || 0,
    text: String(text || payload?.text || ''),
  })).digest('hex').slice(0, 32)
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(canonicalJson)
  return Object.fromEntries(Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => [key, canonicalJson(value[key])]))
}

function writeAllSync(fd, text) {
  const buffer = Buffer.from(text)
  let offset = 0
  while (offset < buffer.length) {
    const written = writeSync(fd, buffer, offset, buffer.length - offset)
    if (written <= 0) throw new Error('OUTBOX_SHORT_WRITE')
    offset += written
  }
}

function ordered(entries) {
  return Array.from(entries.values()).sort((a, b) => (Number(a.ts) - Number(b.ts)) || (Number(a.created_at) - Number(b.created_at)))
}

export class Outbox {
  constructor({ file, timeoutMs = 3000, lockTimeoutMs = 5000, log = () => {} } = {}) {
    if (!file) throw new Error('OUTBOX_FILE_REQUIRED')
    this.file = resolve(file)
    this.lockFile = `${this.file}.lock.sqlite`
    this.corruptFile = `${this.file}.corrupt`
    this.timeoutMs = timeoutMs
    this.lockTimeoutMs = lockTimeoutMs
    this.log = log
    mkdirSync(dirname(this.file), { recursive: true })
    this.entries = new Map()
    this.retries = new Map()
    this.claims = new Map()
    this.load()
  }

  _locked(fn) {
    const release = acquireFileLock(this.lockFile, { timeoutMs: this.lockTimeoutMs })
    try {
      const state = this._loadLocked()
      this.entries = state.entries
      this.retries = state.retries
      this.claims = state.claims
      return fn(state)
    } finally {
      release()
    }
  }

  _loadLocked() {
    const state = { entries: new Map(), retries: new Map(), claims: new Map() }
    if (!existsSync(this.file)) return state
    const raw = readFileSync(this.file, 'utf8')
    const corruptLines = []
    let loaded = 0
    let acked = 0
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      let rec
      try { rec = JSON.parse(line) } catch { corruptLines.push(line); continue }
      if (!rec || rec.v !== V || !rec.kind) { corruptLines.push(line); continue }
      if (rec.kind === 'event' && rec.id && rec.type) {
        const previous = state.entries.get(rec.id)
        if (previous && JSON.stringify(canonicalJson(previous)) !== JSON.stringify(canonicalJson(rec))) {
          throw new Error(`OUTBOX_EVENT_CONFLICT:${rec.id}`)
        }
        state.entries.set(rec.id, rec)
        loaded++
      } else if (rec.kind === 'ack' && rec.id) {
        state.entries.delete(rec.id)
        state.retries.delete(rec.id)
        state.claims.delete(rec.id)
        acked++
      } else if (rec.kind === 'retry' && rec.id) {
        state.retries.set(rec.id, {
          attempts: Number(rec.attempts) || 0,
          last_error: String(rec.last_error || ''),
          at: Number(rec.at) || 0,
          rejected: rec.rejected === true,
          quarantined: rec.quarantined === true,
          notApplicable: rec.notApplicable === true,
        })
        state.claims.delete(rec.id)
      } else if (rec.kind === 'claim' && rec.id && rec.claim_id && rec.token) {
        state.claims.set(rec.id, rec)
      } else if (rec.kind === 'release' && rec.id) {
        state.claims.delete(rec.id)
      } else {
        corruptLines.push(line)
      }
    }
    if (corruptLines.length) {
      this._appendCorruptLocked(corruptLines)
      this.log(`[outbox] ${corruptLines.length} corrupt line(s) quarantined -> ${this.corruptFile}`)
    }
    if (corruptLines.length || (raw.length > 0 && !raw.endsWith('\n'))) this._rewriteLocked(state)
    return { ...state, loaded, corrupt: corruptLines.length, acked }
  }

  _appendCorruptLocked(lines) {
    const fd = openSync(this.corruptFile, 'a')
    try {
      writeAllSync(fd, `${lines.join('\n')}\n`)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }

  _appendLocked(rec) {
    const fd = openSync(this.file, 'a')
    try {
      writeAllSync(fd, `${JSON.stringify(rec)}\n`)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }

  _rewriteLocked(state) {
    const lines = []
    for (const event of ordered(state.entries)) {
      lines.push(JSON.stringify(event))
      const retry = state.retries.get(event.id)
      if (retry) lines.push(JSON.stringify({ v: V, kind: 'retry', id: event.id, ...retry }))
      const claim = state.claims.get(event.id)
      if (claim) lines.push(JSON.stringify(claim))
    }
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`
    const fd = openSync(tmp, 'wx')
    try {
      writeAllSync(fd, lines.length ? `${lines.join('\n')}\n` : '')
      fsyncSync(fd)
      closeSync(fd)
      renameSync(tmp, this.file)
    } catch (error) {
      try { closeSync(fd) } catch {}
      try { unlinkSync(tmp) } catch {}
      throw error
    }
  }

  load() {
    return this._locked(() => undefined)
  }

  enqueue({ id, type, ts, chat = null, payload = {}, source = 'qq-plugin' }) {
    const eventId = id || stableEventId({ type, chat, ts, text: payload?.text })
    return this._locked((state) => {
      const existing = state.entries.get(eventId)
      if (existing) {
        const same = String(existing.type) === String(type) &&
          String(existing.source) === String(source) &&
          JSON.stringify(canonicalJson(existing.chat || null)) === JSON.stringify(canonicalJson(chat || null)) &&
          JSON.stringify(canonicalJson(existing.payload || {})) === JSON.stringify(canonicalJson(payload || {}))
        return same
          ? { ok: true, id: eventId, duplicate: true, pending: state.entries.size }
          : { ok: false, conflict: true, error: 'eventId 与既有排队事件载荷不一致', id: eventId, pending: state.entries.size }
      }
      const rec = { v: V, kind: 'event', id: eventId, type: String(type), ts: Number(ts) || Date.now(), chat, payload, source, created_at: Date.now() }
      this._appendLocked(rec)
      state.entries.set(eventId, rec)
      return { ok: true, id: eventId, duplicate: false, pending: state.entries.size }
    })
  }

  pending() {
    return this._locked((state) => ordered(state.entries).map((event) => structuredClone(event)))
  }

  deliverable() {
    return this._locked((state) => ordered(state.entries)
      .filter((event) => !state.retries.get(event.id)?.rejected && !state.retries.get(event.id)?.quarantined)
      .map((event) => structuredClone(event)))
  }

  getRetry(id) {
    return this._locked((state) => state.retries.has(id) ? { ...state.retries.get(id) } : null)
  }

  stats() {
    return this._locked((state) => {
      const list = ordered(state.entries)
      const attempts = list.map((event) => state.retries.get(event.id)?.attempts || 0)
      return {
        file: this.file,
        pending: list.length,
        rejected: list.filter((event) => state.retries.get(event.id)?.rejected === true).length,
        quarantined: list.filter((event) => state.retries.get(event.id)?.quarantined === true).length,
        deliverable: list.filter((event) => !state.retries.get(event.id)?.rejected && !state.retries.get(event.id)?.quarantined).length,
        oldest_ts: list.length ? list[0].ts : null,
        newest_ts: list.length ? list[list.length - 1].ts : null,
        attempts_max: attempts.length ? Math.max(...attempts) : 0,
        retried: attempts.filter((value) => value > 0).length,
        corrupt_file: existsSync(this.corruptFile) ? this.corruptFile : null,
        bytes: existsSync(this.file) ? statSync(this.file).size : 0,
      }
    })
  }

  claimNext({ leaseMs = 30000, evidenceOnly = false } = {}) {
    return this._locked((state) => {
      const candidates = ordered(state.entries).filter((event) =>
        (!state.retries.get(event.id)?.rejected && !state.retries.get(event.id)?.quarantined) &&
        (!evidenceOnly || !event.payload?.__kind || event.payload.__kind === 'evidence'))
      if (!evidenceOnly) {
        candidates.sort((a, b) => Number(b.payload?.__kind === 'forget') - Number(a.payload?.__kind === 'forget') ||
          (Number(a.ts) - Number(b.ts)) || (Number(a.created_at) - Number(b.created_at)))
      }
      if (!candidates.length) return { ok: true, event: null }
      const event = candidates[0]
      const current = state.claims.get(event.id)
      if (current && Number(current.lease_until) > Date.now()) {
        return { ok: true, event: null, busy: true, claimId: current.claim_id }
      }
      const claim = {
        v: V, kind: 'claim', id: event.id, claim_id: randomUUID(), token: randomUUID(),
        lease_until: Date.now() + Math.max(100, Number(leaseMs) || 30000), at: Date.now(),
      }
      this._appendLocked(claim)
      state.claims.set(event.id, claim)
      return { ok: true, event: structuredClone(event), claimId: claim.claim_id, token: claim.token, leaseUntil: claim.lease_until }
    })
  }

  _validateClaim(state, id, options) {
    const claim = state.claims.get(id)
    if (!claim) return null
    if (options.claimId !== claim.claim_id || options.token !== claim.token) {
      const error = new Error('OUTBOX_CLAIM_CONFLICT')
      error.code = 'CLAIM_CONFLICT'
      throw error
    }
    return claim
  }

  ack(id, options = {}) {
    return this._locked((state) => {
      if (!state.entries.has(id)) return { ok: false, error: 'NOT_FOUND', id }
      try { this._validateClaim(state, id, options) } catch (error) {
        if (error.code === 'CLAIM_CONFLICT') return { ok: false, error: error.code, id }
        throw error
      }
      this._appendLocked({ v: V, kind: 'ack', id, at: Date.now() })
      state.entries.delete(id)
      state.retries.delete(id)
      state.claims.delete(id)
      return { ok: true, id }
    })
  }

  markRetry(id, error, { rejected = false, quarantined = false, notApplicable = false, maxAttempts = 5, claimId, token } = {}) {
    return this._locked((state) => {
      if (!state.entries.has(id)) return { ok: false, error: 'NOT_FOUND', id, attempts: 0 }
      try { this._validateClaim(state, id, { claimId, token }) } catch (error) {
        if (error.code === 'CLAIM_CONFLICT') return { ok: false, error: error.code, id, attempts: Number(state.retries.get(id)?.attempts || 0) }
        throw error
      }
      const attempts = Number(state.retries.get(id)?.attempts || 0) + 1
      const rec = {
        attempts,
        last_error: String(error || '').slice(0, 160),
        at: Date.now(),
        rejected: rejected === true,
        quarantined: quarantined === true || (!rejected && !notApplicable && attempts >= maxAttempts),
        notApplicable: notApplicable === true,
      }
      this._appendLocked({ v: V, kind: 'retry', id, ...rec })
      state.retries.set(id, rec)
      state.claims.delete(id)
      return { ok: true, id, ...rec }
    })
  }

  releaseClaim(id, { claimId, token } = {}) {
    return this._locked((state) => {
      if (!state.entries.has(id)) return { ok: false, error: 'NOT_FOUND', id }
      try { this._validateClaim(state, id, { claimId, token }) } catch (error) {
        if (error.code === 'CLAIM_CONFLICT') return { ok: false, error: error.code, id }
        throw error
      }
      this._appendLocked({ v: V, kind: 'release', id, claim_id: claimId, at: Date.now() })
      state.claims.delete(id)
      return { ok: true, id }
    })
  }

  retryQuarantined(id = null, { onlyForget = false } = {}) {
    return this._locked((state) => {
      let count = 0
      for (const [eventId, retry] of state.retries) {
        if (id && eventId !== id) continue
        if (!retry.quarantined) continue
        if (onlyForget && state.entries.get(eventId)?.payload?.__kind !== 'forget') continue
        const next = { ...retry, quarantined: false, attempts: 0, last_error: 'UNQUARANTINED', at: Date.now() }
        this._appendLocked({ v: V, kind: 'retry', id: eventId, ...next })
        state.retries.set(eventId, next)
        count++
      }
      return count
    })
  }

  compact() {
    return this._locked((state) => {
      if (!existsSync(this.file)) return { compacted: false, kept: state.entries.size }
      this._rewriteLocked(state)
      return { compacted: true, kept: state.entries.size }
    })
  }

  async _post(baseUrl, token, rec) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const res = await fetch(new URL('/v1/event', baseUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ event: rec.type, evidenceRef: rec.id, ts: rec.ts, chat: rec.chat || undefined, payload: { ...(rec.payload || {}), source: rec.source } }),
        signal: controller.signal,
      })
      const body = await res.json().catch(() => ({}))
      if (res.ok && body.ok !== false) return { ok: true, duplicate: Boolean(body.duplicate), evidenceId: body.evidenceId }
      return { ok: false, error: `HTTP ${res.status} ${body.error || ''}`.trim(), retryable: res.status >= 500 || res.status === 429 }
    } catch (error) {
      return { ok: false, error: error.name === 'AbortError' ? 'TIMEOUT' : error.message, retryable: true }
    } finally {
      clearTimeout(timer)
    }
  }

  async replay({ baseUrl, token, max = Infinity, stopOnError = true }) {
    const out = { attempted: 0, acked: 0, duplicates: 0, failed: 0, errors: [] }
    while (out.attempted < max) {
      const claim = this.claimNext({ evidenceOnly: true, leaseMs: Math.max(30000, this.timeoutMs + 5000) })
      if (!claim.event) break
      const rec = claim.event
      out.attempted++
      const result = await this._post(baseUrl, token, rec)
      if (result.ok) {
        const ack = this.ack(rec.id, { claimId: claim.claimId, token: claim.token })
        if (ack.ok) {
          out.acked++
          if (result.duplicate) out.duplicates++
        } else if (ack.error !== 'NOT_FOUND') {
          out.failed++
          out.errors.push({ id: rec.id, error: ack.error })
          break
        }
      } else {
        const retry = this.markRetry(rec.id, result.error, { claimId: claim.claimId, token: claim.token })
        if (!retry.ok) {
          out.failed++
          out.errors.push({ id: rec.id, error: retry.error })
          break
        }
        out.failed++
        out.errors.push({ id: rec.id, error: result.error })
        if (stopOnError) break
      }
    }
    this.compact()
    return out
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]).toLowerCase().endsWith('outbox.mjs')
if (isMain) {
  const argv = process.argv.slice(2)
  const opt = (name, fallback) => { const index = argv.indexOf(`--${name}`); return index >= 0 ? argv[index + 1] : fallback }
  const file = opt('file', '')
  if (!file) { console.error('必须显式提供 --file <path>'); process.exit(64) }
  const command = argv[0]
  const outbox = new Outbox({ file, timeoutMs: Number(opt('timeout', '3000')), log: (message) => console.error(message) })
  if (command === 'stats') console.log(JSON.stringify(outbox.stats(), null, 2))
  else if (command === 'list') console.log(JSON.stringify(outbox.pending().map((event) => ({ id: event.id, type: event.type, ts: event.ts })), null, 2))
  else if (command === 'add') {
    const result = outbox.enqueue({ type: opt('type', 'chat_message'), ts: Number(opt('ts', Date.now())), payload: { text: opt('text', '') }, chat: { kind: 'private', userId: opt('user', ''), chatId: `private:${opt('user', '')}` } })
    console.log(JSON.stringify(result))
  } else if (command === 'replay') {
    const baseUrl = opt('base-url') || process.env.MC_BASE_URL
    if (!baseUrl) { console.error('replay 缺少 --base-url 参数或 MC_BASE_URL 环境变量'); process.exit(64) }
    const result = await outbox.replay({ baseUrl, token: opt('token', process.env.MC_TOKEN_QQ_PLUGIN || ''), stopOnError: !argv.includes('--continue-on-error') })
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log('usage: outbox.mjs stats|list|add|replay --file <path> [--base-url --token --timeout]')
    process.exit(64)
  }
}
