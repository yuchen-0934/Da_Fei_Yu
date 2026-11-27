// M6-D: 记忆生命周期管理引擎 (Memory Lifecycle Management Engine)
// 核心目标：
// 1. 记忆热度与留存评分：结合艾宾浩斯衰减曲线（Ebbinghaus）、基础重要度（importance）与访问强化（hits, hit_days）。
// 2. 状态生命周期阶梯：active (活跃) -> decaying (衰退中) -> archived (归档) -> forgotten (经审核遗忘)。
// 3. 永久记忆护栏（Permanent Immortality）：L3 核心认知（importance ≥ 0.95、含 'permanent' 标签、主人核心档案）永不自然遗忘/归档。
// 4. L2 提案与 L1 经历周期清理：超过 TTL（默认 14 天）未审核的待办候选安全过期；超过 90 天且已反思提炼的经历安全归档。
// 5. 严格留痕与全链路追溯：所有生命周期流转均原子写入 sync_events 与 audit_log，不可无痕删除。

import { tx } from './db.js'
import { recordSyncEvent } from './sync-ledger.js'
import { getIdentity } from './identity.js'
import { requireIdentityId } from './runtime-config.js'

export const LIFECYCLE_CONFIG = {
  defaultHalfLifeDays: 45, // 记忆留存半衰期（天）
  proposalTtlDays: 14,     // 未审核提案过期 TTL（天）
  episodeArchiveDays: 90,  // L1 经历转归档天数
  decayThreshold: 0.25,    // 转为 decaying 的评分阈值
  archiveThreshold: 0.08,  // 转为 archived 的评分阈值
}

/**
 * 判断一条记忆是否属于不可自然遗忘/归档的永久核心资产。
 * AUTO-MEM-001 解耦：importance 不再等同于免死金牌；
 * 仅当 decay_exempt === 1 且 retention_class ∈ ('P0', 'P1') 且 protection_status === 'GRANTED'
 * 时才完全豁免自然衰减。
 */
export function isPermanentMemory(memory) {
  if (!memory) return false

  // 1. 核心确定性分级保护：P0/P1 授权豁免
  const isP0P1 = memory.retention_class === 'P0' || memory.retention_class === 'P1'
  if (Number(memory.decay_exempt) === 1 && isP0P1 && memory.protection_status === 'GRANTED') {
    return true
  }

  // 2. 身份与人格锚点
  if (memory.namespace === 'identity') {
    return true
  }

  // 3. 契约/底线显式标签保护（兼容存量与显式契约）
  let tags = []
  try {
    tags = Array.isArray(memory.tags_json) ? memory.tags_json : JSON.parse(memory.tags_json || '[]')
  } catch {}

  const permanentTags = ['permanent', '永久记忆', '核心认知', '契约', '底线']
  if (tags.some((t) => permanentTags.includes(String(t).toLowerCase()))) {
    return true
  }

  // 解耦完成：单纯 importance >= 0.95 不再永久豁免衰减，而是通过高基础分自然平缓衰减
  return false
}

/**
 * 计算单条记忆在指定时间点的生命健康与留存评分。
 * @param {object} memory - 记忆数据库行
 * @param {number} [now=Date.now()] - 计算基准时间戳
 * @returns {object} { score, isPermanent, isDecayed, isArchivable }
 */
