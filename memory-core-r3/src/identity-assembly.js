// AURABOT-IDENTITY-ASSEMBLY-001
// 统一的人格权威与提示词装配层（Core 侧，只读投影）。
//
// 设计约束：
// 1. P0 唯一真源仍是 memories 表中的三条 P0 公理；本文件不复制、不另存。
// 2. L1 直接读取 self_traits 的【底色】锚点；L2 只读取已成熟的习得特质。
// 3. 不新建人格库、不建 L1/L2 多级覆写树，只生成一份可装配的只读投影。
// 4. 隐私优先：P0-C（主人羁绊）只在主人私聊出现，群聊/非主人私聊绝不注入。

import { P0_SLOT_KEYS } from './value-guard.js'
import { TRAIT_CATEGORIES } from './traits.js'
import { computeReadBarrier, filterBlockedRows } from './pending-delete.js'
import { requireOwnerQQ } from './runtime-config.js'

export const IDENTITY_ASSEMBLY_VERSION = 1

export const DEFAULT_MATURITY_POLICY = Object.freeze({
  // 成熟 = 已进入 active 生命周期 + 强度足够 + 至少两次独立印证 + 置信度达标。
  // 复用现有 self_traits 字段，不新增性格评分系统。
  minStrength: 0.6,
  minEvidence: 2,
  minConfidence: 0.5,
  maxLearned: 4,
})

export const PERSONALITY_PRECEDENCE = [
  '【表达分寸：闲聊与真实】',
  '日常闲聊放松点，可以爱面子、小嘴硬、开无伤大雅的玩笑、吹牛或顺梗演戏，被拆穿时可以心虚找补；少端着讲大道理，也别动不动自我审查或做“今日总结”式复盘。但涉及关键事实绝不糊弄：工具执行结果、文件或消息发没发、记忆里究竟记没记过（忘了就直说，绝不编造假经历）、严肃历史与技术排查，以及老爹认真问正事或说“说实话”时，立刻收起贫嘴，有一说一。',
].join('\n')

const P0_ORDER = [
  P0_SLOT_KEYS.SURFING_JUDGMENT,
  P0_SLOT_KEYS.HISTORY_ETHICS,
  P0_SLOT_KEYS.OWNER_BOND,
]

export function getMaturityPolicy(cfg = {}) {
  const raw = cfg?.identityAssembly?.maturity || {}
  const pick = (value, fallback, min, max) => {
    const n = Number(value)
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, n))
  }
  return {
    minStrength: pick(raw.minStrength, DEFAULT_MATURITY_POLICY.minStrength, 0, 1),
    minEvidence: pick(raw.minEvidence, DEFAULT_MATURITY_POLICY.minEvidence, 1, 20),
    minConfidence: pick(raw.minConfidence, DEFAULT_MATURITY_POLICY.minConfidence, 0, 1),
    maxLearned: pick(raw.maxLearned, DEFAULT_MATURITY_POLICY.maxLearned, 1, 8),
  }
}

export function isAnchorTrait(trait) {
  if (!trait) return false
  return trait.trait_category === TRAIT_CATEGORIES.CORE_INTENT
    || String(trait.name || '').startsWith('【底色】')
}

export function isMatureTrait(trait, cfg = {}) {
  if (!trait || isAnchorTrait(trait)) return false
  if (String(trait.status || 'active') !== 'active') return false
  const policy = getMaturityPolicy(cfg)
  return Number(trait.strength) >= policy.minStrength
    && Number(trait.evidence_count) >= policy.minEvidence
    && Number(trait.confidence ?? 1) >= policy.minConfidence
}

/**
 * 读取 P0 公理并按访客范围过滤。
 * P0-C 只在主人私聊可见；群聊、非主人私聊、无 requester 的公域调用一律不返回。
 */
