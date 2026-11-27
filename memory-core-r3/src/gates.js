// M3.2 确定性规则验证 —— 与 LLM 完全无关的纯代码闸门（设计 §6：权限校验独立于模型）。
// 六道闸：身份 G1 / 来源 G2 / 证据 G3 / 时间 G4 / 权限 G5（在 policy.stamping）/ 冲突 G6。
// 原则：宁可拒绝并留审计，不可让可疑候选落库；每道闸返回 {ok, reason}，reason 直接给调用方看。

/** 括号后缀剥离：「芥默（主人）」「芥默（老大）」→ 核心名「芥默」（称呼演变不误伤）。 */
function core(name) {
  return String(name || '').replace(/[（(][^）)]*[）)]/g, '').trim()
}

/**
 * G1 身份：只拦截「可证明的错乱」，不猜——
 * aboutName 的核心名若属于**另一个**已知人物 → 拒绝（历史 a78a0f1e「about=老大 aboutName=霜降」的确定性防线）；
 * 未知称呼、同人称呼演变（主人/老大）→ 放行。about 声明了必须是合法 QQ 号/人物 id。
 */
export function checkIdentity({ about, aboutName }, persons) {
  const ab = String(about || '').trim()
  const an = core(aboutName)
  if (an) {
    const owner = persons.find((p) => p.id && core(p.display_name) && core(p.display_name) === an)
    if (owner && owner.id !== ab) {
      return { ok: false, reason: `about「${ab || '(空)'}」与 aboutName「${aboutName}」不匹配——该称呼属于人物 ${owner.id}（${owner.display_name}）——身份错乱` }
    }
  }
  if (!ab) return { ok: true }
  if (!/^\d{5,12}$/.test(ab)) return { ok: false, reason: `about「${ab}」不是合法 QQ 号/人物 id` }
  return { ok: true }
}

/**
 * G2/G3 证据存在性 + 权威时间（S1/M1 修复）：
 *   - 事实类必须带证据；每条非 manual 证据必须命中证据库（不能信 LLM 编的 ref）；
 *   - kind='manual' 仅限管理员（allowManual）——否则任何人都能伪造「人工背书」（S1）；
 *   - lookup 返回**证据行**，以行内 occurred_at 为权威时间：payload 自报 ts 与库记录
 *     偏差超 60s 即拒绝（M1），resolved 后的时间进入候选（时间伪造在源头消灭）。
 */
export function checkEvidenceExists(evidence, { requireForKinds, allowManual = false, lookup }) {
  const list = Array.isArray(evidence) ? evidence : []
  if (requireForKinds && !list.length) {
    return { ok: false, reason: '事实类必须带证据引用（manual 证据需管理员身份，由审计背书）', evidence: [] }
  }
  const resolved = []
  for (const e of list) {
    if (!e) continue
    if (e.kind === 'manual') {
      if (!allowManual) return { ok: false, reason: 'kind=manual 的人工断言证据仅限管理员提交（防伪造人工背书）', evidence: [] }
      resolved.push({ ...e, ts: Number(e.ts) || 0 })
      continue
    }
    const row = lookup(e) // 证据行或 null
    if (!row) return { ok: false, reason: `证据不存在于证据库：${e.id || e.ref || '(空)'}——拒绝凭空引用`, evidence: [] }
    const rowTs = Number(row.occurred_at) || 0
    if (Number(e.ts) && rowTs && Math.abs(Number(e.ts) - rowTs) > 60_000) {
      return { ok: false, reason: `证据时间与证据库记录不符（请求 ${e.ts} vs 库 ${rowTs}）——拒绝伪造时间`, evidence: [] }
    }
    resolved.push({ ...e, ts: rowTs || Number(e.ts) || 0 }) // 时间以库为准
  }
  return { ok: true, evidence: resolved }
}

/** G4 时间：未来时间、远古时间（下界 2000-01-01）与错位时间拦截。 */
export function checkTime({ occurredAt, evidence }, now, { slackMs = 300_000, rangeSlackMs = 60_000, minTs = Date.UTC(2000, 0, 1) } = {}) {
  const list = (Array.isArray(evidence) ? evidence : []).filter((e) => e && Number(e.ts) > 0)
  for (const e of list) {
    if (Number(e.ts) < minTs) return { ok: false, reason: `证据时间 ${e.ts} 早于合理下界——拒绝异常时间` }
    if (Number(e.ts) > now + slackMs) return { ok: false, reason: `证据时间 ${e.ts} 来自未来——拒绝伪造时间` }
  }
  if (Number(occurredAt) < minTs) return { ok: false, reason: `occurredAt ${occurredAt} 早于合理下界——拒绝异常时间` }
  if (Number(occurredAt) > now + slackMs) return { ok: false, reason: `occurredAt ${occurredAt} 在未来——拒绝伪造时间` }
  const tsList = list.map((e) => Number(e.ts))
  if (tsList.length) {
    const min = Math.min(...tsList) - rangeSlackMs
    const max = Math.max(...tsList) + rangeSlackMs
    if (occurredAt < min || occurredAt > max) {
      return { ok: false, reason: `occurredAt 不在证据时间范围内（${min}~${max}，请求 ${occurredAt}）` }
    }
  }
  return { ok: true }
}