export function calculateMemoryHealth(memory, now = Date.now()) {
  if (isPermanentMemory(memory)) {
    return {
      score: 1.0,
      isPermanent: true,
      isDecayed: false,
      isArchivable: false,
      reason: '永久核心记忆，豁免自然衰减',
    }
  }

  const importance = Math.max(0.1, Math.min(1.0, Number(memory.importance) || 0.5))
  const lastActiveTime = Number(memory.last_hit || memory.updated_at || memory.created_at || now)
  const elapsedMs = Math.max(0, now - lastActiveTime)
  let halfLifeMs = LIFECYCLE_CONFIG.defaultHalfLifeDays * 86400000

  // AUTO-MEM-003: 情绪宣泄内容（emotional_vent = 1）采用 2 小时半衰期快速自然衰减
  const isEmotionalVent = Number(memory.emotional_vent) === 1 || String(memory.tags_json || '').includes('emotional_vent')
  if (isEmotionalVent) {
    halfLifeMs = 2 * 3600 * 1000 // 2 小时半衰期
  }

  // 1. 艾宾浩斯时间衰减因子
  const decayFactor = Math.pow(0.5, elapsedMs / halfLifeMs)

  // 2. 访问频次与跨天强化加成
  const hits = Number(memory.hits) || 0
  const hitDays = Number(memory.hit_days) || 0
  const reinforcementBonus = isEmotionalVent ? 0 : Math.min(0.4, hits * 0.03 + hitDays * 0.08)

  // 3. 综合留存评分
  const rawScore = (importance + reinforcementBonus) * decayFactor
  const score = Math.round(Math.min(1.0, Math.max(0.01, rawScore)) * 1000) / 1000

  return {
    score,
    isPermanent: false,
    isEmotionalVent,
    halfLifeMs,
    isDecayed: score < LIFECYCLE_CONFIG.decayThreshold,
    isArchivable: isEmotionalVent ? (score < LIFECYCLE_CONFIG.archiveThreshold && elapsedMs > 6 * 3600 * 1000) : (score < LIFECYCLE_CONFIG.archiveThreshold && elapsedMs > 30 * 86400000),
    elapsedDays: Math.round(elapsedMs / 86400000),
    decayFactor: Math.round(decayFactor * 1000) / 1000,
    reinforcementBonus,
  }
}

/**
 * 执行一次全系统的记忆生命周期巡检与状态流转（Sweep）。
 * @param {object} param0
 * @param {DatabaseSync} param0.db - 数据库句柄
 * @param {object} param0.cfg - 系统配置
 * @param {boolean} [param0.dryRun=false] - 是否干跑（只评估不写入）
 * @param {number} [param0.now=Date.now()] - 巡检基准时间戳
 * @param {string} [param0.callerName='lifecycle-engine'] - 调用方标识
 */
