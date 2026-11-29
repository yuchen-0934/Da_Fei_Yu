import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const PROACTIVE_CONTINUITY_STATUS = Object.freeze({
  PENDING: 'pending',
  CLAIMED: 'claimed',
  CONSUMED: 'consumed',
})

const STATUSES = new Set(Object.values(PROACTIVE_CONTINUITY_STATUS))
const MAX_RECORDS = 200
const MAX_SETTLED = 100

export function createProactiveContinuity({ filePath, log = console } = {}) {
  if (!filePath) throw new Error('proactive continuity filePath is required')
  const records = new Map()
  const messageIds = new Map()
  let queue = Promise.resolve()

  function restore(item) {
    if (!item || typeof item !== 'object') return false
    const eventId = String(item.eventId || '')
    const messageId = String(item.messageId || '')
    const chatId = String(item.chatId || '')
    const status = String(item.status || '')
    if (!eventId || !messageId || !chatId || !STATUSES.has(status)) return false
    const prev = records.get(eventId)
    if (prev?.status === PROACTIVE_CONTINUITY_STATUS.CONSUMED) return true
    if (!prev && messageIds.has(messageId)) return true
    if (prev?.status === PROACTIVE_CONTINUITY_STATUS.CLAIMED && status === PROACTIVE_CONTINUITY_STATUS.PENDING) {
      Object.assign(prev, item, { status })
      return true
    }
    if (prev && !(prev.status === PROACTIVE_CONTINUITY_STATUS.PENDING && status === PROACTIVE_CONTINUITY_STATUS.CLAIMED)
      && !(prev.status === PROACTIVE_CONTINUITY_STATUS.CLAIMED && status === PROACTIVE_CONTINUITY_STATUS.CONSUMED)) return true
    const sentAt = Number(item.sentAt)
    const updatedAt = Number(item.updatedAt)
    const record = {
      eventId,
      messageId,
      chatId,
      source: String(item.source || 'speakup'),
      text: String(item.text || ''),
      sentAt: Number.isFinite(sentAt) ? sentAt : Date.now(),
      status,
      updatedAt: Number.isFinite(updatedAt) ? updatedAt : Date.now(),
    }
    if (item.consumedAt !== undefined && Number.isFinite(Number(item.consumedAt))) record.consumedAt = Number(item.consumedAt)
    if (item.consumingTurnId) record.consumingTurnId = String(item.consumingTurnId)
    if (item.claimId) record.claimId = String(item.claimId)
    records.set(eventId, record)
    if (!messageIds.has(messageId)) messageIds.set(messageId, eventId)
    return true
  }

  if (existsSync(filePath)) {
    let text = ''
    try {
      text = readFileSync(filePath, 'utf8')
    } catch (error) {
      log.error?.('[ProactiveContinuity] 读取连续性账本失败:', error.message)
    }
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    for (const [index, line] of text.split('\n').entries()) {
      if (!line.trim()) continue
      try {
        restore(JSON.parse(line))
      } catch (error) {
        log.warn?.('[ProactiveContinuity] 忽略损坏记录行:', index + 1, error.message)
      }
    }
    for (const record of records.values()) {
      if (record.status !== PROACTIVE_CONTINUITY_STATUS.CLAIMED) continue
      record.status = PROACTIVE_CONTINUITY_STATUS.PENDING
      delete record.claimId
      record.updatedAt = Date.now()
    }
  }

  function enqueue(operation) {
    const task = queue.then(operation)
    queue = task.catch(() => {})
    return task
  }

  function append(item) {
    let fd
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      fd = openSync(filePath, 'a+', 0o600)
      const size = fstatSync(fd).size
      let separator = ''
      if (size > 0) {
        const last = Buffer.allocUnsafe(1)
        readSync(fd, last, 0, 1, size - 1)
        if (last[0] !== 0x0a) separator = '\n'
      }
      writeFileSync(fd, separator + JSON.stringify(item) + '\n', 'utf8')
      fsyncSync(fd)
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }

  async function writeRecord(record) {
    append(record)
    return { ...record }
  }

  async function compactInner() {
    const retained = []
    const settled = []
    for (const record of records.values()) {
      if (record.status === PROACTIVE_CONTINUITY_STATUS.CONSUMED) settled.push(record)
      else retained.push(record)
    }
    settled.sort((a, b) => (a.consumedAt || a.updatedAt || 0) - (b.consumedAt || b.updatedAt || 0))
    retained.push(...settled.slice(-MAX_SETTLED))
    retained.sort((a, b) => a.sentAt - b.sentAt)
    const tmp = `${filePath}.compact-${process.pid}-${Date.now()}`
    let fd
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      fd = openSync(tmp, 'wx', 0o600)
      writeFileSync(fd, retained.map((record) => JSON.stringify(record)).join('\n') + (retained.length ? '\n' : ''), 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      renameSync(tmp, filePath)
      const retainedIds = new Set(retained.map((record) => record.eventId))
      for (const eventId of records.keys()) {
        if (!retainedIds.has(eventId)) records.delete(eventId)
      }
      messageIds.clear()
      for (const record of retained) messageIds.set(record.messageId, record.eventId)
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }

  function scheduleCompact() {
    if (records.size <= MAX_RECORDS) return
    queue = queue.then(compactInner).catch((error) => log.error?.('[ProactiveContinuity] 压缩失败:', error.message))
  }

  return {
    async recordDelivered({ messageId, chatId, source = 'speakup', text, sentAt = Date.now() }) {
      const id = String(messageId || '')
      if (!id || !chatId || !String(text || '').trim()) throw new Error('INVALID_PROACTIVE_CONTINUITY_RECORD')
      return enqueue(async () => {
        const existingId = messageIds.get(id)
        if (existingId) return { ...records.get(existingId), duplicate: true }
        const now = Date.now()
        const recordedAt = Number(sentAt)
        const record = {
          eventId: randomUUID(),
          messageId: id,
          chatId: String(chatId),
          source: String(source || 'speakup'),
          text: String(text),
          sentAt: Number.isFinite(recordedAt) ? recordedAt : now,
          status: PROACTIVE_CONTINUITY_STATUS.PENDING,
          updatedAt: now,
        }
        records.set(record.eventId, record)
        messageIds.set(id, record.eventId)
        try {
          const saved = await writeRecord(record)
          scheduleCompact()
          return saved
        } catch (error) {
          records.delete(record.eventId)
          messageIds.delete(id)
          throw error
        }
      })
    },

    async claim(chatId, replyId = '') {
      return enqueue(async () => {
        const pending = [...records.values()]
          .filter((record) => record.chatId === String(chatId) && record.status === PROACTIVE_CONTINUITY_STATUS.PENDING)
          .sort((a, b) => a.sentAt - b.sentAt || a.eventId.localeCompare(b.eventId))
        if (!pending.length) return []
        const quoted = replyId ? pending.find((record) => record.messageId === String(replyId)) : null
        const chosen = quoted ? [quoted] : pending.slice(0, 10)
        const previous = chosen.map((record) => ({ ...record }))
        const claimed = []
        try {
          for (let i = 0; i < chosen.length; i++) {
            const record = chosen[i]
            record.status = PROACTIVE_CONTINUITY_STATUS.CLAIMED
            record.claimId = randomUUID()
            record.updatedAt = Date.now()
            claimed.push(await writeRecord(record))
          }
          return claimed
        } catch (error) {
          chosen.forEach((record, i) => Object.assign(record, previous[i]))
          throw error
        }
      })
    },

    async confirm(eventIds = [], consumingTurnId = '') {
      const ids = new Set(eventIds.map(String))
      if (!ids.size) return []
      return enqueue(async () => {
        const chosen = [...ids].map((id) => records.get(id)).filter((record) => record?.status === PROACTIVE_CONTINUITY_STATUS.CLAIMED)
        const previous = chosen.map((record) => ({ ...record }))
        const confirmed = []
        try {
          for (const record of chosen) {
            record.status = PROACTIVE_CONTINUITY_STATUS.CONSUMED
            record.consumedAt = Date.now()
            record.consumingTurnId = String(consumingTurnId || '')
            record.updatedAt = record.consumedAt
            delete record.claimId
            confirmed.push(await writeRecord(record))
          }
          scheduleCompact()
          return confirmed
        } catch (error) {
          chosen.forEach((record, i) => Object.assign(record, previous[i]))
          throw error
        }
      })
    },

    async release(eventIds = []) {
      const ids = new Set(eventIds.map(String))
      if (!ids.size) return []
      return enqueue(async () => {
        const chosen = [...ids].map((id) => records.get(id)).filter((record) => record?.status === PROACTIVE_CONTINUITY_STATUS.CLAIMED)
        const previous = chosen.map((record) => ({ ...record }))
        const released = []
        try {
          for (const record of chosen) {
            record.status = PROACTIVE_CONTINUITY_STATUS.PENDING
            record.updatedAt = Date.now()
            delete record.claimId
            released.push(await writeRecord(record))
          }
          return released
        } catch (error) {
          chosen.forEach((record, i) => Object.assign(record, previous[i]))
          throw error
        }
      })
    },

    list: () => [...records.values()].map((record) => ({ ...record })),
    compact: () => enqueue(compactInner),
  }
}
