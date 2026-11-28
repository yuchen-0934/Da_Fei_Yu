// 入站消息追加式 Spool、状态机管理与持久化幂等去重表
// AURABOT-INBOUND-CONTINUITY-002
// 约束：纯 Node.js 原生文件持久化，原子写，JSONL 容错解析，状态严格单向流转

import { readFileSync, writeFileSync, renameSync, existsSync, openSync, fsyncSync, closeSync, fstatSync, readSync } from 'node:fs'
import { dirname } from 'node:path'
import { dataDir, ensureDir } from '../core/store.js'

export const SPOOL_STATUS = {
  PENDING: 'pending',
  DISPATCHED: 'dispatched',
  COMPLETED: 'completed',
  FAILED: 'failed',
  DELIVERY_UNKNOWN: 'delivery_unknown',
}

export const DELIVERY_STATUS = Object.freeze({
  DELIVERED: 'delivered',
  FAILED: 'failed',
  UNKNOWN: 'unknown',
})

const deliveryStatusFor = (status) => status === SPOOL_STATUS.COMPLETED
  ? DELIVERY_STATUS.DELIVERED
  : status === SPOOL_STATUS.FAILED
    ? DELIVERY_STATUS.FAILED
    : status === SPOOL_STATUS.DELIVERY_UNKNOWN
      ? DELIVERY_STATUS.UNKNOWN
      : undefined

// completed = 已收到真实成功回执；failed = 确定未提交；delivery_unknown = 可能已提交。
// 三者都是终态：迟到的 dispatched/pending/failed/completed 记录不得反向覆盖。
export const TERMINAL_SPOOL_STATUSES = new Set([
  SPOOL_STATUS.COMPLETED,
  SPOOL_STATUS.FAILED,
  SPOOL_STATUS.DELIVERY_UNKNOWN,
])

const SPOOL_STATUS_RANK = Object.freeze({
  [SPOOL_STATUS.PENDING]: 0,
  [SPOOL_STATUS.DISPATCHED]: 1,
  [SPOOL_STATUS.COMPLETED]: 2,
  [SPOOL_STATUS.FAILED]: 2,
  [SPOOL_STATUS.DELIVERY_UNKNOWN]: 2,
})

/**
 * 稳定生成消息幂等 Key：chat_type:conversation_id:message_id
 * @param {{ kind?: string, message_type?: string, userId?: string, groupId?: string, user_id?: string, group_id?: string, messageId?: string, message_id?: string }} msg
 * @returns {string}
 */
export function makeDedupKey(msg) {
  const kind = String(msg.kind || msg.message_type || (msg.group_id ? 'group' : 'private')).toLowerCase()
  const convId = kind === 'group'
    ? String(msg.groupId ?? msg.group_id ?? '')
    : String(msg.userId ?? msg.user_id ?? '')
  const mid = String(msg.messageId ?? msg.message_id ?? '0')
  return `${kind}:${convId}:${mid}`
}

/**
 * 持久化去重管理器
 */
export class InboundDedupManager {
  /**
   * @param {object} [opts]
   * @param {string} [opts.filePath]
   * @param {number} [opts.maxSize] 默认 2000
   * @param {object} [opts.log]
   */
  constructor({ filePath, maxSize = 2000, log = console } = {}) {
    this.filePath = filePath || dataDir('inbound-dedup.json')
    this.maxSize = maxSize
    this.log = log
    /** @type {Set<string>} */
    this.keys = new Set()
    /** @type {string[]} 保持插入顺序用于滚动淘汰 */
    this.order = []
    this.init()
  }

  init() {
    if (!existsSync(this.filePath)) {
      return
    }
    try {
      let text = readFileSync(this.filePath, 'utf8')
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
      const data = JSON.parse(text)
      if (Array.isArray(data)) {
        for (const k of data) {
          if (typeof k === 'string' && k) {
            this.keys.add(k)
            this.order.push(k)
          }
        }
      } else if (data && Array.isArray(data.keys)) {
        for (const k of data.keys) {
          if (typeof k === 'string' && k) {
            this.keys.add(k)
            this.order.push(k)
          }
        }
      }
    } catch (error) {
      // 损坏文件隔离，禁止静默清空
      this.log.error(`[InboundDedup] 读取/解析去重文件失败 ${this.filePath}: ${error.message}`)
      try {
        const quarantine = `${this.filePath}.corrupt-${Date.now()}`
        renameSync(this.filePath, quarantine)
        this.log.error(`[InboundDedup] 已隔离损坏去重表至 ${quarantine}`)
      } catch (e) {
        this.log.error(`[InboundDedup] 隔离失败: ${e.message}`)
      }
      this.keys.clear()
      this.order = []
    }
  }