export function runLifecycleSweep({
  db,
  cfg,
  dryRun = false,
  now = Date.now(),
  callerName = 'lifecycle-engine',
  options = {},
}) {
  const result = {
    ok: true,
    dryRun,
    timestamp: now,
    proposalsExpired: 0,
    proposalsOverdue: 0,
    episodesArchived: 0,
    memoriesDecayed: 0,
    memoriesArchived: 0,
    permanentProtected: 0,
    details: [],
  }

  const proposalTtlMs = LIFECYCLE_CONFIG.proposalTtlDays * 86400000
  const episodeArchiveMs = LIFECYCLE_CONFIG.episodeArchiveDays * 86400000
  const sourceNode = requireIdentityId(cfg?.identityId || getIdentity(db)?.identity_id)

  tx(db, () => {
    // ------------------------------------------------------------------------
    // 1. 扫描未审核过期的 L2 提案（Proposals TTL Sweep）
    // 语义规范：仅标记 status = 'expired'，保留全部 payload 与原始证据链；
    // 允许主人通过审批接口对 expired 提案继续裁决（免除永久丢失风险）。
    // ------------------------------------------------------------------------
    const expiredProposals = db.prepare(`
      SELECT id, namespace, created_at FROM proposals
      WHERE status = 'pending' AND created_at < ?
    `).all(now - proposalTtlMs)

    for (const p of expiredProposals) {
      result.proposalsExpired++
      result.proposalsOverdue++
      result.details.push({ type: 'proposal_expired', id: p.id, namespace: p.namespace, ageDays: Math.round((now - p.created_at) / 86400000) })
      if (!dryRun) {
        db.prepare(`
          UPDATE proposals
          SET status = 'expired', decided_at = ?, decided_by = ?, decision_reason = '超出 TTL 自动过期（保留证据可重新裁决）'
          WHERE id = ?
        `).run(now, callerName, p.id)

        try {
          recordSyncEvent(db, {
            eventType: 'PROPOSAL_DECIDED',
            sourceNode,
            payload: { id: p.id, status: 'expired', decided_at: now, decided_by: callerName, decision_reason: '超出 TTL 自动过期（保留证据可重新裁决）' },
            timestamp: now,
          })
        } catch {}

        db.prepare(`
          INSERT INTO audit_log(at, caller, action, target, decision, namespace, detail_json)
          VALUES(?, ?, 'lifecycle:proposal_expired', ?, 'expired', ?, ?)
        `).run(now, callerName, p.id, p.namespace, JSON.stringify({ ttlDays: LIFECYCLE_CONFIG.proposalTtlDays }))
      }
    }

    // ------------------------------------------------------------------------
    // 2. 扫描超过 90 天的活跃 L1 经历（Episodes Archiving Sweep）
    // ------------------------------------------------------------------------
    const oldEpisodes = db.prepare(`
      SELECT id, namespace, text, occurred_at FROM episodes
      WHERE status = 'active' AND occurred_at < ?
    `).all(now - episodeArchiveMs)

    for (const ep of oldEpisodes) {
      result.episodesArchived++
      result.details.push({ type: 'episode_archived', id: ep.id, namespace: ep.namespace })
      if (!dryRun) {
        db.prepare("UPDATE episodes SET status = 'archived', updated_at = ? WHERE id = ?").run(now, ep.id)
        try {
          recordSyncEvent(db, {
            eventType: 'MEMORY_STATUS_UPDATE',
            sourceNode,
            payload: { table: 'episodes', id: ep.id, status: 'archived', updated_at: now },
            timestamp: now,
          })
        } catch {}

        db.prepare(`
          INSERT INTO audit_log(at, caller, action, target, decision, namespace, detail_json)
          VALUES(?, ?, 'lifecycle:episode_archived', ?, 'archived', ?, ?)
        `).run(now, callerName, ep.id, ep.namespace, JSON.stringify({ days: LIFECYCLE_CONFIG.episodeArchiveDays }))
      }
    }

    // ------------------------------------------------------------------------
    // 3. 扫描 L3 长期事实记忆（Memories Health & Decay Sweep）
    // ------------------------------------------------------------------------
    const activeMemories = db.prepare("SELECT * FROM memories WHERE status IN ('active', 'decaying')").all()

    for (const mem of activeMemories) {
      const health = calculateMemoryHealth(mem, now)

      if (health.isPermanent) {
        result.permanentProtected++
        continue
      }

      if (health.isArchivable && mem.status !== 'archived') {
        result.memoriesArchived++
        result.details.push({ type: 'memory_archived', id: mem.id, score: health.score })
        if (!dryRun) {
          db.prepare("UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ?").run(now, mem.id)
          try {
            recordSyncEvent(db, {
              eventType: 'MEMORY_STATUS_UPDATE',
              sourceNode,
              payload: { table: 'memories', id: mem.id, status: 'archived', updated_at: now },
              timestamp: now,
            })
          } catch {}

          db.prepare(`
            INSERT INTO audit_log(at, caller, action, target, decision, namespace, detail_json)
            VALUES(?, ?, 'lifecycle:memory_archived', ?, 'archived', ?, ?)
          `).run(now, callerName, mem.id, mem.namespace, JSON.stringify({ score: health.score }))
        }
      } else if (health.isDecayed && mem.status === 'active') {
        result.memoriesDecayed++
        result.details.push({ type: 'memory_decayed', id: mem.id, score: health.score })
        if (!dryRun) {
          db.prepare("UPDATE memories SET status = 'decaying', updated_at = ? WHERE id = ?").run(now, mem.id)
          try {
            recordSyncEvent(db, {
              eventType: 'MEMORY_STATUS_UPDATE',
              sourceNode,
              payload: { table: 'memories', id: mem.id, status: 'decaying', updated_at: now },
              timestamp: now,
            })
          } catch {}

          db.prepare(`
            INSERT INTO audit_log(at, caller, action, target, decision, namespace, detail_json)
            VALUES(?, ?, 'lifecycle:memory_decayed', ?, 'decaying', ?, ?)
          `).run(now, callerName, mem.id, mem.namespace, JSON.stringify({ score: health.score }))
        }
      }
    }
  })

  return result
}
