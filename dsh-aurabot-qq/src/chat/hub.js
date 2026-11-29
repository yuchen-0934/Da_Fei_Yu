// 消息中枢：QQ 会话 ↔ DSH 会话。
//   收：OneBot 事件 → 白名单 / 群聊策略 → 拼好文案（带发言人、群上下文、图片、语音转写）→ 喂进对应 DSH 会话
//   发：DSH 会话一轮结束 → 取最终正文 → 拆条 / 语音 / 表情 → 发回原来的 QQ 会话
// 每个 QQ 会话一个 DSH 会话，统一放在「Aurabot · QQ」工作区，主人可以在 DSH 侧栏点开看、插手。

import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { appendFileSync, mkdirSync, readFileSync, existsSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { dataDir, readJson, writeJson } from '../core/store.js'
import { parseMessageEvent } from './inbound.js'
import { parseReply, bubbleDelay, wantsVoice } from './reply.js'
import { decideGroupReply, policyFor, topicRelevance } from './group-policy.js'
import { checkAllowed, levelFor, presetFor, isOwner } from './access.js'
import { fetchImage, segmentBytes } from '../core/net.js'
import { toMono16k } from '../voice/wav.js'
import { mimeOf } from './inbound.js'
import { redact } from '../core/redact.js'
import { defaultModel, pickReasoningEffort, canSeeImages, modelVision } from '../core/llm.js'
import { resolveChatModel } from './chat-model.js'
import { createFaces, textToSegments, stripFaceTags, speakableText } from './faces.js'
import { expandMentions, hasMention } from './mentions.js'
import { createRecentMedia } from './recent-media.js'
import { createTitleFilter } from './title-filter.js'
import { getSecurityGateway, ROLES } from '../security/agent-security-gateway.js'
import { checkOutboundValueGuard, businessHour } from '../core/behavior-gate.js'
import { LlmCircuitBreakersManager, CIRCUIT_BREAKER_LIMITS, TERMINATION_STATES, MAX_OUTPUT_TOKENS_PER_CALL } from '../security/llm-circuit-breakers.js'
import { defineTool, str } from '../tools/tools.js'
import { createIdentityResolver, resolveInboundEventIdentity } from '../identity-scope.js'
import { DELIVERY_STATUS } from '../onebot/client.js'
import { createProactiveContinuity } from './proactive-continuity.js'

export { MAX_OUTPUT_TOKENS_PER_CALL }

// QQ 会话的工作区目录，第一次收到消息时自动创建。面板「连接」页能改（config.workspaceDir，#32）；
// 强制要求配置或 AURABOT_WORKSPACE 环境变量传入，严禁静默回退外部旧目录。
export const WORKSPACE_DIR = String(process.env.AURABOT_WORKSPACE || '').trim()

/** 现在用的工作区目录：优先取配置项 cfg.workspaceDir，未配置时取环境变量 AURABOT_WORKSPACE。严禁硬编码旧路径！ */
export const workspaceDirOf = (cfg) => {
  const dir = String(cfg?.workspaceDir || '').trim() || String(process.env.AURABOT_WORKSPACE || '').trim()
  return dir
}

/**
 * 校验 workspaceDir 路径合法性（Fail-Closed）：
 * 1. 强制要求非空：必须由 AURABOT_WORKSPACE 环境变量或插件配置 workspaceDir 显式传入；
 * 2. 严禁落回用户主目录（C:\Users\*）、C:\Aurabot 等外部旧目录；
 * 3. 必须位于 D:\DaFeiYu 体系内（测试环境显式使用系统临时目录除外）；
 * 违反任一规则立即抛错，拒绝加载插件，严禁静默落盘旧路径。
 */
export function assertWorkspaceDirValid(rawDir) {
  const dir = String(rawDir || '').trim()
  if (!dir) {
    throw new Error('[WORKSPACE_DIR_INVALID] workspaceDir 未配置。必须通过 AURABOT_WORKSPACE 环境变量或插件配置 workspaceDir 显式传入，严禁隐式回退或静默落盘！')
  }

  // 规范化路径
  const resolved = resolve(dir)
  const norm = resolved.replace(/\\/g, '/').toLowerCase()

  // 0. 测试沙盒豁免：系统临时目录（如 %TEMP% / tmpdir() 下的测试临时目录）
  const sysTmp = resolve(tmpdir()).replace(/\\/g, '/').toLowerCase()
  if (norm === sysTmp || norm.startsWith(sysTmp + '/')) {
    return resolved
  }

  // 1. 外部旧目录与个人主目录黑名单：严禁落入当前用户主目录、C:\Users、C:\Aurabot、D:\Aurabot 等
  const userHome = resolve(homedir()).replace(/\\/g, '/').toLowerCase()
  if (norm === userHome || norm.startsWith(userHome + '/') || norm.startsWith('c:/users/') || norm.startsWith('c:/aurabot') || norm.startsWith('d:/aurabot')) {
    throw new Error(`[WORKSPACE_DIR_INVALID] workspaceDir 严禁指向外部旧目录或个人主目录: ${resolved}`)
  }

  // 2. 必须位于显式声明的规范根目录内
  const configuredRoot = String(process.env.DAFEIYU_ROOT || '').trim()
  if (!configuredRoot) throw new Error('[DAFEIYU_ROOT_REQUIRED] 必须显式设置 DAFEIYU_ROOT，禁止硬编码回退')
  const dafeiyuRoot = resolve(configuredRoot).replace(/\\/g, '/').toLowerCase()
  const isDafeiyu = norm === dafeiyuRoot || norm.startsWith(dafeiyuRoot + '/')

  if (!isDafeiyu) {
    throw new Error(`[WORKSPACE_DIR_INVALID] workspaceDir 不在合法体系内: ${resolved}。必须位于 ${configuredRoot} 体系内（或系统临时目录），严禁静默落盘！`)
  }

  return resolved
}

export const WORKSPACE_TITLE = 'Aurabot · QQ'
const SOURCE_KIND = 'aurabot'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sessionKey = (id) => {
  const s = String(id ?? '')
  return s.startsWith('session-') ? s.slice(8) : s
}


/** 只读沙箱：主人私聊会话只给「看」的权限（读文件 / 翻日志 / 只读命令），不给写和改。 */
const readonlyApplied = new Set()
function applyReadOnlySandbox(agent, logger) {
  try {
    const s = agent && agent.session
    if (!s || typeof s.append !== 'function') return
    const sid = sessionKey(s.id ?? agent.id)
    if (!sid || readonlyApplied.has(sid)) return
    readonlyApplied.add(sid)
    s.append('sandbox/mode', { mode: 'read-only' })
    ;(logger || console).info?.(`会话 ${sid.slice(-8)} 已切到只读沙箱（能看不能改）`)
  } catch (error) {
    ;(logger || console).debug?.('只读沙箱设置失败：', error && error.message ? error.message : error)
  }
}

/**
 * hooks（扩展模块用，都可以不传）：
 *   message(msg) → true 表示这条消息被模块接管了，她不再处理
 *   reply(text, {chatId}) → 改写她要发的话；返回 null 表示这次不发
 *   deniedTools() → 不许出现在她 QQ 会话里的全局工具名（给其他 DSH 会话用的联动工具）
 *   groupDecide(decision, info) → 改群聊「回不回、怎么回」的决定 { reply, mode, reason }
 *   prompt(content, info) → 改交给她的内容（文字 / 图片块）；返回 null 表示这次不交给她
 *   items(items, info) → 改拆好的回复（每条 { kind: text|voice|sticker|poke|image, value, replyTo }）
 *   send(message, info) → 改最终发出去的 OneBot 消息段；返回 null 表示不发
 *   model(selection, chat) → 这个聊天用哪个模型 { provider, model, reasoningEffort }（同步）；selection 已经按主人「按聊天选模型」的设置算过
 *   poke(event) → true 表示戳一戳被模块接管了
 */
// AURABOT-CIRCUIT-REDESIGN-002: 硬护栏中止对「活跃主人私聊」的透明回执。
// 群聊 / 非主人私聊严格静默，绝不发送任何系统提示；回执不调用 LLM（0 Token）。
const ABORT_RECEIPT_REASONS = new Set([
  'TURN_CONTEXT_LIMIT_EXCEEDED',
  'COMPACTION_UNAVAILABLE',
  'COMPACTION_FAILED',
  'METER_FAULT',
  'MAX_TOOL_STEPS_EXCEEDED',
  'MAX_TOOL_CALLS_EXCEEDED',
  'DUPLICATE_TOOL_CALL_BLOCKED',
])

// 只有明确的 LLM 失败类型才回执；用户取消/普通网络中断/宿主关闭/备用 Provider 成功一律静默。
const FATAL_LLM_REASON_KINDS = new Set(['failed', 'error', 'request-error', 'model-error', 'llm-error', 'inference-error', 'llm_failed'])
const SILENT_REASON_KINDS = new Set(['aborted', 'cancelled', 'canceled', 'shutdown', 'closed', 'disposed', 'interrupted', 'superseded', 'user_cancelled'])
const NETWORK_FAILURE_RE = /(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|network error|连接中断|网络异常)/i

/** 把 LLM 异常归类为脱敏分类 + 简要错误码，绝不回显原始消息/堆栈/凭据。 */
function classifyLlmError(detail = '') {
  const s = String(detail)
  let label = '推理异常'
  if (/401|unauthor|invalid api key|authentication|not signed in|sign in/i.test(s)) label = '鉴权失败'
  else if (/402|insufficient|balance|余额/i.test(s)) label = '余额不足'
  else if (/429|rate limit|too many requests/i.test(s)) label = '触发限流'
  else if (/context|too long|max tokens|上下文/i.test(s)) label = '上下文超限'
  else if (/timeout|超时/i.test(s)) label = '请求超时'
  const m = s.match(/\b(401|402|403|429|500|502|503|504)\b/)
  return { label, code: m ? m[1] : '' }
}

/** 是否允许发送中止回执：仅 private 且本轮发送者里含主人。 */
export function shouldSendAbortReceipt({ chatId = '', senderIds = [], ownerQQ = '' } = {}) {
  const [kind, id] = String(chatId).split(':')
  if (kind !== 'private' || String(id) !== String(ownerQQ)) return false
  const ids = senderIds instanceof Set ? [...senderIds] : Array.isArray(senderIds) ? senderIds : []
  return ids.some((sid) => String(sid) === String(ownerQQ))
}

/** 生成硬护栏中止的中文回执文本；无需回执时返回 null。 */
export function buildAbortReceipt({ conclusion = {}, preAbort = {}, reasonKind = '', errorDetail = '' } = {}) {
  const reason = String(conclusion.reason || '')
  const sub = String(conclusion.subReason || '')
  const key = ABORT_RECEIPT_REASONS.has(sub) ? sub : (ABORT_RECEIPT_REASONS.has(reason) ? reason : '')
  const turnTokens = Number(preAbort.turnInputTokens || 0)
  const kTokens = turnTokens > 0 ? Math.round(turnTokens / 1000) : 0
  const stepLimit = CIRCUIT_BREAKER_LIMITS.MAX_TOOL_STEPS
  const callLimit = CIRCUIT_BREAKER_LIMITS.MAX_TOOL_CALLS_PER_TURN
  const maxTurnK = Math.round(CIRCUIT_BREAKER_LIMITS.MAX_TURN_INPUT_TOKENS / 1000)
  const compactionK = Math.round(CIRCUIT_BREAKER_LIMITS.COMPACTION_TRIGGER_TOKENS / 1000)
  const sig = String(preAbort.lastSignature || '')
  const toolName = sig ? sig.split(':')[0] : ''
  const dupCount = Number(preAbort.duplicateCount || 0)
  switch (key) {
    case 'TURN_CONTEXT_LIMIT_EXCEEDED':
      return `[系统提示] 上下文压缩后仍超过 ${maxTurnK}K 上限${kTokens ? `（当前约 ${kTokens}K）` : ''}，本轮已中止。`
    case 'COMPACTION_UNAVAILABLE':
      return `[系统提示] 上下文达到 ${compactionK}K 压缩线但压缩引擎不可用${kTokens ? `（当前约 ${kTokens}K）` : ''}，本轮已中止。`
    case 'COMPACTION_FAILED':
      return `[系统提示] 上下文压缩执行失败${kTokens ? `（当前约 ${kTokens}K）` : ''}，本轮已中止。`
    case 'METER_FAULT':
      return `[系统提示] 上下文 Token 计量异常，为防超限已安全中止本轮。`
    case 'MAX_TOOL_STEPS_EXCEEDED':
      return `[系统提示] 本轮工具执行达到 ${stepLimit} 步上限，已中止本轮推理。`
    case 'MAX_TOOL_CALLS_EXCEEDED':
      return `[系统提示] 本轮工具调用达到 ${callLimit} 次上限，已中止本轮推理。`
    case 'DUPLICATE_TOOL_CALL_BLOCKED':
      return `[系统提示] 触发工具死循环保护（${toolName || '某工具'} 同参重复 ${Math.max(dupCount, 4)} 次），本轮已中止，请换个方式说明。`
    default:
      break
  }
  // 致命的 LLM 鉴权/余额/推理异常：reasonKind 白名单 + 网络/取消类静默；仅回显脱敏分类与错误码
  const kind = String(reasonKind || '').toLowerCase()
  if (!kind || kind === 'completed' || SILENT_REASON_KINDS.has(kind) || !FATAL_LLM_REASON_KINDS.has(kind)) return null
  const rawError = String(errorDetail || conclusion.details || '')
  if (NETWORK_FAILURE_RE.test(rawError)) return null
  const { label, code } = classifyLlmError(rawError)
  return `[系统提示] 模型调用异常（${label}${code ? ` / ${code}` : ''}），本轮未能回复。`
}

// 模拟测试：这里面发出去的消息只记下来，不真发
const captureStore = new AsyncLocalStorage()
export function createHub({ dsh, getConfig, log, onebot, stickers, tts, buildTools, contextProviders, onActivity, memoryScore, onCommand, isMuted, moodEffects, localApi, hooks, availableModels, toolsGeneration, inboundSpool: initialSpool, identityProvider = null, getBehaviorGate = null }) {
  let inboundSpool = initialSpool || null
  let _identityProvider = identityProvider
  const resolveIdentityScope = createIdentityResolver(getConfig)
  const setInboundSpool = (s) => { inboundSpool = s }
  const gateway = getSecurityGateway({ getConfig, log })
  // AURABOT-CIRCUIT-REDESIGN-002: 默认 observe（纯记账观测）；未来无人值守后台任务可显式设
  // AURABOT_ROLLING_BUDGET_MODE=enforce 单独启用硬拦截。
  const rollingBudgetMode = process.env.AURABOT_ROLLING_BUDGET_MODE === 'enforce' ? 'enforce' : 'observe'
  const circuitBreakers = new LlmCircuitBreakersManager({
    log,
    isOwnerFn: (uid) => isOwner(getConfig(), uid),
    rollingBudgetMode,
  })
  // 心情对行为的影响（表情 / 语音概率、回复快慢、插话积极程度），没接就是 1
  const mood = () => (typeof moodEffects === 'function' ? moodEffects() : null) || { sticker: 1, voice: 1, delay: 1, chatty: 1 }
  const mapFile = () => dataDir('sessions.json')
  const map = () => readJson(mapFile(), () => ({ chats: {} }))
  const saveMap = (m) => writeJson(mapFile(), m)

  const mounted = new Map() // sessionKey → { agent, offs, chatId, toolsKey }  按会话记，agent 对象换了也能清掉旧工具（#90）
  const toolDisposers = new Map() // `${sessionKey}|${工具名}` → disposer，防注册表里残留同名工具时挂不上（#90）
  const sessionToChat = new Map() // sessionKey → chatId
  const turnState = new Map() // sessionKey → { lastTurn, text, images, senders:Set, system?: {resolve, reject} }
  const groupBuf = new Map() // groupId → [{t, uid, nick, text, at, replyId, quote}]
  const quoteCache = new Map() // replyId → { ok, who, uid, text, images, stickers, records, isBot }  引用消息解析缓存
  const groupInterjects = new Map() // groupId → [t]  她主动开口（插话、接话）的时间
  const groupSaid = new Map() // groupId → [t]  她每次在群里说话的时间（刹车用）
  const groupRefs = new Map() // groupId → { 编号: { mid, uid } }  上一段提示词里的编号，引用回复用
  const groupEngaged = new Map() // groupId → 加入话题到什么时候（毫秒）
  const ENGAGE_MS = 3 * 60_000
  const groupNames = new Map()
  const recentMedia = createRecentMedia({ log }) // 最近发来的图片和表情，短期落盘恢复
  const slowNoticeSent = new Set() // sessionKey → 这一轮已经发过「正在做」提示（慢工具，issue #74）
  const faces = createFaces({ onebot, log }) // QQ 系统表情：<face:名字> ↔ 编号
  const titleFilter = createTitleFilter({ getConfig, onebot, log }) // 勾选的群里，头衔是某个词的成员（别的机器人）不理
  const groupMembers = new Map() // groupId → { at, list }  群成员（真 @ 时按名字找人，缓存 10 分钟）
  const saidElsewhere = new Map() // chatId → [{ at, text }]  别处安排她在这里发的话，下次这个聊天交给她时补进去
  const continuityContext = new Map()
  let proactiveContinuity = null
  const inFlightProactive = new Set()
  const continuityStore = () => proactiveContinuity ||= createProactiveContinuity({ filePath: dataDir('proactive-continuity.jsonl'), log })

  async function waitForProactivePersistence() {
    while (inFlightProactive.size) await Promise.allSettled([...inFlightProactive])
  }

  async function membersOf(groupId) {
    const hit = groupMembers.get(groupId)
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.list
    try {
      const r = await onebot.call('get_group_member_list', { group_id: Number(groupId) }, { timeoutMs: 15000 })
      const list = Array.isArray(r) ? r : r?.data || []
      groupMembers.set(groupId, { at: Date.now(), list })
      return list
    } catch (error) {
      log.debug('拉群成员失败，@ 按文字发：', error.message)
      return hit?.list || []
    }
  }
  const sentIds = new Set()
  const stats = { received: 0, sent: 0, voice: 0, stickers: 0, errors: 0, day: new Date().toDateString() }
  let selfId = ''
  let lastChatAt = 0
  const lastTurnStartTimes = new Map() // chatId → 上次启动 LLM 回合的时间戳 (会话 3 秒防抖)
  let lastOwnerChatAt = 0
  let lastOwnerPrivateText = ''
  let lastBotToOwner = { at: 0, text: '' } // 她在主人私聊里最后说的话

  function bump(k) {
    const d = new Date().toDateString()
    if (stats.day !== d) Object.assign(stats, { received: 0, sent: 0, voice: 0, stickers: 0, errors: 0, day: d })
    stats[k]++
  }

  // ---------- 聊天流水（给空间日记、主动搭话、面板用） ----------
  function logChat(chatId, who, text, uid = '') {
    try {
      const d = new Date()
      const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      const dir = dataDir('chatlog')
      mkdirSync(dir, { recursive: true })
      appendFileSync(join(dir, `${day}.jsonl`), JSON.stringify({ t: Date.now(), chatId, who, ...(uid ? { uid: String(uid) } : {}), text: redact(String(text).slice(0, 500)) }) + '\n', 'utf8')
    } catch (error) {}
  }

  /** 有聊天流水的日期（升序）。 */
  function chatLogDays() {
    try {
      return readdirSync(dataDir('chatlog')).filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).map((n) => n.slice(0, 10)).sort()
    } catch (error) {
      return []
    }
  }

  function deleteChatLog(day) {
    try { unlinkSync(join(dataDir('chatlog'), `${day}.jsonl`)) } catch (error) {}
  }

  function chatLogOf(day) {
    // F16 止损：逐行解析、坏行单独计数。
    // 原来把整行 JSON.parse 包在一个大 try 里——只要有一行坏（appendFileSync 写半行、磁盘满），
    // 整天返回 []，调用方（consolidate）会当成「这天没内容」→ 跳过提炼、然后归档删除，且没有任何日志。
    const out = []
    let bad = 0
    let unreadable = 0
    try {
      const f = join(dataDir('chatlog'), `${day}.jsonl`)
      if (!existsSync(f)) return out
      for (const l of readFileSync(f, 'utf8').split('\n')) {
        if (!l.trim()) continue
        try { out.push(JSON.parse(l)) } catch (error) { bad++ }
      }
    } catch (error) {
      unreadable = 1
    }
    // 附带元信息：调用方据此判断「这一天是不是读全了」，读不全就不能按「已处理」删档
    out.badLines = bad
    out.unreadable = unreadable
    if (bad) console.warn(`[chatlog] ${day}.jsonl 有 ${bad} 行解析失败，已跳过（请人工检查该文件）`)
    return out
  }

  // ---------- 工作区与会话 ----------
  async function ensureWorkspace() {
    const reg = dsh.workspaceRegistry || dsh.get('workspaceRegistry')
    if (!reg) throw new Error('宿主没有 workspaceRegistry')
    const dir = assertWorkspaceDirValid(workspaceDirOf(getConfig()))
    mkdirSync(dir, { recursive: true })
    const norm = (p) => String(p || '').replace(/[\\/]+$/, '').toLowerCase()
    let ws = reg.list().find((w) => norm(w.path) === norm(dir))
    if (!ws) {
      ws = await reg.create(dir, WORKSPACE_TITLE)
      log.info('建好了工作区「' + WORKSPACE_TITLE + '」：' + dir)
    }
    return ws
  }

  function controller() {
    const c = dsh.get('sessionController')
    if (!c) throw new Error('宿主没有 sessionController（需要 DSH 桌面版 / Web 组合）')
    return c
  }

  function titleFor(chat) {
    const owner = getConfig().ownerName || '主人'
    if (chat.kind === 'system') return `QQ · ${chat.title || '后台'}`
    if (chat.kind === 'group') return `QQ 群 · ${groupNames.get(chat.groupId) || chat.groupId}`
    return chat.userId === getConfig().ownerQQ ? `QQ · ${owner}私聊` : `QQ 私聊 · ${chat.nickname || chat.userId}`
  }

  async function createSession(chat, level) {
    const ws = await ensureWorkspace()
    const preset = presetFor(level, getConfig())
    const r = await controller().create({ workspaceId: ws.id, agentPreset: preset })
    const sid = String(r.sessionId)
    try {
      await controller().rename({ sessionId: sid, title: titleFor(chat) })
    } catch (error) {
      log.debug('改会话标题失败：', error.message)
    }
    const m = map()
    m.chats[chat.chatId] = { sessionId: sid, preset, level, createdAt: Date.now(), title: titleFor(chat) }
    saveMap(m)
    log.info(`为 ${chat.chatId} 新建了 DSH 会话 ${sid.slice(-8)}（${preset}）`)
    return sid
  }

  async function resolveAgent(sid) {
    const live = dsh.agents.get(sid) || dsh.agents.get('session-' + sid)
    if (live) return live
    const r = await controller().resolveAgent(sid)
    if (r && r.agent) return r.agent
    const e = r && r.error
    throw Object.assign(new Error(e?.message || '恢复会话失败'), { code: e?.code })
  }

  /** 拿到这个 QQ 会话对应的活 agent（没有就建，权限档位变了就换新会话）。 */
  async function agentFor(chat) {
    const cfg = getConfig()
    const level = chat.kind === 'system' ? (chat.noTools ? 'chat' : 'social') : levelFor(cfg, chat)
    const preset = presetFor(level, cfg)
    const entry = map().chats[chat.chatId]
    let sid = entry && entry.preset === preset && entry.level === level ? entry.sessionId : ''
    let agent = null
    if (sid) {
      try {
        agent = await resolveAgent(sid)
      } catch (error) {
        log.warn(`会话 ${sid.slice(-8)} 恢复不了（${error.message}），换一个新的`)
        sid = ''
      }
      const reg = dsh.workspaceRegistry || dsh.get('workspaceRegistry')
      if (sid && reg && (reg.archivedSessionIds || []).includes(sid)) {
        log.info(`会话 ${sid.slice(-8)} 被归档了，换一个新的`)
        sid = ''
        agent = null
      }
    }
    if (!sid) {
      sid = await createSession(chat, level)
      agent = await resolveAgent(sid)
    }
    // 模型 / 思考强度和设置不一致就切过去（面板改了模型，下一条消息起生效）
    const target = await resolveTarget(chat)
    const want = keyOf(target)
    const m = map()
    if (want && m.chats[chat.chatId] && m.chats[chat.chatId].model !== want) {
      if (applyModel(agent, target)) {
        m.chats[chat.chatId].model = want
        saveMap(m)
        confirmedModels.set(chat.chatId, { provider: target.provider, model: target.model })
        log.info(`${chat.chatId} 的模型切到 ${want}`)
      } else {
        // P1-A: 模型切换失败时，绝不沿用目标模型兼容性判断；记录实际确认的模型或 null（未知）
        const actual = readAgentModel(agent, m.chats[chat.chatId].model)
        confirmedModels.set(chat.chatId, actual)
        log.warn(`${chat.chatId} 模型切换至 ${want} 失败，保持实际模型：${actual ? `${actual.provider}::${actual.model}` : 'UNCONFIRMED'}`)
      }
    } else if (target) {
      confirmedModels.set(chat.chatId, { provider: target.provider, model: target.model })
    }
    sessionToChat.set(sessionKey(sid), chat.chatId)
    mount(agent, chat, level)
    return { agent, sessionId: sid, level }
  }

  /** 这个聊天要用的模型：主人按聊天指定的 > 面板里选的全局模型（或 DSH 默认），扩展模块还可以再按聊天改。 */
  function targetModel(chat) {
    const cfg = getConfig()
    const t = defaultModel(dsh, cfg)
    let sel = t ? { provider: t.provider, model: t.model, reasoningEffort: cfg.model.reasoningEffort || '' } : null
    // 主人按聊天指定的模型（私聊 QQ 号 > 群号 > 所有私聊 / 所有群默认）；没指定或指定的模型已不存在就用上面的
    try {
      const r = resolveChatModel(cfg, chat, typeof availableModels === 'function' ? availableModels() : null)
      if (r) sel = { provider: r.provider, model: r.model, reasoningEffort: r.reasoningEffort || cfg.model.reasoningEffort || '' }
    } catch (error) {}
    if (hooks?.model && chat) {
      try {
        const r = hooks.model(sel, chat)
        if (r && r.provider && r.model) sel = { reasoningEffort: '', ...r }
      } catch (error) {}
    }
    return sel
  }
  /**
   * 想要的思考强度要先按模型能力收敛：没有推理元数据的模型（本地 Ollama、部分手写 provider）
   * 只要收到 reasoningEffort 就会被 DSH 整轮拒掉（UNSUPPORTED_REASONING_EFFORT），
   * 等于这个模型直接没法用。不支持就不传这个参数，让 DSH 用模型自己的默认。
   */
  async function resolveTarget(chat) {
    const t = targetModel(chat)
    if (!t) return null
    const effort = await pickReasoningEffort(dsh, t.provider, t.model, t.reasoningEffort)
    return { provider: t.provider, model: t.model, ...(effort ? { reasoningEffort: effort } : {}) }
  }
  const keyOf = (t) => (t ? `${t.provider}::${t.model}::${t.reasoningEffort || ''}` : '')
  const confirmedModels = new Map() // chatId → { provider, model } | null (null = 切换失败/无法确认)

  function parseModelKey(k) {
    if (!k || typeof k !== 'string') return null
    const parts = k.split('::')
    if (parts.length >= 2 && parts[0] && parts[1]) return { provider: parts[0], model: parts[1] }
    return null
  }

  function readAgentModel(agent, fallbackKey = '') {
    try {
      const agents = controller()?.agents
      const sel = (agents && typeof agents.selectionFor === 'function' ? agents.selectionFor(agent)?.current : null)
        || (agents && typeof agents.getSelection === 'function' ? agents.getSelection(agent) : null)
        || agent?.modelSelection || agent?.selection || agent?.session?.modelSelection
      if (sel && sel.provider && sel.model) return { provider: sel.provider, model: sel.model }
    } catch {}
    return parseModelKey(fallbackKey)
  }

  async function canSeeImagesForChat(chat, cfg, agent = null) {
    if (cfg?.model?.vision === 'off') return false
    if (cfg?.model?.vision === 'on') return true
    if (agent) {
      const actual = readAgentModel(agent, map().chats[chat?.chatId]?.model)
      if (!actual || !actual.provider || !actual.model) return false
      return (await modelVision(dsh, actual.provider, actual.model)) !== false
    }
    if (chat?.chatId && confirmedModels.has(chat.chatId)) {
      const confirmed = confirmedModels.get(chat.chatId)
      if (!confirmed || !confirmed.provider || !confirmed.model) return false
      return (await modelVision(dsh, confirmed.provider, confirmed.model)) !== false
    }
    return canSeeImages(dsh, cfg)
  }

  /** 让聊天会话用面板里选的模型和思考强度；只改这个会话，不改 DSH 的默认模型。 */
  function applyModel(agent, target) {
    try {
      if (!target) return false
      const sel = { provider: target.provider, model: target.model }
      if (target.reasoningEffort) sel.reasoningEffort = target.reasoningEffort
      // 活着的会话只认会话控制器内存里的选择：用它的 selectForNextRequest（selectModel 也是调它，
      // 但 selectModel 还会顺手改掉 DSH 的全局默认模型，我们不要）。拿不到就只写持久事件（重启恢复时生效）。
      const agents = controller().agents
      if (agents && typeof agents.selectForNextRequest === 'function') agents.selectForNextRequest(agent, sel)
      else agent.session.append('model/selection', sel)
      return true
    } catch (error) {
      log.debug('设置会话模型失败（用默认）：', error.message)
      return false
    }
  }

  function mount(agent, chat, level) {
    const sid = sessionKey(agent.session?.id ?? agent.id)
    if (level === 'full') applyReadOnlySandbox(agent, log)
    const tools = level !== 'chat' && typeof buildTools === 'function' ? buildTools({ chat, level, sessionId: sid }) : []
    const denied = (() => { try { return hooks?.deniedTools?.() || [] } catch (error) { return [] } })()
    // 模块（重）启动代际也进 key：热重载后工具名通常不变，但工具对象是旧实例的闭包（issue #73），
    // 只比名字会一直 return，会话里永远用旧实现/旧状态；带上代际就整套重挂。
    let gen = 0
    try { gen = typeof toolsGeneration === 'function' ? Number(toolsGeneration()) || 0 : 0 } catch (error) { gen = 0 }
    const toolsKey = tools.map((t) => t.name).sort().join(',') + '|' + denied.join(',') + '|gen:' + gen
    const prev = mounted.get(sid)
    // 工具清单变了（比如面板里开了生图）就整套重挂；同一个 agent 且没变就别动（改工具会让前缀缓存失效）
    if (prev && prev.agent === agent && prev.chatId === chat.chatId && prev.toolsKey === toolsKey) return
    if (prev) for (const off of prev.offs) { try { if (typeof off === 'function') off() } catch (error) {} }
    const offs = []
    // 联动工具是给 DSH 其他会话用的，她自己的 QQ 会话里不该有（陌生人的会话更不行）
    if (denied.length) {
      try { offs.push(agent.ctx.tools.restrict({ deny: denied })) } catch (error) { log.debug('屏蔽联动工具：', error.message) }
    }
    {
      // 内部合法静默终止工具 no_reply (AURABOT-LLM-CIRCUIT-BREAKERS-001)
      const noReplyTool = defineTool({
        name: 'no_reply',
        description: '当收到无须回应的群聊闲聊、分享卡片、系统通知或不适合回应的事件时调用此工具保持静默，结束当前回合，不向用户发送任何消息。',
        properties: {
          reason: str('保持沉默的原因，例如"分享卡片无须回应"、"非相关闲聊"'),
        },
        required: [],
        async execute(args, exec) {
          return circuitBreakers.handleNoReply({ sessionId: sid, reason: args?.reason, exec, agent })
        },
      })
      const allTools = [...tools, noReplyTool]

      for (const tool of allTools) {
        try {
          // 慢工具（生图 / 翻唱……）卡超过 1.5 秒就先发一条提示：不让主人以为她没收到（issue #74）。
          // 包装只加在挂给 agent 的份工具上；面板里直接调工具（host 路由）照旧。
          let reg = tool
          if (tool.slow) {
            const { slow, ...base } = tool
            const notice = typeof slow === 'string' ? slow : '好，我这就去做，做完跟你说一声。'
            reg = {
              ...base,
              async execute(args, exec) {
                let fired = false
                const timer = setTimeout(() => {
                  if (fired) return
                  fired = true
                  if (slowNoticeSent.has(sid)) return
                  slowNoticeSent.add(sid)
                  sendText(chat.chatId, notice, undefined, [], undefined).catch((error) => log.debug('慢工具提示没发出去：', error.message))
                }, 1500)
                timer.unref?.()
                try {
                  return await tool.execute(args, exec)
                } finally {
                  clearTimeout(timer)
                }
              },
            }
          }

          // AURABOT-LLM-CIRCUIT-BREAKERS-001: 工具步数与重复工具调用硬熔断拦截包装
          const originalExec = reg.execute
          reg = {
            ...reg,
            async execute(args, exec) {
              const check = circuitBreakers.checkToolCall({ sessionId: sid, toolName: tool.name, args, exec, agent })
              if (!check.allowed) {
                return { ok: false, message: check.message, reason: check.reason }
              }
              return await originalExec.call(this, args, exec)
            },
          }

          // 注册表里如果残留同名工具（旧 agent 作用域/旧版泄漏），先把我们记着的旧 disposer 清掉再注册
          const dkey = sid + '|' + tool.name
          const stale = toolDisposers.get(dkey)
          if (stale) { try { stale() } catch (error) {} toolDisposers.delete(dkey) }
          const off = agent.ctx.tools.register(reg)
          toolDisposers.set(dkey, off)
          offs.push(() => { toolDisposers.delete(dkey); try { off() } catch (error) {} })
        } catch (error) {
          log.warn(`工具 ${tool.name} 挂不上：`, error.message)
        }
      }
    }
    try {
      offs.push(agent.ctx.systemPrompt.context({
        name: 'aurabot-context',
        order: 905,
        text: () => {
          const parts = []
          for (const p of contextProviders || []) {
            try {
              const t = p({ chat, sessionId: sid })
              if (t) parts.push(t)
            } catch (error) {}
          }
          const continuity = continuityContext.get(chat.chatId)
          if (continuity) parts.push(continuity)
          // AURABOT-LLM-CIRCUIT-BREAKERS-001: 明确静默原则指令
          parts.push('【静默与无须回复原则】遇到无须回应的分享卡片、系统噪音、纯表情或不适合回应的事件，可以直接保持沉默（调用 no_reply 工具或输出空内容），不要强行回复。')
          return parts.join('\n\n')
        },
      }))
    } catch (error) {
      log.debug('挂上下文失败：', error.message)
    }
    try {
      if (typeof agent.ctx?.systemPrompt?.variable === 'function') {
        const vOff = agent.ctx.systemPrompt.variable('aurabot_core_identity', () => {
          if (_identityProvider) {
            try {
              const res = _identityProvider(chat)
              return res ? '\n\n' + res : ''
            } catch (e) {
              return ''
            }
          }
          return ''
        })
        offs.push(() => { try { vOff?.() } catch (e) {} })
      }
    } catch (error) {
      log.debug('挂 aurabot_core_identity 变量失败：', error.message)
    }
    mounted.set(sid, { agent, chatId: chat.chatId, offs, toolsKey })
  }

  // ---------- 发到 QQ ----------
  function targetOf(chatId) {
    const [kind, id] = String(chatId).split(':')
    return kind === 'group' ? { kind: 'group', id } : kind === 'private' ? { kind: 'private', id } : null
  }

  // AURABOT-CANARY-PRELAUNCH-003: 主人私聊唯一回复权限守卫 (Canary Outbound Gate)
  const PROACTIVE_SEND = Symbol('aurabot-proactive-send')
  let activeOwnerReplyContext = null // { chatId, messageId, timestamp }

  function startOwnerPrivateReply(chatId, messageId = null) {
    activeOwnerReplyContext = {
      chatId: String(chatId),
      messageId: messageId ? String(messageId) : null,
      timestamp: Date.now(),
    }
    return activeOwnerReplyContext
  }

  function clearOwnerPrivateReply(chatId = null) {
    if (!chatId || (activeOwnerReplyContext && activeOwnerReplyContext.chatId === String(chatId))) {
      activeOwnerReplyContext = null
    }
  }

  function getActiveOwnerReplyContext() {
    return activeOwnerReplyContext
  }

  function checkCanaryOutboundAllowed(chatId, opts = {}) {
    const cfg = getConfig()
    const tgt = targetOf(chatId)
    if (!tgt) {
      return { allowed: false, reason: `INVALID_CHAT_ID: ${chatId}` }
    }
    // 1. 群聊出站严格禁止 (无论谁发言，金丝雀期间完全静默)
    if (tgt.kind === 'group') {
      return { allowed: false, reason: 'GROUP_OUTBOUND_FORBIDDEN: 金丝雀期间群聊出站被严格禁止 (AURABOT-CANARY-PRELAUNCH-003)' }
    }
    // 2. 非主人私聊出站严格禁止
    if (tgt.kind !== 'private' || String(tgt.id) !== String(cfg.ownerQQ)) {
      return { allowed: false, reason: `NON_OWNER_PRIVATE_FORBIDDEN: 金丝雀期间仅允许主人私聊 (${cfg.ownerQQ})，目标: ${chatId}` }
    }
    if (opts[PROACTIVE_SEND] === 'owner-private') {
      if (!cfg.enabled) return { allowed: false, reason: 'PLUGIN_DISABLED: 插件总开关关闭' }
      if (cfg.behaviorGate?.ownerProactiveEnabled !== true) {
        return { allowed: false, reason: 'OWNER_PROACTIVE_DISABLED: 主人私聊主动表达未显式开放' }
      }
      return { allowed: true }
    }
    // 3. 必须处于活跃的主人私聊回复上下文中（严禁自主主动私聊、定时器/调度器私聊）
    if (!activeOwnerReplyContext) {
      return { allowed: false, reason: 'NO_ACTIVE_OWNER_REPLY_CONTEXT: 无活跃主人私聊回复上下文，严禁主动出站或定时任务出站' }
    }
    if (activeOwnerReplyContext.chatId !== String(chatId)) {
      return { allowed: false, reason: `REPLY_CONTEXT_CHAT_MISMATCH: 活跃上下文为 ${activeOwnerReplyContext.chatId}，尝试发送到 ${chatId}` }
    }
    // 4. 上下文有效时间窗口 (5 分钟)
    if (Date.now() - activeOwnerReplyContext.timestamp > 5 * 60 * 1000) {
      return { allowed: false, reason: 'REPLY_CONTEXT_EXPIRED: 主人私聊回复上下文已超时 (5分钟)' }
    }
    return { allowed: true }
  }

  // AURABOT-CANARY-FIX-001: OneBot 出口总闸（兜底所有绕过 hub 的直接 onebot.call）。
  // Canary 观察期内，除「真实主人入站触发的 private 回复」外，任何 OneBot 写动作一律 BLOCKED。
  const CANARY_WRITE_ACTION_RE = /^(?:send_|_send_|set_|delete_|add_|modify_|kick_|ban_|like_|comment_|create_|upload_|dismiss_|leave_|friend_)/i
  function isCanaryWriteAction(action) {
    return CANARY_WRITE_ACTION_RE.test(String(action || ''))
  }
  function guardOneBotCall(action, params = {}) {
    if (!isCanaryWriteAction(action)) return { allowed: true }
    // 唯一白名单：发给主人的私聊消息，且必须处于真实主人入站铸出的回复上下文内
    const target = params.user_id ?? params.target_id ?? params.userId
    const isOwnerPrivateSend = action === 'send_private_msg' ||
      (action === 'send_msg' && String(params.message_type || '') === 'private')
    const proactiveScope = params?.[PROACTIVE_SEND]
    if (proactiveScope === 'diary' && action === 'send_qzone_msg') {
      return canaryProactiveBlocked('diary')
        ? { allowed: false, reason: 'DIARY_PUBLISH_DISABLED: 日记发布未显式开放' }
        : { allowed: true }
    }
    if (proactiveScope === 'owner-private' && isOwnerPrivateSend && String(target) === String(getConfig().ownerQQ)) {
      const check = checkCanaryOutboundAllowed(`private:${target}`, { [PROACTIVE_SEND]: 'owner-private' })
      return check.allowed ? { allowed: true } : { allowed: false, reason: check.reason }
    }
    if (isOwnerPrivateSend && String(target) === String(getConfig().ownerQQ)) {
      const check = checkCanaryOutboundAllowed(`private:${target}`)
      return check.allowed ? { allowed: true } : { allowed: false, reason: check.reason }
    }
    return { allowed: false, reason: `NON_REPLY_ONEBOB_WRITE_FORBIDDEN: Canary 期间禁止 ${action}（仅允许主人私聊回复的 send_private_msg）` }
  }
  // 未显式开放的主动能力一律保持阻断；scope 只由本模块内部授权链使用。
  function canaryProactiveBlocked(scope = '') {
    const cfg = getConfig()
    if (scope === 'owner-private') return !cfg.enabled || cfg.behaviorGate?.ownerProactiveEnabled !== true
    if (scope === 'diary') return !cfg.enabled || cfg.behaviorGate?.diaryPublishEnabled !== true
    return true
  }
  function proactiveOneBotParams(scope, action, params = {}) {
    if (scope !== 'diary' || action !== 'send_qzone_msg' || canaryProactiveBlocked(scope)) return null
    return { ...params, [PROACTIVE_SEND]: scope }
  }
  // 由 host 注入的真实压缩执行器（DSH ctx.compaction.compactNow），供后台系统会话共用
  let injectedCompactionHandler = null
  function setCompactionHandler(fn) {
    injectedCompactionHandler = typeof fn === 'function' ? fn : null
  }
  try { onebot.setCallGuard?.(guardOneBotCall) } catch (error) { log.warn('挂载 OneBot 出站总闸失败：', error.message) }

  const DELIVERY_SKIPPED = 'skipped'
  function recordDeliveryState(state, status, reason = '') {
    if (!state) return
    state.status = status
    if (reason) state.reason = String(reason)
  }

  async function sendSegments(chatId, message, note, { force = false, proactive = false, deliveryState = null } = {}) {
    const cfg = getConfig()
    const tgt = targetOf(chatId)
    if (!tgt) {
      recordDeliveryState(deliveryState, DELIVERY_STATUS.FAILED, 'INVALID_CHAT_ID')
      return null
    }

    // AURABOT-CANARY-PRELAUNCH-003: 主人私聊唯一回复权限硬守卫
    const canaryCheck = checkCanaryOutboundAllowed(chatId, proactive ? { [PROACTIVE_SEND]: 'owner-private' } : {})
    if (!canaryCheck.allowed) {
      recordDeliveryState(deliveryState, DELIVERY_STATUS.FAILED, canaryCheck.reason)
      log.warn(`[CanaryOutboundGate] 出站拦截 → ${chatId}：${canaryCheck.reason}`)
      return null
    }

    // 出站前最后一道价值观 / 隐私红线（轻量同步规则，不消耗行为配额）
    const guardText = Array.isArray(message)
      ? message.filter((seg) => seg && seg.type === 'text').map((seg) => String(seg.data?.text || '')).join('\n')
      : String(message || '')
    const guardVerdict = checkOutboundValueGuard(guardText, {
      scene: tgt.kind,
      config: cfg.behaviorGate?.valueGuard,
    })
    if (!guardVerdict.ok) {
      recordDeliveryState(deliveryState, DELIVERY_STATUS.FAILED, guardVerdict.reason)
      log.warn(`[ValueGuard] 出站拦截 → ${chatId}：${guardVerdict.reason}`)
      return null
    }

    // AURABOT-SECURITY-001 (VULN-DATA-001): 出站消息敏感信息脱敏与 Canary 拦截
    const outContext = gateway.resolveInboundContext({
      userId: tgt.kind === 'private' ? tgt.id : null,
      groupId: tgt.kind === 'group' ? tgt.id : null,
      kind: tgt.kind,
    }, cfg)

    if (Array.isArray(message)) {
      message = message.map((seg) => {
        if (seg && seg.type === 'text' && typeof seg.data?.text === 'string') {
          const inspected = gateway.inspectOutbound(outContext, seg.data.text)
          return { ...seg, data: { ...seg.data, text: inspected.text } }
        }
        return seg
      })
    }
    if (typeof note === 'string') {
      const inspectedNote = gateway.inspectOutbound(outContext, note)
      note = inspectedNote.text
    }
    // 扩展模块最后改一次（加签名、过滤敏感词、转发到别处……）；返回 null 就不发
    if (hooks?.send) {
      try {
        const next = await hooks.send(message, { chatId, note, force })
        if (next === null) {
          recordDeliveryState(deliveryState, DELIVERY_SKIPPED, 'outbound_hook_suppressed')
          log.info(`扩展模块拦下了 → ${chatId}：${note}`)
          return null
        }
        if (Array.isArray(next)) message = next
      } catch (error) {
        recordDeliveryState(deliveryState, DELIVERY_STATUS.FAILED, error.message)
        log.warn('扩展模块改写发送内容出错：', error.message)
        return null
      }
    }
    if (deliveryState) {
      deliveryState.sentText = Array.isArray(message)
        ? message.filter((seg) => seg?.type === 'text').map((seg) => String(seg.data?.text || '')).join('').trim()
        : String(message || '').trim()
    }
    const cap = captureStore.getStore()
    if (cap) {
      cap.push({ chatId, note, message })
      recordDeliveryState(deliveryState, DELIVERY_SKIPPED, 'simulated')
      return { message_id: 'sim-' + cap.length }
    }
    if (force) {}
    else if (!cfg.enabled) {
      recordDeliveryState(deliveryState, DELIVERY_STATUS.FAILED, 'PLUGIN_DISABLED')
      log.info(`总开关关着，没发 → ${chatId}：${note}`)
      return null
    }
    else if (cfg.dryRun) {
      recordDeliveryState(deliveryState, DELIVERY_SKIPPED, 'DRY_RUN')
      log.info(`试运行（没真发）→ ${chatId}：${note}`)
      return null
    }
    const action = tgt.kind === 'group' ? 'send_group_msg' : 'send_private_msg'
    const params = tgt.kind === 'group'
      ? { group_id: Number(tgt.id), message }
      : { user_id: Number(tgt.id), message, ...(proactive ? { [PROACTIVE_SEND]: 'owner-private' } : {}) }
    try {
      const r = await onebot.call(action, params, proactive ? { retries: 0 } : undefined)
      // P1-B: 空回执不能视为成功送达；主动消息还必须有真实 message_id，且不自动重试。
      const validReceipt = r && typeof r === 'object' && (proactive
        ? r.message_id !== undefined && r.message_id !== null && String(r.message_id) !== ''
        : (r.message_id !== undefined || r.ok === true))
      if (!validReceipt) {
        // 真实 OneBot Client 会把损坏/缺失回执抛为 typed UNKNOWN；兼容分支只面向旧式注入实现。
        recordDeliveryState(deliveryState, DELIVERY_STATUS.FAILED, 'INVALID_RECEIPT')
        bump('errors')
        log.warn(`[DELIVERY_FAILED] 发到 ${chatId} 回执无效或为空：`, JSON.stringify(r))
        return null
      }
      recordDeliveryState(deliveryState, DELIVERY_STATUS.DELIVERED)
      if (deliveryState) deliveryState.messageId = String(r.message_id)
      if (r.message_id !== undefined) {
        sentIds.add(String(r.message_id))
        if (sentIds.size > 500) sentIds.delete(sentIds.values().next().value)
      }
      bump('sent')
      return r
    } catch (error) {
      const unknown = error?.delivery === DELIVERY_STATUS.UNKNOWN || error?.code === 'DELIVERY_UNKNOWN'
      recordDeliveryState(deliveryState, unknown ? DELIVERY_STATUS.UNKNOWN : DELIVERY_STATUS.FAILED, error?.message || 'ONEBOT_CALL_FAILED')
      bump('errors')
      log.warn(unknown ? `[DELIVERY_UNKNOWN] 发到 ${chatId}：${error.message}` : `[DELIVERY_FAILED] 发到 ${chatId}：${error.message}`)
      return null
    }
  }

  /** replyId：要引用回复的那条 QQ 消息（可选）。 */
  const quote = (replyId) => (replyId ? [{ type: 'reply', data: { id: String(replyId) } }] : [])

  const mention = (userId, segs = []) => (userId && !segs.some((s) => s.type === 'at' && String(s.data?.qq) === String(userId)) ? [{ type: 'at', data: { qq: String(userId) } }, { type: 'text', data: { text: ' ' } }] : [])

  async function sendText(chatId, text, replyId, missed, userId, proactive = false, deliveryState = null) {
    // 文字里的 <face:名字> 换成 QQ 系统表情，和文字在同一条消息里；系统表情关着就去掉标签
    let segs = getConfig().stickers.faces ? textToSegments(text, faces.idOf) : [{ type: 'text', data: { text: stripFaceTags(text) } }]
    // 群里的 @名字 / <at:QQ号> 换成真 @（对方会收到提醒）
    if (chatId.startsWith('group:') && hasMention(text)) segs = expandMentions(segs, await membersOf(chatId.slice(6)), missed)
    if (!segs.length || (segs.length === 1 && segs[0].type === 'text' && !segs[0].data.text.trim())) {
      recordDeliveryState(deliveryState, DELIVERY_STATUS.FAILED, 'EMPTY_TEXT')
      return null
    }
    return sendSegments(chatId, [...quote(replyId), ...mention(userId, segs), ...segs], (replyId ? '[引用] ' : '') + text.slice(0, 60), { proactive, deliveryState })
  }

  async function sendVoice(chatId, text, replyId, userId, proactive = false, deliveryState = null) {
    try {
      // 表情标签 / emoji 不念出来：TTS 只念能说的字（用户反馈：发语音时「呲牙」被读出来）
      const spoken = speakableText(text)
      if (!spoken) throw new Error('这条语音里只有表情/符号，没有能念的字')
      const { file, engine } = await tts.speak(spoken)
      const b64 = readFileSync(file).toString('base64')
      // QQ 客户端不支持「引用 / @ + 语音」同一条消息：这样发电脑 QQ 是空白气泡、手机 QQ 提示
      // 「该消息类型暂不支持查看」，语音也听不到（issue #103）。语音条一律单独成条，引用和 @ 只能放弃。
      if (replyId || userId) log.debug(`语音条不能带引用/@（QQ 限制），单独发：${chatId}`)
      const r = await sendSegments(chatId, [{ type: 'record', data: { file: 'base64://' + b64 } }], `[语音·${engine}] ${text.slice(0, 40)}`, { proactive, deliveryState })
      if (r || getConfig().dryRun || !getConfig().enabled) bump('voice')
      if (!r && getConfig().enabled && !getConfig().dryRun) {
        if (deliveryState?.status === DELIVERY_STATUS.UNKNOWN) return null
        throw new Error('网关没接受语音')
      }
      return true
    } catch (error) {
      // 语音可能已经提交但回执丢失时，绝不能改发文字造成重复消息。
      if (deliveryState?.status === DELIVERY_STATUS.UNKNOWN || error?.delivery === DELIVERY_STATUS.UNKNOWN || error?.code === 'DELIVERY_UNKNOWN') return null
      log.warn('语音没发出去，改发文字：', error.message)
      const fallback = await sendText(chatId, text, replyId, undefined, userId, proactive, deliveryState)
      return fallback || false
    }
  }

  /** 戳回去：私聊戳对方，群里戳最近戳她的人（没人戳过就戳这一段最后说话的人）。 */
  async function pokeBack(chatId, deliveryState = null) {
    const canaryCheck = checkCanaryOutboundAllowed(chatId)
    if (!canaryCheck.allowed) {
      recordDeliveryState(deliveryState, DELIVERY_STATUS.FAILED, canaryCheck.reason)
      log.warn(`[CanaryOutboundGate] 戳一戳拦截 → ${chatId}：${canaryCheck.reason}`)
      return null
    }
    const cfg = getConfig()
    const group = chatId.startsWith('group:') ? chatId.slice(6) : ''
    const target = group ? lastPoker.get(chatId) || lastSpeaker.get(chatId) : chatId.slice(8)
    if (!target) {
      recordDeliveryState(deliveryState, DELIVERY_STATUS.FAILED, 'POKE_TARGET_MISSING')
      return null
    }
    if (!cfg.enabled || cfg.dryRun) {
      recordDeliveryState(deliveryState, cfg.dryRun ? DELIVERY_SKIPPED : DELIVERY_STATUS.FAILED, cfg.dryRun ? 'DRY_RUN' : 'PLUGIN_DISABLED')
      return log.info(`试运行（没真戳）→ ${chatId}：戳了戳 ${target}`)
    }
    try {
      const r = await onebot.call('send_poke', { user_id: Number(target), ...(group ? { group_id: Number(group) } : {}) }, { timeoutMs: 10000 })
      recordDeliveryState(deliveryState, DELIVERY_STATUS.DELIVERED)
      log.info(`${chatId}：她戳了戳 ${target}`)
      return r
    } catch (error) {
      const unknown = error?.delivery === DELIVERY_STATUS.UNKNOWN || error?.code === 'DELIVERY_UNKNOWN'
      recordDeliveryState(deliveryState, unknown ? DELIVERY_STATUS.UNKNOWN : DELIVERY_STATUS.FAILED, error?.message || 'POKE_FAILED')
      log.debug('戳一戳失败：', error.message)
      return null
    }
  }

  /** 把一个音频文件当语音条发出去（翻唱用）。 */
  async function sendVoiceFile(chatId, file, note) {
    const b64 = readFileSync(file).toString('base64')
    const r = await sendSegments(chatId, [{ type: 'record', data: { file: 'base64://' + b64 } }], note || '[语音]')
    if (r || getConfig().dryRun || !getConfig().enabled) bump('voice')
    if (!r && getConfig().enabled && !getConfig().dryRun) throw new Error('网关没接受这条语音')
    return r
  }

  // 发文件：网关可能和插件不在同一台机器上（Docker / 远程 OneBot），它看不到本机路径，
  // 所以按本机路径发失败时，小文件会用 base64 再试一次；超时留长一点，别把大文件上传误判成失败。
  // 安全默认（#52）：功能默认关；只允许发 QQ 工作区（她平时写文件的地方）和面板里额外加的目录里的文件；
  // 单个文件有大小上限；只在主人私聊里能触发；发了什么会写进日志。
  const FILE_TIMEOUT_MS = 120_000
  const FILE_BASE64_MAX = 30 * 1024 * 1024
  const isExternalFile = (s) => /^(https?:\/\/|base64:\/\/)/i.test(s)
  const fileLabel = (name, src) => String(name || '').trim() || basename(src.split(/[?#]/)[0]) || '文件'
  const fileRootsOf = (cfg) => [workspaceDirOf(cfg) ? assertWorkspaceDirValid(workspaceDirOf(cfg)) : '', ...(Array.isArray(cfg?.files?.dirs) ? cfg.files.dirs : [])]
    .filter(Boolean)
    .map((d) => { try { return resolve(String(d)) } catch (error) { return '' } })
    .filter(Boolean)
  const insideRoots = (file, roots) => {
    let p
    try { p = resolve(file) } catch (error) { return false }
    return roots.some((root) => {
      const rel = relative(root, p)
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
    })
  }

  /** 把一个文件当文件发到 QQ（OneBot upload_private_file / upload_group_file）。file 可以是本机绝对路径、网址或 base64://。 */
  async function sendFile(chatId, file, name) {
    const cfg = getConfig()
    const tgt = targetOf(chatId)
    if (!tgt) return null

    // AURABOT-CANARY-PRELAUNCH-003: 主人私聊唯一回复权限硬守卫
    const canaryCheck = checkCanaryOutboundAllowed(chatId)
    if (!canaryCheck.allowed) {
      log.warn(`[CanaryOutboundGate] 发文件拦截 → ${chatId}：${canaryCheck.reason}`)
      throw new Error(`[CanaryOutboundGate] 发文件拦截：${canaryCheck.reason}`)
    }
    if (!cfg.files?.enabled) throw new Error('发文件没打开（面板「聊天」页 → 发文件），打开后才能发')
    const src = String(file ?? '').trim()
    if (!src) throw new Error('要发哪个文件？')

    // AURABOT-SECURITY-001 (VULN-TOOL-001): 确定性工具调用权限与路径沙箱校验
    const toolContext = gateway.resolveInboundContext({
      userId: tgt.kind === 'private' ? tgt.id : null,
      groupId: tgt.kind === 'group' ? tgt.id : null,
      kind: tgt.kind,
    }, cfg)
    const authRes = gateway.authorizeToolCall(toolContext, 'qq_send_file', 'SEND', src, { name, target: src })
    if (!authRes.allowed) {
      throw new Error(`安全策略拦截：${authRes.reason}`)
    }

    const external = isExternalFile(src)
    const maxBytes = Math.max(1, Number(cfg.files.maxMB) || 50) * 1024 * 1024
    let size = 0
    if (!external) {
      if (!isAbsolute(src)) throw new Error('要发本机文件得给绝对路径')
      if (!existsSync(src)) throw new Error(`找不到这个文件：${src}`)
      const st = statSync(src)
      if (!st.isFile()) throw new Error(`这不是文件：${src}`)
      size = st.size
      const roots = fileRootsOf(cfg)
      if (roots.length && !insideRoots(src, roots)) throw new Error('这个文件不在允许发送的目录里（面板「聊天」页 → 发文件 可以加目录）')
      if (size > maxBytes) throw new Error(`文件太大（${(size / 1024 / 1024).toFixed(1)} MB），上限 ${Math.round(maxBytes / 1024 / 1024)} MB`)
    }
    const label = fileLabel(name, src)
    // 模拟测试：只记下来，不真发
    const cap = captureStore.getStore()
    if (cap) {
      cap.push({ chatId, note: `[文件] ${label}`, message: [{ type: 'file', data: { file: src, name: label } }] })
      return { message_id: 'sim-' + cap.length }
    }
    if (!cfg.enabled) { log.info(`总开关关着，没发 → ${chatId}：[文件] ${label}`); return null }
    if (cfg.dryRun) { log.info(`试运行（没真发）→ ${chatId}：[文件] ${label}`); return null }
    const action = tgt.kind === 'group' ? 'upload_group_file' : 'upload_private_file'
    const params = tgt.kind === 'group'
      ? { group_id: Number(tgt.id), file: src, name: label }
      : { user_id: Number(tgt.id), file: src, name: label }
    const srcLabel = external ? (src.startsWith('base64://') ? 'base64' : '外部地址') : size < 1024 ? size + ' B' : Math.round(size / 1024) + ' KB'
    try {
      const r = await onebot.call(action, params, { timeoutMs: FILE_TIMEOUT_MS })
      bump('sent')
      log.info(`${chatId}：发文件「${label}」（${srcLabel}）`)
      return r
    } catch (error) {
      // 网关看不到本机路径（远程 / 容器）时，小文件改用 base64 再试
      const canRetryBase64 = !external && size <= Math.min(FILE_BASE64_MAX, maxBytes)
      if (!canRetryBase64) {
        bump('errors')
        throw new Error(`发文件失败：${error.message}`)
      }
      try {
        const b64 = 'base64://' + readFileSync(src).toString('base64')
        const r = await onebot.call(action, { ...params, file: b64 }, { timeoutMs: FILE_TIMEOUT_MS })
        bump('sent')
        log.info(`${chatId}：发文件「${label}」（网关看不到本机路径，改走 base64）`)
        return r
      } catch (error2) {
        bump('errors')
        throw new Error(`发文件失败：${error2.message || error.message}`)
      }
    }
  }

  async function sendSticker(chatId, query, replyId, userId, proactive = false, deliveryState = null) {
    // 面板里把表情包关了：回复里的 <sticker:…>、工具、扩展模块要发的一律不发（#31）
    if (!getConfig().stickers.enabled) {
      recordDeliveryState(deliveryState, DELIVERY_STATUS.FAILED, 'STICKERS_DISABLED')
      log.debug(`表情包关着，「${typeof query === 'object' ? query?.name || '' : query}」不发`)
      return false
    }
    const item = query && typeof query === 'object' ? query : stickers.match(query)
    if (!item) {
      recordDeliveryState(deliveryState, DELIVERY_STATUS.FAILED, 'STICKER_NOT_FOUND')
      log.debug(`没找到「${query}」这张表情，跳过`)
      return false
    }
    const seg = stickers.segmentFor(item)
    if (!seg) {
      recordDeliveryState(deliveryState, DELIVERY_STATUS.FAILED, 'STICKER_SEGMENT_UNAVAILABLE')
      return false
    }
    const sent = await sendSegments(chatId, [...quote(replyId), ...mention(userId), seg], `[表情] ${item.name || item.md5.slice(0, 8)}`, { proactive, deliveryState })
    if (!sent) return sent
    stickers.markUsed?.(item.md5)
    bump('stickers')
    return true
  }

  async function sendImage(chatId, src, replyId, userId, proactive = false, deliveryState = null) {
    try {
      const buf = await fetchImage(src, { maxBytes: 10 * 1024 * 1024 })
      return await sendSegments(chatId, [...quote(replyId), ...mention(userId), { type: 'image', data: { file: 'base64://' + buf.toString('base64') } }], `[图片] ${src.slice(-40)}`, { proactive, deliveryState })
    } catch (error) {
      recordDeliveryState(deliveryState, DELIVERY_STATUS.FAILED, error.message)
      log.warn('图片发不出去：', error.message)
      return null
    }
  }

  /** 一轮回复落地：拆条、语音、表情。 */
  async function deliver(chatId, text, opts = {}) {
    const proactive = opts[PROACTIVE_SEND] === 'owner-private'
    const noReplyResult = (reason) => ({ ok: true, noReply: true, deliveryStatus: DELIVERY_SKIPPED, reason, confirmedIndices: [], receipts: [] })
    // 静默回复没有出站副作用，即使回复上下文已收尾，也应明确成功而非被出站闸门误判失败。
    const initialReply = parseReply(text)
    if (initialReply.silent) {
      log.info(`${chatId}：她选择不说话`)
      if (chatId.startsWith('group:')) groupEngaged.delete(chatId.slice(6))
      return noReplyResult('model_no_reply')
    }
    // AURABOT-CANARY-PRELAUNCH-003: 主人私聊唯一回复权限硬守卫
    const canaryCheck = checkCanaryOutboundAllowed(chatId, proactive ? { [PROACTIVE_SEND]: 'owner-private' } : {})
    if (!canaryCheck.allowed) {
      log.warn(`[CanaryOutboundGate] deliver 拦截 → ${chatId}：${canaryCheck.reason}`)
      return { ok: false, deliveryStatus: DELIVERY_STATUS.FAILED, reason: canaryCheck.reason, confirmedIndices: [] }
    }
    const cfg = getConfig()
    if (!cfg.enabled && !opts.simulate) {
      return { ok: false, deliveryStatus: DELIVERY_STATUS.FAILED, reason: 'PLUGIN_DISABLED', confirmedIndices: [] }
    }
    if (hooks?.reply) {
      try {
        const next = await hooks.reply(text, { chatId, userText: opts.userText || '' })
        if (next === null) {
          log.info(`${chatId}：扩展模块拦下了这次回复`)
          return noReplyResult('reply_hook_suppressed')
        }
        if (typeof next === 'string') text = next
      } catch (error) {
        log.warn('扩展模块改写回复出错：', error.message)
      }
    }
    const r = parseReply(text)
    if (r.silent) {
      log.info(`${chatId}：她选择不说话`)
      if (chatId.startsWith('group:')) groupEngaged.delete(chatId.slice(6)) // 不想聊就退出这个话题
      return noReplyResult('model_no_reply')
    }
    let items = r.items
    // 对方明确要语音、她却只打了字：整段改成语音发（模型偶尔会忘，这里兜底）
    if (!proactive && opts.wantVoice && cfg.voice.enabled && !items.some((i) => i.kind === 'voice')) {
      const spoken = items.filter((i) => i.kind === 'text').map((i) => i.value).join('，')
      if (spoken && spoken.length <= 300) items = [{ kind: 'voice', value: spoken }, ...items.filter((i) => i.kind !== 'text')]
    }
    // 短回复按概率整条变语音（cfg.voice.autoChance > 0 时才触发）
    const texts = items.filter((i) => i.kind === 'text')
    const autoChance = Number(cfg.voice?.autoChance) || 0
    if (!proactive && cfg.voice?.enabled && autoChance > 0 && items.length === texts.length && texts.length > 0) {
      const all = texts.map((t) => t.value).join('，')
      if (all.length <= (cfg.voice.autoMaxChars || 80) && Math.random() < autoChance * mood().voice) items = [{ kind: 'voice', value: all }]
    }
    const inGroup = chatId.startsWith('group:')
    // 群里别刷屏：一段最多 3 条
    if (inGroup && items.length > 3) items = items.slice(0, 3)
    // 按概率补一张表情（群里已经有两条以上就不补了）
    if (!proactive && cfg.stickers.enabled && !items.some((i) => i.kind === 'sticker') && !(inGroup && items.length >= 2) && Math.random() < cfg.stickers.autoChance * mood().sticker) {
      const pick = stickers.pickForReply(texts.map((t) => t.value).join(' '))
      if (pick) items.push({ kind: 'sticker', value: pick })
    }
    if (hooks?.items) {
      try {
        const next = await hooks.items(items, { chatId, text, userText: opts.userText || '' })
        if (next === null) {
          log.info(`${chatId}：扩展模块拦下了这次回复`)
          return noReplyResult('items_hook_suppressed')
        }
        if (Array.isArray(next)) items = next
      } catch (error) {
        log.warn('扩展模块改写回复出错：', error.message)
      }
    }
    if (!items.length) return noReplyResult('empty_items')
    // 一段只有一个人明确 @ / 引用她时，第一条回复引用并 @ 那个人；多人同时叫她不猜。
    // 模型明确选了引用编号时尊重它，不再自动引用另一条。
    const refs = inGroup ? groupRefs.get(chatId.slice(6)) || {} : {}
    const explicit = items.some((item) => item.replyTo)
    const firstSendable = items.findIndex((item) => item.kind === 'text' || item.kind === 'voice' || item.kind === 'image' || (item.kind === 'sticker' && cfg.stickers.enabled && Boolean(item.value && typeof item.value === 'object' ? item.value : stickers.match(item.value))))
    const missedAt = [] // 写了 @ 却没对上群里人的名字
    const confirmed = new Set(Array.isArray(opts.confirmedIndices) ? opts.confirmedIndices : [])
    const uncertain = new Set(Array.isArray(opts.uncertainIndices) ? opts.uncertainIndices : [])
    const receipts = []
    if (uncertain.size) {
      return { ok: false, deliveryStatus: DELIVERY_STATUS.UNKNOWN, reason: 'DELIVERY_UNKNOWN', confirmedIndices: [...confirmed], uncertainIndices: [...uncertain], missedAt, receipts }
    }
    const skipped = new Set()
    const shouldVerifySend = Boolean(cfg.enabled && !cfg.dryRun && !opts.simulate)
    for (let i = 0; i < items.length; i++) {
      if (confirmed.has(i)) continue
      const it = items[i]
      const selected = it.replyTo ? refs[it.replyTo] : (!explicit && i === firstSendable ? opts.autoReply : null)
      const replyId = selected?.mid
      const userId = selected && opts.autoReply?.uid === selected.uid ? selected.uid : undefined
      if (it.replyTo && !replyId) log.debug(`${chatId}：引用的编号 ${it.replyTo} 对不上，正常发`)
      const itemDelivery = { status: null, reason: '' }
      let sendRes = true
      if (it.kind === 'text') sendRes = await sendText(chatId, it.value, replyId, missedAt, userId, proactive, itemDelivery)
      else if (it.kind === 'voice') {
        if (cfg.voice.enabled) sendRes = await sendVoice(chatId, it.value, replyId, userId, proactive, itemDelivery)
        else sendRes = await sendText(chatId, it.value, replyId, missedAt, userId, proactive, itemDelivery)
      } else if (it.kind === 'sticker') sendRes = await sendSticker(chatId, it.value, replyId, userId, proactive, itemDelivery)
      else if (it.kind === 'poke') {
        if (proactive) return { ok: false, deliveryStatus: DELIVERY_STATUS.FAILED, confirmedIndices: [...confirmed], failedIndex: i, reason: 'proactive_poke_forbidden', missedAt, receipts }
        if (!opts.simulate) sendRes = await pokeBack(chatId, itemDelivery)
      }
      else if (it.kind === 'image') sendRes = await sendImage(chatId, it.value, replyId, userId, proactive, itemDelivery)
      if (shouldVerifySend && itemDelivery.status !== DELIVERY_SKIPPED && (sendRes === null || sendRes === false || itemDelivery.status !== DELIVERY_STATUS.DELIVERED)) {
        const unknown = itemDelivery.status === DELIVERY_STATUS.UNKNOWN
        return {
          ok: false,
          deliveryStatus: unknown ? DELIVERY_STATUS.UNKNOWN : DELIVERY_STATUS.FAILED,
          reason: unknown ? 'DELIVERY_UNKNOWN' : (itemDelivery.reason || 'onebot_delivery_failed'),
          confirmedIndices: [...confirmed],
          uncertainIndices: unknown ? [i] : [],
          failedIndex: i,
          missedAt,
          receipts,
        }
      }
      if (itemDelivery.status === DELIVERY_SKIPPED) skipped.add(i)
      confirmed.add(i)
      receipts.push({
        index: i,
        kind: it.kind,
        text: itemDelivery.sentText || (it.kind === 'text' || it.kind === 'voice' ? String(it.value || '') : ''),
        messageId: itemDelivery.messageId || '',
        status: itemDelivery.status,
      })
      if (i < items.length - 1 && !opts.simulate) await sleep(bubbleDelay(items[i + 1].kind === 'text' ? items[i + 1].value : '') * mood().delay)
    }
    if (opts.simulate) return items
    if (inGroup) {
      const gid = chatId.slice(6)
      const said = (groupSaid.get(gid) || []).filter((t) => Date.now() - t < 3600_000)
      said.push(Date.now())
      groupSaid.set(gid, said)
      groupEngaged.set(gid, Date.now() + ENGAGE_MS) // 在群里说了话 = 加入了话题
    }
    const said = items.map((i) => (i.kind === 'text' || i.kind === 'voice' ? i.value : `[${i.kind}]`)).join(' ')
    logChat(chatId, 'bot', said)
    // 不是这个聊天自己那一轮发的（主人在私聊里让她去群里说、扩展模块代发）：记下来，下次这个聊天交给她时告诉她自己说过什么
    if (!opts.own) saidElsewhere.set(chatId, [...(saidElsewhere.get(chatId) || []), { at: Date.now(), text: said.slice(0, 300) }].slice(-5))
    lastChatAt = Date.now()
    if (chatId === `private:${cfg.ownerQQ}`) lastBotToOwner = { at: Date.now(), text: items.filter((i) => i.kind === 'text' || i.kind === 'voice').map((i) => i.value).join('\n'), mid: opts.mid || '' }
    onActivity?.({ kind: 'out', chatId, reply: text, userText: opts.userText || '' })
    return {
      ok: true,
      deliveryStatus: cfg.dryRun ? DELIVERY_SKIPPED : DELIVERY_STATUS.DELIVERED,
      ...(cfg.dryRun ? { dryRun: true } : {}),
      confirmedIndices: [...confirmed],
      skippedIndices: [...skipped],
      missedAt,
      receipts,
    }
  }

  async function deliverProactiveInner(chatId, text, { source = 'speakup', reservationId = null, endocrine = null } = {}) {
    const cfg = getConfig()
    const tgt = targetOf(chatId)
    if (!tgt || tgt.kind !== 'private' || String(tgt.id) !== String(cfg.ownerQQ)) {
      return { ok: false, reason: 'PROACTIVE_TARGET_FORBIDDEN: 主动消息只允许主人私聊' }
    }
    if (!cfg.enabled) return { ok: false, reason: 'PLUGIN_DISABLED: 插件总开关关闭' }
    if (canaryProactiveBlocked('owner-private')) return { ok: false, reason: 'OWNER_PROACTIVE_DISABLED: 主人私聊主动表达未显式开放' }
    if (cfg.dryRun) return { ok: false, dryRun: true, reason: 'DRY_RUN: 试运行不发送也不记账' }
    const behaviorGate = getBehaviorGate?.()
    if (!behaviorGate) return { ok: false, reason: 'BEHAVIOR_GATE_UNAVAILABLE: 行为闸门不可用' }
    const gateSource = String(source || 'speakup')
    const finalText = String(text || '').replace(/\|\|\|/g, ' ').replace(/\s*\n+\s*/g, ' ').trim()
    if (/<(?:voice|sticker|poke|image|reply)\b|!\[[^\]]*\]\([^)]+\)/i.test(finalText)) {
      if (reservationId) behaviorGate.commitAct({ reservationId, source: gateSource, success: false, error: '主动消息只允许单条纯文本' })
      return { ok: false, reason: '主动消息只允许单条纯文本' }
    }
    let check = null
    try {
      check = behaviorGate.canAct({
        source: gateSource,
        type: gateSource,
        text: finalText,
        chatId,
        outbound: true,
        force: false,
        endocrine,
        reservationId,
      })
    } catch (error) {
      if (reservationId) behaviorGate.commitAct({ reservationId, source: gateSource, success: false, error: error.message })
      return { ok: false, reason: error.message }
    }
    if (!check.allowed) {
      if (reservationId) behaviorGate.commitAct({ reservationId, source: gateSource, success: false, error: check.reason })
      return { ok: false, reason: check.reason }
    }
    let result = null
    let errorMessage = ''
    try {
      result = await deliver(chatId, finalText, { own: true, [PROACTIVE_SEND]: 'owner-private' })
    } catch (error) {
      errorMessage = error.message
    }
    const success = result?.ok === true
    const deliveredReceipts = (result?.receipts || []).filter((receipt) => receipt.status === DELIVERY_STATUS.DELIVERED && receipt.messageId && receipt.text)
    let continuityPersisted = deliveredReceipts.length > 0
    let continuityError = ''
    if (deliveredReceipts.length) {
      try {
        const store = continuityStore()
        for (const receipt of deliveredReceipts) {
          await store.recordDelivered({
            messageId: receipt.messageId,
            chatId,
            source: gateSource,
            text: receipt.text,
            sentAt: Date.now(),
          })
        }
      } catch (error) {
        continuityPersisted = false
        continuityError = error.message
        log.warn('[ProactiveContinuity] 已送达但连续性账本写入失败:', error.message)
      }
    }
    behaviorGate.commitAct({
      reservationId: check.reservationId,
      source: gateSource,
      success,
      text: success ? finalText : '',
      error: success ? '' : errorMessage || result?.reason || '未获得真实送达回执',
    })
    return success
      ? { ok: true, ...result, continuityPersisted, ...(continuityError ? { continuityError } : {}) }
      : { ok: false, ...result, reason: errorMessage || result?.reason || '未获得真实送达回执', continuityPersisted, ...(continuityError ? { continuityError } : {}) }
  }

  async function deliverProactive(chatId, text, options = {}) {
    const task = deliverProactiveInner(chatId, text, options)
    inFlightProactive.add(task)
    try {
      return await task
    } finally {
      inFlightProactive.delete(task)
    }
  }

  // ---------- 盯 DSH 会话：一轮结束就发 ----------
  function textOf(message) {
    if (!message || !Array.isArray(message.content)) return ''
    return message.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim()
  }

  function onSessionEvent(session, event) {
    const key = sessionKey(session && session.id)
    const chatId = sessionToChat.get(key)
    if (!chatId || !event) return
    const st = turnState.get(key) || { lastTurn: -1, text: '', texts: [], senders: new Set() }
    if (!Array.isArray(st.texts)) st.texts = []
    turnState.set(key, st)
    if (event.type === 'turn/start') {
      circuitBreakers.resetTurn(key, event.data?.turn)
      st.texts = []
      st.text = ''
      return
    }
    if (event.type === 'user/message') {
      // 主人在 DSH 会话窗口里直接打字（不是从 QQ 转进来的，#58）：只有主人能操作 DSH，
      // 这一轮按「主人说的」算；不然重开会话后在面板里让她改资料会报没权限。
      const src = event.data && event.data.source
      if (src && src.kind === 'user') st.directOwner = true
      return
    }
    if (event.type === 'assistant/message') {
      const d = event.data || {}
      if (d.interrupted) return
      const t = textOf(d.message)
      const hasTools = (Array.isArray(d.message?.content) && d.message.content.some((b) => b && (b.type === 'tool-call' || b.type === 'tool_call' || b.type === 'tool-call-request'))) ||
        Boolean((d.message?.toolCalls && d.message.toolCalls.length > 0) || (d.message?.tool_calls && d.message.tool_calls.length > 0) || d.message?.stopReason === 'tool_use' || d.message?.stop_reason === 'tool_use' || d.stopReason === 'tool_use' || d.stop_reason === 'tool_use')

      // AURABOT-LLM-LOOP-FUSE-001 (F1): [NO_REPLY] 出现时立即截断并静默终止
      if (t.trim() === '[NO_REPLY]' || t.trim() === '【NO_REPLY】') {
        st.text = '[NO_REPLY]'
        st.texts = ['[NO_REPLY]']
        st.lastTurn = d.turn
        if (hasTools) {
          log.warn(`[CircuitBreaker] 检测到 [NO_REPLY] 与 tool_calls 同时出现，丢弃工具调用并强制静默终止 (TURN_SILENT_TERMINATED)`)
          circuitBreakers.handleNoReply({ sessionId: key, reason: 'NO_REPLY_WITH_TOOLS', agent: mounted.get(key)?.agent })
        } else {
          circuitBreakers.handleNoReply({ sessionId: key, reason: 'MODEL_NO_REPLY_TEXT', agent: mounted.get(key)?.agent })
        }
        try { mounted.get(key)?.agent?.cancel?.({ kind: 'hook', reason: 'TURN_SILENT_TERMINATED' }) } catch (e) {}
        circuitBreakers.onModelResponse({ sessionId: key, usage: d.usage, turn: d.turn })
        return
      }

      // 防工具自言自语泄漏护栏：包含工具调用的过渡 Step 严禁追加进出站列表；
      // 仅收集不含工具调用的最终自然回复 Step
      if (t && !hasTools) {
        if (st.lastTurn !== d.turn) {
          st.texts = []
        }
        st.lastTurn = d.turn
        if (!Array.isArray(st.texts)) st.texts = []
        // AURABOT-PROMPT-REFACTOR-001-REV2 (TASK 4):
        // 当同一 Turn 先产生 [NO_REPLY]，随后 steer 注入又产生正常回复时，
        // 在 st.texts.push(t) 前清除已有的 [NO_REPLY] / 【NO_REPLY】，防止拼出 [NO_REPLY]\n|||\n正常回复
        st.texts = st.texts.filter((x) => x !== '[NO_REPLY]' && x !== '【NO_REPLY】')
        if (!st.texts.includes(t)) {
          st.texts.push(t)
        }
        st.text = st.texts.join('\n|||\n')
        // AURABOT-PROMPT-REFACTOR-001-REV2 (TASK 4):
        // 若当前 Turn 此前被 [NO_REPLY] 标记为 suppressReply，现已产生有效自然回复，解除压制状态
        const cbTurn = circuitBreakers.getTurnState(key)
        if (cbTurn && (cbTurn.isNoReply || cbTurn.suppressReply)) {
          cbTurn.isNoReply = false
          cbTurn.suppressReply = false
          if (cbTurn.turnTerminationState === 'NO_REPLY') {
            cbTurn.turnTerminationState = null
          }
        }
      } else if (hasTools) {
        st.lastTurn = d.turn
      }
      circuitBreakers.onModelResponse({ sessionId: key, usage: d.usage, turn: d.turn })
      return
    }
    if (event.type === 'turn/end') {
      const d = event.data || {}
      const turn = d.turn
      if (turn !== undefined && st.lastEndedTurn === turn) return
      if (turn !== undefined) st.lastEndedTurn = turn
      slowNoticeSent.delete(key)
      continuityContext.delete(chatId)
      running.delete(chatId)
      stopTyping(key)
      const completed = d.reason && d.reason.kind === 'completed'
      // AURABOT-CIRCUIT-REDESIGN-002: 重置回合状态前快照中止原因与发送者，用于主人私聊回执
      const preTurnState = circuitBreakers.getTurnState(key)
      const preAbort = {
        reason: preTurnState?.abortReason || '',
        turnInputTokens: preTurnState?.turnInputTokens || 0,
        toolStepCount: preTurnState?.toolStepCount || 0,
        totalToolCallCount: preTurnState?.totalToolCallCount || 0,
        duplicateCount: preTurnState?.duplicateToolCount || 0,
        lastSignature: preTurnState?.lastToolSignature || '',
      }
      const turnSenderIds = st.senders instanceof Set ? new Set(st.senders) : new Set()
      const text = st.lastTurn === d.turn
        ? (Array.isArray(st.texts) && st.texts.length ? st.texts.join('\n|||\n') : (st.text || ''))
        : ''
      const sys = st.system
      const wantVoice = Boolean(st.wantVoice)
      const autoReply = st.autoReply
      const spoolKeys = [...(st.turnSpoolKeys || [])]
      st.turnSpoolKeys = []
      st.autoReply = null
      st.text = ''
      st.texts = []
      // 上一轮还在跑时新消息已经排队给「下一轮」：这一轮 turn/end 不能把下一轮的说话人清掉（#90）
      st.senders = st.pendingSenders || new Set()
      st.pendingSenders = new Set()
      st.directOwner = false
      st.system = null
      st.wantVoice = false
      if (sys) {
        if (completed) sys.resolve(text)
        else sys.reject(new Error('这一轮没正常结束：' + (d.reason?.kind || '?')))
        return
      }

      // AURABOT-LLM-LOOP-FUSE-001: 统筹决断回合终止状态 (COMPLETED/NO_REPLY/ABORTED/FAILED)
      const conclusion = circuitBreakers.concludeTurn({
        sessionId: key,
        completed,
        text,
        reasonKind: d.reason?.kind || (completed ? 'completed' : 'unknown'),
        hasTools: circuitBreakers.getTurnState(key)?.hasToolCallsInTurn,
      })

      if (chatId.startsWith('system:')) return // 已超时的后台轮次不能误发到 QQ

      // AURABOT-CIRCUIT-REDESIGN-002: 硬护栏/致命异常 → 仅对活跃主人私聊发一条中文回执（0 Token）
      const abortReceipt = buildAbortReceipt({
        conclusion,
        preAbort,
        reasonKind: d.reason?.kind || (completed ? 'completed' : 'unknown'),
        errorDetail: d.reason?.error?.message || d.reason?.failure?.message || '',
      })
      // AURABOT-COMPACTION-ROOTCAUSE-001: 仅当真实压缩执行后仍 >=500K（无法安全压缩）时，
      // 受控归档超限会话（不删记忆、不删人格、保留历史记录），让后续消息自动接续新会话。
      if (conclusion.subReason === 'MAX_TURN_INPUT_TOKENS' && !chatId.startsWith('system:')) {
        try {
          const lastUserText = String(st.lastText || '').trim()
          if (lastUserText) {
            const list = saidElsewhere.get(chatId) || []
            list.push({ at: Date.now(), text: `[上个会话因上下文压缩后仍达 500K 硬上限已自动归档续接；主人上一句：${lastUserText.slice(0, 300)}]` })
            saidElsewhere.set(chatId, list)
          }
          resetChat(chatId)
          log.warn(`${chatId} 压缩后仍超过 500K，已受控归档会话以便下条消息续接`)
        } catch (e) {
          log.warn('受控归档超限会话失败：', e.message)
        }
      }
      if (abortReceipt && st.abortReceiptTurn !== d.turn && shouldSendAbortReceipt({ chatId, senderIds: turnSenderIds, ownerQQ: getConfig().ownerQQ })) {
        st.abortReceiptTurn = d.turn // 每回合最多一条回执
        log.warn(`${chatId} 硬护栏中止，发送系统回执：${abortReceipt}`)
        deliver(chatId, abortReceipt, { own: true, userText: st.lastText || '' })
          .then((res) => {
            const ok = res?.ok === true
            release(chatId, { success: ok, spoolKeys, reason: ok ? '' : (res?.deliveryStatus || res?.reason || 'abort_receipt_delivery_failed') })
          })
          .catch((error) => {
            log.warn('中止回执发送失败：', error.message)
            release(chatId, { success: false, spoolKeys, reason: error?.delivery || error?.code || error?.message || 'abort_receipt_delivery_error' })
          })
        return
      }

      if (!conclusion.shouldSend) {
        log.info(`${chatId} 当前回合终止 [${conclusion.state}] 原因: ${conclusion.reason}，不发送 QQ 消息`)
        release(chatId, { success: completed || conclusion.state === TERMINATION_STATES.NO_REPLY, spoolKeys, reason: d.reason?.kind || conclusion.reason })
        return
      }

      if (!completed) {
        const detail = String(d.reason?.error?.message || d.reason?.failure?.message || '').replace(/\s+/g, ' ').slice(0, 180)
        log.warn(`${chatId} 这一轮没正常结束（${d.reason?.kind || '?'}${detail ? '：' + redact(detail) : ''}），不发`)
        release(chatId, { success: false, spoolKeys, reason: d.reason?.kind || 'not_completed' })
        return
      }
      if (!text) return release(chatId, { success: true, spoolKeys })
      // 发完再放开：发送期间来的消息也攒到下一段；只有明确送达才标记 completed
      deliver(chatId, text, { wantVoice, autoReply, userText: st.lastText || '', own: true })
        .then((res) => {
          const ok = res?.ok === true
          release(chatId, { success: ok, spoolKeys, reason: ok ? '' : (res?.deliveryStatus || res?.reason || 'delivery_failed') })
        })
        .catch((error) => {
          log.warn('发送出错：', error.message)
          release(chatId, { success: false, spoolKeys, reason: error?.delivery || error?.code || error?.message || 'delivery_error' })
        })
    }
  }

  // ---------- 收 QQ ----------
  async function groupName(gid) {
    if (groupNames.has(gid)) return groupNames.get(gid)
    try {
      // 查群名是锦上添花：失败就退回群号，别在网关抖动时白等重试
      const info = await onebot.call('get_group_info', { group_id: Number(gid) }, { retries: 0 })
      if (info?.group_name) groupNames.set(gid, info.group_name)
    } catch (error) {}
    return groupNames.get(gid) || gid
  }

  // ---------- 引用消息 ----------
  // QQ 的引用段只有 message_id，正文要用 get_msg 再取一次。取到后把「谁、说了什么、几张图」带上；
  // 取不到也记一笔，让她知道「这条引用没读到」，可以如实说没看到（别装作看见了）。
  const QUOTE_CACHE_MAX = 200
  /** 表情包/图片段里有没有能直接下载的地址（有些 get_msg 只回了空 url + 裸文件名）。 */
  const quoteSegUsable = (seg) => {
    const d = (seg && seg.data) || {}
    return [d.url, d.file].some((x) => typeof x === 'string'
      && (/^https?:\/\//i.test(x) || x.startsWith('base64://') || x.startsWith('file://') || /^[a-zA-Z]:[\\/]/.test(x)))
  }
  const quoteNeedsHistory = (parsed) => [...(parsed.images || []), ...(parsed.stickers || [])].some((seg) => !quoteSegUsable(seg))
  /**
   * get_msg 对「她发出的表情包/图片」可能只回空 url + 裸文件名（下载不了）。
   * 这时退回消息历史（get_friend_msg_history / get_group_msg_history），里面带可用 url。
   */
  async function quoteFromHistory(id, ctx) {
    if (!ctx || (!ctx.userId && !ctx.groupId)) return null
    const group = Boolean(ctx.groupId)
    const action = group ? 'get_group_msg_history' : 'get_friend_msg_history'
    const base = group ? { group_id: Number(ctx.groupId) } : { user_id: Number(ctx.userId) }
    // 先用引用 id 当锚点（能取到更早的消息），拿不到再退回「最近 30 条」
    const anchor = /^-?\d+$/.test(id) ? Number(id) : 0
    const attempts = anchor
      ? [{ ...base, message_id: anchor, count: 5, reverse_order: false }, { ...base, count: 30 }]
      : [{ ...base, count: 30 }]
    for (const params of attempts) {
      try {
        const r = await onebot.call(action, params, { timeoutMs: 8000, retries: 0 })
        const hit = (r?.messages || []).find((m) => String(m?.message_id ?? '') === id || String(m?.real_id ?? '') === id)
        if (hit) return hit
      } catch (error) {
        log.debug(`引用消息历史也拉不到（${id}）：`, error.message)
      }
    }
    return null
  }
  async function quotedInfo(replyId, ctx = null) {
    const id = String(replyId || '')
    if (!id) return null
    if (quoteCache.has(id)) return quoteCache.get(id)
    const out = { ok: false, who: '', uid: '', text: '', images: [], stickers: [], records: 0, isBot: false, at: 0 }
    try {
      const m = await onebot.call('get_msg', { message_id: Number(id) || id }, { timeoutMs: 5000, retries: 0 })
      const sender = m?.sender || {}
      out.uid = String(sender.user_id ?? m?.user_id ?? '')
      out.who = String(sender.card || sender.nickname || out.uid || '某人')
      const kind = ctx?.groupId ? 'group' : 'private'
      let parsed = parseMessageEvent({ message_type: kind, group_id: ctx?.groupId, user_id: out.uid, sender, message: m?.message ?? m?.raw_message ?? '' }, selfId, { faceName: faces.nameOf })
      if (quoteNeedsHistory(parsed)) {
        const hit = await quoteFromHistory(id, ctx)
        if (hit) {
          const again = parseMessageEvent({ message_type: kind, group_id: ctx?.groupId, user_id: out.uid, sender: hit.sender || sender, message: hit.message ?? '' }, selfId, { faceName: faces.nameOf })
          if (!quoteNeedsHistory(again)) parsed = again
          else { parsed.images = [...(parsed.images || []), ...(again.images || [])]; parsed.stickers = [...(parsed.stickers || []), ...(again.stickers || [])] }
        }
      }
      out.text = String(parsed.text || '').trim().slice(0, 300)
      out.images = parsed.images || []
      out.stickers = parsed.stickers || []
      out.records = (parsed.records || []).length
      out.isBot = out.uid === String(selfId || getConfig().botQQ)
      out.ok = true
      out.at = Date.now()
    } catch (error) {
      log.debug(`引用消息没拉到（${id}）：`, error.message)
    }
    if (quoteCache.size >= QUOTE_CACHE_MAX) quoteCache.delete(quoteCache.keys().next().value)
    quoteCache.set(id, out)
    return out
  }

  const quoteWho = (q) => (q.isBot ? '你' : `${q.who || q.uid || '某人'}${q.uid ? `(${q.uid})` : ''}`)
  const quoteBody = (q) => {
    const body = String(q.text || '').replace(/\[(图片|表情包)\]/g, '').trim()
    if (body) return body
    if (q.images.length) return '（图片）'
    if (q.records) return '（语音）'
    if (q.stickers.length) return '（表情包）'
    return '（没有文字）'
  }
  /** 引用说明：群聊接在某条消息后面，私聊单独一行。失败时明说没读到，让她可以如实讲。 */
  const quoteInline = (q) => {
    if (!q) return ''
    if (!q.ok) return '（引用了某条消息，但内容没读到；如果影响理解，可以如实说没看到，让对方重发或说一下是哪条）'
    const pics = q.images.length && q.stickers.length
      ? `，另有 ${q.images.length} 张图、${q.stickers.length} 个表情包`
      : q.images.length ? `，另有 ${q.images.length} 张图`
      : q.stickers.length ? `，另有 ${q.stickers.length} 个表情包`
      : q.records ? '，一条语音' : ''
    return `（引用 ${quoteWho(q)} 的消息：「${quoteBody(q)}」${pics}）`
  }
  /** 引用里的图片 / 表情包：最多 take 张转成附件；模型看不了图就只留上面的文字说明。 */
  async function quoteImages(q, take = 2, chat = null) {
    if (!q?.ok || take <= 0) return []
    const segs = [...q.images, ...q.stickers].slice(0, take)
    if (!segs.length) return []
    if ((await canSeeImagesForChat(chat, getConfig())) === false) return []
    const got = await imagesOf({ stickers: [], images: segs })
    return got.map((x, i) => ({ type: 'image', data: x.data, mediaType: x.mediaType, name: `quote-${q.uid || 'x'}-${i + 1}` }))
  }

  async function repliedToBot(replyId, msg) {
    if (!replyId) return false
    if (sentIds.has(replyId)) return true
    const q = await quotedInfo(replyId, msg)
    return Boolean(q && q.ok && q.isBot)
  }

  async function transcribe(msg) {
    for (const rec of msg.records) {
      // 本地接口接管：用用户自己的识别服务（最先试）
      if (localApi?.active('asr')) {
        try {
          const info = await onebot.call('get_record', { file: rec.data?.file, out_format: 'wav' }, { timeoutMs: 30000 })
          const raw = info?.base64 ? Buffer.from(info.base64, 'base64') : await fetchImage(info?.file || info?.url, { maxBytes: 30 * 1024 * 1024 })
          const { writeFileSync, mkdirSync } = await import('node:fs')
          const { join } = await import('node:path')
          const dir = localApi.dir() + '/out'
          mkdirSync(dir, { recursive: true })
          const file = join(dir, `asr-${Date.now()}.wav`)
          writeFileSync(file, toMono16k(raw))
          const r = await localApi.call('asr', { file })
          const text = String(typeof r === 'string' ? r : r?.text || '').trim()
          if (text) return `[语音] ${text}`
        } catch (error) {
          log.debug('本地接口语音识别失败：', error.message)
        }
      }
      try {
        const r = await onebot.call('fetch_ptt_text', { message_id: Number(msg.messageId) || msg.messageId }, { timeoutMs: 20000 })
        if (r?.text) return `[语音] ${r.text}`
      } catch (error) {
        log.debug('QQ 语音转文字失败：', error.message)
      }
      try {
        const text = await localTranscribe(rec)
        if (text) return `[语音] ${text}`
      } catch (error) {
        log.debug('本地语音识别失败：', error.message)
      }
      return '[发来一条语音，没听清]'
    }
    return ''
  }

  /**
   * DSH 自带识别（SenseVoice）：resolve({audio}) → transcribe(spec, signal)，音频必须是 16kHz 单声道 PCM16 WAV。
   * QQ 语音是 silk：先让网关 get_record 转成 wav，再重采样。
   */
  async function localTranscribe(rec) {
    const stt = dsh.get('speechToText')
    if (!stt || typeof stt.resolve !== 'function' || typeof stt.transcribe !== 'function') throw new Error('DSH 没开启语音输入')
    // 模型还没下载好：顺手开始准备（下载一次，之后常驻），这一条先算没听清
    const snap = typeof stt.snapshot === 'function' ? stt.snapshot() : null
    const pid = snap?.selection?.providerId
    const prov = snap?.providers?.find((p) => p.id === pid)
    if (prov && prov.preparation && !['ready', 'standby'].includes(prov.preparation.phase)) {
      try { stt.prepare(pid) } catch (error) {}
      throw new Error(`识别模型还在准备（${prov.preparation.phase}）`)
    }
    const info = await onebot.call('get_record', { file: rec.data?.file, out_format: 'wav' }, { timeoutMs: 30000 })
    const raw = info?.base64 ? Buffer.from(info.base64, 'base64') : await fetchImage(info?.file || info?.url, { maxBytes: 30 * 1024 * 1024 })
    const spec = stt.resolve({ audio: new Uint8Array(toMono16k(raw)) })
    const r = await stt.transcribe(spec, AbortSignal.timeout(60000))
    const text = typeof r === 'string' ? r : r?.text || r?.transcript
    return text ? String(text).trim() : ''
  }

  async function imagesOf(msg) {
    const out = []
    for (const seg of [...msg.stickers, ...msg.images].slice(0, 4)) {
      try {
        const buf = await segmentBytes(seg, onebot, { maxBytes: 8 * 1024 * 1024 })
        const mime = mimeOf(buf)
        if (!mime.startsWith('image/')) continue
        out.push({ data: buf.toString('base64'), mediaType: mime })
      } catch (error) {
        log.debug('图片下载失败：', error.message)
      }
    }
    return out
  }

  async function onMessage(event) {
    selfId = String(event.self_id || selfId || getConfig().botQQ)
    const cfg = getConfig()
    const boundary = resolveInboundEventIdentity(event, resolveIdentityScope)
    if (!boundary?.valid) return
    const msg = { ...parseMessageEvent(event, selfId, { faceName: faces.nameOf }), ...boundary.requester }
    if (msg.userId === selfId) return
    // AURABOT-CANARY-PRELAUNCH-003: 主人私聊激活唯一回复上下文
    if (boundary.mode === 'owner-private') {
      await waitForProactivePersistence()
      startOwnerPrivateReply(msg.chatId, msg.messageId)
    }
    // 按群头衔过滤：这条当没看见（不进群聊上下文、不触发回复，@ 她、主人命令也一样）
    if (msg.kind === 'group' && await titleFilter.shouldIgnore(event)) return

    const allowed = checkAllowed(cfg, msg)
    if (!allowed.allowed) {
      log.debug(`忽略 ${msg.chatId}（${allowed.reason}）`)
      return
    }

    // AURABOT-SECURITY-001: 确定性安全上下文解析与限流检查
    const inboundContext = gateway.resolveInboundContext(msg, cfg)
    const rateCheck = gateway.checkRateLimit(inboundContext)
    if (!rateCheck.allowed) {
      log.warn(`[SecurityGateway] 限频拦截：${msg.chatId} (${rateCheck.reason})`)
      if (inboundContext.authenticatedRole === ROLES.FRIEND || inboundContext.authenticatedRole === ROLES.OWNER) {
        await sendSegments(msg.chatId, [{ type: 'text', data: { text: `（${rateCheck.reason}）` } }], '限频提示', { force: true })
      }
      return
    }

    // AURABOT-SECURITY-001: 输入长度截断保护 (防超长 Token 消耗攻击)
    if (msg.text && msg.text.length > 2000) {
      log.warn(`[SecurityGateway] 输入超长截断：${msg.chatId} 原始长度 ${msg.text.length} 截断至 2000`)
      msg.text = gateway.truncateInput(msg.text, 2000)
    }

    // AURABOT-SECURITY-001: 命令权限鉴权与越权拦截
    if (/^\s*[/／]/.test(msg.text)) {
      const cmdAuth = gateway.authorizeCommand(inboundContext, msg.text)
      if (cmdAuth.isCommand && !cmdAuth.allowed) {
        log.warn(`[SecurityGateway] 命令越权拦截：${msg.chatId} -> ${msg.text.slice(0, 30)}`)
        await sendSegments(msg.chatId, [{ type: 'text', data: { text: cmdAuth.reason } }], '命令鉴权拒绝', { force: true })
        return
      }
    }

    // 主人命令：先于普通消息过滤、预算静默、总开关和静音，回复直接发
    if (onCommand && isOwner(cfg, msg.userId) && /^\s*[/／]/.test(msg.text)) {
      const spoolKey = `${msg.kind}:${msg.kind === 'group' ? msg.groupId : msg.userId}:${msg.messageId}`
      try {
        const reply = await onCommand(msg)
        if (reply) {
          log.info(`主人命令 ${msg.text.trim().slice(0, 30)} → ${reply.split('\n')[0]}`)
          const deliveryState = {}
          const r = await sendSegments(msg.chatId, [{ type: 'text', data: { text: reply } }], reply.slice(0, 60), { force: true, deliveryState })
          if (inboundSpool) {
            if (r || deliveryState.status === DELIVERY_SKIPPED) await inboundSpool.markCompleted(spoolKey).catch(() => {})
            else if (deliveryState.status === DELIVERY_STATUS.UNKNOWN) await inboundSpool.markDeliveryUnknown(spoolKey, deliveryState.reason || 'COMMAND_REPLY_UNKNOWN').catch(() => {})
            else await inboundSpool.markFailed(spoolKey, deliveryState.reason || 'COMMAND_REPLY_FAILED').catch(() => {})
          }
          return
        }
      } catch (error) {
        log.warn('执行命令出错：', error.message)
        await sendSegments(msg.chatId, [{ type: 'text', data: { text: '命令没执行成功：' + error.message } }], '命令出错', { force: true })
        if (inboundSpool) {
          await inboundSpool.markFailed(spoolKey, error.message).catch(() => {})
        }
        return
      }
    }

    if (!getConfig().enabled) {
      log.info(`总开关关着，收到 ${msg.chatId} 的消息但不处理：${msg.text.slice(0, 30)}`)
      return
    }

    if (isMuted?.(msg.chatId)) {
      log.debug(`${msg.chatId}：主人让她闭嘴中，不回`)
      logChat(msg.chatId, msg.nickname, msg.text, msg.userId)
      return
    }

    // AURABOT-LLM-CIRCUIT-BREAKERS-001: Pre-LLM Filter 轻量入口过滤（分享卡片/纯表情/被动冷却/主动限频）
    const preCheck = circuitBreakers.preLlmFilter.filter(msg, event, {
      cfg,
      wakeWords: policyFor(cfg.group, cfg.group?.overrides, msg.groupId)?.wakeWords || ['大肥鱼', '肥鱼'],
    })
    if (!preCheck.pass) {
      log.info(`[PreLlmFilter] 入口过滤拦截 (${preCheck.reason}): ${msg.chatId}，LLM 请求次数: 0`)
      return
    }

    // 全局推理预算硬熔断只读静默模式检查
    if (circuitBreakers.budgetLedger.state.isReadOnlyMode && !isOwner(cfg, msg.userId)) {
      log.warn(`[ReasoningBudget] 全局推理预算超限处于只读静默模式，拒绝入站交互`)
      return
    }

    bump('received')
    const now = Date.now()

    // 群里的每条消息都记进缓冲（给上下文和「群里在不在聊」用）
    let groupEntry = null
    if (msg.kind === 'group') {
      const buf = groupBuf.get(msg.groupId) || []
      groupEntry = { t: now, uid: msg.userId, nick: msg.nickname, text: msg.text, at: msg.mentioned, mid: msg.messageId, direct: false, replyId: msg.replyId }
      buf.push(groupEntry)
      while (buf.length > 40) buf.shift()
      groupBuf.set(msg.groupId, buf)
    }

    // 偷表情：只从白名单里的会话偷
    if (msg.stickers.length && cfg.stickers.collect) {
      const okSrc = msg.kind === 'group' ? cfg.stickers.fromGroups : cfg.stickers.fromPrivate
      if (okSrc) for (const s of msg.stickers) stickers.collect(s, msg.chatId).then((r) => { if (!r.ok) log.debug('没收这张表情：', r.reason) }).catch(() => {})
    }

    // 最近发来的图片 / 表情记几张（「把刚才那张存下来」时用）
    if (msg.stickers.length || msg.images.length) {
      recentMedia.remember(msg.chatId, [...msg.stickers, ...msg.images].map((seg) => ({ seg, userId: msg.userId, sticker: msg.stickers.includes(seg) })))
    }

    // 扩展模块可以先接管这条消息（关键词回复、转给自己的服务……）
    if (hooks?.message) {
      try {
        if (await hooks.message({ ...msg, raw: event })) {
          logChat(msg.chatId, msg.nickname, msg.text, msg.userId)
          return
        }
      } catch (error) {
        log.warn('扩展模块处理消息出错：', error.message)
      }
    }

    let mode = 'must'
    if (msg.kind === 'group') {
      const pol0 = policyFor(cfg.group, cfg.group.overrides, msg.groupId)
      // 心情好更爱插话，心情差少插话
      const pol = { ...pol0, interjectChance: Math.min(1, pol0.interjectChance * mood().chatty) }
      // 群里最近在聊的（窗口内最后几条）和她有多相关
      const recentTexts = (groupBuf.get(msg.groupId) || []).filter((x) => now - x.t < pol.activeWindowSec * 1000).slice(-6).map((x) => x.text)
      let memScore = 0
      try { memScore = typeof memoryScore === 'function' ? memoryScore(recentTexts.join(' ')) : 0 } catch (error) {}
      const quotedBot = await repliedToBot(msg.replyId, msg)
      const decision = decideGroupReply({
        policy: pol,
        relevance: topicRelevance(recentTexts, pol.interests, memScore),
        engagedUntil: groupEngaged.get(msg.groupId) || 0,
        mentioned: msg.mentioned,
        repliedToBot: quotedBot,
        fromOwner: isOwner(cfg, msg.userId),
        text: msg.text,
        now,
        hour: businessHour(now, cfg.behaviorGate?.timeZone || 'Asia/Shanghai'),
        recentTimes: (groupBuf.get(msg.groupId) || []).map((x) => x.t),
        interjectTimes: groupInterjects.get(msg.groupId) || [],
        botReplyTimes: groupSaid.get(msg.groupId) || [],
      })
      if (hooks?.groupDecide) {
        try {
          const next = await hooks.groupDecide(decision, { msg, policy: pol, recentTexts, memScore })
          if (next && typeof next === 'object') Object.assign(decision, next)
        } catch (error) {
          log.warn('扩展模块改群聊决定出错：', error.message)
        }
      }
      if (!decision.reply) {
        log.debug(`群 ${msg.groupId}：不回（${decision.reason}）`)
        logChat(msg.chatId, msg.nickname, msg.text, msg.userId)
        // 已经有一段在等她回：这条也算进去（她回的时候能看到），但不单独再触发一次
        if (pending.has(msg.chatId)) await addGroupImages(msg)
        return
      }
      groupEntry.direct = Boolean(msg.messageId && msg.messageId !== '0' && msg.userId && (msg.mentioned || quotedBot))
      mode = decision.mode
      // P1-A: 群聊主动插话与接话受全局 BehaviorGate 配额及熔断制约
      const behaviorGate = getBehaviorGate?.()
      if ((decision.mode === 'interject' || decision.mode === 'engaged') && behaviorGate) {
        const bgVerdict = behaviorGate.canAct({
          source: 'group_interaction',
          type: 'group_interaction',
          chatId: msg.chatId,
          text: msg.text,
          outbound: false, // 这是入站消息文本，只用于查重；出站红线在真正发送时再查
          now,
        })
        if (!bgVerdict.allowed) {
          log.info(`[BehaviorGate] 群聊主动行为 [${decision.mode}] 被闸门拦截: ${bgVerdict.reason}`)
          return
        }
        behaviorGate.commitAct({ reservationId: bgVerdict.reservationId, source: 'group_interaction', success: false, error: '群聊出站总闸禁止，释放准入预留' })
      }
      log.info(`群 ${msg.groupId}：${decision.reason} → 交给她`)
      circuitBreakers.preLlmFilter.recordGroupMessage(msg.groupId, decision.mode === 'interject' || decision.mode === 'engaged')
    }

    // 拼文案
    let text = msg.text
    if (msg.forwards?.length) {
      text = await expandForwards(msg, text)
      if (msg.kind === 'group') {
        const last = (groupBuf.get(msg.groupId) || []).findLast?.((x) => x.uid === msg.userId)
        if (last) last.text = text
      }
    }
    const voiceText = cfg.voice.asr && msg.records.length ? await transcribe(msg) : msg.records.length ? '[发来一条语音]' : ''
    if (voiceText) text = (text ? text + ' ' : '') + voiceText
    if (voiceText && msg.kind === 'group') {
      // 群消息的文字在 groupBuf 里，语音转出来的字补进去，拼提示词时才看得到
      const last = (groupBuf.get(msg.groupId) || []).findLast?.((x) => x.uid === msg.userId)
      if (last) last.text = text
    }
    // 引用消息：私聊现在就把被引用的内容取出来拼进正文；群聊留给 groupPrompt 懒加载（没交给她就白取）
    const quoted = msg.kind === 'private' && msg.replyId ? await quotedInfo(msg.replyId, msg) : null
    // 群聊：不在这里拼文案。等这段消息攒齐了（或她回完上一段），flush 时把群里新来的话一次性交给她
    const content = msg.kind === 'group' ? [] : [{ type: 'text', text: `【私聊】${msg.nickname}(${msg.userId})：` + (text || '（没有文字）') + (quoted ? '\n' + quoteInline(quoted) : '') }]
    const imgs = await imagesOf(msg)
    if (imgs.length) {
      // 模型明确不支持看图或模型切换未确认：硬塞图片块会让整轮请求被拒，改成一行文字提示
      if ((await canSeeImagesForChat(msg, cfg)) === false) {
        content.push({ type: 'text', text: `（${msg.nickname} 发了 ${imgs.length} 张图片，你现在的模型看不了图，只能知道有这么回事）` })
        log.debug(`模型不支持看图：${msg.chatId} 的 ${imgs.length} 张图换成文字提示`)
      } else {
        for (let i = 0; i < imgs.length; i++) content.push({ type: 'image', data: imgs[i].data, mediaType: imgs[i].mediaType, name: `qq-${msg.messageId}-${i + 1}` })
      }
    }
    // 引用里的图 / 表情包也给她看（最多 2 张，总数不超过 4；看不了图的模型靠上面的文字说明）
    if (quoted?.ok && (quoted.images.length || quoted.stickers.length) && imgs.length < 4) {
      const qImgs = await quoteImages(quoted, Math.min(2, 4 - imgs.length), msg)
      for (const c of qImgs) content.push(c)
    }
    logChat(msg.chatId, msg.nickname, text, msg.userId)
    lastChatAt = now
    if (msg.kind === 'private' && msg.userId === cfg.ownerQQ) {
      lastOwnerChatAt = now
      lastOwnerPrivateText = String(text || '').slice(-600)
    }
    onActivity?.({ kind: 'in', chatId: msg.chatId, userId: msg.userId, nickname: msg.nickname, text, direct: msg.kind === 'private' || msg.mentioned || mode === 'must', owner: isOwner(cfg, msg.userId) })

    enqueue({ chatId: msg.chatId, kind: msg.kind, userId: msg.userId, groupId: msg.groupId, nickname: msg.nickname }, content, msg.userId, wantsVoice(msg.text), mode, { messageId: msg.messageId, replyId: msg.replyId })
  }

  /** 把消息里的「[合并转发]」换成里面的聊天记录（最多 40 条，嵌套的转发不再展开）。 */
  async function expandForwards(msg, text) {
    let out = text
    for (const id of msg.forwards.slice(0, 2)) {
      let lines = []
      try {
        const r = await onebot.call('get_forward_msg', { id }, { timeoutMs: 15000 })
        for (const node of (r?.messages || []).slice(0, 40)) {
          const who = node.sender?.card || node.sender?.nickname || String(node.sender?.user_id ?? node.user_id ?? '某人')
          const m = parseMessageEvent({ message_type: 'private', user_id: node.sender?.user_id ?? node.user_id, message: node.message ?? node.content ?? [] }, selfId, { faceName: faces.nameOf })
          lines.push(`  ${who}：${(m.text || '（图片/表情）').slice(0, 120)}`)
        }
      } catch (error) {
        log.debug('拉合并转发失败：', error.message)
      }
      const body = lines.length ? `[合并转发的聊天记录（${lines.length} 条）]\n${lines.join('\n').slice(0, 2000)}\n[转发结束]` : '[合并转发（内容没拉到）]'
      out = out.replace('[合并转发]', body)
    }
    return out
  }

  // ---------- 戳一戳 ----------
  const lastPoker = new Map() // chatId → 最近戳她的人（她戳回去用）
  const lastSpeaker = new Map() // chatId → 群里最近一段最后说话的人
  const pokeAt = new Map() // chatId → 上次处理戳一戳的时间
  /** 有人戳了她：当成一条对她说的话交给她（群里也一定回），同一个聊天 20 秒内只算一次。 */
  async function onPoke(ev) {
    const self = String(ev.self_id || selfId || getConfig().botQQ)
    if (String(ev.target_id) !== self) return
    if (hooks?.poke) {
      try { if (await hooks.poke(ev)) return } catch (error) {}
    }
    const group = ev.group_id ? String(ev.group_id) : ''
    const poker = String(group ? ev.user_id : ev.sender_id ?? ev.user_id)
    if (!poker || poker === self) return
    if (group && await titleFilter.shouldIgnore({ group_id: group, user_id: poker })) return
    const chatId = group ? `group:${group}` : `private:${poker}`
    lastPoker.set(chatId, poker)
    if (Date.now() - (pokeAt.get(chatId) || 0) < 20_000) return
    pokeAt.set(chatId, Date.now())
    let nickname = poker
    try {
      const info = group ? await onebot.call('get_group_member_info', { group_id: Number(group), user_id: Number(poker) }, { timeoutMs: 5000 }) : await onebot.call('get_stranger_info', { user_id: Number(poker) }, { timeoutMs: 5000 })
      nickname = info?.card || info?.nickname || poker
    } catch (error) {}
    log.info(`${chatId}：${nickname} 戳了戳她`)
    await onMessage({
      post_type: 'message', message_type: group ? 'group' : 'private', sub_type: group ? 'normal' : 'friend',
      self_id: Number(self), user_id: Number(poker), ...(group ? { group_id: Number(group) } : {}), message_id: 0,
      sender: { user_id: Number(poker), nickname, card: nickname },
      message: [{ type: 'at', data: { qq: self } }, { type: 'text', data: { text: ` [戳了戳你${ev.action ? '：' + ev.action + (ev.suffix || '') : ''}]` } }],
    })
  }

  /** 没触发回复的群消息带的图：如果正有一段在等她回，把图也带上（最多 4 张）。 */
  async function addGroupImages(msg) {
    const p = pending.get(msg.chatId)
    if (!p || p.images.length >= 4) return
    try {
      if ((await canSeeImagesForChat(msg, getConfig())) === false) return
      const imgs = await imagesOf(msg)
      for (let i = 0; i < imgs.length && p.images.length < 4; i++) p.images.push({ type: 'image', data: imgs[i].data, mediaType: imgs[i].mediaType, name: `qq-${msg.messageId}-${i + 1}` })
    } catch (error) {}
  }

  /** 群聊这一段的提示词：之前的几句当背景，上次交给她之后群里新说的话全部列出来，让她看完整段再回。 */
  async function groupPrompt(chat, mode, imageRoom = 0) {
    const name = await groupName(chat.groupId)
    const buf = groupBuf.get(chat.groupId) || []
    // 时间戳可能同一毫秒：直接取上一轮之后的消息，避免紧接着到达的消息丢失。
    const fresh = buf.filter((x) => !x.fed).slice(-20)
    const older = buf.filter((x) => x.fed).slice(-8)
    for (const x of buf) x.fed = true
    // 引用内容只在这一段真要交给她时才取（缓存在 quoteCache 里，取失败也会记一笔）
    const need = fresh.filter((x) => x.replyId && !('quote' in x))
    if (need.length) {
      const infos = await Promise.all(need.map((x) => quotedInfo(x.replyId, chat)))
      need.forEach((x, i) => { x.quote = infos[i] })
    }
    const line = (x) => `${x.nick}(${x.uid})${x.at ? '@了你' : ''}：${x.text || '（图片/表情）'}${x.quote ? ' ' + quoteInline(x.quote) : ''}`
    // 新消息带编号，她想专门回某一条时可以引用；编号 → QQ 消息 ID 记下来，发的时候换成引用
    const refs = {}
    const numbered = fresh.map((x, i) => {
      if (x.mid && x.mid !== '0') refs[i + 1] = { mid: x.mid, uid: x.uid }
      return `[${i + 1}] ${line(x)}`
    })
    groupRefs.set(chat.groupId, refs)
    const query = fresh.map((x) => x.text).filter(Boolean).join('\n')
    const speakers = [...new Set(fresh.map((x) => String(x.uid)).filter(Boolean))]
    const hint = mode === 'interject' ? '（没人叫你。只有你对这个话题真有话说、能自然接上时才插一句：接着话题说，别突然开新话题；接不上就只回 [沉默]）'
      : mode === 'engaged' ? '（你刚才在参与这个话题。想接着聊就接着说，话题和你没关系了或没什么可说的就只回 [沉默]）'
      : '（有人在叫你，看完这一段再回）'
    const text = (older.length ? `【群聊 ${name}】之前在聊：\n${older.map(line).join('\n')}\n\n` : '') +
      `【群聊 ${name}】刚才新说的（${fresh.length} 条）${hint}\n${numbered.join('\n')}\n\n` +
      '把这一段当成整体来回：一般说一两句就好，回给最需要回的那个人或者整个话题，不要一条一条地挨个回。\n' +
      '大多数时候直接说就行。只有想专门接其中某一条、而直接说别人会看不出你在回谁时（比如那条已经被后面的话刷上去了、或者你在回某个人随口一提的事），才在那句话开头写 <reply:编号>，会以「引用回复」发出；一次最多引用一条。\n' +
      '要 @ 某个人（对方会收到提醒），写 <at:QQ号>，QQ 号就是上面名字后面括号里的数字。'
    // 引用里的图 / 表情包：有空位就带上（最多 2 张）
    const quotedImages = []
    if (imageRoom > 0) {
      for (const x of fresh) {
        if (!x.quote?.ok || (!x.quote.images.length && !x.quote.stickers.length)) continue
        const take = Math.min(2, imageRoom - quotedImages.length)
        if (take <= 0) break
        quotedImages.push(...await quoteImages(x.quote, take, chat))
      }
    }
    const direct = fresh.filter((x) => x.direct)
    const directSenders = new Set(direct.map((x) => x.uid))
    const target = directSenders.size === 1 ? direct.at(-1) : null
    const autoReply = target ? { mid: target.mid, uid: target.uid } : null
    return { text, query, speakers, autoReply, images: quotedImages }
  }

  // ---------- 连发合并：人常常一口气发好几句，等对方说完再一起交给她，别一句一回 ----------
  // 群聊再加一层：她正在回上一段时，新消息先攒着，等她说完再一起交给她（不会一条消息一轮、挨个回）
  const pending = new Map() // chatId → { chat, texts, images, senders, wantVoice, timer, firstAt, mode, count }
  const busy = new Map() // chatId → 这一轮开始的时间（她正在想 / 正在发）
  const BUSY_MAX_MS = 4 * 60_000 // 卡住保护：超过这么久就当她已经回完了
  const RANK = { engaged: 1, interject: 2, must: 3 }
  const running = new Set() // chatId → 这一轮还在跑（模型 / 工具还没结束，turn/end 之前）；私聊此时新消息直接 steer 进去
  const isBusy = (chatId) => busy.has(chatId) && Date.now() - busy.get(chatId) < BUSY_MAX_MS

  function enqueue(chat, content, senderId, wantVoice, mode = 'must', { messageId, replyId } = {}) {
    const m = getConfig().merge
    const p = pending.get(chat.chatId) || { chat, texts: [], images: [], senders: new Set(), wantVoice: false, timer: null, firstAt: Date.now(), mode, count: 0, messageIds: [], replyIds: [] }
    p.chat = chat
    p.count++
    if (messageId) p.messageIds.push(String(messageId))
    if (replyId) p.replyIds.push(String(replyId))
    if ((RANK[mode] || 3) > (RANK[p.mode] || 3)) p.mode = mode
    for (const c of content) {
      if (c.type === 'text') p.texts.push(c.text)
      else if (c.type === 'image' && p.images.length < 4) p.images.push(c)
    }
    if (senderId) p.senders.add(String(senderId))
    p.wantVoice = p.wantVoice || wantVoice
    // 队列合理上限与过期清理（防消息堆积）
    if (p.texts.length > 30) p.texts = p.texts.slice(-30)
    pending.set(chat.chatId, p)
    clearTimeout(p.timer)
    if (!m.enabled) return flush(chat.chatId)
    // 群里大家一来一回说得慢，多等一会儿把一段话攒齐
    const group = chat.kind === 'group'
    const wait = (group ? m.groupWaitSec : m.waitSec) * 1000
    const max = (group ? m.groupMaxSec : m.maxSec) * 1000
    const left = Math.max(0, max - (Date.now() - p.firstAt))
    p.timer = setTimeout(() => flush(chat.chatId), Math.min(wait, left))
    p.timer.unref?.()
  }

  async function flush(chatId) {
    const p = pending.get(chatId)
    if (!p) return
    clearTimeout(p.timer)

    // 会话防抖：同一会话 3 秒内最多启动一次新的 LLM 回合，连发消息优先合并
    const now = Date.now()
    const lastStart = lastTurnStartTimes.get(chatId) || 0
    if (now - lastStart < 3000) {
      const waitMs = 3000 - (now - lastStart)
      p.timer = setTimeout(() => flush(chatId), waitMs)
      p.timer.unref?.()
      return
    }
    lastTurnStartTimes.set(chatId, now)
    // 私聊：她这一轮还在跑（想 / 调工具），新消息直接 steer 进当前这一轮，像在 DSH 界面里插话一样（#7）
    if (isBusy(chatId) && p.chat.kind === 'private' && running.has(chatId)) {
      pending.delete(chatId)
      if (p.count > 1) log.info(`${chatId}：合并了 ${p.count} 条消息一起插给她`)
      const content = [{ type: 'text', text: p.texts.join('\n') }, ...p.images]
      const query = p.texts.map((t) => t.replace(/^【私聊】[^：]*：/, '')).join('\n')
      const [first, ...rest] = [...p.senders]
      try {
        await pushToSession(p.chat, content, first, { wantVoice: p.wantVoice, extraSenders: rest, queryText: query, steer: true, messageIds: p.messageIds, replyIds: p.replyIds })
      } catch (error) {
        await markSpoolDispatchUnknown(p.chat, p.messageIds, 'DSH_STEER_UNKNOWN').catch(() => {})
        bump('errors')
        log.error(`插话进 DSH 失败（${chatId}）：`, error.message)
      }
      return
    }
    // 她还在回上一段：先攒着，回完了再交（release 会叫 flush）
    if (isBusy(chatId)) {
      p.waiting = true
      return
    }
    pending.delete(chatId)
    if (p.count > 1) log.info(`${chatId}：合并了 ${p.count} 条消息一起交给她`)
    let content
    if (p.chat.kind === 'group') {
      const gid = p.chat.groupId
      if (p.mode === 'interject') {
        const arr = (groupInterjects.get(gid) || []).filter((t) => Date.now() - t < 3600_000)
        arr.push(Date.now())
        groupInterjects.set(gid, arr)
      }
      const gp = await groupPrompt(p.chat, p.mode, Math.max(0, 4 - p.images.length))
      if (gp.speakers.length) lastSpeaker.set(chatId, [...p.senders].pop() || gp.speakers.at(-1))
      content = [{ type: 'text', text: gp.text }, ...p.images, ...(gp.images || [])]
      p.query = gp.query
      p.speakers = gp.speakers
      p.autoReply = gp.autoReply
    } else {
      content = [{ type: 'text', text: p.texts.join('\n') }, ...p.images]
    }
    busy.set(chatId, Date.now())
    try {
      const [first, ...rest] = [...p.senders]
      // 私聊：检索记忆时去掉「【私聊】某某(QQ)：」这个头
      const query = p.query ?? p.texts.map((t) => t.replace(/^【私聊】[^：]*：/, '')).join('\n')
      await pushToSession(p.chat, content, first, { wantVoice: p.wantVoice, extraSenders: rest, queryText: query, speakers: p.speakers, autoReply: p.autoReply, messageIds: p.messageIds, replyIds: p.replyIds })
    } catch (error) {
      await markSpoolDispatchUnknown(p.chat, p.messageIds, 'DSH_FOLLOWUP_UNKNOWN').catch(() => {})
      release(chatId, { success: false, reason: error?.code || error?.message || 'dsh_dispatch_failed' })
      bump('errors')
      log.error(`转进 DSH 失败（${chatId}）：`, error.message)
    }
  }

  async function markSpoolDispatchUnknown(chat, messageIds = [], reason = 'DSH_DISPATCH_UNKNOWN') {
    if (!inboundSpool || !Array.isArray(messageIds) || !messageIds.length) return
    const keys = messageIds.map((mid) => `${chat.kind}:${chat.kind === 'group' ? chat.groupId : chat.userId}:${mid}`)
    await Promise.allSettled(keys.map((key) => inboundSpool.markDeliveryUnknown(key, reason)))
  }

  /** 她这一轮说完了（或者没说）：放开，把这期间攒下的消息交给她。 */
  function release(chatId, { success = true, reason = '', spoolKeys = null } = {}) {
    clearOwnerPrivateReply(chatId)
    continuityContext.delete(chatId)
    busy.delete(chatId)
    running.delete(chatId)
    const sid = map().chats[chatId]?.sessionId
    if (sid) stopTyping(sessionKey(sid))

    // AURABOT-INBOUND-CONTINUITY-002: 回合收尾，更新本轮 Spool 消息状态
    try {
      const chat = targetOf(chatId)
      const st = sid ? turnState.get(sessionKey(sid)) : null
      const currentKeys = [...(st?.turnSpoolKeys || [])]
      const keys = [...new Set(Array.isArray(spoolKeys) ? spoolKeys : currentKeys)]
      if (st) st.turnSpoolKeys = currentKeys.filter((key) => !keys.includes(key))
      if (chat && inboundSpool) {
        for (const key of keys) {
          if (success) {
            inboundSpool.markCompleted(key).catch(() => {})
          } else if (/DELIVERY_UNKNOWN|unknown/i.test(String(reason || '')) && typeof inboundSpool.markDeliveryUnknown === 'function') {
            inboundSpool.markDeliveryUnknown(key, reason).catch(() => {})
          } else {
            inboundSpool.markFailed(key, reason).catch(() => {})
          }
        }
      }
    } catch (e) {}

    const p = pending.get(chatId)
    if (p && p.waiting) {
      p.waiting = false
      flush(chatId).catch(() => {})
    }
  }

  async function admit(agent, content, chat = null) {
    const hasImages = content.some((c) => c && c.type === 'image')
    if (!hasImages) return content
    // P1-A: 在进入会话 (followup / steer) 前，按确认生效的实际模型做最终图片门禁
    if ((await canSeeImagesForChat(chat, getConfig(), agent)) === false) {
      const textOnly = content.filter((c) => c && c.type === 'text')
      log.warn(`${chat?.chatId || 'session'}：确认生效的模型不支持看图或模型切换未确认，移除 ${content.length - textOnly.length} 张图片`)
      return textOnly.length ? textOnly : [{ type: 'text', text: '（对方发了图片，但当前确认的模型看不了图，已移除图片）' }]
    }
    const att = dsh.attachments || dsh.get('attachments')
    if (att && typeof att.admitPromptContent === 'function') {
      try {
        return await att.admitPromptContent(content)
      } catch (error) {
        log.warn('图片交给 DSH 没成功（这轮只给文字）：', error.message)
      }
    }
    return content.filter((c) => c.type === 'text')
  }

  async function recheckImagesBeforeRequest(agent, content, chat) {
    if (!content.some((part) => part?.type === 'image')) return content
    if (await canSeeImagesForChat(chat, getConfig(), agent)) return content
    const textOnly = content.filter((part) => part?.type === 'text')
    log.warn(`${chat?.chatId || 'session'}：发送前复检发现当前模型无法读取图片，移除 ${content.length - textOnly.length} 张图片`)
    return textOnly.length ? textOnly : [{ type: 'text', text: '（当前模型无法读取图片，已移除图片）' }]
  }

  // 私聊里等她回复时，在 QQ 上显示「对方正在输入…」（模型慢的时候让人知道她在想）
  const typing = new Map() // sessionKey → timer
  function startTyping(key, chat) {
    const cfg = getConfig()
    if (chat.kind !== 'private' || !cfg.enabled || cfg.dryRun || typing.has(key)) return
    const ping = () => onebot.call('set_input_status', { user_id: Number(chat.userId), event_type: 1 }, { timeoutMs: 5000 }).catch(() => {})
    ping()
    const started = Date.now()
    const t = setInterval(() => {
      if (Date.now() - started > 6 * 60_000) return stopTyping(key)
      ping()
    }, 15_000)
    t.unref?.()
    typing.set(key, t)
  }
  function stopTyping(key) {
    const t = typing.get(key)
    if (t) clearInterval(t)
    typing.delete(key)
  }

  async function pushToSession(chat, content, senderId, opts = {}) {
    const boundary = resolveIdentityScope(chat)
    if (!boundary?.valid) throw new Error('INVALID_IDENTITY')
    chat = { ...chat, ...boundary.requester }
    const cfg = getConfig()
    // AURABOT-CANARY-FIX-001: 只有「真实主人入站消息」才铸出站回复上下文。
    // 自主/定时/模块 push（senderId 为空或非主人）不铸牌，并清掉可能残留的旧上下文，堵死主动搭话旁路。
    if (boundary.mode === 'owner-private') {
      if (String(senderId || '') === String(cfg.ownerQQ)) {
        startOwnerPrivateReply(chat.chatId)
      } else {
        clearOwnerPrivateReply(chat.chatId)
      }
    }
    const { agent, sessionId } = await agentFor(chat)
    const key = sessionKey(sessionId)
    const st = turnState.get(key) || { lastTurn: -1, text: '', senders: new Set() }
    // 上一句也带上：相关记忆检索遇到「嗯嗯」这种短句时，用上一句一起找（#79 之后由模块在提示词里加）
    const prevText = st.lastText || st.prevText || ''
    if (hooks?.prompt) {
      try {
        const next = await hooks.prompt(content, { chat, sessionId, senderId, prevText, ...opts })
        if (next === null) {
          log.info(`${chat.chatId}：扩展模块决定这次不交给她`)
          if (!opts.steer) release(chat.chatId) // 插话被拦下时，当前这一轮还在跑，不能放开
          return
        }
        if (Array.isArray(next)) content = next
      } catch (error) {
        log.warn('扩展模块改提示词出错：', error.message)
      }
    }
    let claimedProactive = []
    if (boundary.mode === 'owner-private') {
      try {
        claimedProactive = await continuityStore().claim(chat.chatId, opts.replyId || opts.replyIds?.find(Boolean))
      } catch (error) {
        log.warn('[ProactiveContinuity] 读取待补充上下文失败:', error.message)
      }
    }
    const continuityBlocks = []
    if (claimedProactive.length) {
      const lines = claimedProactive.map((x) => `${new Date(x.sentAt).toTimeString().slice(0, 5)} 你：${String(x.text).slice(0, 500)}`)
      continuityBlocks.push(`【assistant_said_elsewhere｜你之前主动发给主人的话，不是主人现在说的话】\n${lines.join('\n')}\n`)
    }
    const earlier = saidElsewhere.get(chat.chatId)
    if (earlier?.length) {
      saidElsewhere.delete(chat.chatId)
      const lines = earlier.map((x) => `${new Date(x.at).toTimeString().slice(0, 5)} 你：${x.text}`)
      continuityBlocks.push(`【你之前在这个聊天里主动说过（是在别处安排下发的，这里的人都看到了）】\n${lines.join('\n')}\n`)
    }
    if (continuityBlocks.length) {
      continuityContext.set(chat.chatId, [continuityContext.get(chat.chatId), ...continuityBlocks].filter(Boolean).join('\n'))
    }
    // 这一轮还在跑、这句是排队给下一轮的：额外记到 pendingSenders，等上一轮 turn/end 时接过去（#90）
    const queuedNextTurn = !opts.steer && (running.has(chat.chatId) || busy.has(chat.chatId))
    const addSender = (u) => {
      st.senders.add(String(u))
      if (queuedNextTurn) {
        if (!st.pendingSenders) st.pendingSenders = new Set()
        st.pendingSenders.add(String(u))
      }
    }
    if (senderId) addSender(senderId)
    for (const s of opts.extraSenders || []) addSender(s)
    // 上一句也留着：这一句太短（「嗯嗯」「然后呢」）时一起拿去想起相关的事
    if (st.lastText) st.prevText = st.lastText
    st.lastText = String(opts.queryText ?? content.filter((c) => c.type === 'text').map((c) => c.text).join('\n')).slice(-600)
    st.speakers = opts.speakers || (senderId ? [String(senderId), ...(opts.extraSenders || []).map(String)] : [])
    if (opts.wantVoice) st.wantVoice = true
    if (!opts.steer) st.autoReply = opts.autoReply || null
    turnState.set(key, st)
    const releaseProactiveClaims = async () => {
      if (!claimedProactive.length) return
      try {
        await continuityStore().release(claimedProactive.map((record) => record.eventId))
      } catch (error) {
        log.warn('[ProactiveContinuity] 释放未消费上下文失败:', error.message)
      }
    }
    let admitted
    try {
      admitted = await recheckImagesBeforeRequest(agent, await admit(agent, content, chat), chat)
    } catch (error) {
      await releaseProactiveClaims()
      throw error
    }
    startTyping(key, chat)
    const message = { id: randomUUID(), role: 'user', content: admitted, source: { kind: SOURCE_KIND } }

    // AURABOT-INBOUND-CONTINUITY-002: 消息已移交 DSH 会话，将对应 Spool 消息标记为 DISPATCHED
    const incomingSpoolKeys = (opts.messageIds || []).map((mid) => `${chat.kind}:${chat.kind === 'group' ? chat.groupId : chat.userId}:${mid}`)
    if (inboundSpool && incomingSpoolKeys.length) {
      for (const k of incomingSpoolKeys) {
        inboundSpool.markDispatched(k).catch(() => {})
      }
    }
    // 在 turnState 中记录本轮对应的 Spool 消息 Keys（steer 插话合并追加，非 steer 覆盖），待 turn/end 确认完成或失败
    if (opts.steer) {
      st.turnSpoolKeys = [...(st.turnSpoolKeys || []), ...incomingSpoolKeys]
    } else {
      st.turnSpoolKeys = incomingSpoolKeys
    }
    // 正在跑的这一轮：steer = 下一步就看到这句（DSH 界面插话走的也是它）；空闲时照旧 followup 开新一轮
    const steering = opts.steer && typeof agent.steer === 'function'
    try {
      if (steering) {
        log.info(`${chat.chatId}：她还在忙，这句直接插进当前这一轮（steer）`)
        await agent.steer(message)
      } else {
        // 开启新一轮回合前，无条件重置当前会话的熔断器回合状态（清空工具计数表与压制标记）
        circuitBreakers.resetTurn(key)
        running.add(chat.chatId)
        await agent.followup(message)
      }
    } catch (error) {
      await releaseProactiveClaims()
      const failedKeys = new Set(incomingSpoolKeys)
      st.turnSpoolKeys = (st.turnSpoolKeys || []).filter((key) => !failedKeys.has(key))
      if (!steering) release(chat.chatId, { success: false, reason: 'DSH_DISPATCH_UNKNOWN' })
      if (inboundSpool && incomingSpoolKeys.length) {
        await Promise.allSettled(incomingSpoolKeys.map((key) => inboundSpool.markDeliveryUnknown(key, 'DSH_DISPATCH_UNKNOWN')))
      }
      if (!error.code) error.code = 'DSH_DISPATCH_UNKNOWN'
      throw error
    }
    if (claimedProactive.length) {
      try {
        await continuityStore().confirm(claimedProactive.map((record) => record.eventId), message.id)
      } catch (error) {
        log.warn('[ProactiveContinuity] 已交给 DSH 但消费状态写入失败:', error.message)
        await releaseProactiveClaims()
      }
    }
    try {
      if (dsh.sessions && typeof dsh.sessions.flush === 'function') await dsh.sessions.flush(agent.session)
    } catch (error) {}
  }

  /** 后台任务（写日记、主动搭话的草稿）：在专用会话里跑一轮，拿到正文但不自动转发。 */
  async function runSystemTurn(name, title, prompt, { timeoutMs = 180000, noTools = false } = {}) {
    const chat = { chatId: `system:${name}`, kind: 'system', title, noTools: !!noTools }
    const { agent, sessionId } = await agentFor(chat)
    const key = sessionKey(sessionId)
    const st = turnState.get(key) || { lastTurn: -1, text: '', senders: new Set() }
    if (st.system) throw new Error('这个后台会话的上一轮还没结束')
    turnState.set(key, st)
    let timer
    const result = new Promise((resolve, reject) => {
      st.system = { resolve, reject }
      timer = setTimeout(() => {
        if (st.system) st.system = { resolve() {}, reject() {} }
        reject(new Error('等太久了'))
      }, timeoutMs)
    }).finally(() => clearTimeout(timer))
    // followup 有的宿主一直等到整轮结束才返回；不能先 await 它，否则超时 Promise 会悬空。
    // 超时后的系统会话仍保留标记，晚到的结果只丢弃，绝不误发到 QQ。
    const system = st.system

    // 后台回合只做前置上下文保护；真实模型调用由 host 的 agent/request 钩子统一预留一次。
    // AURABOT-CANARY-FIX-001: 后台会话同样接真实压缩执行器，470K 时压缩、>=500K fail-closed。
    const reserveCheck = await circuitBreakers.beforeStep({
      sessionId: key,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      agent,
      contextTokens: 0,
      signal: null,
      compactionHandler: injectedCompactionHandler,
      reserve: false,
    })
    if (!reserveCheck.allowed) {
      log.warn(`[ReasoningBudget] 后台会话预算超限拦截: ${reserveCheck.reason}`)
      if (st.system === system) { st.system = null; system.reject(new Error(`[ReasoningBudget] 后台任务预算超限拦截: ${reserveCheck.reason}`)) }
      return result
    }

    Promise.resolve().then(() => agent.followup({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: prompt }], source: { kind: SOURCE_KIND } })).catch((error) => {
      if (st.system === system) { st.system = null; system.reject(error) }
    })
    return result
  }

  /** 这一轮里说话的人是不是全是主人（点歌、写文件等敏感工具用）。 */
  /** 这一轮里主人说过话（群里常有别人插话，不要求每条都是主人）。 */
  // 主人私聊里只可能是主人说话：就算这一轮的记录丢了（工具是旧闭包、排队轮次被上一轮 turn/end 清掉等，见 #90），
  // 「仅主人」也应当放行；群聊 / 别人私聊不放宽。
  function ownerPrivateChat(sessionId) {
    try {
      const [kind, userId] = String(chatOfSession(sessionId)).split(':')
      return resolveIdentityScope({ kind, userId, chatId: `${kind}:${userId}` })?.mode === 'owner-private'
    } catch (error) { return false }
  }

  function turnHasOwner(sessionId) {
    const st = turnState.get(sessionKey(sessionId))
    if (st && st.directOwner) return true // 主人在 DSH 面板里直接打字
    if (st && [...st.senders].some((u) => isOwner(getConfig(), u))) return true
    return ownerPrivateChat(sessionId)
  }

  function turnSendersAllOwner(sessionId) {
    const st = turnState.get(sessionKey(sessionId))
    if (st && st.directOwner) return true // 主人在 DSH 面板里直接打字
    if (!st || !st.senders.size) return ownerPrivateChat(sessionId)
    return [...st.senders].every((u) => isOwner(getConfig(), u))
  }

  function chatOfSession(sessionId) {
    const key = sessionKey(sessionId)
    const live = sessionToChat.get(key)
    if (live) return live
    // 重启后会话还没被第一条消息唤醒时，内存映射是空的：退回持久化的 聊天→会话 映射（#90 兜底要用）
    try {
      for (const [chatId, entry] of Object.entries(map().chats || {})) {
        if (entry && entry.sessionId && sessionKey(entry.sessionId) === key) return chatId
      }
    } catch (error) {}
    return ''
  }

  /** 只让一个聊天重新开始：归档它的会话，下一条消息开新会话。 */
  function resetChat(chatId) {
    const reg = dsh.workspaceRegistry || dsh.get('workspaceRegistry')
    const m = map()
    const e = m.chats[chatId]
    if (!e) return false
    Promise.resolve(reg?.archiveSession?.(e.sessionId)).catch((error) => log.debug('归档会话失败：', error.message))
    stopTyping(sessionKey(e.sessionId))
    running.delete(chatId)
    continuityContext.delete(chatId)
    busy.delete(chatId)
    clearOwnerPrivateReply(chatId)
    sessionToChat.delete(sessionKey(e.sessionId))
    turnState.delete(sessionKey(e.sessionId))
    delete m.chats[chatId]
    saveMap(m)
    log.info(`${chatId} 重新开始`)
    return true
  }

  /** 重新开始：把现有的 QQ 会话都归档（侧栏里还能找回），下一条消息起开新会话。 */
  function resetSessions() {
    const reg = dsh.workspaceRegistry || dsh.get('workspaceRegistry')
    const m = map()
    let n = 0
    for (const [chatId, e] of Object.entries(m.chats)) {
      try {
        // 可能返回 Promise：必须接住 rejection，未处理的 rejection 会让 DSH 宿主退出
        Promise.resolve(reg?.archiveSession?.(e.sessionId)).catch((error) => log.debug('归档会话失败：', error.message))
      } catch (error) {
        log.debug('归档会话失败：', error.message)
      }
      stopTyping(sessionKey(e.sessionId))
      running.delete(chatId)
      continuityContext.delete(chatId)
      busy.delete(chatId)
      clearOwnerPrivateReply(chatId)
      sessionToChat.delete(sessionKey(e.sessionId))
      turnState.delete(sessionKey(e.sessionId))
      delete m.chats[chatId]
      n++
    }
    // 专用工作区里其他零散的会话（比如手动点「新会话」留下的空白会话）也一起归档
    try {
      const norm = (p) => String(p || '').replace(/[\\/]+$/, '').toLowerCase()
      const ws = (reg?.list?.() || []).find((w) => norm(w.path) === norm(workspaceDirOf(getConfig())))
      for (const sid of ws?.sessionIds || []) {
        if ((reg.archivedSessionIds || []).includes(sid)) continue
        Promise.resolve(reg.archiveSession(sid)).catch(() => {})
        n++
      }
    } catch (error) {}
    saveMap(m)
    log.info(`重新开始：归档了 ${n} 个 QQ 会话`)
    return n
  }

  /** 模拟测试：fn 里发出去的消息都记下来不真发，返回 { result, sent }。 */
  async function capture(fn) {
    const sent = []
    const result = await captureStore.run(sent, fn)
    return { result, sent }
  }
  /** 模拟测试：假装这个会话这一轮是谁在说话（工具里的「主人才能用」靠它判断）。 */
  function simulateTurn(sessionId, senders) {
    turnState.set(sessionKey(sessionId), { lastTurn: -1, text: '', senders: new Set(senders.map(String)) })
  }

  return {
    // 仅关闭本中枢持有的短期媒体缓存，迟到的事件不能重新写入。
    disposeRecentMedia: () => recentMedia.dispose(),
    modelFor: targetModel,
    /** 这个聊天最近发来的图片 / 表情（新的在后面），可选只要某人发的 */
    recentMedia: (chatId, userId) => recentMedia.get(chatId, userId),
    capture,
    simulateTurn,
    onMessage,
    onPoke,
    onSessionEvent,
    deliver,
    deliverProactive,
    sendText,
    sendVoice,
    sendVoiceFile,
    sendFile,
    sendSticker,
    sendImage,
    sendSegments,
    pushToSession,
    startOwnerPrivateReply,
    clearOwnerPrivateReply,
    checkCanaryOutboundAllowed,
    guardOneBotCall,
    isCanaryWriteAction,
    canaryProactiveBlocked,
    proactiveOneBotParams,
    setCompactionHandler,
    setIdentityProvider: (fn) => { _identityProvider = fn },
    getActiveOwnerReplyContext,
    titleFilter,
    runSystemTurn,
    turnSendersAllOwner,
    turnHasOwner,
    resetChat,
    joinTopic: (gid) => groupEngaged.set(String(gid), Date.now() + ENGAGE_MS),
    leaveTopic: (gid) => groupEngaged.delete(String(gid)),
    chatOfSession,
    canSeeImages: async (chat) => {
      const cfg = getConfig()
      if (cfg.model?.vision === 'on') return true
      if (cfg.model?.vision === 'off') return false
      const selected = targetModel(chat)
      return selected ? modelVision(dsh, selected.provider, selected.model) : null
    },
    resetSessions,
    lastTextOf: (sessionId) => turnState.get(sessionKey(sessionId))?.lastText || '',
    prevTextOf: (sessionId) => turnState.get(sessionKey(sessionId))?.prevText || '',
    speakersOf: (sessionId) => turnState.get(sessionKey(sessionId))?.speakers || [],
    logChat,
    localTranscribe,
    ensureWorkspace,
    chatLogOf,
    chatLogDays,
    deleteChatLog,
    sessions: () => map().chats,
    groupName,
    stats: () => ({ ...stats }),
    get lastChatAt() { return lastChatAt },
    get lastOwnerChatAt() { return lastOwnerChatAt },
    get lastOwnerPrivateText() { return lastOwnerPrivateText },
    get lastBotToOwner() { return lastBotToOwner },
    get selfId() { return selfId },
    groupNames,
    circuitBreakers,
    MAX_OUTPUT_TOKENS_PER_CALL,
    reserveModelCall({ sessionId = '', estimatedInputTokens = 0, maxTokens = null, turn = 0, step = 0, modelCallId = '', agent = null } = {}) {
      return circuitBreakers.reserveModelCall({
        sessionId,
        inputTokens: estimatedInputTokens,
        maxTokens,
        turn,
        step,
        modelCallId,
        agent,
      })
    },
    // AURABOT-INBOUND-CONTINUITY-002: 群聊历史补拉静默写入 groupBuf 与 chatlog，绝不出站
    feedGroupHistorySilent(ev) {
      try {
        const boundary = resolveInboundEventIdentity(ev, resolveIdentityScope)
        if (boundary?.mode !== 'group') return
        const msg = { ...parseMessageEvent(ev, selfId, { faceName: faces.nameOf }), ...boundary.requester }
        const now = Number(ev.time ? ev.time * 1000 : Date.now())
        const buf = groupBuf.get(msg.groupId) || []
        const entry = { t: now, uid: msg.userId, nick: msg.nickname, text: msg.text, at: msg.mentioned, mid: msg.messageId, direct: false, replyId: msg.replyId, fed: true }
        buf.push(entry)
        while (buf.length > 40) buf.shift()
        groupBuf.set(msg.groupId, buf)
        logChat(msg.chatId, msg.nickname, msg.text, msg.userId)
      } catch (e) {
        log.warn?.('群聊历史静默入库出错：', e.message)
      }
    },
    // AURABOT-INBOUND-CONTINUITY-002: 断线期间遗漏的主人私聊消息批量合并回复
    async replayOwnerPrivateBatch(entries) {
      if (!Array.isArray(entries) || !entries.length) return
      const cfg = getConfig()
      const ownerQQ = String(cfg.ownerQQ || '')
      const ownerEntries = []
      for (const e of entries) {
        const raw = e.raw_event || {}
        const boundary = resolveInboundEventIdentity(raw, resolveIdentityScope)
        const sameOuter = e.chat_type === 'private' && String(e.user_id) === ownerQQ
          && !String(e.group_id || '') && String(e.message_id ?? '') === String(raw.message_id ?? '')
        if (!sameOuter || boundary?.mode !== 'owner-private') {
          log.warn('[InboundSpool] 拒绝外层身份与 raw_event 不一致的主人重放记录')
          continue
        }
        ownerEntries.push(e)
      }
      if (!ownerEntries.length) return

      const combinedTexts = []
      const messageIds = []
      const replyIds = []
      let lastMid = ''
      for (const e of ownerEntries) {
        const raw = e.raw_event || {}
        const msg = { ...parseMessageEvent(raw, selfId, { faceName: faces.nameOf }), ...resolveInboundEventIdentity(raw, resolveIdentityScope).requester }
        const text = msg.text || ''
        if (text) combinedTexts.push(text)
        if (msg.replyId) replyIds.push(String(msg.replyId))
        if (e.message_id) messageIds.push(String(e.message_id))
        lastMid = String(e.message_id || lastMid)
      }

      if (!combinedTexts.length) return

      const chatId = `private:${ownerQQ}`
      const header = `【断线重连补收主人留言（共 ${combinedTexts.length} 条）】`
      const body = combinedTexts.map((t, i) => `[${i + 1}] ${t}`).join('\n')
      const content = [{ type: 'text', text: `【私聊】主人(${ownerQQ})：\n${header}\n${body}` }]

      startOwnerPrivateReply(chatId, lastMid)
      lastChatAt = Date.now()
      lastOwnerChatAt = Date.now()
      lastOwnerPrivateText = combinedTexts.join('\n').slice(-600)

      await this.pushToSession({ chatId, kind: 'private', userId: ownerQQ }, content, ownerQQ, {
        queryText: combinedTexts.join('\n'),
        messageIds,
        replyIds,
      })
    },
    // AURABOT-INBOUND-CONTINUITY-002: 启动时恢复 Spool 中尚未消费完成的 pending 记录
    async replayPendingSpool() {
      if (!inboundSpool) return
      const pendingList = inboundSpool.getPendingEntries(20 * 60 * 1000)
      if (!pendingList.length) return
      log.info(`[InboundSpool] 发现 ${pendingList.length} 条待恢复的 pending 记录`)

      const ownerList = []
      for (const item of pendingList) {
        const raw = item.raw_event
        if (!raw) continue
        const boundary = resolveInboundEventIdentity(raw, resolveIdentityScope)
        const sameOuter = item.chat_type === raw.message_type
          && String(item.user_id ?? '') === String(raw.user_id ?? raw.sender?.user_id ?? '')
          && String(item.group_id ?? '') === String(raw.group_id ?? '')
          && String(item.message_id ?? '') === String(raw.message_id ?? '')
        if (!sameOuter || !boundary?.valid) {
          log.warn('[InboundSpool] 拒绝外层身份与 raw_event 不一致的待恢复记录')
          continue
        }
        if (boundary.mode === 'owner-private') {
          ownerList.push(item)
        } else if (boundary.mode === 'group') {
          // 群聊未决消息恢复：静默入库，不触发回复
          this.feedGroupHistorySilent(raw)
          await inboundSpool.markCompleted(item.key)
        } else {
          await inboundSpool.markCompleted(item.key)
        }
      }

      if (ownerList.length) {
        await this.replayOwnerPrivateBatch(ownerList)
      }
    },
    setInboundSpool,
  }
}