  /**
   * 检查是否已经存在
   * @param {string} key
   * @returns {boolean}
   */
  has(key) {
    if (!key) return false
    return this.keys.has(key)
  }

  /**
   * 原子记录一条 key 并落盘
   * @param {string} key
   * @returns {boolean} true 表示新记录，false 表示已存在
   */
  add(key) {
    if (!key) return false
    if (this.keys.has(key)) return false
    this.keys.add(key)
    this.order.push(key)

    while (this.order.length > this.maxSize) {
      const oldest = this.order.shift()
      if (oldest) this.keys.delete(oldest)
    }

    this.save()
    return true
  }

  save() {
    try {
      ensureDir(dirname(this.filePath))
      const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`
      writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: Date.now(), keys: this.order }, null, 2), 'utf8')
      renameSync(tmp, this.filePath)
    } catch (error) {
      this.log.error(`[InboundDedup] 保存去重表失败: ${error.message}`)
    }
  }
}

/**
 * 追加式入站 Spool 管理器
 */
export class InboundSpoolManager {
  /**
   * @param {object} [opts]
   * @param {string} [opts.filePath]
   * @param {InboundDedupManager} [opts.dedup]
   * @param {object} [opts.log]
   */
  constructor({ filePath, dedup, log = console } = {}) {
    this.filePath = filePath || dataDir('inbound-spool.jsonl')
    this.dedup = dedup || new InboundDedupManager({ log })
    this.log = log
    /** @type {Map<string, object>} 内存中索引 key -> spoolEntry */
    this.entries = new Map()
    /** 串行化任务链 */
    this._writeQueue = Promise.resolve()
    this.loadAndReconcile()
  }

  /**
   * 启动时扫描并加载 Spool，容错尾行，恢复 dedup
   */
  loadAndReconcile() {
    if (!existsSync(this.filePath)) return
    try {
      const text = readFileSync(this.filePath, 'utf8')
      const lines = text.split('\n')
      let recoveredCount = 0
      let ignoredTerminalRegressions = 0
      let ignoredStatusRegressions = 0
      this.entries.clear()
      for (const [lineIndex, line] of lines.entries()) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const item = JSON.parse(trimmed)
          if (!item.key) {
            item.key = makeDedupKey(item)
          }
          if (typeof item.key !== 'string' || !item.key) throw new Error('Spool 记录缺少 key')
          if (!Object.hasOwn(SPOOL_STATUS_RANK, item.status)) throw new Error(`Spool 记录状态无效: ${String(item.status)}`)
          // 状态严格单向推进：pending → dispatched → 任一终态；终态一旦出现即冻结。
          const prev = this.entries.get(item.key)
          if (prev && TERMINAL_SPOOL_STATUSES.has(prev.status)) {
            ignoredTerminalRegressions++
            continue
          }
          if (prev && SPOOL_STATUS_RANK[item.status] < SPOOL_STATUS_RANK[prev.status]) {
            ignoredStatusRegressions++
            continue
          }
          if (prev) {
            Object.assign(prev, item)
          } else {
            this.entries.set(item.key, item)
          }
          const current = this.entries.get(item.key)
          const deliveryStatus = deliveryStatusFor(current.status)
          if (deliveryStatus) current.delivery_status = deliveryStatus
          else delete current.delivery_status
          if (current.status === SPOOL_STATUS.COMPLETED) {
            this.dedup.add(item.key)
          }
          recoveredCount++
        } catch (e) {
          // 尾行不完整或损坏，安全跳过；日志不打印原始行，避免泄露聊天内容。
          this.log.warn(`[InboundSpool] 忽略不完整行 #${lineIndex + 1}: ${e.message}`)
        }
      }

