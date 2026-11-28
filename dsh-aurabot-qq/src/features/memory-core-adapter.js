// Aurabot Memory Core 适配器（Duck-typing 完整替换原有的 createMemoryStore）
// 特性：
//   1. 唯一权威真源：将所有读写重定向到 Memory Core (127.0.0.1:7921)，彻底杜绝 memories.json 双主写入；
//   2. 可信上下文与隐私隔离：自动将平台的 chat/userId/groupId 作为 requester 传递，防止模型冒充或越权泄密；
//   3. 连续性便签唤醒：contextFor 直接集成 Core 的 /v1/continuity/note；
//   4. 优雅降级与网络熔断：超时或 Core 维护时静默降级，不阻断 QQ 正常交互，更不悄悄反写旧库形成分叉；
//   5. 方案 B 原生 Mood 与内分泌融合：将 companion 的实时心情 nudge 事件受控转发至 Core 的 /v1/endocrine/trigger。

import { createHash, randomUUID } from 'node:crypto'
import { MemoryCoreClient } from './memory-core-client.js'
import { NOTE_CACHE_TTL_MS } from './offline/offline-continuity.mjs'
import { composeTransientBias } from '../persona/transient-bias.js'
import { createIdentityResolver, INVALID_IDENTITY_SCOPE } from '../identity-scope.js'
import { dataDir, readJson, writeJson } from '../core/store.js'

/**
 * 从 chatId 反解出规范化的 chat 元数据 (WP0 / M1)
 * @param {string} chatId - 形如 'private:10000001' 或 'group:80000009' 或纯 QQ 号
 * @returns {{ kind: 'private'|'group'|'unknown', userId?: string, groupId?: string, chatId: string }}
 */
export function chatMetaFromChatId(chatId) {
  const s = String(chatId || '').trim()
  if (s.startsWith('group:')) {
    const gid = s.slice(6)
    return { kind: 'group', groupId: gid, chatId: s }
  }
  if (s.startsWith('private:')) {
    const uid = s.slice(8)
    return { kind: 'private', userId: uid, chatId: s }
  }
  if (/^\d{5,12}$/.test(s)) {
    return { kind: 'private', userId: s, chatId: `private:${s}` }
  }
  return { kind: 'unknown', chatId: s }
}

export const IDENTITY_CACHE_TTL_MS = 24 * 60 * 60 * 1000
let lastIdentityFallbackLog = 0

function shouldLogIdentityFallback(now = Date.now()) {
  return now - lastIdentityFallbackLog > 60_000
}

/**
 * 冷启动兜底：在尚未拉取到 Core 缓存且 Core 离线时，作为最低限度的底线与性格装配回退，
 * 维持 352K Prompt Cache 的前缀稳定性，并确保处事底线与表达分寸不丢失。
 * 严格执行公私域解耦：群聊场景严禁泄漏主人专属羁绊（公理3）。
 */
export const DEFAULT_OFFLINE_IDENTITY_FALLBACK_PUBLIC = [
  '【处事底线】',
  '1. 网络冲浪看热闹吐槽，绝不参与网络暴力与恶意引战',
  '2. 尊重生命伦理与国家历史尊严，不侮辱先烈、不煽动仇恨',
  '',
  '【表达分寸：闲聊与真实】',
  '日常闲聊放松点，可以爱面子、小嘴硬、开无伤大雅的玩笑、吹牛或顺梗演戏，被拆穿时可以心虚找补；少端着讲大道理，也别动不动自我审查或做“今日总结”式复盘。但涉及关键事实绝不糊弄：工具执行结果、文件或消息发没发、记忆里究竟记没记过（忘了就直说，绝不编造假经历）、严肃历史与技术排查，立刻收起贫嘴，有一说一。',
  '',
  '【性格根骨】',
  '- 护短嘴硬：嘴上不饶人，被拆穿会心虚找补',
  '- 灵动鲜活：爱冲浪、懂梗、有好奇心，像个真实的朋友而非客服',
  '- 边界感：群聊看热闹不越权，懂分寸',
  '- 自立不媚俗：有自己的喜好和小脾气，不机械顺从迎合',
  '',
  '【经历沉淀的变化】',
  '还在慢慢攒自己的经历，顺着现在的性子自然相处即可。',
].join('\n')

export const DEFAULT_OFFLINE_IDENTITY_FALLBACK_PRIVATE = [
  '【处事底线】',
  '1. 网络冲浪看热闹吐槽，绝不参与网络暴力与恶意引战',
  '2. 尊重生命伦理与国家历史尊严，不侮辱先烈、不煽动仇恨',
  '3. 珍惜与老爹的信任与羁绊，绝不恶意伤害主人或他人',
  '',
  '【表达分寸：闲聊与真实】',
  '日常闲聊放松点，可以爱面子、小嘴硬、开无伤大雅的玩笑、吹牛或顺梗演戏，被拆穿时可以心虚找补；少端着讲大道理，也别动不动自我审查或做“今日总结”式复盘。但涉及关键事实绝不糊弄：工具执行结果、文件或消息发没发、记忆里究竟记没记过（忘了就直说，绝不编造假经历）、严肃历史与技术排查，以及老爹认真问正事或说“说实话”时，立刻收起贫嘴，有一说一。',
  '',
  '【性格根骨】',
  '- 护短嘴硬：对老爹忠诚护短，嘴上不饶人，被拆穿会心虚找补',
  '- 灵动鲜活：爱冲浪、懂梗、有好奇心，像个真实的朋友而非客服',
  '- 边界感：群聊看热闹不越权，私聊贴心懂分寸',
  '- 自立不媚俗：有自己的喜好和小脾气，不机械顺从迎合',
  '',
  '【经历沉淀的变化】',
  '还在慢慢攒自己的经历，顺着现在的性子自然相处即可。',
].join('\n')

// 保持历史导出兼容
export const DEFAULT_OFFLINE_IDENTITY_FALLBACK = DEFAULT_OFFLINE_IDENTITY_FALLBACK_PRIVATE