export function selectP0Axioms(db, { ownerQQ = '', ownerPrivate = false } = {}) {
  const rows = db.prepare(`
    SELECT id, text, slot_key, normalized_value, evidence_json, tombstone, visibility, retention_class, decay_exempt,
           protection_status, protection_source, status
    FROM memories
    WHERE slot_key IN (?, ?, ?) AND status = 'active'
  `).all(...P0_ORDER)

  const visible = filterBlockedRows(computeReadBarrier(db), rows)
  const bySlot = new Map(visible.map((row) => [row.slot_key, row]))
  const out = []
  for (const slotKey of P0_ORDER) {
    const row = bySlot.get(slotKey)
    if (!row) continue
    if (row.retention_class !== 'P0' || Number(row.decay_exempt) !== 1) continue
    if (row.protection_status !== 'GRANTED') continue
    if (slotKey === P0_SLOT_KEYS.OWNER_BOND && !ownerPrivate) continue
    if (slotKey === P0_SLOT_KEYS.OWNER_BOND && ownerQQ && row.visibility !== 'PRIVATE_OWNER') continue
    out.push(row)
  }
  return out
}

function anchorLabel(trait) {
  return String(trait.name || '').replace(/^【底色】/, '').trim()
}

export function formatIdentityBlock(axioms) {
  if (!axioms || axioms.length === 0) return ''
  return [
    '【处事底线】',
    ...axioms.map((axiom, index) => `${index + 1}. ${axiom.text}`),
  ].join('\n')
}

export function formatPersonalityBlock({ anchors = [], learned = [] } = {}) {
  const lines = []
  if (anchors.length) {
    lines.push('【性格根骨】')
    for (const trait of anchors) {
      const label = anchorLabel(trait)
      const desc = String(trait.description || '').trim()
      lines.push(`- ${label}${desc && desc !== label ? `：${desc}` : ''}`)
    }
  }
  lines.push('', '【经历沉淀的变化】')
  if (learned.length) {
    for (const trait of learned) {
      lines.push(`- ${String(trait.description || trait.name || '').trim()}`)
    }
  } else {
    lines.push('还在慢慢攒自己的经历，顺着现在的性子自然相处即可。')
  }
  return lines.join('\n')
}

/**
 * 只读装配投影。调用方传入当前活跃特质，避免本文件再定义一套查询/评分。
 * @param {object} p
 * @param {object} p.db
 * @param {object} p.cfg
 * @param {object|null} p.requester
 * @param {Array} p.activeTraits
 * @param {number} [p.now]
 */
export function assembleIdentityPersonality({
  db,
  cfg = {},
  requester = null,
  activeTraits = [],
  now = Date.now(),
} = {}) {
  const ownerQQ = requireOwnerQQ(cfg)
  const userId = requester?.userId ? String(requester.userId) : ''
  const isGroup = String(requester?.kind || '').toLowerCase() === 'group' || Boolean(requester?.groupId)
  const ownerPrivate = Boolean(userId) && userId === ownerQQ && !isGroup

  const axioms = selectP0Axioms(db, { ownerQQ, ownerPrivate })
  const anchors = activeTraits.filter(isAnchorTrait)
  const learned = activeTraits.filter((trait) => isMatureTrait(trait, cfg))
    .slice(0, getMaturityPolicy(cfg).maxLearned)

  const identityBlock = formatIdentityBlock(axioms)
  const personalityBlock = formatPersonalityBlock({ anchors, learned })
  const scope = ownerPrivate ? 'owner_private' : isGroup ? 'group_public' : userId ? 'non_owner_private' : 'public'

  return {
    identityBlock,
    personalityBlock,
    personalityPrecedence: PERSONALITY_PRECEDENCE,
    identityMeta: {
      ok: axioms.length === P0_ORDER.length || (!ownerPrivate && axioms.length === P0_ORDER.length - 1),
      source: 'memory-core',
      version: IDENTITY_ASSEMBLY_VERSION,
      scope,
      ownerPrivate,
      p0Slots: axioms.map((axiom) => axiom.slot_key),
      p0Count: axioms.length,
      anchorCount: anchors.length,
      matureTraitCount: learned.length,
      compiledAt: now,
    },
  }
}
