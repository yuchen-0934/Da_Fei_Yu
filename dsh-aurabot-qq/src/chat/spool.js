// 入站消息追加式 Spool、状态机管理与持久化幂等去重表
// AURABOT-INBOUND-CONTINUITY-002
// 约束：纯 Node.js 原生文件持久化，原子写，JSONL 容错解析，状态严格单向流转

import { readFileSync, appendFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dataDir, ensureDir } from '../core/store.js'

export const SPOOL_STATUS = {
  PENDING: 'pending',
  DISPATCHED: 'dispatched',
  COMPLETED: 'completed',
  FAILED: 'failed',
}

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
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const item = JSON.parse(trimmed)
          if (!item.key) {
            item.key = makeDedupKey(item)
          }
          // 状态推进更新：后面的记录覆盖前面的状态
          const prev = this.entries.get(item.key)
          if (prev) {
            Object.assign(prev, item)
          } else {
            this.entries.set(item.key, item)
          }
          if (item.status === SPOOL_STATUS.COMPLETED) {
            this.dedup.add(item.key)
          }
          recoveredCount++
        } catch (e) {
          // 尾行不完整或损坏，安全跳过
          this.log.warn(`[InboundSpool] 忽略不完整行: ${trimmed.slice(0, 50)} (${e.message})`)
        }
      }
      this.log.info?.(`[InboundSpool] 已加载 ${recoveredCount} 条 Spool 记录，当前索引数: ${this.entries.size}`)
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
    await this._enqueueWrite(entry)
    return entry
  }

  /**
   * 状态迁移：pending -> dispatched
   * @param {string} key
   */
  async markDispatched(key) {
    const entry = this.entries.get(key)
    if (!entry) return
    if (entry.status === SPOOL_STATUS.COMPLETED) return // 已完成的不回退
    entry.status = SPOOL_STATUS.DISPATCHED
    entry.updated_at = Date.now()
    await this._enqueueWrite({ key, status: SPOOL_STATUS.DISPATCHED, updated_at: entry.updated_at })
  }

  /**
   * 状态迁移：-> completed 并登记至 dedup 表
   * @param {string} key
   */
  async markCompleted(key) {
    const entry = this.entries.get(key)
    if (entry) {
      entry.status = SPOOL_STATUS.COMPLETED
      entry.updated_at = Date.now()
    }
    this.dedup.add(key)
    await this._enqueueWrite({ key, status: SPOOL_STATUS.COMPLETED, updated_at: Date.now() })
  }

  /**
   * 状态迁移：-> failed
   * @param {string} key
   * @param {string} reason
   */
  async markFailed(key, reason) {
    const entry = this.entries.get(key)
    if (entry) {
      entry.status = SPOOL_STATUS.FAILED
      entry.reason = String(reason || '')
      entry.updated_at = Date.now()
    }
    await this._enqueueWrite({ key, status: SPOOL_STATUS.FAILED, reason: String(reason || ''), updated_at: Date.now() })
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
      if (entry.status === SPOOL_STATUS.PENDING) {
        if (now - entry.time <= freshnessWindowMs) {
          out.push(entry)
        } else {
          // 超过新鲜度窗口，标记为失效完成或不予重放
          this.log.info?.(`[InboundSpool] pending 消息超新鲜度窗口 (${Math.round((now - entry.time) / 60000)}m)，放弃重放: ${entry.key}`)
          entry.status = SPOOL_STATUS.COMPLETED
          this.dedup.add(entry.key)
        }
      }
    }
    return out.sort((a, b) => a.time - b.time)
  }

  /**
   * 压缩截断 Spool 文件：保留未消费及最近 100 条已完成记录，原子替换
   */
  async compact() {
    await this._writeQueue
    this._writeQueue = this._writeQueue.then(async () => {
      try {
        ensureDir(dirname(this.filePath))
        const tmp = `${this.filePath}.compact-${process.pid}-${Date.now()}`
        const pendingList = []
        const completedList = []
        for (const item of this.entries.values()) {
          if (item.status === SPOOL_STATUS.PENDING || item.status === SPOOL_STATUS.DISPATCHED) {
            pendingList.push(item)
          } else {
            completedList.push(item)
          }
        }
        // completed 保留最近 100 条
        completedList.sort((a, b) => a.updated_at - b.updated_at)
        const keepCompleted = completedList.slice(-100)
        const allKeep = [...keepCompleted, ...pendingList].sort((a, b) => a.time - b.time)

        const content = allKeep.map((x) => JSON.stringify(x)).join('\n') + (allKeep.length ? '\n' : '')
        writeFileSync(tmp, content, 'utf8')
        renameSync(tmp, this.filePath)
        this.log.info?.(`[InboundSpool] 压缩完成，保留条数: ${allKeep.length}`)
      } catch (e) {
        this.log.error(`[InboundSpool] 压缩失败: ${e.message}`)
      }
    })
    return this._writeQueue
  }

  _enqueueWrite(item) {
    this._writeQueue = this._writeQueue.then(async () => {
      try {
        ensureDir(dirname(this.filePath))
        appendFileSync(this.filePath, JSON.stringify(item) + '\n', 'utf8')
      } catch (error) {
        this.log.error(`[InboundSpool] 追加写入失败: ${error.message}`)
      }
    })
    return this._writeQueue
  }
}
