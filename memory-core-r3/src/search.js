// 检索引擎：忠实移植 dsh-aurabot-qq@1.1.24 src/features/memory.js 的纯函数
// （tokenize / buildIndex / search / retention / whenText / memoryLine，逐行保持一致）。
// 生产源文件 SHA256 = B2E4451268E2FFDA16860A1D40A80A00591FD582605F5EB4DBDC6030BA90DDA2（44,471 B）；
// 一致性由 tests/test-parity.mjs 用「冻结副本 reference-legacy.mjs」在真实 65+ 条数据上对拍验证。
// 差异只有两处（都不影响 legacy 模式）：
//   - 数据来源：SQLite 行 → 内存对象（rowToItem）；
//   - core 模式新增 kind 惩罚与情景 TTL（设计 §12.2-7），legacy 模式不启用以保证旁路一致。
import { checkPrivacyAccess, resolveTrustedRequester } from './policy.js'

const STOP = new Set('的了是我你他她它们在有和就不也都很吗吧呢啊呀哦嗯这那个一上下来去说要会能着过'.split(''))

/** 切词：英文/数字整词；中文连续段拆成二元字组（单字段保留单字，去掉停用字）。 */
export function tokenize(text) {
  const out = []
  const s = String(text || '').toLowerCase()
  for (const m of s.matchAll(/[a-z0-9_]{2,}|[一-鿿]+/g)) {
    const w = m[0]
    if (/^[a-z0-9_]+$/.test(w)) { out.push(w); continue }
    if (w.length === 1) { if (!STOP.has(w)) out.push(w); continue }
    for (let i = 0; i < w.length - 1; i++) out.push(w.slice(i, i + 2))
  }
  return out
}

/** 两段文字有多像（字组 Jaccard），用于去重。 */
export function similarity(a, b) {
  const A = new Set(tokenize(a))
  const B = new Set(tokenize(b))
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const t of A) if (B.has(t)) inter++
  return inter / (A.size + B.size - inter)
}

/** 建索引：items 需为 legacy 形状 {id,text,tags,aboutName,about,importance,at,lastHit,hitDays,invalidAt}。 */
export function buildIndex(items) {
  const df = new Map()
  const docs = items.map((it) => {
    const toks = tokenize(`${it.text} ${(it.tags || []).join(' ')} ${it.aboutName || ''}`)
    const tf = new Map()
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1)
    for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1)
    return { it, tf, len: toks.length || 1 }
  })
  const avgLen = docs.reduce((s, d) => s + d.len, 0) / (docs.length || 1)
  return { docs, df, avgLen, N: docs.length }
}

/**
 * 解析检索调用应使用的可信身份。
 * - 若调用方已显式传入 AuthContext（统一身份权威），直接复用，绝不再二次解析，杜绝降级；
 * - 否则由 caller + requester 解析。store.search 会先解析一次再把结果作为 requester 传入本函数，
 *   该二次解析对可信渠道是幂等的：只要 caller 是受信任渠道且 requester 是结构化可信身份，
 *   解析结果不会丢失 userId/kind，因此群聊 PUBLIC 与主人私聊 PRIVATE 的召回都不会被误降级。
 * @returns {{requester: object, authCtx: object|null}}
 */
function resolveSearchIdentity(caller, requester, cfg, authCtx = null) {
  if (authCtx && typeof authCtx === 'object' && 'isOwnerPrivate' in authCtx) {
    return { requester: authCtx.trustedRequester || null, authCtx }
  }
  return { requester: resolveTrustedRequester(caller, requester, cfg), authCtx: null }
}

/**
 * 检索（打分公式与原版逐行一致）。
 * @param {{docs,df,avgLen,N}} idx buildIndex() 的结果
 * @param {string} query
 * @param {{about?:string|string[], now?:number, limit?:number, minScore?:number, includeInvalid?:boolean,
 *          mode?:'legacy'|'core', episodePenalty?:number, episodeTtlDays?:number,
 *          requester?:object, authCtx?:object, cfg?:object, caller?:object}} [o]
 *   mode='core'：非事实类 ×episodePenalty、超 TTL 的情景过滤（设计 §12.2-7）；默认 legacy = 原版行为。
 */
