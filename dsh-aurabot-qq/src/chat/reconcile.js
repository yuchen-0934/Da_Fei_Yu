// WS 断线自愈对齐（Reconciliation Loop）
// AURABOT-INBOUND-CONTINUITY-002
// 约束：断线 > 5s 触发，仅回溯 20 分钟内且单会话最多 20 条；
// 主人私聊遗漏合并 1 回合回复；群聊补拉只入 groupBuf / chatlog 静默不回复；
// 失败/超时静默降级不阻断实时流。

import { parseMessageEvent } from './inbound.js'
import { makeDedupKey } from './spool.js'
import { isOwner } from './access.js'

export const RECONCILE_CONFIG = {
  MIN_DISCONNECT_MS: 5000,
  FRESHNESS_WINDOW_MS: 20 * 60 * 1000,
  MAX_MESSAGES_PER_CHAT: 20,
}

export class ReconciliationManager {
  /**
   * @param {object} opts
   * @param {object} opts.onebot
   * @param {object} opts.hub
   * @param {object} opts.spool
   * @param {Function} opts.getConfig
   * @param {object} [opts.log]
   */
  constructor({ onebot, hub, spool, getConfig, log = console } = {}) {
    this.onebot = onebot
    this.hub = hub
    this.spool = spool
    this.getConfig = getConfig
    this.log = log
    this.lastActiveTs = Date.now()
    this.lastDisconnectTs = 0
    this.isReconciling = false
  }

  recordActive() {
    this.lastActiveTs = Date.now()
  }

  recordDisconnect() {
    this.lastDisconnectTs = Date.now()
  }

  /**
   * 当 WS 连通并验证完成后调用
   * @returns {Promise<boolean>} 是否执行了对齐
   */
  async onConnected() {
    const now = Date.now()
    const disconnectedDuration = this.lastDisconnectTs > 0 ? (now - this.lastDisconnectTs) : 0
    const timeSinceLastActive = now - this.lastActiveTs

    // 只有当断线时间或距离上次活跃 > 5s 时才触发对齐
    if (disconnectedDuration < RECONCILE_CONFIG.MIN_DISCONNECT_MS && timeSinceLastActive < RECONCILE_CONFIG.MIN_DISCONNECT_MS) {
      this.recordActive()
      return false
    }

    if (this.isReconciling) {
      this.log.info?.('[Reconcile] 正在进行对齐，跳过重入')
      return false
    }

    this.isReconciling = true
    this.log.info?.(`[Reconcile] 触发断线补拉自愈 (离线时长: ${Math.round(disconnectedDuration || timeSinceLastActive)}ms)`)

    try {
      await this.runReconcile()
    } catch (error) {
      this.log.warn?.(`[Reconcile] 对齐过程发生异常 (已安全降级): ${error.message}`)
    } finally {
      this.isReconciling = false
      this.lastDisconnectTs = 0
      this.recordActive()
    }
    return true
  }

  async runReconcile() {
    const cfg = this.getConfig()
    const now = Date.now()
    const minTimestampSec = Math.floor((now - RECONCILE_CONFIG.FRESHNESS_WINDOW_MS) / 1000)

    // 1. 主人私聊补拉
    const ownerQQ = cfg.ownerQQ
    if (ownerQQ) {
      try {
        await this.reconcileFriendHistory(ownerQQ, minTimestampSec)
      } catch (e) {
        this.log.warn?.(`[Reconcile] 拉取主人私聊历史失败 (降级): ${e.message}`)
      }
    }

    // 2. 群聊补拉（若开启了群聊）
    const groups = cfg.group?.whitelist || []
    for (const gid of groups) {
      try {
        await this.reconcileGroupHistory(gid, minTimestampSec)
      } catch (e) {
        this.log.warn?.(`[Reconcile] 拉取群 ${gid} 历史失败 (降级): ${e.message}`)
      }
    }
  }

  /**
   * 补拉好友历史消息并合并给 hub 处理
   */
  async reconcileFriendHistory(userId, minTimestampSec) {
    let res = null
    try {
      res = await this.onebot.call('get_friend_msg_history', {
        user_id: Number(userId),
        message_id: 0,
        count: RECONCILE_CONFIG.MAX_MESSAGES_PER_CHAT,
        reverse_order: true,
      }, { timeoutMs: 10000 })
    } catch (err) {
      this.log.warn?.(`[Reconcile] OneBot 不支持或调用 get_friend_msg_history 失败: ${err.message}`)
      return
    }

    const messages = Array.isArray(res) ? res : res?.messages || res?.data?.messages || []
    if (!messages.length) return

    const cfg = this.getConfig()
    const selfId = String(cfg.botQQ || '')
    const missedOwnerMessages = []

    for (const ev of messages) {
      // 检查时间是否在 20 分钟内
      const msgTimeSec = Number(ev.time || 0)
      if (msgTimeSec > 0 && msgTimeSec < minTimestampSec) {
        continue // 超过新鲜度窗口，丢弃
      }

      // 必须是主人发来的消息（非 bot 发出）
      const senderUid = String(ev.user_id ?? ev.sender?.user_id ?? '')
      if (senderUid === selfId) continue
      if (!isOwner(cfg, senderUid)) continue

      const key = makeDedupKey({
        kind: 'private',
        userId: senderUid,
        messageId: String(ev.message_id ?? '0'),
      })

      // 检查去重表与 Spool
      if (this.spool.dedup.has(key)) continue
      if (this.spool.entries.has(key)) continue

      // 记入 Spool
      const entry = await this.spool.appendMessage(ev)
      if (entry) {
        missedOwnerMessages.push(entry)
      }
    }

    if (missedOwnerMessages.length > 0) {
      this.log.info?.(`[Reconcile] 发现断线期间遗漏的主人私聊消息 ${missedOwnerMessages.length} 条，触发批量合并回复`)
      // 按照时间正序重放给 hub.replayOwnerPrivateBatch
      await this.hub.replayOwnerPrivateBatch(missedOwnerMessages)
    }
  }

  /**
   * 补拉群聊历史：严格静默入 groupBuf 与 chatlog，绝不触发回复出站
   */
  async reconcileGroupHistory(groupId, minTimestampSec) {
    let res = null
    try {
      res = await this.onebot.call('get_group_msg_history', {
        group_id: Number(groupId),
        message_id: 0,
        count: RECONCILE_CONFIG.MAX_MESSAGES_PER_CHAT,
        reverse_order: true,
      }, { timeoutMs: 10000 })
    } catch (err) {
      this.log.warn?.(`[Reconcile] OneBot 不支持或调用 get_group_msg_history 失败: ${err.message}`)
      return
    }

    const messages = Array.isArray(res) ? res : res?.messages || res?.data?.messages || []
    if (!messages.length) return

    for (const ev of messages) {
      const msgTimeSec = Number(ev.time || 0)
      if (msgTimeSec > 0 && msgTimeSec < minTimestampSec) continue

      const key = makeDedupKey({
        kind: 'group',
        groupId: String(groupId),
        messageId: String(ev.message_id ?? '0'),
      })

      if (this.spool.dedup.has(key)) continue
      if (this.spool.entries.has(key)) continue

      // 标记入 dedup，防后续重入
      this.spool.dedup.add(key)

      // 静默写入 hub 群聊缓冲
      this.hub.feedGroupHistorySilent(ev)
    }
  }
}
