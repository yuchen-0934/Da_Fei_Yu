// 心智接线与行为上下文聚合器 (BehaviorContext) - AURABOT-BEHAVIOR-001-A
// 职责：
//   1. 汇聚 Memory Core 心智状态（内分泌 Endocrine、关系羁绊 Bond、契约 Pacts、后天特质 Self Traits、双轨生活轨 Track B Drafts）；
//   2. 结合 QQ 会话运行时状态（主人空闲时长、活跃会话、禁言状态）；
//   3. 输出轻量化、只读、带 TTL 缓存的 BehaviorContext 决策快照；
//   4. 提供心智驱动的行为启发与推荐（推荐话题、情绪语气、决策建议），
//      杜绝定时器无脑刷屏，实现 NO_ACTION 正常退避。

export const MENTAL_DEFAULTS = {
  mood: '平静',
  valence: 0,
  energy: 0.8,
  resource_stress: 0.1,
  fatigue: 0.2,
  social_drive: 0.6,
}

// AUTO-MEM-003: 严肃议题识别（严肃议题去娱乐化路由）
const SERIOUS_TOPIC_REGEX = /(?:烈士|英烈|先烈|抗日英烈|革命先辈|南京大屠杀|大屠杀|大地震|空难|矿难|遇难|悼念|哀悼|重大灾难|逝世|殉职|浩劫|种族灭绝|恐怖袭击|严重伦理)/i
const CASUAL_HISTORY_REGEX = /^(?:唐朝|宋朝|明朝|清朝|汉朝|秦朝|三国|北宋|南宋|公元前?\d+|建都于|诗人|文学家|生平介绍)/i

export function detectSeriousTopic(text = '') {
  const str = String(text || '').trim()
  if (!str) return { isSerious: false, toneProfile: 'normal' }

  // 纯日常历史常识/年号人物不误触
  if (CASUAL_HISTORY_REGEX.test(str) && !SERIOUS_TOPIC_REGEX.test(str)) {
    return { isSerious: false, toneProfile: 'normal' }
  }

  if (SERIOUS_TOPIC_REGEX.test(str)) {
    return {
      isSerious: true,
      toneProfile: 'serious_respectful',
      reason: '涉及历史尊严、重大生命损失或严肃伦理议题，路由切换至 serious_respectful',
    }
  }

  return { isSerious: false, toneProfile: 'normal' }
}

