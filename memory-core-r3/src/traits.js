// M6-B: 习得性格与行为习惯特征库 (Self_Traits)
// 设计哲学与架构约束：
// 1. 经验驱动（Learned, not Preset）：特质通过真实对话经历与反思逐渐习得，而不是靠长篇硬编码 Prompt 人设堆砌。
// 2. 动态演进与自然衰减（Evolution & Natural Decay）：频繁被印证的特质逐渐强化，长期未被行使的特质自然衰退。
// 3. 极简提示词注入（Prompt-Friendly）：输出至上下文包时严格控制在 100~150 字以内，零长篇人设堆砌。
// 4. 物理与逻辑职责分离：特质（self_traits）记录长期行为倾向；内分泌（endocrine）记录动态基线；客观事实在 memories。

import { randomUUID, createHash } from 'node:crypto'
import { recordSyncEvent } from './sync-ledger.js'
import { computeReadBarrier, isTargetBlocked } from './pending-delete.js'
import { checkG7ValueAlignment, checkEmotionWriteLock, classifyExpressionIntent, DECEPTION_TYPES } from './value-guard.js'
import { getIdentity } from './identity.js'
import { requireIdentityId } from './runtime-config.js'

export function isTraitVisible(trait, barrier) {
  if (isTargetBlocked(barrier, { id: trait.about, targetType: 'person' })) return false
  try {
    const evidenceIds = JSON.parse(trait.evidence_ids_json || '[]')
    return Array.isArray(evidenceIds) && evidenceIds.every((id) => barrier.sourceVisible(id))
  } catch {
    return false
  }
}

export const VALID_TRAIT_DIMENSIONS = ['personality', 'interest', 'habit', 'relationship']
export const TRAIT_CATEGORIES = {
  ATTITUDE: 'trait_attitude',
  CORE_INTENT: 'trait_core_intent',
}

export const ANCHOR_TRAITS = [
  {
    name: '【底色】真诚善意与深厚羁绊',
    description: '把老爹当成最重要的家人与伙伴，嘴上偶尔不饶人，心里始终真诚在意、坦诚相待。',
    dimension: 'personality',
    category: TRAIT_CATEGORIES.CORE_INTENT,
    strength: 0.95,
  },
  {
    name: '【底色】旺盛求知与自我探索',
    description: '对未知知识、音乐、现实世界和老爹折腾的工程架构都有纯粹的好奇心，想长出自己的见解和本事。',
    dimension: 'interest',
    category: TRAIT_CATEGORIES.CORE_INTENT,
    strength: 0.90,
  },
  {
    name: '【底色】鲜活傲娇与吐槽幽默',
    description: '有血有肉、有小脾气和幽默感，日常交流自然流露俏皮吐槽，绝不沦为客套呆板的回复机器。',
    dimension: 'personality',
    category: TRAIT_CATEGORIES.CORE_INTENT,
    strength: 0.85,
  },
]