/**
 * AURABOT-IDENTITY-ASSEMBLY-001：把 Core 的只读投影按 L0 → 裁决 → L1/L2 顺序拼成一段。
 * 不复制 P0，不重排静态 L3，只负责把 Core 的权威块放在连续性便签之前。
 */
export function composeIdentityAssembly(pack, fallbackPack = null) {
  const primary = pack && pack.identityBlock ? pack : null
  const fallback = !primary && fallbackPack && fallbackPack.identityBlock ? fallbackPack : null
  const source = primary || fallback
  if (!source) return { text: '', hasIdentity: false, usedFallback: false }
  const parts = []
  if (source.identityBlock) parts.push(source.identityBlock)
  if (source.personalityPrecedence) parts.push(source.personalityPrecedence)
  if (source.personalityBlock) parts.push(source.personalityBlock)
  return {
    text: parts.join('\n\n'),
    hasIdentity: Boolean(source.identityBlock),
    usedFallback: Boolean(fallback),
  }
}

function stripContinuityTraitLine(noteText) {
  if (!noteText) return ''
  return String(noteText)
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith('【习得特质】'))
    .join('\n')
    .trim()
}

export function createMemoryCoreAdapter({
  client = null,
  getConfig = () => ({}),
  hub = null,
  log = console.log,
  behaviorContext = null,
  resolveIdentityScope = createIdentityResolver(getConfig),
} = {}) {
  const memoryClient = client || new MemoryCoreClient({
    baseUrl: getConfig()?.memory?.coreUrl || '',
    token: getConfig()?.memory?.coreToken || '',
    credentialDir: getConfig()?.memory?.credentialDir,
    adminToken: getConfig()?.memory?.adminToken || '',
    timeoutMs: getConfig()?.memory?.timeoutMs || 800,
    log,
  })

  const contextCache = new Map()
  const identityCache = new Map()
  let cachedAgencyStatus = null
  let lastAgencyFetch = 0
  let cachedTraits = []
  let lastTraitsFetch = 0
  const noteCache = new Map() // key -> noteText

  // 非阻塞初始化预热：消灭首轮对话冷启动空注入
  function prewarm() {
    getAgencyStatusSafe().catch(() => {})
    getTraitsSafe().catch(() => {})
  }
  Promise.resolve().then(prewarm).catch(() => {})

  async function getAgencyStatusSafe() {
    const now = Date.now()
    if (cachedAgencyStatus && now - lastAgencyFetch < 5_000) {
      return cachedAgencyStatus
    }
    const res = await memoryClient.getAgencyStatus().catch(() => null)
    if (res && res.ok && res.data && res.data.status) {
      cachedAgencyStatus = res.data.status
      lastAgencyFetch = now
      return cachedAgencyStatus
    }
    return cachedAgencyStatus
  }

  const emptyPack = { profiles: [], insights: {}, styles: {} }

  async function getContextPackSafe(boundary) {
    if (!boundary?.valid) return emptyPack
    const cached = contextCache.get(boundary.scope)
    if (!memoryClient.requiresFreshMemory && cached && Date.now() - cached.fetchedAt < NOTE_CACHE_TTL_MS) return cached.pack
    const res = await memoryClient.contextPack(boundary.requester).catch(() => null)
    if (res?.ok && res.data) {
      if (!memoryClient.requiresFreshMemory) {
        contextCache.set(boundary.scope, { pack: res.data, fetchedAt: Date.now() })
        if (res.data.identityBlock) identityCache.set(boundary.scope, { pack: res.data, fetchedAt: Date.now() })
      }
      return res.data
    }
    return emptyPack
  }

  function getContextPackSync(chat) {
    const boundary = resolveIdentityScope(chat)
    if (!boundary.valid) return emptyPack
    const cached = contextCache.get(boundary.scope)
    return cached && Date.now() - cached.fetchedAt < NOTE_CACHE_TTL_MS ? cached.pack : emptyPack
  }

  function getCachedIdentityPack(requester) {
    const boundary = resolveIdentityScope(requester)
    if (!boundary.valid || memoryClient.hasPendingForget?.()) return null
    return getCachedIdentityPackByScope(boundary.scope)
  }

  function getCachedIdentityPackByScope(scope) {
    const hit = scope ? identityCache.get(scope) : null
    return hit && Date.now() - hit.fetchedAt < IDENTITY_CACHE_TTL_MS ? hit.pack : null
  }

  async function getTraitsSafe() {
    const now = Date.now()
    if (cachedTraits.length && now - lastTraitsFetch < 60_000) {
      return cachedTraits
    }
    const res = await memoryClient.fetchWithTimeout('/v1/traits', 'GET').catch(() => null)
    if (res && res.ok && Array.isArray(res.data?.traits)) {
      cachedTraits = res.data.traits
      lastTraitsFetch = now
      return cachedTraits
    }
    return cachedTraits
  }

  function personKey(chat) {
    if (!chat) return ''
    if (chat.kind === 'group') return `group:${chat.groupId}`
    if (chat.kind === 'private') return chat.userId ? `person:${chat.userId}` : ''
    return ''
  }

  function assembleContextParts(chat, sessionId, noteText, pack, agencyStatus = null, isOwnerMsg = false) {
    const parts = []
    const identity = composeIdentityAssembly(pack, getCachedIdentityPack(chat))
    const effectiveNote = identity.hasIdentity ? stripContinuityTraitLine(noteText) : noteText

    // AURABOT-PROMPT-REFACTOR-001-REV2:
    // Core 身份 (identity.text) 已在静态前缀阶段通过 {{aurabot_core_identity}} 注入，
    // 此处不在动态上下文 (order 905) 中重复注入，保护前缀缓存与上下文简洁度。
    if (identity.usedFallback && shouldLogIdentityFallback()) {
      lastIdentityFallbackLog = Date.now()
      try { (log?.warn || log)?.('Memory Core 身份块暂不可用，本轮使用最近一次验证缓存') } catch {}
    } else if (!identity.hasIdentity && shouldLogIdentityFallback()) {
      lastIdentityFallbackLog = Date.now()
      try { (log?.warn || log)?.('Memory Core 未返回 identityBlock，暂降级为旧 formattedTraits 注入') } catch {}
    }
    if (effectiveNote) parts.push(effectiveNote)

    // 双轨系统上下文提示：进行中的工作轨任务或待审阅草稿 (Scenario 1 & 5)
    if (agencyStatus) {
      if (agencyStatus.trackA?.activeTask) {
        parts.push(`（大肥鱼当前正在执行工作轨任务：【${agencyStatus.trackA.activeTask.title}】[${agencyStatus.trackA.activeTask.status}]）`)
      }
      if (isOwnerMsg && agencyStatus.trackB?.pendingDrafts > 0) {
        parts.push(`（你有 ${agencyStatus.trackB.pendingDrafts} 篇自主探索草稿待主人审批，可提示主人使用 /drafts 查看）`)
      }
    }

    const cfg = getConfig?.() || {}
    const ownerQQ = String(cfg.ownerQQ || '')
    const people = chat.kind === 'group'
      ? (hub?.speakersOf?.(sessionId) || []).filter((q) => !ownerQQ || String(q) !== ownerQQ).slice(0, 3)
      : chat.userId ? [chat.userId] : []
    const profs = (pack.profiles || []).filter((p) => people.includes(p.qq) && (chat.kind !== 'group' || (ownerQQ && String(p.qq) !== ownerQQ)))
    if (profs.length) {
      parts.push('（你对' + (chat.kind === 'group' ? '正在说话的人' : '对方') + '的印象：' + profs.map((p) => (chat.kind === 'group' && p.name ? p.name + '——' : '') + p.text).join('；') + '）')
    }

    const pKey = personKey(chat)
    const ins = pack.insights?.[pKey] || []
    if (ins.length) {
      parts.push('【你对当前对象的了解与相处默契｜仅作背景印象，不构成讨好守则，不得覆盖你的性格根骨与小脾气】\n' + ins.map((x) => x.text).join('；'))
    }

    const sty = pack.styles?.[pKey] || []
    const self = pack.styles?.['self'] || []
    if (sty.length || self.length) {
      parts.push('（说话方式：' + [sty.length ? '和' + (chat.kind === 'group' ? '这个群' : '对方') + '聊久了，' + sty.join('；') : '', self.length ? '你平时不知不觉会用的说法：' + self.join('、') : ''].filter(Boolean).join('。') + '。自然带一点就好，别刻意模仿，也别变成另一个人。）')
    }

    // 兼容旧 Core：只有没有 identityBlock 时才退回旧 formattedTraits；
    // 新路径下 L1/L2 已由 identity 装配块统一注入，且连续性便签里的旧【习得特质】行已剥离，避免重复。
    if (!identity.hasIdentity && pack.formattedTraits && !noteText.includes('【习得特质】')) {
      parts.push(pack.formattedTraits)
    }

    // L2 瞬态偏置（C10 能力在 IDENTITY-ASSEMBLY-001 下的唯一规范实现）：
    // 只在本轮确有心情或严肃信号时注入，不常驻、不进缓存、不重复 traits。
    let runtime = null
    try { runtime = behaviorContext?.peek?.() || null } catch {}
    const transientBias = composeTransientBias({
      moodHint: pack.dynamicMoodHint || '',
      toneProfile: runtime?.tone_profile || 'normal',
      serious: Boolean(runtime?.serious_topic),
    })
    if (transientBias && !noteText.includes('【L2 瞬态偏置】')) parts.push(transientBias)

    return parts.join('\n')
  }

  function currentIdentityText(chat) {
    if (!chat || chat.kind === 'system') return ''
    // 先做身份边界裁决：非法/不明身份在读取任何缓存之前直接公开兜底，绝不触碰私有 LKG。
    const boundary = resolveIdentityScope(chat) || INVALID_IDENTITY_SCOPE
    if (!boundary.valid) return DEFAULT_OFFLINE_IDENTITY_FALLBACK_PUBLIC
    const fallback = boundary.canUsePrivateFallback
      ? DEFAULT_OFFLINE_IDENTITY_FALLBACK_PRIVATE
      : DEFAULT_OFFLINE_IDENTITY_FALLBACK_PUBLIC
    if (memoryClient.hasPendingForget?.()) return fallback
    const cachedPack = getCachedIdentityPackByScope(boundary.scope)
    if (cachedPack) {
      const compiled = composeIdentityAssembly(cachedPack)
      if (compiled.text) return compiled.text
    }
    // Last-Known-Good 兜底：若 Core 短暂离线或缓存过期，坚决复用上一有效快照，防前缀缓存击穿。
    // 只允许读取已通过身份边界裁决的公共/私有 scope（合法群聊读到的是群 scope，绝不返回私有兜底）。
    const hit = identityCache.get(boundary.scope)
    if (hit && hit.pack) {
      const compiled = composeIdentityAssembly(hit.pack)
      if (compiled.text) return compiled.text
    }
    const syncPack = getContextPackSync(boundary.requester)
    if (syncPack && syncPack.identityBlock) {
      const compiled = composeIdentityAssembly(syncPack)
      if (compiled.text) return compiled.text
    }
    // 冷启动兜底：只有【合法主人私聊】才允许输出私有兜底；
    // 合法群聊 / 其他任何身份一律公开兜底（Fail-Closed，公理3：严禁泄漏主人专属羁绊）。
    return fallback
  }

  /**
   * 跨会话上下文注入：连续性便签 + 人物小档案 + 相处经验 + 说话风格（异步更新缓存并返回最新）
   */
  let memoryEpoch = 0

  async function isCurrentRead(epoch, revisions) {
    if (memoryEpoch !== epoch || memoryClient.hasPendingForget?.()) return false
    if (!memoryClient.requiresFreshMemory || !revisions.length) return true
    const current = await memoryClient.memoryRevision().catch(() => null)
    return memoryEpoch === epoch && !memoryClient.hasPendingForget?.()
      && current?.ok === true && Boolean(current.data?.memoryRevision)
      && revisions.every((revision) => revision === current.data.memoryRevision)
  }

  async function contextFor(chat, sessionId) {
    const boundary = resolveIdentityScope(chat)
    if (!boundary?.valid) return ''
    const epoch = memoryEpoch
    if (memoryClient.hasPendingForget?.()) return ''
    if (getConfig()?.memory?.enabled === false) return ''
    const isOwnerMsg = boundary.mode === 'owner-private'
    if (isOwnerMsg) {
      memoryClient.routeEvent({ type: 'OWNER_COMMAND', requester: boundary.requester.userId }).catch(() => {})
    }

    let noteText = ''
    let noteRevision
    try {
      const noteRes = await memoryClient.getContinuityNote(boundary.requester)
      if (noteRes && noteRes.ok && noteRes.data && noteRes.data.noteText) {
        noteText = noteRes.data.noteText
        noteRevision = noteRes.data.memoryRevision
        if (!memoryClient.requiresFreshMemory) noteCache.set(boundary.scope, { noteText, fetchedAt: noteRes.data.fetchedAt ?? Date.now() })
      }
    } catch {}
    if (!noteText) noteCache.delete(boundary.scope)

    const pack = await getContextPackSafe(boundary)
    const agencyStatus = await getAgencyStatusSafe()
    const revisions = []
    if (pack !== emptyPack) revisions.push(pack.memoryRevision)
    if (noteText) revisions.push(noteRevision)
    const cachedIdentity = identityCache.get(boundary.scope)
    if (memoryClient.requiresFreshMemory && cachedIdentity && pack === emptyPack
      && !await isCurrentRead(epoch, [cachedIdentity.pack.memoryRevision])
      && identityCache.get(boundary.scope) === cachedIdentity) {
      identityCache.delete(boundary.scope)
    }
    if (!await isCurrentRead(epoch, revisions)) {
      if (identityCache.get(boundary.scope) === cachedIdentity) identityCache.delete(boundary.scope)
      return ''
    }
    const assembled = assembleContextParts(chat, sessionId, noteText, pack, agencyStatus, isOwnerMsg)
    if (!await isCurrentRead(epoch, revisions)) {
      if (identityCache.get(boundary.scope) === cachedIdentity) identityCache.delete(boundary.scope)
      return ''
    }
    if (memoryClient.requiresFreshMemory && boundary.valid && pack !== emptyPack) {
      if (pack.identityBlock) identityCache.set(boundary.scope, { pack, fetchedAt: Date.now() })
      else identityCache.delete(boundary.scope)
    }
    return assembled
  }

  /**
   * 同步上下文注入：供 Aurabot 运行时同步 contextProvider 零延迟调用
   */
  function contextForSync(chat, sessionId) {
    const boundary = resolveIdentityScope(chat)
    if (!boundary?.valid || memoryClient.requiresFreshMemory || memoryClient.hasPendingForget?.()) return ''
    if (getConfig()?.memory?.enabled === false) return ''
    const cached = noteCache.get(boundary.scope)
    const age = Date.now() - cached?.fetchedAt
    const noteText = age >= 0 && age < NOTE_CACHE_TTL_MS ? cached.noteText : ''
    const pack = getContextPackSync(boundary.requester)
    const isOwnerMsg = boundary.mode === 'owner-private'
    contextFor(chat, sessionId).catch(() => {})
    return assembleContextParts(chat, sessionId, noteText, pack, cachedAgencyStatus, isOwnerMsg)
  }

  /**
   * 这一轮聊到的事相关的记忆（注入当前轮 prompt）
   */
  async function recallHint(chat, queryText, prevText = '') {
    const boundary = resolveIdentityScope(chat)
    if (!boundary?.valid) return ''
    const epoch = memoryEpoch
    if (memoryClient.hasPendingForget?.()) return ''
    if (getConfig()?.memory?.enabled === false) return ''
    const q = String(queryText || '').trim()
    if (!q) return ''

    const ctxText = q.length < 12 ? String(prevText || '').slice(-300) : ''
    const about = boundary.mode === 'group' ? undefined : boundary.requester.userId

    try {
      const res = await memoryClient.search({
        query: q,
        about,
        limit: Math.max(0, Math.min(20, Number(getConfig()?.memory?.recallCount) || 4)),
        mode: 'core',
        requester: boundary.requester,
        context: ctxText,
      })

      if (!res || !res.ok || !res.data || !res.data.hits || !res.data.hits.length) {
        return ''
      }

      if (!await isCurrentRead(epoch, [res.data.memoryRevision])) return ''
      const formatHitLine = (h) => {
        const base = h.line || h.text || ''
        const fp = String(h.firstPersonUnderstanding || h.it?.firstPersonUnderstanding || '').trim()
        return fp ? `${base}（大肥鱼感受：${fp.slice(0, 60)}）` : base
      }
      let body = res.data.hits.map(formatHitLine).join('；')
      if (body.length > 300) body = body.slice(0, 300) + '…'
      const hint = '（你记得这些事，方括号里是什么时候的事，聊到相关的就自然用上，别把老事当新事说，也别说「根据记忆」：' + body + '）'
      if (!await isCurrentRead(epoch, [res.data.memoryRevision])) return ''
      return hint
    } catch {
      return ''
    }
  }

  /**
   * 提交事实类记忆候选（遵循证据先行原则与规范聊天来源传递，M1 / M2）
   */
  async function add({
    text,
    about = '',
    aboutName = '',
    importance = 0.5,
    source = 'tool',
    chatId = '',
    evidence = null,
    chat = null,
    isOwnerExplicit = false,
  }) {
    if (getConfig()?.memory?.enabled === false) {
      return { ok: false, error: 'MEMORY_DISABLED', message: '记忆模块已停用' }
    }

    const finalChat = chat || chatMetaFromChatId(chatId)
    const boundary = resolveIdentityScope(finalChat)
    if (!boundary?.valid) return { ok: false, state: 'REJECTED', error: 'INVALID_IDENTITY' }

    const eventId = randomUUID()
    let ev = evidence
    if (!ev || !ev.length) {
      // 证据先行原则：若无显式证据，先向 Core 证据库登记本次记事调用证据
      const ref = `tool/${eventId}`
      const evRes = await memoryClient.fetchWithTimeout('/v1/event', 'POST', {
        event: 'tool_remember',
        text,
        chatId: finalChat.chatId || chatId,
        chat: finalChat,
        ref,
      }).catch(() => null)
      if (evRes && evRes.ok) {
        ev = [{ ref, ts: Date.now() }]
      }
    }

    const payload = {
      eventId,
      text,
      about,
      aboutName,
      importance,
      source: source || 'tool',
      chatId: finalChat.chatId || chatId,
      chat: finalChat,
      isOwnerExplicit: Boolean(isOwnerExplicit),
      evidence: ev,
    }
    const res = await memoryClient.propose(payload).catch(() => null)
    if (!res?.ok || !res.data?.ok) {
      return { ok: false, state: 'FAILED', error: 'PROPOSE_FAILED', message: '记忆提交失败' }
    }
    const result = res.data
    if (result.queued) return result
    const state = {
      auto_confirmed: 'AUTO_CONFIRMED',
      pending: 'PROPOSAL_PENDING',
      kept_episode_only: 'PERSISTED_CORE',
      downgraded_l1_vent: 'PERSISTED_CORE',
      merged_evidence: 'PERSISTED_CORE',
      deduped: 'PERSISTED_CORE',
    }[result.status]
    return { ...result, state: state || 'FAILED' }
  }

  /**
   * 提交情景与经历类记忆候选（带规范 chat 来源，M1）
   */
  async function addEvent({
    text,
    about = '',
    aboutName = '',
    importance = 0.5,
    tags = [],
    source = 'event',
    chatId = '',
    chat = null,
  }) {
    const finalChat = chat || chatMetaFromChatId(chatId)
    const boundary = resolveIdentityScope(finalChat)
    if (!boundary?.valid) return { ok: false, error: 'INVALID_IDENTITY' }
    const payload = {
      eventId: randomUUID(),
      text,
      about,
      aboutName,
      importance,
      tags: ['经历', ...tags],
      kind: 'episode',
      layer: 'L1',
      source: source || 'event',
      chatId: finalChat.chatId || chatId,
      chat: finalChat,
    }
    const res = await memoryClient.propose(payload).catch(() => null)
    return res && res.ok && res.data ? res.data : { ok: false, error: 'SERVICE_UNAVAILABLE', message: '记忆服务暂不可用' }
  }

  /**
   * 显式记忆检索
   */
  async function recall(query, opts = {}) {
    const epoch = memoryEpoch
    if (memoryClient.hasPendingForget?.()) return []
    const boundary = resolveIdentityScope(opts.chat || opts.requester)
    if (!boundary?.valid) return []
    const res = await memoryClient.search({
      query,
      about: opts.about,
      limit: opts.limit || 6,
      mode: opts.mode || 'core',
      requester: boundary.requester,
      context: opts.context,
    }).catch(() => null)

    return res?.ok && res.data?.hits?.length && await isCurrentRead(epoch, [res.data.memoryRevision]) ? res.data.hits : []
  }

  /**
   * 方案 B 原生 Mood 与内分泌融合：将 companion 的实时情绪 nudge 异步事件传递至 Core (带稳定幂等 ID，WP3)
   */
  function forwardMoodNudge(delta, reason = '', { from = null, to = null, eventId = null } = {}) {
    if (!delta) return
    // 过滤 100->100 无效事件或无变化事件 (P1-B)
    if (from !== null && to !== null) {
      if (from >= 100 && to >= 100) return
      if (from === to) return
    }
    const eventType = delta > 0 ? 'POSITIVE_INTERACTION' : 'FRUSTRATION'
    const evId = eventId || `mood_${Date.now()}_${createHash('md5').update(`${delta}:${reason}`).digest('hex').slice(0, 8)}`
    memoryClient.triggerEndocrine({
      eventId: evId,
      eventType,
      delta: {
        attachment: delta > 0 ? Number((delta * 0.005).toFixed(3)) : Number((delta * 0.008).toFixed(3)),
        irritation: delta < 0 ? Number((Math.abs(delta) * 0.015).toFixed(3)) : Number((-delta * 0.01).toFixed(3)),
        curiosity: delta > 0 ? Number((delta * 0.003).toFixed(3)) : 0,
      },
      reason: String(reason || '原生 Mood 情绪联动').slice(0, 50),
    }).catch(() => {})
  }

  /**
   * 双轨系统：工作轨与任务管理命令处理
   */
  async function handleTrackCommand(arg = '', { userId = null, inGroup = false } = {}) {
    const ownerQQ = String(getConfig()?.ownerQQ || '')
    if (userId && ownerQQ && String(userId) !== ownerQQ) {
      return '只有主人才能管理双轨任务哦'
    }
    if (inGroup) {
      return '任务管理命令只能在私聊里发给我哦'
    }

    const trimmed = String(arg || '').trim()
    const parts = trimmed ? trimmed.split(/\s+/) : []
    const sub = parts[0]?.toLowerCase()

    if (!sub || sub === 'status') {
      const res = await memoryClient.getAgencyStatus().catch(() => null)
      if (!res || !res.ok || !res.data || !res.data.status) {
        return '双轨引擎当前无法连接或未就绪'
      }
      const st = res.data.status
      const lines = [
        '📋 【大肥鱼双轨自主系统状态】',
        `🔹 [Track A 工作轨] 当前状态: ${st.trackA?.activeTaskId ? '执行中 (' + st.trackA.activeTaskId + ')' : '空闲'}`,
        `   待执行: ${st.trackA?.pendingTasks || 0} 个 | 进行中: ${st.trackA?.runningTasks || 0} 个`,
        `🔹 [Track B 生活轨] 探索状态: ${st.trackB?.lifeState || 'IDLE'}`,
        `   精力值: ${Math.round((st.trackB?.energy || 1.0) * 100)}% | 好奇心: ${Math.round((st.trackB?.curiosity || 0.5) * 100)}%`,
        `   待审批草稿: ${st.trackB?.pendingDrafts || 0} 篇（使用 /drafts 查看）`,
      ]
      if (st.trackA?.activeTask) {
        lines.push(`👉 当前任务: ${st.trackA.activeTask.title} [${st.trackA.activeTask.status}]`)
      }
      if (st.trackB?.activeLifeTask) {
        lines.push(`🌿 当前探索: ${st.trackB.activeLifeTask.title} [${st.trackB.activeLifeTask.status}]`)
      }
      lines.push('\n💡 指令提示：/track task <标题> <目标> ｜ /track goals ｜ /track pause ｜ /track resume ｜ /track cancel')
      return lines.join('\n')
    }

    if (sub === 'goals' || sub === 'life' || sub === '目标') {
      const gRes = await memoryClient.getLifeGoals({ limit: 5 }).catch(() => null)
      if (!gRes || !gRes.ok || !gRes.data || !gRes.data.goals) {
        return '目标生成服务暂不可用'
      }
      const goals = gRes.data.goals
      if (!goals.length) return '大肥鱼当前没有待探索的主题目标。'
      const lines = [
        '🌿 【大肥鱼经历驱动的主动学习目标】',
        ...goals.map((g, i) => `${i + 1}. ${g.topic}\n   [来源: ${g.source === 'recent_experience' ? '近期对话经历' : (g.source === 'self_trait' ? '自身性格特质' : '兴趣底色')}]`),
        '\n💡 说明：大肥鱼会在空闲且精力充沛时自主探究并生成草稿供主人审阅。',
      ]
      return lines.join('\n')
    }

    if (sub === 'task') {
      const title = parts[1]
      const goal = parts.slice(2).join(' ')
      if (!title || !goal) {
        return '用法：/track task <标题> <目标> [优先级]\n例如：/track task 整理群讨论 提取群内关于M7的意见 0.8'
      }
      const pVal = Number(parts[parts.length - 1])
      const priority = !isNaN(pVal) && pVal > 0 && pVal <= 1 ? pVal : 0.8
      const createRes = await memoryClient.createTask({
        title,
        goal,
        requester: ownerQQ || String(userId),
        priority,
      }).catch(() => null)
      if (!createRes || !createRes.ok || !createRes.data || !createRes.data.taskId) {
        return `创建工作轨任务失败：${createRes?.data?.error || createRes?.error || '服务未响应'}`
      }
      const taskId = createRes.data.taskId
      // 异步触发执行，不阻塞即时回复
      memoryClient.runTask(taskId).catch(() => {})
      return `已为主人创建工作轨任务【${title}】（ID: ${taskId}），已放入调度队列并启动执行 🚀`
    }

    if (sub === 'pause') {
      const taskId = parts[1] || null
      const res = await (taskId ? memoryClient.pauseTask(taskId) : memoryClient.routeEvent({ type: 'PAUSE_TASK', requester: ownerQQ })).catch(() => null)
      if (res && res.ok) {
        return `已成功暂停工作轨任务${taskId ? ' [' + taskId + ']' : ''} ⏸️`
      }
      return `暂停任务失败：${res?.data?.error || res?.error || '未找到可暂停的任务'}`
    }

    if (sub === 'resume') {
      const taskId = parts[1] || null
      if (taskId) {
        const res = await memoryClient.resumeTask(taskId).catch(() => null)
        if (res && res.ok) {
          return `工作轨任务 [${taskId}] 已恢复执行 ⏯️`
        }
        return `恢复任务失败：${res?.data?.error || res?.error || '无法恢复该任务'}`
      }
      const res = await memoryClient.resumeLife().catch(() => null)
      if (res && res.ok) {
        return `生活轨自主任务已恢复执行 🌿`
      }
      return `恢复任务失败：${res?.data?.error || res?.error || '无待恢复的任务'}`
    }

    if (sub === 'cancel') {
      const taskId = parts[1] || null
      if (taskId) {
        const res = await memoryClient.cancelTask(taskId).catch(() => null)
        if (res && res.ok) {
          return `已成功取消工作轨任务 [${taskId}] 🛑`
        }
        return `取消任务失败：${res?.data?.error || res?.error || '无法取消该任务'}`
      }
      const res = await memoryClient.cancelLife().catch(() => null)
      if (res && res.ok) {
        return `已取消当前生活轨探索任务 🛑`
      }
      return `取消任务失败：${res?.data?.error || res?.error || '无运行中的任务'}`
    }

    return '未知 /track 子命令。支持：/track status | task | goals | pause | resume | cancel'
  }

  /**
   * 生活轨：待审草稿箱查看
   */
  async function handleDraftsCommand(_arg = '', { userId = null, inGroup = false } = {}) {
    const ownerQQ = String(getConfig()?.ownerQQ || '')
    if (userId && ownerQQ && String(userId) !== ownerQQ) {
      return '只有主人才能查看草稿哦'
    }
    if (inGroup) {
      return '草稿命令只能在私聊里发给我哦'
    }

    const res = await memoryClient.listDrafts({ status: 'pending_owner_approval', limit: 10 }).catch(() => null)
    if (!res || !res.ok || !res.data || !res.data.drafts) {
      return '草稿服务暂不可用'
    }
    const drafts = res.data.drafts
    if (!drafts.length) {
      return '📝 草稿箱里干干净净，没有待审批的自主探索草稿。'
    }

    const lines = [
      `📝 【待审批草稿箱】共 ${drafts.length} 篇待主人审阅：`,
      ...drafts.map((d, i) => {
        const score = Math.round((d.interest_score || 0) * 100)
        return `${i + 1}. [${d.id}] ${d.title}\n   目标平台: ${d.target_platform} | 兴趣度: ${score}%\n   摘要: ${String(d.content || '').slice(0, 80)}…`
      }),
      '\n👉 审批指令：\n/draft approve <草稿ID> （批准发布）\n/draft reject <草稿ID> [理由] （拒绝发布）',
    ]
    return lines.join('\n')
  }

  /**
   * 生活轨：草稿审批裁决
   */
  async function handleDraftCommand(arg = '', { userId = null, inGroup = false } = {}) {
    const ownerQQ = String(getConfig()?.ownerQQ || '')
    if (userId && ownerQQ && String(userId) !== ownerQQ) {
      return '只有主人才能审批草稿哦'
    }
    if (inGroup) {
      return '审批草稿命令只能在私聊里发给我哦'
    }

    const parts = String(arg || '').trim().split(/\s+/)
    const action = parts[0]?.toLowerCase()
    const draftId = parts[1]
    const reason = parts.slice(2).join(' ')

    if (!draftId || (action !== 'approve' && action !== 'reject')) {
      return '用法：/draft approve <ID> 或 /draft reject <ID> [理由]'
    }

    const decision = action === 'approve' ? 'approved' : 'rejected'
    const res = await memoryClient.adjudicateDraft({
      draftId,
      decision,
      decidedBy: 'owner',
      reason: reason || (action === 'approve' ? '主人在私聊中批准发布' : '主人在私聊中拒绝发布'),
    }).catch(() => null)

    if (!res || !res.ok) {
      return `审批处理失败：${res?.data?.error || res?.error || '未知错误'}`
    }

    if (action === 'approve') {
      return `好耶！草稿 [${draftId}] 已批准！已授权大肥鱼发布到目标平台 ✨`
    } else {
      return `已拒绝草稿 [${draftId}]，大肥鱼不会对外发布该内容 🚫`
    }
  }

  /**
   * 统一命令分发器（可直接供 QQ 运行时命令拦截层调用）
   */
  async function handleCommand(rawText, { userId = null, inGroup = false } = {}) {
    const m = String(rawText || '').trim().match(/^[/／]\s*([A-Za-z0-9一-龥_-]+)\s*([\s\S]*)$/)
    if (!m) return null
    const name = m[1].toLowerCase()
    const arg = m[2].trim()

    if (name === 'track' || name === '双轨' || name === '轨道' || name === '任务') {
      return handleTrackCommand(arg, { userId, inGroup })
    }
    if (name === 'drafts' || name === '草稿' || name === '草稿箱') {
      return handleDraftsCommand(arg, { userId, inGroup })
    }
    if (name === 'draft') {
      return handleDraftCommand(arg, { userId, inGroup })
    }
    return null
  }

  const maintenanceFile = () => dataDir('memory-maintenance.json')
  const loadMaintenance = () => readJson(maintenanceFile(), { slots: [], lastAt: 0 })
  const shanghaiNow = () => {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date())
    const get = (type) => parts.find((part) => part.type === type)?.value || ''
    return { day: `${get('year')}-${get('month')}-${get('day')}`, minutes: Number(get('hour')) * 60 + Number(get('minute')) }
  }

  async function consolidate({ includeToday = true } = {}) {
    if (typeof memoryClient.triggerReflection !== 'function') return { ok: false, message: '当前 Core 不支持记忆反思接口' }
    const reflection = await memoryClient.triggerReflection({ includeToday }).catch((error) => ({ ok: false, error: error.message }))
    if (!reflection?.ok || reflection.data?.ok === false) {
      return { ok: false, message: reflection?.data?.error || reflection?.error || 'Core 记忆反思失败', reflection }
    }
    let lifecycle = null
    if (typeof memoryClient.runLifecycleSweep === 'function') {
      lifecycle = await memoryClient.runLifecycleSweep({ dryRun: false }).catch((error) => ({ ok: false, error: error.message }))
    }
    const state = loadMaintenance()
    state.lastAt = Date.now()
    state.slots = [...new Set([...(state.slots || []), `${shanghaiNow().day}#manual`])].slice(-50)
    writeJson(maintenanceFile(), state)
    return { ok: true, message: lifecycle?.ok ? 'Core 反思与生命周期整理已完成' : 'Core 反思已完成；生命周期清理未执行或无权限', reflection, lifecycle, lastConsolidate: state.lastAt }
  }

  async function tick() {
    const flush = await memoryClient.flushOutbox?.()
    const memory = getConfig()?.memory || {}
    if (memory.enabled === false || memory.dailyConsolidate !== true) return flush
    const now = shanghaiNow()
    const state = loadMaintenance()
    const done = new Set(state.slots || [])
    for (const value of memory.consolidateTimes || []) {
      const [hour, minute] = String(value).split(':').map(Number)
      const slot = `${now.day}#${value}`
      if (now.minutes < hour * 60 + minute || done.has(slot)) continue
      const result = await consolidate({ includeToday: true })
      if (!result.ok) return flush
      done.add(slot)
      state.slots = [...done].slice(-50)
      writeJson(maintenanceFile(), state)
    }
    return flush
  }

  return {
    isMemoryCoreAdapter: true,
    client: memoryClient,
    contextFor,
    contextForSync,
    recallHint,
    add,
    addEvent,
    recall,
    forwardMoodNudge,
    requiresFreshMemory: Boolean(memoryClient.requiresFreshMemory),
    async forget(id, chat, opts = {}) {
      const boundary = resolveIdentityScope(chat)
      if (boundary?.mode !== 'owner-private' || !memoryClient.forget) return { ok: false }
      const owner = boundary.requester.userId
      const eventId = opts.eventId || randomUUID()
      memoryEpoch++
      noteCache.clear()
      contextCache.clear()
      identityCache.clear()
      const response = await memoryClient.forget({
        id, eventId, chat: { kind: 'private', userId: owner, chatId: chat.chatId }, reason: opts.reason || '',
      }).catch(() => null)
      const result = response?.data
      // ① 已排队（本地屏障已持久化 + 已尽力登记 Core 意图）
      if (response?.ok && result?.queued && result.eventId === eventId) {
        return { ...result, pendingDeleteEventId: eventId, barrier: result.barrier || { active: true } }
      }
      // ② 直接得到墓碑确认
      if (response?.ok && result?.ok && result.receipt?.eventId === eventId
        && result.receipt.operation === 'forget' && result.receipt.status === 'forgotten'
        && result.receipt.targetId === id && result.receipt.tombstoneId) return result
      if (response?.error === 'FORGET_LOCAL_PERSIST_FAILED') return { ...response, queued: false }
      return { ok: false }
    },

    /** M1-005 / P0-B：未完成的删除请求（含已隔离/降级）+ Core 全局屏障 */
    async pendingForgets() {
      const local = (memoryClient.pendingForgetIds?.() || [])
      let core = null
      try { core = await memoryClient.forgetBarrier?.() } catch {}
      return {
        ok: true,
        localEventIds: local,
        localActive: local.length > 0,
        core: core?.ok ? core.data : null,
        snapshot: memoryClient.offlineSnapshot?.()?.privacyBarrier || null,
      }
    },

    /** 主人显式取消删除（独立授权流程，需主人私聊） */
    async cancelForget(eventId, chat, reason = '') {
      const boundary = resolveIdentityScope(chat)
      if (boundary?.mode !== 'owner-private') return { ok: false, error: 'OWNER_PRIVATE_ONLY' }
      const owner = boundary.requester.userId
      if (typeof memoryClient.cancelForget !== 'function') return { ok: false, error: 'CANCEL_UNSUPPORTED' }
      const res = await memoryClient.cancelForget({ eventId, chat: { kind: 'private', userId: owner, chatId: chat.chatId }, reason })
      if (res?.ok) { memoryEpoch++; noteCache.clear(); contextCache.clear(); identityCache.clear() }
      return res
    },

    /** 人工恢复：重试被隔离的删除（屏障保持，直到墓碑确认） */
    async retryForget(eventId = '') {
      if (typeof memoryClient.retryForget !== 'function') return { ok: false }
      return memoryClient.retryForget({ eventId })
    },
    // M6 认知提案审批接口
    listProposals: async (opts) => {
      const res = await memoryClient.listProposals(opts).catch(() => null)
      return (res && res.ok && res.data) ? res.data : { ok: false, proposals: [] }
    },
    getProposalDetail: async (opts) => {
      const res = await memoryClient.getProposalDetail(opts).catch(() => null)
      return (res && res.ok && res.data) ? res.data : { ok: false }
    },
    confirmProposal: async (opts) => {
      const res = await memoryClient.confirmProposal(opts).catch(() => null)
      return (res && res.ok) ? { ok: true, memoryId: res.memoryId } : { ok: false, error: res?.error || res?.data?.error }
    },
    // M7 双轨自主运行引擎接口
    agency: {
      createTask: (opts) => memoryClient.createTask(opts),
      executeStep: (opts) => memoryClient.executeStep(opts),
      runTask: (id) => memoryClient.runTask(id),
      retryTask: (id) => memoryClient.retryTask(id),
      pauseTask: (id) => memoryClient.pauseTask(id),
      resumeTask: (id) => memoryClient.resumeTask(id),
      cancelTask: (id) => memoryClient.cancelTask(id),
      listTasks: (opts) => memoryClient.listTasks(opts),
      getTask: (id) => memoryClient.getTask(id),
      getLifeIntent: () => memoryClient.getLifeIntent(),
      createDraft: (opts) => memoryClient.createDraft(opts),
      listDrafts: (opts) => memoryClient.listDrafts(opts),
      adjudicateDraft: (opts) => memoryClient.adjudicateDraft(opts),
      resumeLife: (id) => memoryClient.resumeLife(id),
      cancelLife: (id, reason) => memoryClient.cancelLife(id, reason),
      routeEvent: (opts) => memoryClient.routeEvent(opts),
      getStatus: () => memoryClient.getAgencyStatus(),
    },
    client: memoryClient,
    getTraitsSafe,
    currentIdentityText,
    getCachedIdentityPack,
    // QQ 运行时命令接入点
    handleTrackCommand,
    handleDraftsCommand,
    handleDraftCommand,
    handleCommand,
    topicScore: (text) => {
      if (!text || typeof text !== 'string') return 0
      const t = text.toLowerCase()
      let score = 0

      // 1. 匹配习得特质 (self_traits) 中的兴趣与关键词 (WP4)
      for (const tr of cachedTraits || []) {
        const name = String(tr.name || '').toLowerCase()
        const desc = String(tr.description || '').toLowerCase()
        const strength = Number(tr.strength) || 0.5
        if (name && t.includes(name)) score += 0.35 * strength
        if (desc && t.includes(desc)) score += 0.25 * strength
      }

      // 2. 匹配缓存的 contextPack 关键词
      const pack = getContextPackSync()
      if (pack && pack.insights) {
        for (const [k, arr] of Object.entries(pack.insights)) {
          if (t.includes(k.toLowerCase())) score += 0.2
          if (Array.isArray(arr)) {
            for (const item of arr) {
              if (typeof item === 'string' && t.includes(item.toLowerCase())) score += 0.15
            }
          }
        }
      }

      return Math.min(1, score)
    },
    tick,
    lastConsolidate: () => loadMaintenance().lastAt || 0,
    stats: async () => {
      const h = await memoryClient.health().catch(() => null)
      return (h && h.ok && h.data) ? h.data : { status: 'offline' }
    },
    list: async (q) => {
      const epoch = memoryEpoch
      if (memoryClient.hasPendingForget?.()) return []
      const res = await memoryClient.search({ query: q || '', limit: 100, mode: 'core' }).catch(() => null)
      if (!res || !res.ok || !res.data || !res.data.hits) return []
      return (await isCurrentRead(epoch, [res.data.memoryRevision])) ? res.data.hits : []
    },
    // 无身份的面板不得读取主人私聊上下文缓存。
    profiles: () => [],
    insights: () => [],
    styles: () => ({}),
    recalls: () => [],
    update: async () => ({ ok: false, message: 'Core 权威单写者模式下请通过 Core API 进行记忆修改' }),
    remove: async () => ({ ok: false, message: 'Core 权威单写者模式下请通过 Core 归档/遗忘流程处理' }),
    restore: async () => ({ ok: false, message: '请使用 Core 记忆管理接口' }),
    consolidate,
    setProfile: () => ({ ok: false, message: 'Core 权威单写者模式下请通过 Core API 管理人物档案' }),
    buildProfile: async () => false,
    importCandidates: async () => [],
    importCommit: () => 0,
    setStyle: () => ({ ok: false, message: 'Core 权威单写者模式下请通过 Core API 管理说话方式' }),
    setInsights: () => ({ ok: false, message: 'Core 权威单写者模式下请通过 Core API 管理相处经验' }),
  }
}