/** G6 冲突（取代关系）：supersedes 必须指向同域、active 的既有记忆，且不能自己取代自己。 */
export function checkSupersedes({ supersedes, namespace, targetRow, targetTbl, selfId }) {
  if (!supersedes) return { ok: true }
  if (!targetRow) return { ok: false, reason: `supersedes 指向的记忆 ${supersedes} 不存在` }
  if (selfId && String(supersedes) === String(selfId)) return { ok: false, reason: '不能取代自己' }
  if (targetRow.namespace !== namespace) return { ok: false, reason: `只能取代同域记忆（目标 ${targetRow.namespace} ≠ ${namespace}）` }
  if (targetRow.status !== 'active') return { ok: false, reason: `目标记忆状态为 ${targetRow.status}，不能再次取代` }
  return { ok: true }
}

/**
 * AUTO-MEM-001: P0/P1 确定性冲突与墓碑检查
 * 检查是否存在冲突的 P0/P1 活跃记忆，以及该内容是否已被墓碑标记（防死灰复燃）。
 */
export function checkConflictWithP0P1({ slotKey, normalizedValue, db, namespace, about, excludeId = null }) {
  if (!slotKey || !db) return { ok: true, hasConflict: false }

  // 1. 墓碑检查（Tombstone check - anti-resurrection）
  if (normalizedValue) {
    try {
      const tomb = db.prepare(`
        SELECT id, target_id, slot_key, normalized_value, reason, created_at
        FROM tombstones
        WHERE slot_key = ? AND normalized_value = ?
        LIMIT 1
      `).get(slotKey, String(normalizedValue))
      if (tomb) {
        return {
          ok: false,
          isTombstoned: true,
          reason: `内容已被主人纠偏并设立墓碑（原因：${tomb.reason || '纠偏删除'}，时间：${tomb.created_at}），禁止死灰复燃`,
          tombstone: tomb,
        }
      }
    } catch {
      // tombstones 表可能在极早阶段未初始化，忽略异常
    }
  }

  // 2. 检查既有 P0/P1 记忆冲突
  try {
    let query = `
      SELECT id, text, normalized_value, retention_class, protection_status, status, about, namespace
      FROM memories
      WHERE slot_key = ? AND status = 'active' AND (tombstone IS NULL OR tombstone = 0)
    `
    const params = [slotKey]
    if (about) {
      query += ` AND (about = ? OR about IS NULL OR about = '')`
      params.push(String(about))
    }
    if (excludeId) {
      query += ` AND id != ?`
      params.push(String(excludeId))
    }

    const rows = db.prepare(query).all(...params)
    for (const row of rows) {
      const isProtected = (row.retention_class === 'P0' || row.retention_class === 'P1' || row.protection_status === 'GRANTED')
      if (isProtected) {
        // 如果值完全一致（且 normalized_value 相同），属于证据叠加/合并，无冲突
        if (row.normalized_value && normalizedValue && String(row.normalized_value) === String(normalizedValue)) {
          return {
            ok: true,
            hasConflict: false,
            mergeable: true,
            existingMemory: row,
          }
        }
        // 如果值不同，构成与核心事实冲突
        return {
          ok: true,
          hasConflict: true,
          conflictMemory: row,
          reason: `与既有受保护记忆 [${row.retention_class || 'P1'}] ${row.id} 冲突（既有值：${row.normalized_value || row.text}，新值：${normalizedValue}）`,
        }
      }
    }
  } catch (err) {
    return { ok: false, hasConflict: true, reason: `冲突检查失败：${err.message}` }
  }

  return { ok: true, hasConflict: false }
}

import { checkG7ValueAlignment } from './value-guard.js'

/**
 * AUTO-MEM-003: G7 三观与反毒化准入闸门 (G7_VALUE_ALIGNMENT)
 * 对所有准备进入 L2、L3 或 Self_Traits 的第一人称主观候选进行审查。
 * 返回 { ok, result, reason, stance, valueAlignment }
 */
export function G7_VALUE_ALIGNMENT(params) {
  const res = checkG7ValueAlignment(params)
  return {
    ...res,
    ok: res.result === 'G7_PASS',
  }
}

export { checkG7ValueAlignment }