      // dispatched 只代表“已交给 DSH”，不是投递成功回执。进程重启后无法证明它是否完成，
      // 因而显式收敛为 delivery_unknown：保留现场、禁止自动重放，也不加入完成去重表。
      let reconciledDispatched = 0
      for (const entry of this.entries.values()) {
        if (entry.status !== SPOOL_STATUS.DISPATCHED) continue
        entry.status = SPOOL_STATUS.DELIVERY_UNKNOWN
        entry.delivery_status = DELIVERY_STATUS.UNKNOWN
        entry.reason = 'STARTUP_DISPATCHED_UNCONFIRMED'
        entry.updated_at = Date.now()
        this._enqueueWrite({
          key: entry.key,
          status: entry.status,
          delivery_status: entry.delivery_status,
          reason: entry.reason,
          updated_at: entry.updated_at,
        }).catch((error) => this.log.error(`[InboundSpool] dispatched 对账记录落盘失败 ${entry.key}: ${error.message}`))
        reconciledDispatched++
      }
      this.log.info?.(`[InboundSpool] 已加载 ${recoveredCount} 条 Spool 记录，当前索引数: ${this.entries.size}，dispatched 对账为未知: ${reconciledDispatched}，忽略终态回退: ${ignoredTerminalRegressions}，忽略状态回退: ${ignoredStatusRegressions}`)
    } catch (error) {
      this.log.error(`[InboundSpool] 加载 Spool 文件出错: ${error.message}`)
    }
  }

  /**
   * 收到消息第一时间写入 Spool (status: pending)
   * 先写 Spool，后由调用方推进去重
   * @param {object} rawEvent OneBot 原始消息事件
   * @returns {Promise<object|null>} 返回记录项，若已去重或无效则返回 null
   */
  async appendMessage(rawEvent) {
    if (!rawEvent || rawEvent.post_type !== 'message') return null
    const kind = rawEvent.message_type === 'group' ? 'group' : 'private'
    const userId = String(rawEvent.user_id ?? rawEvent.sender?.user_id ?? '')
    const groupId = kind === 'group' ? String(rawEvent.group_id ?? '') : ''
    const messageId = String(rawEvent.message_id ?? '0')
    const time = Number(rawEvent.time ? rawEvent.time * 1000 : Date.now())

    const key = makeDedupKey({ kind, userId, groupId, messageId })

    // 检查是否已经在去重表中已完成消费
    if (this.dedup.has(key)) {
      return null
    }

    const prev = this.entries.get(key)
    if (prev) {
      return null
    }

    const entry = {
      key,
      message_id: messageId,
      time,
      chat_type: kind,
      user_id: userId,
      group_id: groupId,
      status: SPOOL_STATUS.PENDING,
      updated_at: Date.now(),
      raw_event: rawEvent,
    }

    this.entries.set(key, entry)
    try {
      await this._enqueueWrite(entry)
    } catch (error) {
      // 未落盘就不能留在内存索引里假装已持久化，否则重复事件会被错误吞掉。
      if (this.entries.get(key) === entry) this.entries.delete(key)
      throw error
    }
    return entry
  }

  /**
   * 状态迁移：pending -> dispatched
   * @param {string} key
   */
  async markDispatched(key) {
    return this._transition(key, SPOOL_STATUS.DISPATCHED)
  }

  /**
   * 状态迁移：-> completed 并登记至 dedup 表。
   * 只有 Spool 终态记录真实落盘后才登记完成去重，避免去重表与 Spool 相互覆盖。
   * @param {string} key
   */
  async markCompleted(key) {
    const changed = await this._transition(key, SPOOL_STATUS.COMPLETED)
    if (changed) this.dedup.add(key)
    return changed
  }

  /**
   * 状态迁移：-> failed（确定未提交，永不登记完成去重；同 key 再次入站不自动重放）
   * @param {string} key
   * @param {string} reason
   */
  async markFailed(key, reason) {
    return this._transition(key, SPOOL_STATUS.FAILED, String(reason || ''))
  }

  /**
   * 状态迁移：-> delivery_unknown（可能已提交，禁止自动重发）。
   * @param {string} key
   * @param {string} reason
   */
  async markDeliveryUnknown(key, reason) {
    return this._transition(key, SPOOL_STATUS.DELIVERY_UNKNOWN, String(reason || 'DELIVERY_UNKNOWN'))
  }

  async _transition(key, status, reason = '') {
    const entry = this.entries.get(key)
    if (!entry || TERMINAL_SPOOL_STATUSES.has(entry.status)) return false
    if (entry.status === status) return false

    const previous = {
      status: entry.status,
      delivery_status: entry.delivery_status,
      reason: entry.reason,
      updated_at: entry.updated_at,
    }
    const updatedAt = Date.now()
    entry.status = status
    entry.delivery_status = deliveryStatusFor(status)
    entry.updated_at = updatedAt
    if (status === SPOOL_STATUS.FAILED || status === SPOOL_STATUS.DELIVERY_UNKNOWN) entry.reason = reason
    else delete entry.reason

    const record = { key, status, delivery_status: deliveryStatusFor(status), updated_at: updatedAt }
    if (status === SPOOL_STATUS.FAILED || status === SPOOL_STATUS.DELIVERY_UNKNOWN) record.reason = reason
    try {
      await this._enqueueWrite(record)
      return true
    } catch (error) {
      // 持久化失败时回退内存状态；不得在重启后丢失“尚未可靠结算”的事实。
      if (this.entries.get(key) === entry && entry.status === status && entry.updated_at === updatedAt) Object.assign(entry, previous)
      throw error
    }
  }

  /**
   * 获取待恢复的 pending 记录（按时间正序）
   * @param {number} freshnessWindowMs 最大新鲜度窗口（毫秒）
   * @returns {object[]}
   */
  getPendingEntries(freshnessWindowMs = 20 * 60 * 1000) {
    const now = Date.now()
    const out = []
    for (const entry of this.entries.values()) {
      if (entry.status !== SPOOL_STATUS.PENDING) continue
      if (now - entry.time <= freshnessWindowMs) {
        out.push(entry)
      } else {
        // 过期只代表“放弃自动重放”，不能冒充成功送达，也不能加入完成去重表。
        this.log.info?.(`[InboundSpool] pending 消息超新鲜度窗口 (${Math.round((now - entry.time) / 60000)}m)，标记为未提交: ${entry.key}`)
        this.markFailed(entry.key, 'STALE_EXPIRED').catch((error) => {
          this.log.error(`[InboundSpool] 过期 pending 状态落盘失败 ${entry.key}: ${error.message}`)
        })
      }
    }
    return out.sort((a, b) => a.time - b.time)
  }

  /** 启动对账后保留的未知送达现场，供人工检查；绝不进入自动重放。 */
  getDeliveryUnknownEntries() {
    return [...this.entries.values()]
      .filter((entry) => entry.status === SPOOL_STATUS.DELIVERY_UNKNOWN)
      .sort((a, b) => a.time - b.time)
  }

  /**
   * 压缩截断 Spool 文件：未知/待处理条目全部保留，最近 100 条已完成或确定失败记录保留。
   * delivery_unknown 不因年龄或压缩而删除。
   */
  async compact() {
    const operation = this._writeQueue.then(async () => {
      try {
        ensureDir(dirname(this.filePath))
        const tmp = `${this.filePath}.compact-${process.pid}-${Date.now()}`
        const retained = []
        const settled = []
        for (const item of this.entries.values()) {
          if (item.status === SPOOL_STATUS.PENDING
            || item.status === SPOOL_STATUS.DISPATCHED
            || item.status === SPOOL_STATUS.DELIVERY_UNKNOWN) {
            retained.push(item)
          } else {
            settled.push(item)
          }
        }
        settled.sort((a, b) => (a.updated_at || 0) - (b.updated_at || 0))
        retained.push(...settled.slice(-100))
        retained.sort((a, b) => (a.time || 0) - (b.time || 0))

        const content = retained.map((x) => JSON.stringify(x)).join('\n') + (retained.length ? '\n' : '')
        let fd
        try {
          fd = openSync(tmp, 'wx', 0o600)
          writeFileSync(fd, content, 'utf8')
          fsyncSync(fd)
        } finally {
          if (fd !== undefined) closeSync(fd)
        }
        renameSync(tmp, this.filePath)
        this.log.info?.(`[InboundSpool] 压缩完成，保留条数: ${retained.length}，未知送达: ${retained.filter((x) => x.status === SPOOL_STATUS.DELIVERY_UNKNOWN).length}`)
      } catch (e) {
        this.log.error(`[InboundSpool] 压缩失败: ${e.message}`)
        throw e
      }
    })
    this._writeQueue = operation.catch(() => {})
    return operation
  }

  _enqueueWrite(item) {
    const operation = this._writeQueue.then(async () => {
      let fd
      try {
        ensureDir(dirname(this.filePath))
        fd = openSync(this.filePath, 'a+', 0o600)
        const size = fstatSync(fd).size
        let separator = ''
        if (size > 0) {
          const last = Buffer.allocUnsafe(1)
          readSync(fd, last, 0, 1, size - 1)
          if (last[0] !== 0x0a) separator = '\n'
        }
        writeFileSync(fd, separator + JSON.stringify(item) + '\n', 'utf8')
        fsyncSync(fd)
      } catch (error) {
        this.log.error(`[InboundSpool] 追加写入失败: ${error.message}`)
        throw error
      } finally {
        if (fd !== undefined) closeSync(fd)
      }
    })
    // 单次写失败可被调用方看见，但不能毒化后续串行写队列。
    this._writeQueue = operation.catch(() => {})
    return operation
  }
}