export function createBehaviorContext({
  memoryAdapter = null,
  hub = null,
  getConfig = null,
  log = console,
  ttlMs = 45_000,
  getPurposeBias = null,
} = {}) {
  let cachedSnapshot = null
  let cachedAt = 0
  let lastMental = null // 只读投影用：最近一次真实内分泌快照，invalidate 不清空
  let intentSeq = 0
  const intents = [] // 单一意图池：purpose_nudge 等纯数据在这里排队，由 companion 主心跳消费

  function lastPrivateAt() {
    return Math.max(hub?.lastOwnerChatAt || 0, hub?.lastBotToOwner?.at || 0)
  }

  function pruneIntents(now = Date.now()) {
    for (let i = intents.length - 1; i >= 0; i--) {
      if (Number(intents[i].expiresAt || 0) <= now) intents.splice(i, 1)
    }
  }

  /**
   * 把一个「意图」放进池子，不发送、不生成、不落盘。
   * 典型：purpose 只负责产 { type:'purpose_nudge', priority:1, content, expiresAt }。
   */
  function pushIntent(intent = {}) {
    const now = Date.now()
    pruneIntents(now)
    const type = String(intent.type || 'purpose_nudge')
    const content = String(intent.content || '')
    if (!content) return null
    const duplicate = intents.some((x) => x.type === type && x.content === content)
    if (duplicate) return null
    const item = {
      id: `intent_${now}_${++intentSeq}`,
      type,
      priority: Number(intent.priority) || 1,
      content,
      meta: intent.meta || {},
      createdAt: now,
      expiresAt: Number(intent.expiresAt) || now + 20 * 60_000,
    }
    intents.push(item)
    if (intents.length > 20) intents.splice(0, intents.length - 20)
    return item
  }

  /** 取优先级最高且未过期的意图；消费后即从池中移除。 */
  function takeIntent({ now = Date.now() } = {}) {
    pruneIntents(now)
    if (!intents.length) return null
    const sorted = [...intents].sort((a, b) => (a.priority - b.priority) || (a.createdAt - b.createdAt))
    const picked = sorted[0]
    const idx = intents.findIndex((x) => x.id === picked.id)
    if (idx >= 0) intents.splice(idx, 1)
    return picked
  }

  function listIntents({ now = Date.now() } = {}) {
    pruneIntents(now)
    return intents.map((x) => ({ ...x }))
  }

  function readPurposeBias() {
    if (typeof getPurposeBias !== 'function') return null
    try { return getPurposeBias() || null } catch (error) { return null }
  }

  async function fetchMentalState() {
    if (!memoryAdapter?.client) {
      return { ...MENTAL_DEFAULTS, coreOffline: true, stressHigh: false, exhausted: false }
    }

    try {
      const res = await memoryAdapter.client.getEndocrine().catch(() => null)
      const data = res?.ok ? res.data : null
      const current = data?.current || data || {}

      const valence = Number(current.valence ?? 0)
      const energy = Number(current.energy ?? 0.8)
      const resource_stress = Number(current.resource_stress ?? 0.1)
      const fatigue = Number(current.fatigue ?? 0.2)
      const social_drive = Number(current.social_drive ?? 0.6)
      const mood = current.mood || (valence > 0.3 ? '开心' : valence < -0.3 ? '低落' : '平静')

      return {
        mood,
        valence,
        energy,
        resource_stress,
        fatigue,
        social_drive,
        coreOffline: !res?.ok,
        stressHigh: resource_stress >= 0.7,
        exhausted: fatigue >= 0.85 || energy <= 0.15,
      }
    } catch (err) {
      log.debug?.('获取内分泌状态失败，使用默认值:', err.message)
      return { ...MENTAL_DEFAULTS, coreOffline: true, stressHigh: false, exhausted: false }
    }
  }

  async function fetchBond(userId) {
    if (!memoryAdapter?.client || !userId) {
      return { stage: 'companion', familiarity: 0.8, intimacy: 0.8 }
    }
    try {
      const res = await memoryAdapter.client.getBond(userId).catch(() => null)
      if (res?.ok && res.data) {
        return {
          stage: res.data.stage || 'companion',
          familiarity: Number(res.data.familiarity ?? 0.5),
          intimacy: Number(res.data.intimacy ?? 0.5),
        }
      }
    } catch (err) {
      log.debug?.('获取羁绊状态失败:', err.message)
    }
    return { stage: 'companion', familiarity: 0.8, intimacy: 0.8 }
  }

  async function fetchPacts(userId) {
    if (!memoryAdapter?.client) return []
    try {
      const res = await memoryAdapter.client.getPacts({ status: 'active' }).catch(() => null)
      if (res?.ok && Array.isArray(res.data)) {
        return res.data.map(p => ({
          id: p.id,
          title: p.title || p.text,
          terms: p.terms,
          status: p.status,
        }))
      }
    } catch (err) {
      log.debug?.('获取契约列表失败:', err.message)
    }
    return []
  }

  async function fetchTraits() {
    if (!memoryAdapter) return []
    try {
      if (typeof memoryAdapter.getTraitsSafe === 'function') {
        const traits = await memoryAdapter.getTraitsSafe()
        if (Array.isArray(traits)) return traits
      }
      if (memoryAdapter.client) {
        const res = await memoryAdapter.client.fetchWithTimeout('/v1/traits', 'GET').catch(() => null)
        if (res?.ok && Array.isArray(res.data?.traits)) {
          return res.data.traits
        }
      }
    } catch (err) {
      log.debug?.('获取自然后天特质失败:', err.message)
    }
    return []
  }

  async function fetchAgency() {
    const defaultAgency = {
      busyWorking: false,
      activeTaskTitle: '',
      pendingDraftsCount: 0,
      pendingDrafts: [],
    }
    if (!memoryAdapter?.agency?.getStatus) return defaultAgency

    try {
      const st = await memoryAdapter.agency.getStatus().catch(() => null)
      const data = st?.ok ? (st.data?.status || st.data) : null
      const trackA = data?.trackA || {}
      const trackB = data?.trackB || {}

      let drafts = []
      if (trackB.pendingDrafts > 0 && memoryAdapter.agency.listDrafts) {
        const dRes = await memoryAdapter.agency.listDrafts({ status: 'pending', limit: 3 }).catch(() => null)
        if (dRes?.ok && Array.isArray(dRes.data?.drafts)) {
          drafts = dRes.data.drafts
        }
      }

      return {
        busyWorking: Boolean(trackA.activeTask && trackA.activeTask.status === 'running'),
        activeTaskTitle: trackA.activeTask?.title || '',
        pendingDraftsCount: Number(trackB.pendingDrafts || 0),
        pendingDrafts: drafts,
      }
    } catch (err) {
      log.debug?.('获取双轨状态失败:', err.message)
      return defaultAgency
    }
  }

  function synthesizeRecommendation({ mental, bond, agency, pacts, traits, ownerIdleMinutes }) {
    // 0. Core 离线保护：记忆核心不可用时，主动行为强制安全降级为静默
    if (mental.coreOffline) {
      return {
        action: 'NO_ACTION',
        reason: 'Memory Core 服务离线，主动行为安全降级静默',
        topic: '',
        tone: '谨慎',
      }
    }

    // 1. 硬性静默检查：正在高负荷工作、资源过载或极度疲劳
    if (agency.busyWorking) {
      return {
        action: 'NO_ACTION',
        reason: `大肥鱼正在专注执行工作轨任务【${agency.activeTaskTitle}】，不宜主动打扰`,
        topic: '',
        tone: '专注',
      }
    }

    if (mental.stressHigh) {
      return {
        action: 'NO_ACTION',
        reason: `系统处于资源高压状态 (stress=${mental.resource_stress.toFixed(2)})，心智处于自我保护静默中`,
        topic: '',
        tone: '疲劳沉稳',
      }
    }

    if (mental.exhausted) {
      return {
        action: 'NO_ACTION',
        reason: `大肥鱼心智处于低精力状态 (energy=${mental.energy.toFixed(2)}, fatigue=${mental.fatigue.toFixed(2)})，选择休息充电`,
        topic: '',
        tone: '困倦轻柔',
      }
    }

    // 2. 主人空闲过短（< 15 分钟），不频繁主动搭话
    if (ownerIdleMinutes < 15) {
      return {
        action: 'NO_ACTION',
        reason: `主人刚刚互动过 (${ownerIdleMinutes} 分钟前)，保持安静不粘人`,
        topic: '',
        tone: '贴心陪伴',
      }
    }

    // 3. 优先推荐：有待审阅的自主生活轨草稿且主人空闲达 30 分钟以上
    if (agency.pendingDraftsCount > 0 && ownerIdleMinutes >= 30) {
      const topDraft = agency.pendingDrafts[0]
      return {
        action: 'DRAFT_SHARE',
        reason: `有 ${agency.pendingDraftsCount} 篇自主探索草稿，适合与主人分享交流`,
        topic: topDraft?.topic || topDraft?.title || '最近自己思考的笔记',
        tone: '期待与好奇',
      }
    }

    // 4. 次优先推荐：有约定契约待跟进
    if (pacts.length > 0 && ownerIdleMinutes >= 45) {
      const samplePact = pacts[0]
      return {
        action: 'PACT_CHECK',
        reason: `存在有效契约【${samplePact.title}】，可适当问候提醒`,
        topic: samplePact.title,
        tone: '关切认真',
      }
    }

    // 5. 社交驱动触发主动搭话 (Speakup)
    if (mental.social_drive >= 0.5 && ownerIdleMinutes >= 45) {
      // 从 traits 中挑选一个感兴趣的话题
      const interestedTrait = traits.find(t => (t.strength || 0) >= 0.6) || traits[0]
      const topic = interestedTrait ? `${interestedTrait.name} (${interestedTrait.description || ''})` : ''
      return {
        action: 'SPEAKUP',
        reason: `社交驱力良好 (drive=${mental.social_drive.toFixed(2)})，主人已空闲 ${ownerIdleMinutes} 分钟，想要主动找主人分享`,
        topic,
        tone: mental.valence > 0.2 ? '活泼开朗' : '温柔平静',
      }
    }

    // 6. 默认平静：心智满足，无主动倾诉欲
    return {
      action: 'NO_ACTION',
      reason: '当前心智状态平和，无强烈主动表达诉求',
      topic: '',
      tone: '温和淡雅',
    }
  }

  /**
   * 生成当前心智与行为快照 (带 TTL 缓存)
   * @param {object} [opts]
   * @param {boolean} [opts.force] - 是否跳过缓存强制刷新
   * @returns {Promise<object>}
   */
  let inFlightSnapshot = null

  async function snapshot(opts = {}) {
    // 单飞：主人连发消息 / 多个主动源同时取快照时，只打一轮 Core
    if (inFlightSnapshot) return inFlightSnapshot
    inFlightSnapshot = snapshotInner(opts)
    try {
      return await inFlightSnapshot
    } finally {
      inFlightSnapshot = null
    }
  }

  async function snapshotInner({
    force = false,
    ownerIdleMinutes: overrideIdle = null,
    currentText = '',
    trackBText = '',
  } = {}) {
    const now = Date.now()
    if (!force && cachedSnapshot && now - cachedAt < ttlMs && !currentText && !trackBText) {
      return cachedSnapshot
    }

    const cfg = getConfig ? getConfig() : {}
    const ownerQQ = String(cfg?.ownerQQ || '')
    const idleMs = now - lastPrivateAt()
    const ownerIdleMinutes = overrideIdle !== null ? Number(overrideIdle) : Math.max(0, Math.round(idleMs / 60_000))

    const [mental, bond, pacts, traits, agency] = await Promise.all([
      fetchMentalState(),
      fetchBond(ownerQQ),
      fetchPacts(ownerQQ),
      fetchTraits(),
      fetchAgency(),
    ])
    lastMental = mental

    const recommendation = synthesizeRecommendation({
      mental,
      bond,
      agency,
      pacts,
      traits,
      ownerIdleMinutes,
    })

    const topicInspirations = (traits || [])
      .map(t => t.name || t.description)
      .filter(Boolean)
      .slice(0, 5)

    // AUTO-MEM-003: 严肃议题去娱乐化路由判定
    const contextText = [currentText, trackBText, agency?.pendingDrafts?.[0]?.topic || agency?.pendingDrafts?.[0]?.title].filter(Boolean).join(' ')
    const seriousCheck = detectSeriousTopic(contextText)
    const toneProfile = seriousCheck.isSerious ? 'serious_respectful' : 'normal'

    cachedSnapshot = {
      now,
      owner: {
        qq: ownerQQ,
        idleMinutes: ownerIdleMinutes,
        lastPrivateAt: lastPrivateAt(),
      },
      mental,
      bond,
      pacts,
      traits,
      agency,
      tone_profile: toneProfile,
      serious_topic: seriousCheck.isSerious,
      suppressed_behaviors: seriousCheck.isSerious ? [
        'coquettish_cute',     // 撒娇和卖萌
        'joke_rhetorical',     // 玩笑式反问
        'token_begging',       // 无关的 Token 讨要
        'frivolous_mockery',   // 嬉皮笑脸和娱乐化调侃
        'desktop_pet_tone',    // 与议题不相称的桌宠语气
      ] : [],
      retained_traits: seriousCheck.isSerious ? [
        'sincere',
        'warm',
        'empathetic',
        'independent',
      ] : [],
      recommendation: seriousCheck.isSerious
        ? { ...recommendation, tone: '严肃克制、尊重真诚' }
        : recommendation,
      purposeBias: readPurposeBias(),
      pendingIntents: listIntents({ now }),
      topicInspirations,
    }
    cachedAt = now

    return cachedSnapshot
  }

  /**
   * 同步只读快照：给 mood 的 contextLine / effects 这类同步计算用。
   * 只用最近一次真实内分泌，不触发网络；invalidate 后仍保留，避免投影瞬间丢失。
   */
  function peek() {
    if (cachedSnapshot) return cachedSnapshot
    if (!lastMental) return null
    return { mental: lastMental, purposeBias: readPurposeBias() }
  }

  return {
    snapshot,
    peek,
    pushIntent,
    takeIntent,
    listIntents,
    resolveToneProfile: ({ text = '', trackBText = '' } = {}) => detectSeriousTopic(text || trackBText),
    clearCache: () => {
      cachedSnapshot = null
      cachedAt = 0
    },
    /** 事件驱动失效：主人消息 / 情绪剧变 / 控制指令时调用，下一次读取立即重算。 */
    invalidate: () => {
      cachedSnapshot = null
      cachedAt = 0
    },
  }
}
