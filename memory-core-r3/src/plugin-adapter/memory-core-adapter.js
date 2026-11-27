// Aurabot Memory Core 适配器（Duck-typing 完整替换原有的 createMemoryStore）
// 特性：
//   1. 唯一权威真源：将所有读写重定向到 Memory Core (127.0.0.1:17929)，彻底杜绝 memories.json 双主写入；
//   2. 可信上下文与隐私隔离：自动将平台的 chat/userId/groupId 作为 requester 传递，防止模型冒充或越权泄密；
//   3. 连续性便签唤醒：contextFor 直接集成 Core 的 /v1/continuity/note；
//   4. 优雅降级与网络熔断：超时或 Core 维护时静默降级，不阻断 QQ 正常交互，更不悄悄反写旧库形成分叉；
//   5. 方案 B 原生 Mood 与内分泌融合：将 companion 的实时心情 nudge 事件受控转发至 Core 的 /v1/endocrine/trigger。

import { MemoryCoreClient } from './memory-core-client.js'

export function createMemoryCoreAdapter({
  client = null,
  getConfig = () => ({}),
  hub = null,
  log = console.log,
} = {}) {
  const memoryClient = client || new MemoryCoreClient({
    baseUrl: getConfig()?.memory?.coreUrl || 'http://127.0.0.1:17929',
    token: getConfig()?.memory?.coreToken || '',
    adminToken: getConfig()?.memory?.adminToken || '',
    timeoutMs: getConfig()?.memory?.timeoutMs || 800,
    log,
  })

  let cachedContextPack = null
  let lastContextFetch = 0
  let cachedAgencyStatus = null
  let lastAgencyFetch = 0
  const noteCache = new Map() // key -> noteText

  // R3-B: 主人 Track A 的可信私聊 requester。
  // 仅当平台会话明确给出主人 userId 时才构造，绝不使用默认身份/伪造字符串绕过 Core 鉴权。
  function ownerTrackRequester(ownerQQ, userId) {
    const uid = String(userId || '')
    if (!uid || !ownerQQ || uid !== String(ownerQQ)) return null
    return { userId: String(ownerQQ), chatId: `private:${ownerQQ}`, groupId: null, kind: 'private' }
  }

  // 非阻塞初始化预热：消灭首轮对话冷启动空注入
  function prewarm() {
    getContextPackSafe().catch(() => {})
    getAgencyStatusSafe().catch(() => {})
    const cfg = getConfig?.() || {}
    const ownerQQ = cfg.ownerQQ
    if (ownerQQ) {
      memoryClient.getContinuityNote({ userId: String(ownerQQ), kind: 'private' })
        .then((res) => {
          if (res?.ok && res?.data?.noteText) {
            noteCache.set(String(ownerQQ), res.data.noteText)
            noteCache.set(`private:${ownerQQ}`, res.data.noteText)
          }
        })
        .catch(() => {})
    }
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

  async function getContextPackSafe() {
    const now = Date.now()
    if (cachedContextPack && now - lastContextFetch < 60_000) {
      return cachedContextPack
    }
    const res = await memoryClient.contextPack().catch(() => null)
    if (res && res.ok && res.data) {
      cachedContextPack = res.data
      lastContextFetch = now
      return cachedContextPack
    }
    return cachedContextPack || { profiles: [], insights: {}, styles: {} }
  }

  function getContextPackSync() {
    return cachedContextPack || { profiles: [], insights: {}, styles: {} }
  }

  function personKey(chat) {
    if (!chat) return ''
    if (chat.kind === 'group') return `group:${chat.groupId}`
    if (chat.kind === 'private') return chat.userId ? `person:${chat.userId}` : ''
    return ''
  }

  function assembleContextParts(chat, sessionId, noteText, pack, agencyStatus = null, isOwnerMsg = false) {
    const parts = []
    if (noteText) parts.push(noteText)

    // 双轨系统上下文提示：进行中的工作轨任务或待审阅草稿 (Scenario 1 & 5)
    if (agencyStatus) {
      if (agencyStatus.trackA?.activeTask) {
        parts.push(`（大肥鱼当前正在执行工作轨任务：【${agencyStatus.trackA.activeTask.title}】[${agencyStatus.trackA.activeTask.status}]）`)
      }
      if (isOwnerMsg && agencyStatus.trackB?.pendingDrafts > 0) {
        parts.push(`（你有 ${agencyStatus.trackB.pendingDrafts} 篇自主探索草稿待主人审批，可提示主人使用 /drafts 查看）`)
      }
    }

    const people = chat.kind === 'group' ? (hub?.speakersOf?.(sessionId) || []).slice(0, 3) : chat.userId ? [chat.userId] : []
    const profs = (pack.profiles || []).filter((p) => people.includes(p.qq))
    if (profs.length) {
      parts.push('（你对' + (chat.kind === 'group' ? '正在说话的人' : '对方') + '的印象：' + profs.map((p) => (chat.kind === 'group' && p.name ? p.name + '——' : '') + p.text).join('；') + '）')
    }

    const pKey = personKey(chat)
    const ins = pack.insights?.[pKey] || []
    if (ins.length) {
      parts.push('（和' + (chat.kind === 'group' ? '这个群' : '对方') + '相处的经验，照着做就好，不用说出来：' + ins.map((x) => x.text).join('；') + '）')
    }

    const sty = pack.styles?.[pKey] || []
    const self = pack.styles?.['self'] || []
    if (sty.length || self.length) {
      parts.push('（说话方式：' + [sty.length ? '和' + (chat.kind === 'group' ? '这个群' : '对方') + '聊久了，' + sty.join('；') : '', self.length ? '你平时不知不觉会用的说法：' + self.join('、') : ''].filter(Boolean).join('。') + '。自然带一点就好，别刻意模仿，也别变成另一个人。）')
    }

    if (pack.formattedTraits && !noteText.includes('【习得特质】')) {
      parts.push(pack.formattedTraits)
    }

    return parts.join('\n')
  }

  /**
   * 跨会话上下文注入：连续性便签 + 人物小档案 + 相处经验 + 说话风格（异步更新缓存并返回最新）
   */
  async function contextFor(chat, sessionId) {
    if (!chat || chat.kind === 'system') return ''

    // 主人消息抢占与生活轨打断 (Preemption & Pre-routing: Scenario 1 & 5)
    const ownerQQ = String(getConfig()?.ownerQQ || '')
    const isOwnerMsg = chat?.userId && ownerQQ && String(chat.userId) === ownerQQ
    if (isOwnerMsg) {
      memoryClient.routeEvent({
        type: 'OWNER_COMMAND',
        requester: ownerQQ,
      }).catch(() => {})
    }

    const requester = {
      userId: chat.userId || null,
      chatId: chat.chatId || null,
      groupId: chat.groupId || null,
      kind: chat.kind || 'private',
    }

    let noteText = ''
    try {
      const noteRes = await memoryClient.getContinuityNote(requester)
      if (noteRes && noteRes.ok && noteRes.data && noteRes.data.noteText) {
        noteText = noteRes.data.noteText
        const key = chat.chatId || chat.userId || 'default'
        noteCache.set(key, noteText)
      }
    } catch {}

    const pack = await getContextPackSafe()
    const agencyStatus = await getAgencyStatusSafe()
    return assembleContextParts(chat, sessionId, noteText, pack, agencyStatus, isOwnerMsg)
  }

  /**
   * 同步上下文注入：供 Aurabot 运行时同步 contextProvider 零延迟调用
   */
  function contextForSync(chat, sessionId) {
    if (!chat || chat.kind === 'system') return ''
    const key = chat.chatId || chat.userId || 'default'
    const noteText = noteCache.get(key) || ''
    const pack = getContextPackSync()
    const ownerQQ = String(getConfig()?.ownerQQ || '')
    const isOwnerMsg = chat?.userId && ownerQQ && String(chat.userId) === ownerQQ
    // 异步触发后台预取，保持下次唤醒热度
    contextFor(chat, sessionId).catch(() => {})
    return assembleContextParts(chat, sessionId, noteText, pack, cachedAgencyStatus, isOwnerMsg)
  }

  /**
   * 这一轮聊到的事相关的记忆（注入当前轮 prompt）
   */
  async function recallHint(chat, queryText, prevText = '') {
    const q = String(queryText || '').trim()
    if (!q) return ''

    const requester = {
      userId: chat?.userId || null,
      chatId: chat?.chatId || null,
      groupId: chat?.groupId || null,
      kind: chat?.kind || 'private',
    }

    const ctxText = q.length < 12 ? String(prevText || '').slice(-300) : ''
    const about = chat && chat.kind === 'private' ? chat.userId : undefined

    try {
      const res = await memoryClient.search({
        query: q,
        about,
        limit: 4,
        mode: 'core',
        requester,
        context: ctxText,
      })

      if (!res || !res.ok || !res.data || !res.data.hits || !res.data.hits.length) {
        return ''
      }

      const formatHitLine = (h) => {
        const base = h.line || h.text || ''
        const fp = String(h.firstPersonUnderstanding || h.it?.firstPersonUnderstanding || '').trim()
        return fp ? `${base}（大肥鱼感受：${fp.slice(0, 60)}）` : base
      }
      let body = res.data.hits.map(formatHitLine).join('；')
      if (body.length > 300) body = body.slice(0, 300) + '…'
      return '（你记得这些事，方括号里是什么时候的事，聊到相关的就自然用上，别把老事当新事说，也别说「根据记忆」：' + body + '）'
    } catch {
      return ''
    }
  }

  /**
   * 提交事实类记忆候选（遵循证据先行原则）
   */
  async function add({ text, about = '', aboutName = '', importance = 0.5, source = 'tool', chatId = '', evidence = null }) {
    let ev = evidence
    if (!ev || !ev.length) {
      // 证据先行原则：若无显式证据，先向 Core 证据库登记本次记事调用证据
      const ref = `tool/${chatId || 'dm'}`
      const evRes = await memoryClient.fetchWithTimeout('/v1/event', 'POST', {
        event: 'tool_remember',
        text,
        chatId,
        ref,
      }).catch(() => null)
      if (evRes && evRes.ok) {
        ev = [{ ref, ts: Date.now() }]
      }
    }

    const payload = {
      text,
      about,
      aboutName,
      importance,
      source: source || 'tool',
      chatId,
      evidence: ev,
    }
    const res = await memoryClient.propose(payload).catch(() => null)
    return res && res.ok && res.data ? res.data : { ok: false, error: 'PROPOSE_FAILED', message: '记忆服务暂不可用，已自动安全降级' }
  }

  /**
   * 提交情景与经历类记忆候选
   */
  async function addEvent({ text, about = '', aboutName = '', importance = 0.5, tags = [], source = 'event', chatId = '' }) {
    const payload = {
      text,
      about,
      aboutName,
      importance,
      tags: ['经历', ...tags],
      kind: 'episode',
      layer: 'L1',
      source: source || 'event',
      chatId,
    }
    const res = await memoryClient.propose(payload).catch(() => null)
    return res && res.ok && res.data ? res.data : { ok: false, error: 'SERVICE_UNAVAILABLE', message: '记忆服务暂不可用' }
  }

  /**
   * 显式记忆检索
   */
  async function recall(query, opts = {}) {
    const requester = opts.requester || (opts.about ? { userId: String(opts.about), kind: 'private' } : null)
    const res = await memoryClient.search({
      query,
      about: opts.about,
      limit: opts.limit || 6,
      mode: opts.mode || 'core',
      requester,
      context: opts.context,
    }).catch(() => null)

    return (res && res.ok && res.data && res.data.hits) ? res.data.hits : []
  }

  /**
   * 方案 B 原生 Mood 与内分泌融合：将 companion 的实时情绪 nudge 异步事件传递至 Core
   */
  function forwardMoodNudge(delta, reason = '') {
    if (!delta) return
    const eventType = delta > 0 ? 'POSITIVE_INTERACTION' : 'FRUSTRATION'
    memoryClient.triggerEndocrine({
      eventType,
      delta: {
        attachment: delta > 0 ? Number((delta * 0.005).toFixed(3)) : Number((delta * 0.008).toFixed(3)),
        irritation: delta < 0 ? Number((Math.abs(delta) * 0.015).toFixed(3)) : Number((-delta * 0.01).toFixed(3)),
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
    // 显式传递经平台会话确认的主人私聊身份；未确认则保持匿名（Core 将拒绝 Track A 操作）
    const trackRequester = ownerTrackRequester(ownerQQ, userId)

    if (!sub || sub === 'status') {
      const res = await (trackRequester
        ? memoryClient.getAgencyStatus(trackRequester)
        : memoryClient.getAgencyStatus()).catch(() => null)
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
        requester: trackRequester,
        priority,
      }).catch(() => null)
      if (!createRes || !createRes.ok || !createRes.data || !createRes.data.taskId) {
        return `创建工作轨任务失败：${createRes?.data?.error || createRes?.error || '服务未响应'}`
      }
      const taskId = createRes.data.taskId
      // 异步触发执行，不阻塞即时回复；显式携带可信主人私聊 requester，禁止无身份后台执行 Track A
      memoryClient.runTask(taskId, { requester: trackRequester }).catch(() => {})
      return `已为主人创建工作轨任务【${title}】（ID: ${taskId}），已放入调度队列并启动执行 🚀`
    }

    if (sub === 'pause') {
      const taskId = parts[1] || null
      const res = await (taskId ? memoryClient.pauseTask(taskId, { requester: trackRequester }) : memoryClient.routeEvent({ type: 'PAUSE_TASK', requester: trackRequester })).catch(() => null)
      if (res && res.ok) {
        return `已成功暂停工作轨任务${taskId ? ' [' + taskId + ']' : ''} ⏸️`
      }
      return `暂停任务失败：${res?.data?.error || res?.error || '未找到可暂停的任务'}`
    }

    if (sub === 'resume') {
      const taskId = parts[1] || null
      if (taskId) {
        const res = await memoryClient.resumeTask(taskId, { requester: trackRequester }).catch(() => null)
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
        const res = await memoryClient.cancelTask(taskId, { requester: trackRequester }).catch(() => null)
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
      runTask: (id, opts) => memoryClient.runTask(id, opts),
      retryTask: (id, opts) => memoryClient.retryTask(id, opts),
      pauseTask: (id, opts) => memoryClient.pauseTask(id, opts),
      resumeTask: (id, opts) => memoryClient.resumeTask(id, opts),
      cancelTask: (id, opts) => memoryClient.cancelTask(id, opts),
      listTasks: (opts) => memoryClient.listTasks(opts),
      getTask: (id, requester) => memoryClient.getTask(id, requester),
      getLifeIntent: () => memoryClient.getLifeIntent(),
      createDraft: (opts) => memoryClient.createDraft(opts),
      listDrafts: (opts) => memoryClient.listDrafts(opts),
      adjudicateDraft: (opts) => memoryClient.adjudicateDraft(opts),
      resumeLife: (id) => memoryClient.resumeLife(id),
      cancelLife: (id, reason) => memoryClient.cancelLife(id, reason),
      routeEvent: (opts) => memoryClient.routeEvent(opts),
      getStatus: (requester) => memoryClient.getAgencyStatus(requester),
    },
    // QQ 运行时命令接入点
    handleTrackCommand,
    handleDraftsCommand,
    handleDraftCommand,
    handleCommand,
    topicScore: () => 0, // M6-0: 保持安全默认值 0，群聊插话依赖配置词，不进行盲目重建
    tick: () => {}, // 单写者模式下由 Core 独立维护，插件端绝不执行本地整理或写回 memories.json
    stats: async () => {
      const h = await memoryClient.health().catch(() => null)
      return (h && h.ok && h.data) ? h.data : { status: 'offline' }
    },
    list: async (q) => {
      const res = await memoryClient.search({ query: q || '', limit: 100, mode: 'core' }).catch(() => null)
      return (res && res.ok && res.data && res.data.hits) ? res.data.hits : []
    },
    // WebUI 面板兼容桩函数（只读读取缓存，写操作安全拒绝以捍卫单一写者）
    profiles: () => (cachedContextPack?.profiles || []).map((p) => ({ qq: p.qq, ...p })),
    insights: () => Object.entries(cachedContextPack?.insights || {}).map(([key, list]) => ({ key, list })),
    styles: () => cachedContextPack?.styles || {},
    recalls: () => [],
    update: async () => ({ ok: false, message: 'Core 权威单写者模式下请通过 Core API 进行记忆修改' }),
    remove: async () => ({ ok: false, message: 'Core 权威单写者模式下请通过 Core 归档/遗忘流程处理' }),
    restore: async () => ({ ok: false, message: '请使用 Core 记忆管理接口' }),
    consolidate: async () => ({ ok: true, message: 'Core 独立接管每日记忆整理' }),
    setProfile: () => {},
    buildProfile: async () => false,
    importCandidates: async () => [],
    importCommit: () => 0,
    setStyle: () => {},
    setInsights: () => {},
  }
}