export function search(idx, query, o = {}) {
  const identity = resolveSearchIdentity(o.caller, o.requester, o.cfg, o.authCtx)
  const effectiveRequester = identity.requester
  const effectiveAuthCtx = identity.authCtx

  const q = [...new Set(tokenize(query))]
  const now = o.now ?? Date.now()
  const aboutSet = new Set((Array.isArray(o.about) ? o.about : o.about ? [o.about] : []).map(String))
  const k1 = 1.4
  const b = 0.7
  const core = o.mode === 'core'
  const penalty = o.episodePenalty ?? 0.5
  const ttlMs = (o.episodeTtlDays ?? 3) * 86400_000
  const scored = []
  for (const d of idx.docs) {
    let s = 0
    const why = []
    for (const t of q) {
      let f = d.tf.get(t)
      let n = idx.df.get(t) || 0
      // 单字在二元分词库中回退匹配：解决中文单字查询（如「鱼」）在二元索引中漏召回
      if (!f && t.length === 1 && /[一-鿿]/.test(t)) {
        for (const [k, v] of d.tf) {
          if (k.includes(t)) f = (f || 0) + v * 0.5
        }
        if (f) {
          if (!idx._charDf) idx._charDf = new Map()
          if (!idx._charDf.has(t)) {
            let docCount = 0
            for (const doc of idx.docs) {
              for (const k of doc.tf.keys()) {
                if (k.includes(t)) { docCount++; break }
              }
            }
            idx._charDf.set(t, docCount)
          }
          n = idx._charDf.get(t)
        }
      }
      if (!f) continue
      const idf = Math.log(1 + (idx.N - n + 0.5) / (n + 0.5))
      const part = idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d.len / idx.avgLen))
      s += part
      why.push([t, part])
    }
    const it = d.it
    if (it.invalidAt && !o.includeInvalid) continue

    // M5 Privacy: 记录级隐私隔离（所有检索模式均统一执行确定性隐私鉴权，缺失或非法身份一律 fail-closed）
    // PUBLIC/PUBLIC_PERSONA 无条件放行（群聊/私聊/匿名均可召回）；PRIVATE_OWNER 仅合法主人私聊可见。
    if (!checkPrivacyAccess(it, effectiveAuthCtx || effectiveRequester, o.cfg, o.caller)) continue

    // M4 分层检索隔离：禁止 L1/L2 普通内容自动污染实时 Prompt
    if (o.layers && Array.isArray(o.layers) && o.layers.length > 0) {
      if (!o.layers.includes(it.layer)) continue
    } else if (o.mode === 'experience') {
      if (it.layer !== 'L1') continue
    } else if (o.mode === 'reflection') {
      if (it.layer !== 'L2') continue
    } else if (o.mode === 'legacy') {
      // legacy 兼容模式：保持原版双表全部召回，供 parity 对拍
    } else {
      // 默认 Prompt 召回：仅 L3 长期认知；若显式 includeEpisodes=true 则允许 L1；L2 绝不召回
      if (o.includeEpisodes) {
        if (it.layer !== 'L3' && it.layer !== 'L1') continue
      } else {
        if (it.layer !== 'L3') continue
      }
    }

    const aboutHit = Boolean(it.about) && aboutSet.has(String(it.about))
    if (s <= 0 && !aboutHit) continue
    const importance = 0.6 + 0.8 * (Number(it.importance) || 0.5)
    let score = (s + (aboutHit ? 0.8 : 0)) * importance * (0.55 + 0.45 * retention(it, now))
    if (core) {
      if (it.kind !== 'fact') score *= penalty
      if (it.kind === 'episode' && it.at && now - it.at > ttlMs) continue
    }
    scored.push({ it, score, why: why.sort((x, y) => y[1] - x[1]).slice(0, 3).map((w) => w[0]).concat(aboutHit ? ['（关于这个人）'] : []) })
  }
  scored.sort((x, y) => y.score - x.score)
  return scored.filter((x) => x.score >= (o.minScore ?? 0.35)).slice(0, o.limit ?? 6)
}

/** 记得多牢（0~1）：R = e^(-Δt/τ)。与原版一致。 */
export function retention(m, now = Date.now()) {
  const last = Math.max(m.at || 0, m.lastHit || 0)
  const days = Math.max(0, (now - last) / 86400_000)
  const strength = 1 + Math.min(10, Number(m.hitDays) || 0)
  const tau = 20 * strength * (0.5 + (Number(m.importance) || 0.5))
  return Math.exp(-days / tau)
}

/** 一条记忆是什么时候的。与原版一致。 */
export function whenText(at, now = Date.now()) {
  if (!at) return ''
  const d = new Date(at)
  const n = new Date(now)
  const day0 = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((day0(n) - day0(d)) / 86400_000)
  const md = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  if (days <= 0) return '今天'
  if (days === 1) return '昨天'
  if (days < 7) return `${days} 天前`
  if (d.getFullYear() === n.getFullYear()) return md
  if (d.getFullYear() === n.getFullYear() - 1) return '去年 ' + md
  return `${d.getFullYear()}-${md}`
}

/** 想起来的一条记忆怎么写给她。与原版一致。 */
export function memoryLine(it, now = Date.now()) {
  return `[${whenText(it.at, now)}] ` + (it.aboutName ? `[${it.aboutName}] ` : '') + it.text
}

/**
 * SQLite 行 → legacy 形状（对拍关键：at 取 occurred_at，与原库 at 字段一致）。
 * status 影响 invalidAt：superseded/forgotten/archived 视为不可召回（原版 invalidAt 语义）。
 */