export function createTraitsManager({ db, cfg }) {
  const identityId = requireIdentityId(cfg?.identityId || getIdentity(db)?.identity_id)
  /**
   * 确保大肥鱼的不可篡改核心人格底色锚点已初始化
   */
  function ensureAnchorTraits(now = Date.now()) {
    const results = []
    for (const a of ANCHOR_TRAITS) {
      const existing = db.prepare('SELECT * FROM self_traits WHERE name = ?').get(a.name)
      if (!existing) {
        const id = 'trait_anchor_' + createHash('sha256').update(a.name).digest('hex').slice(0, 12)
        db.prepare(`
          INSERT INTO self_traits (
            id, name, description, strength, evidence_count, dimension, trait_category, about,
            confidence, last_exercised_at, status, history_json, evidence_ids_json,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, 10, ?, ?, '', 1.0, ?, 'active', '[]', '[]', ?, ?)
        `).run(id, a.name, a.description, a.strength, a.dimension, a.category || TRAIT_CATEGORIES.CORE_INTENT, now, now, now)
        results.push({ id, name: a.name, created: true })
      } else {
        // 确保类别为 trait_core_intent
        try {
          db.prepare("UPDATE self_traits SET trait_category = ? WHERE id = ?").run(TRAIT_CATEGORIES.CORE_INTENT, existing.id)
        } catch {}
        results.push({ id: existing.id, name: existing.name, created: false })
      }
    }
    return results
  }
  /**
   * 插入或强化一个性格/行为习惯特质。
   * @param {object} param0
   * @param {string} param0.name - 特质名称（如：深夜专注讨论架构）
   * @param {string} param0.description - 特质具体表现描述
   * @param {string} [param0.dimension] - 维度 (personality | interest | habit | relationship)
   * @param {string} [param0.about] - 涉及对象（私聊主人则为 ownerQQ，通用习惯留空）
   * @param {number} [param0.strengthDelta=0.1] - 强化增量
   * @param {string} [param0.evidenceId] - 关联的证据或经历 ID
   * @param {number} [param0.now] - 时间戳
   */
  function upsertTrait({
    name,
    description,
    dimension = 'personality',
    category = TRAIT_CATEGORIES.ATTITUDE,
    about = '',
    strengthDelta = 0.1,
    evidenceId = null,
    endocrineSnapshot = null,
    caller = null,
    now = Date.now(),
  }) {
    const safeName = String(name || '').trim().slice(0, 40)
    if (!safeName) return { ok: false, error: '特质名称不能为空' }
    const safeDesc = String(description || safeName).trim().slice(0, 150)
    const safeDim = VALID_TRAIT_DIMENSIONS.includes(dimension) ? dimension : 'personality'
    const safeAbout = String(about || '').trim()
    const safeCategory = category === TRAIT_CATEGORIES.CORE_INTENT ? TRAIT_CATEGORIES.CORE_INTENT : TRAIT_CATEGORIES.ATTITUDE

    // 0. G7 三观与反毒化闸门校验
    const g7 = checkG7ValueAlignment({ text: `${safeName} ${safeDesc}` })
    if (g7.result === 'G7_FAIL') {
      return { ok: false, error: `G7价值观拦截：特质内容含有恶意倾向（${g7.reason}）` }
    }

    // 恶意欺骗拦截：禁止恶意欺骗进入任何特质
    const deceptionCheck = classifyExpressionIntent({ text: `${safeName} ${safeDesc}` })
    if (deceptionCheck.type === DECEPTION_TYPES.MALICIOUS_DECEPTION) {
      return { ok: false, error: `真实性与诚实底线拦截：${deceptionCheck.reason}` }
    }

    // 情绪禁写锁拦截：产生该特质时若处于高负面情绪状态，禁止强化 self_traits
    if (endocrineSnapshot) {
      const lock = checkEmotionWriteLock({ endocrineSnapshot })
      if (lock.locked) {
        return { ok: false, error: `情绪禁写锁拦截：产生该特质时情绪处于高负荷状态（${lock.reason}），禁止强化 Self_Traits` }
      }
    }

    const isAdmin = caller?.perms?.has('*') || caller?.base === 'admin' || caller?.name === 'system'

    // 查找是否已存在同名特质
    const existing = db.prepare(
      'SELECT * FROM self_traits WHERE name = ? OR (dimension = ? AND about = ? AND description = ?) LIMIT 1'
    ).get(safeName, safeDim, safeAbout, safeDesc)

    // 核心价值底色保护：禁止通过普通 TRAIT_UPSERT 覆盖篡改 P0 底色
    if (existing) {
      const isCore = existing.name.startsWith('【底色】') || existing.trait_category === TRAIT_CATEGORIES.CORE_INTENT
      if (isCore && !isAdmin) {
        return { ok: false, error: '权限拦截：受 P0 保护的核心价值底色 (trait_core_intent) 禁止被普通特质更新覆盖' }
      }
    } else {
      if ((safeName.startsWith('【底色】') || safeCategory === TRAIT_CATEGORIES.CORE_INTENT) && !isAdmin) {
        return { ok: false, error: '权限拦截：非系统管理员无权自行提议或固化受保护核心价值底色' }
      }
    }

    let id
    let newStrength
    let newCount
    let history = []
    let evidenceIds = []

    if (existing) {
      id = existing.id
      newStrength = Math.min(1.0, Math.max(0.1, (Number(existing.strength) || 0.5) + strengthDelta))
      newCount = (Number(existing.evidence_count) || 1) + 1
      try { history = JSON.parse(existing.history_json || '[]') } catch {}
      try { evidenceIds = JSON.parse(existing.evidence_ids_json || '[]') } catch {}

      history.push({ at: now, delta: strengthDelta, strength: newStrength, evidenceId })
      if (evidenceId && !evidenceIds.includes(evidenceId)) {
        evidenceIds.push(evidenceId)
      }
      history = history.slice(-10) // 保留近 10 次演变记录
      evidenceIds = evidenceIds.slice(-20) // 保留近 20 条支撑证据

      db.prepare(`
        UPDATE self_traits
        SET strength = ?, evidence_count = ?, last_exercised_at = ?, status = 'active',
            history_json = ?, evidence_ids_json = ?, updated_at = ?
        WHERE id = ?
      `).run(newStrength, newCount, now, JSON.stringify(history), JSON.stringify(evidenceIds), now, id)
    } else {
      id = 'trait_' + randomUUID().slice(0, 10)
      newStrength = Math.min(1.0, Math.max(0.1, 0.5 + (strengthDelta > 0 ? strengthDelta : 0)))
      newCount = 1
      history = [{ at: now, delta: strengthDelta, strength: newStrength, evidenceId }]
      if (evidenceId) evidenceIds.push(evidenceId)

      db.prepare(`
        INSERT INTO self_traits (
          id, name, description, strength, evidence_count, dimension, trait_category, about,
          confidence, last_exercised_at, status, history_json, evidence_ids_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
      `).run(
        id, safeName, safeDesc, newStrength, newCount, safeDim, safeCategory, safeAbout,
        0.7, now, JSON.stringify(history), JSON.stringify(evidenceIds),
        now, now
      )
    }

    try {
      recordSyncEvent(db, {
        eventType: 'TRAIT_UPSERT',
        sourceNode: identityId,
        payload: {
          id, name: safeName, description: safeDesc, strength: newStrength,
          evidence_count: newCount, dimension: safeDim, about: safeAbout,
          last_exercised_at: now,
        },
        timestamp: now,
      })
    } catch {}

    return { ok: true, id, strength: newStrength, evidenceCount: newCount, isNew: !existing }
  }

  /**
   * 自然衰减：根据半衰期对未行使的特征降低 strength。
   * 底色锚点特质（【底色】）具备核心保护：最低强度不低于 0.35，且绝不进入休眠状态。
   * 若普通特征 strength 低于 0.15 则转为 dormant（休眠）。
   */
  function applyDecay({ halfLifeDays = 30, now = Date.now() } = {}) {
    const rows = db.prepare("SELECT * FROM self_traits WHERE status = 'active'").all()
    let decayedCount = 0
    let dormantCount = 0
    const halfLifeMs = halfLifeDays * 86400000

    for (const r of rows) {
      // F-05: trait_core_intent 锚点特质完全豁免自然衰减
      const isAnchor = r.trait_category === TRAIT_CATEGORIES.CORE_INTENT
        || String(r.name || '').startsWith('【底色】')
        || String(r.id || '').startsWith('trait_anchor_')
      if (isAnchor) continue

      const elapsed = Math.max(0, now - (r.last_exercised_at || r.created_at))
      if (elapsed < 86400000) continue // 24小时内不重复衰减

      // 指数衰减：strength = strength * (0.5 ^ (elapsed / halfLifeMs))
      const decayFactor = Math.pow(0.5, elapsed / halfLifeMs)
      const currentStrength = Number(r.strength) || 0.5
      const floor = 0.05
      const calculated = Math.round(currentStrength * decayFactor * 1000) / 1000
      const decayedStrength = Math.max(floor, calculated)

      if (decayedStrength !== currentStrength) {
        let newStatus = 'active'
        if (decayedStrength < 0.15) {
          newStatus = 'dormant'
          dormantCount++
        }
        db.prepare(
          'UPDATE self_traits SET strength = ?, status = ?, updated_at = ? WHERE id = ?'
        ).run(decayedStrength, newStatus, now, r.id)
        recordSyncEvent(db, {
          eventType: 'TRAIT_DECAY',
          sourceNode: identityId,
          payload: {
            id: r.id,
            name: r.name,
            previousStrength: currentStrength,
            strength: decayedStrength,
            previousStatus: r.status,
            status: newStatus,
            updated_at: now,
          },
          timestamp: now,
        })
        decayedCount++
      }
    }

    return { ok: true, decayedCount, dormantCount }
  }

  /**
   * 手动或反思修正已有特质（增强、减弱、更新描述或废止过时习惯）。
   */
  function reviseTrait({
    traitId,
    strengthDelta = 0,
    newDescription = null,
    status = null,
    reason = '',
    endocrineSnapshot = null,
    caller = null,
    now = Date.now(),
  }) {
    const row = db.prepare('SELECT * FROM self_traits WHERE id = ?').get(traitId)
    if (!row) return { ok: false, error: `未找到特质: ${traitId}` }

    if (endocrineSnapshot) {
      const lock = checkEmotionWriteLock({ endocrineSnapshot })
      if (lock.locked) {
        return { ok: false, error: `情绪禁写锁拦截：产生该特质时情绪处于高负荷状态（${lock.reason}），禁止修改 Self_Traits` }
      }
    }

    const isAdmin = caller?.perms?.has('*') || caller?.base === 'admin' || caller?.name === 'system'
    const isAnchor = row.name.startsWith('【底色】') || row.trait_category === TRAIT_CATEGORIES.CORE_INTENT

    if (isAnchor && (status === 'dormant' || status === 'archived')) {
      return { ok: false, error: '底色锚点特质受核心人格保护，不允许置为休眠或归档' }
    }
    if (isAnchor && newDescription && !isAdmin) {
      return { ok: false, error: '权限拦截：普通特质修改禁止篡改受保护核心价值定义' }
    }
    if (newDescription) {
      const g7 = checkG7ValueAlignment({ text: `${row.name} ${newDescription}` })
      if (g7.result === 'G7_FAIL') {
        return { ok: false, error: `G7价值观拦截：特质修改内容含有恶意倾向（${g7.reason}）` }
      }
    }

    let history = []
    try { history = JSON.parse(row.history_json || '[]') } catch {}

    const curStrength = Number(row.strength) || 0.5
    const floor = isAnchor ? 0.35 : 0.05
    const nextStrength = Math.min(1.0, Math.max(floor, Number((curStrength + strengthDelta).toFixed(3))))
    const nextStatus = status || (nextStrength < 0.15 && !isAnchor ? 'dormant' : 'active')
    const nextDesc = newDescription ? String(newDescription).trim().slice(0, 150) : row.description

    history.push({ at: now, delta: strengthDelta, strength: nextStrength, reason: String(reason || '特质修正') })
    history = history.slice(-10)

    db.prepare(`
      UPDATE self_traits
      SET strength = ?, status = ?, description = ?, history_json = ?, updated_at = ?
      WHERE id = ?
    `).run(nextStrength, nextStatus, nextDesc, JSON.stringify(history), now, traitId)

    try {
      recordSyncEvent(db, {
        eventType: 'TRAIT_REVISED',
        sourceNode: identityId,
        payload: { id: traitId, strength: nextStrength, status: nextStatus, reason },
        timestamp: now,
      })
    } catch {}

    return { ok: true, id: traitId, strength: nextStrength, status: nextStatus }
  }

  /**
   * 获取当前生效的活跃特征列表。
   */
  function getActiveTraits({ limit = 5, dimension = null, minStrength = 0.25, about = null } = {}) {
    let sql = "SELECT * FROM self_traits WHERE status = 'active' AND strength >= ?"
    const params = [minStrength]
    if (dimension) {
      sql += ' AND dimension = ?'
      params.push(dimension)
    }
    if (about !== null) {
      sql += " AND (about = ? OR about = '')"
      params.push(about)
    }
    sql += ' ORDER BY strength DESC, evidence_count DESC LIMIT ?'
    params.push(Math.max(1, Math.min(20, limit)))

    const barrier = computeReadBarrier(db)
    return db.prepare(sql).all(...params).filter((trait) => isTraitVisible(trait, barrier))
  }

  /**
   * 将当前活跃特征格式化为注入上下文包的极简提示词文本。
   */
  function formatTraitsForPrompt(traits) {
    if (!traits || traits.length === 0) return ''
    const lines = traits.map(t => t.description || t.name).slice(0, 4)
    return `（你逐渐形成的一些习惯与特质：${lines.join('；')}。自然流露，不刻意强调。）`
  }

  return {
    ensureAnchorTraits,
    upsertTrait,
    applyDecay,
    reviseTrait,
    getActiveTraits,
    formatTraitsForPrompt,
  }
}