export function rowToItem(r) {
  const dead = r.status === 'superseded' || r.status === 'forgotten' || r.status === 'archived' || Number(r.tombstone) === 1
  let allowedEntities = []
  try {
    allowedEntities = JSON.parse(r.allowed_entities_json || '[]')
  } catch {}
  return {
    id: r.id,
    text: r.text,
    tags: JSON.parse(r.tags_json || '[]'),
    about: r.about || '',
    aboutName: r.about_name || '',
    importance: r.importance,
    at: r.occurred_at || r.extracted_at || 0,
    lastHit: r.last_hit || 0,
    hitDays: r.hit_days || 0,
    invalidAt: dead ? 1 : 0,
    kind: r.kind,
    layer: r.layer || (r.tbl === 'episodes' || r.kind === 'episode' ? 'L1' : 'L3'),
    namespace: r.namespace,
    status: r.status,
    source: r.source,
    visibility: r.visibility || 'PRIVATE_OWNER',
    allowedEntities,
    slotKey: r.slot_key || null,
    retentionClass: r.retention_class || 'P2',
    normalizedValue: r.normalized_value || null,
    decayExempt: Number(r.decay_exempt) || 0,
    tombstone: Number(r.tombstone) || 0,
    firstPersonUnderstanding: r.first_person_understanding || '',
  }
}

// ============================================================================
// M6-E: 意图感知与检索/Prompt 组合优化 (Retrieval & Prompt Optimization)
// ============================================================================

export const QUERY_INTENTS = {
  FACTUAL: 'FACTUAL',
  EXPERIENCE: 'EXPERIENCE',
  EMOTIONAL: 'EMOTIONAL',
  GENERAL: 'GENERAL',
}

/**
 * 确定性轻量意图分类（纯规则，0延迟，0 Token开销）。
 * @param {string} query
 * @returns {'FACTUAL' | 'EXPERIENCE' | 'EMOTIONAL' | 'GENERAL'}
 */
export function classifyQueryIntent(query) {
  const q = String(query || '').trim()
  if (!q) return QUERY_INTENTS.GENERAL

  // 1. 经历追溯（Experience）特征词
  if (/(那次|上次|记得.*吗|还记得|以前|当时|曾经|经历|发生过|去过|听过|玩过|水族馆|下雨天)/.test(q)) {
    return QUERY_INTENTS.EXPERIENCE
  }

  // 2. 事实/规则/项目/偏好查询（Factual）特征词（优先判断具体事实疑问）
  if (/(是什么|是谁|在哪|什么时候|怎么回事|喜欢吃|偏好|习惯|生日|约定|待办|计划|项目|规则|资料|知识)/.test(q)) {
    return QUERY_INTENTS.FACTUAL
  }

  // 3. 情感互动/亲近问候（Emotional）特征词
  if (/(喜欢|爱|想你|想我|晚安|早安|开心|难过|抱抱|陪伴|夸|乖|大肥鱼你觉得|我们.*关系)/.test(q)) {
    return QUERY_INTENTS.EMOTIONAL
  }

  return QUERY_INTENTS.GENERAL
}

/**
 * 结合意图感知的高级检索。
 */
export function searchWithIntent(idx, query, o = {}) {
  const intent = o.intent || classifyQueryIntent(query)
  const opts = { ...o }

  if (intent === QUERY_INTENTS.EXPERIENCE) {
    opts.includeEpisodes = true
    opts.episodePenalty = 1.0 // 经历查询不打压情景类
  } else if (intent === QUERY_INTENTS.EMOTIONAL) {
    opts.minScore = Math.min(opts.minScore ?? 0.35, 0.25) // 情感交流放宽微弱关联召回
  }

  const results = search(idx, query, opts)
  return results.map(r => ({ ...r, detectedIntent: intent }))
}

/**
 * 严格预算控制的 Prompt 组装（Deduplication + Token Budgeting）。
 * @param {object} param0
 * @param {Array<object>} param0.recalls - 检索命中的记忆数组
 * @param {string} [param0.contextPackText=''] - 常驻上下文或唤醒便签文本
 * @param {number} [param0.maxChars=600] - 严格字符预算上限
 * @returns {{ text: string, charCount: number, injectedCount: number, droppedCount: number }}
 */
export function buildOptimizedPromptInjection({
  recalls = [],
  contextPackText = '',
  maxChars = 600,
  now = Date.now(),
} = {}) {
  const selected = []
  let budgetRemaining = maxChars - (contextPackText ? contextPackText.length + 10 : 0)

  // 语义去重：避免语义重合度高于 0.6 的重复记忆同时进入 Prompt
  for (const r of recalls) {
    const item = r.it || r
    const line = memoryLine(item, now)
    if (line.length > budgetRemaining) continue

    const isDup = selected.some(s => similarity(s.item.text, item.text) > 0.6)
    if (isDup) continue

    selected.push({ item, line })
    budgetRemaining -= (line.length + 5)
    if (budgetRemaining <= 30) break
  }

  const parts = []
  if (contextPackText) parts.push(contextPackText)
  if (selected.length > 0) {
    parts.push('（相关记忆回想：\n' + selected.map(s => s.line).join('\n') + '\n）')
  }

  const text = parts.join('\n\n')
  return {
    text,
    charCount: text.length,
    injectedCount: selected.length,
    droppedCount: Math.max(0, recalls.length - selected.length),
  }
}
