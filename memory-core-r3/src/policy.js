// 记忆权限网关（架构设计 §6）——独立于 AI 模型的确定性代码。
// 三条硬机制：
//   1) 能力令牌：调用方身份由 token 决定，权限面按调用方签发；
//   2) 来源盖章：source/namespace 由 网关 按 base×频道元数据 计算，payload 自称的一律不采信；
//      频道元数据（chat meta）只对 base=channel 的调用方生效，模型/学习来源无法冒充私聊身份；
//   3) 跨域硬禁令：nsAllowed 对每类来源只放行其命名空间（群聊→owner 域直接拒绝等）。
import { SLOT_REGISTRY, normalizeSlotValue, inferDeterministicSlot } from './slot.js'

// 自动确认（autoConfirm）是规则引擎 v1：模型来源永不自我确认，主人档案类事实留给主人确认。

/**
 * AUTO-MEM-001 四级保护等级：
 * P0: 人格与身份锚点 (Permanent Immortality)
 * P1: 主人核心事实与重要契约 (Permanent Immortality)
 * P2: 长期习得性格 (Self_Traits)、长期兴趣、认知演进 (Slow Decay)
 * P3: 普通经历与记忆 (Normal Decay)
 */
export const RETENTION_CLASS = {
  P0: 'P0',
  P1: 'P1',
  P2: 'P2',
  P3: 'P3',
}

export const PROTECTION_SOURCE = {
  OWNER_EXPLICIT_CMD: 'OWNER_EXPLICIT_CMD',
  SYSTEM_RULE: 'SYSTEM_RULE',
  LLM_PROPOSED: 'LLM_PROPOSED',
  OWNER_APPROVED: 'OWNER_APPROVED',
  NONE: 'NONE',
}

export const PROTECTION_STATUS = {
  GRANTED: 'GRANTED',
  PROPOSED: 'PROPOSED',
  NONE: 'NONE',
}

/**
 * AUTO-MEM-001 四级保护分类器 (Memory Protection Classifier)
 * 严格分离：
 * - visibility: PRIVATE_OWNER / SHARED_WHITELIST / PUBLIC_PERSONA
 * - importance: 0.0 - 1.0 (仅语义检索权重与衰减参数，永不自动获得免衰减)
 * - retention_class: P0 / P1 / P2 / P3
 * - decay_exempt: 0 或 1 (仅当 protection_status === 'GRANTED' 且 retention_class 为 P0/P1 时才为 1)
 */
export function classifyMemoryProtection({
  text = '',
  content = '',
  kind = 'fact',
  about = '',
  caller = null,
  sourceClass = '',
  namespace = '',
  isOwner = false,
  isPrivateChat = false,
  isOwnerExplicit = false,
  proposedRetention = null,
  requestedRetentionClass = null,
  slotKey = '',
  slot_key = '',
  normalizedValue = '',
  normalized_value = '',
  protectionReason = '',
  cfg = null,
} = {}) {
  const t = String(text || content || '').trim()
  const sKey = String(slotKey || slot_key || '').trim()
  const nVal = String(normalizedValue || normalized_value || '').trim()
  const propRet = requestedRetentionClass || proposedRetention || null

  const wrap = (res) => ({
    ...res,
    retentionClass: res.retention_class,
    decayExempt: res.decay_exempt,
    protectionStatus: res.protection_status,
    protectionSource: res.protection_source,
    protectionReason: res.protection_reason,
    slotKey: res.slot_key ?? (sKey || null),
    normalizedValue: res.normalized_value ?? (nVal || null),
  })

  // 1. 凭据检测（硬安全红线）：密码、Token、私钥等一律拒绝保存
  const CREDENTIAL_REGEX = /(?:密码|token|api[_-]?key|secret|私钥|证书|ssh-rsa|auth_token|验证码|支付密码|access_key)(?:[\s:：=是]|$)/i
  if (CREDENTIAL_REGEX.test(t)) {
    return wrap({
      forbidden: true,
      reason: '内容包含敏感凭据或安全密码，系统硬安全红线拦截拒绝保存',
      retention_class: RETENTION_CLASS.P3,
      decay_exempt: 0,
      protection_status: PROTECTION_STATUS.NONE,
      protection_source: PROTECTION_SOURCE.NONE,
      protection_reason: '敏感凭据拦截',
    })
  }

  // 2. P0 人格与身份锚点（仅限系统初始化与明确底色）
  if (propRet === RETENTION_CLASS.P0) {
    const isSystemAdmin = caller?.perms?.has('*') && (caller?.name === 'system' || sourceClass === 'admin')
    if (isSystemAdmin || namespace === 'identity') {
      return wrap({
        forbidden: false,
        retention_class: RETENTION_CLASS.P0,
        decay_exempt: 1,
        protection_status: PROTECTION_STATUS.GRANTED,
        protection_source: PROTECTION_SOURCE.SYSTEM_RULE,
        protection_reason: protectionReason || '系统人格与身份锚点，永久保护',
        visibility: VISIBILITY.PUBLIC,
      })
    }
    // LLM 自行提议 P0：绝不授予实际免衰减保护，只作为候选建议
    return wrap({
      forbidden: false,
      retention_class: RETENTION_CLASS.P0,
      decay_exempt: 0,
      protection_status: PROTECTION_STATUS.PROPOSED,
      protection_source: PROTECTION_SOURCE.LLM_PROPOSED,
      protection_reason: protectionReason || 'LLM建议设为P0人格锚点，未获授权暂不免衰减',
    })
  }

  // 3. 槽位解析与确定性规范化 (AUTO-MEM-001-R2 槽位体系)
  let finalSlotKey = sKey
  let finalNormVal = nVal
  if (!finalSlotKey) {
    const inferred = inferDeterministicSlot({ text: t, about, isOwner })
    if (inferred) {
      finalSlotKey = inferred.slotKey
      finalNormVal = inferred.normalizedValue
    }
  } else if (!finalNormVal) {
    finalNormVal = normalizeSlotValue(finalSlotKey, t)
  }

  const slotMeta = finalSlotKey ? SLOT_REGISTRY[finalSlotKey] : null

  // 4. 主人私聊显式指令 (/remember) 确定性赋权（严禁使用脆弱正则）
  if (isOwner && isPrivateChat && isOwnerExplicit) {
    if (slotMeta && slotMeta.p1Allowed) {
      // 槽位属于 P1 白名单且经认证的主人私聊明确指令 -> 确定性授予 P1 永久保护
      return wrap({
        forbidden: false,
        slot_key: finalSlotKey,
        normalized_value: finalNormVal,
        retention_class: RETENTION_CLASS.P1,
        decay_exempt: 1,
        protection_status: PROTECTION_STATUS.GRANTED,
        protection_source: PROTECTION_SOURCE.OWNER_EXPLICIT_CMD,
        protection_reason: protectionReason || `主人私聊明确命令写入核心槽位 [${finalSlotKey}]，确定性授予P1永久保护`,
        visibility: VISIBILITY.PRIVATE_OWNER,
      })
    }

    if (slotMeta && !slotMeta.p1Allowed) {
      // 偏好/普通约定槽位 -> P2 缓慢演化（非永久免衰减）
      return wrap({
        forbidden: false,
        slot_key: finalSlotKey,
        normalized_value: finalNormVal,
        retention_class: RETENTION_CLASS.P2,
        decay_exempt: 0,
        protection_status: PROTECTION_STATUS.GRANTED,
        protection_source: PROTECTION_SOURCE.OWNER_EXPLICIT_CMD,
        protection_reason: protectionReason || `主人私聊明确命令写入偏好槽位 [${finalSlotKey}]，作为P2长期演化`,
        visibility: VISIBILITY.PRIVATE_OWNER,
      })
    }

    // 未知槽位或无法规范化：严禁晋升 P1，安全归入 P2
    return wrap({
      forbidden: false,
      slot_key: finalSlotKey,
      normalized_value: finalNormVal,
      retention_class: RETENTION_CLASS.P2,
      decay_exempt: 0,
      protection_status: PROTECTION_STATUS.GRANTED,
      protection_source: PROTECTION_SOURCE.OWNER_EXPLICIT_CMD,
      protection_reason: protectionReason || '主人私聊显式指令写入记忆（未匹配核心P1槽位）',
      visibility: VISIBILITY.PRIVATE_OWNER,
    })
  }

  // 4. LLM 建议 P1：LLM 无权自行赋权，必须保留为 PROPOSED
  if (propRet === RETENTION_CLASS.P1) {
    return wrap({
      forbidden: false,
      retention_class: RETENTION_CLASS.P1,
      decay_exempt: 0,
      protection_status: PROTECTION_STATUS.PROPOSED,
      protection_source: PROTECTION_SOURCE.LLM_PROPOSED,
      protection_reason: protectionReason || 'LLM建议设为核心事实，待主人审批确认后赋权',
    })
  }

  // 5. Self_Traits / 习惯 / 习得性格
  if (kind === 'trait_candidate' || kind === 'habit' || sourceClass === 'model_thought') {
    return wrap({
      forbidden: false,
      retention_class: RETENTION_CLASS.P2,
      decay_exempt: 0,
      protection_status: PROTECTION_STATUS.GRANTED,
      protection_source: PROTECTION_SOURCE.SYSTEM_RULE,
      protection_reason: protectionReason || '大肥鱼习得性格与行为习惯，随真实经历缓慢演化',
    })
  }

  // 6. 默认普通记忆
  return wrap({
    forbidden: false,
    retention_class: propRet === 'P2' ? RETENTION_CLASS.P2 : RETENTION_CLASS.P3,
    decay_exempt: 0,
    protection_status: PROTECTION_STATUS.NONE,
    protection_source: PROTECTION_SOURCE.NONE,
    protection_reason: protectionReason || '普通经历与认知记忆，正常参与自然遗忘',
  })
}

/** 鉴权：Bearer token → 调用方；无效返回 null。 */
export function auth(cfg, token) {
  if (!token) return null
  return cfg.tokenMap.get(token) || null
}

/** 受信任的平台渠道名称白名单（只有白名单渠道可携带平台网关验证的 requester） */
export const TRUSTED_CHANNELS = new Set(['qq-plugin', 'wechat', 'channel_adapter'])

/** 能力检查：admin 的 '*' 通配；external 严格限定为 search。 */
export function can(caller, perm) {
  if (!caller || !perm) return false
  if (caller.base === 'external') {
    // R-01/R-04: external 的 search 权限严格限定为 /v1/search，禁止继承任何其它权限
    return perm === 'search' && caller.perms.has('search')
  }
  if (caller.perms.has('*') || caller.perms.has(perm)) return true

  // 内部端点与受信渠道的兼容映射 (只对非 external 的内部/渠道 caller 生效)
  if (caller.base === 'channel') {
    if (perm === 'context:read' && caller.perms.has('search')) return true
    if (perm === 'proposals:read' && (caller.perms.has('propose') || caller.perms.has('search'))) return true
    if (perm === 'traits:read' && caller.perms.has('search')) return true
    if (perm === 'forget:read' && (caller.perms.has('forget:apply') || caller.perms.has('search'))) return true
    if (perm === 'agency:read' && caller.perms.has('task')) return true
    if (perm === 'agency:write' && caller.perms.has('task')) return true
  }
  return false
}

/**
 * 来源盖章：按调用方 base × 频道元数据 计算 {sourceClass, namespace}。
 * 平台渠道元数据（chat meta）仅对 TRUSTED_CHANNELS 生效（qq-plugin/wechat）；
 * 其他渠道（tools/extract-worker）及模型/学习/管理来源无法通过 meta 冒充私聊或主人身份。
 */
export function stamp(cfg, caller, meta = {}) {
  const base = caller.base
  if (base === 'learning') return { sourceClass: 'learning', namespace: 'knowledge' }
  if (base === 'model_thought') return { sourceClass: 'model_thought', namespace: 'self' }
  if (base === 'admin') return { sourceClass: 'admin', namespace: '' } // 管理员域由请求显式指定
  if (base === 'external') return { sourceClass: 'external', namespace: '' }

  // base === 'channel': 严格校验白名单，阻断 tools/extract-worker 伪造 owner_dm (B-08)
  if (!TRUSTED_CHANNELS.has(caller.name)) {
    return { sourceClass: 'channel', namespace: 'self' }
  }

  if (meta.kind === 'group' && meta.groupId) {
    return { sourceClass: 'group_chat', namespace: `group:${meta.groupId}` }
  }
  if (meta.kind === 'private' && meta.userId) {
    const uid = String(meta.userId)
    return uid === String(String(cfg?.ownerQQ || '').trim())
      ? { sourceClass: 'owner_dm', namespace: 'owner' }
      : { sourceClass: 'private_dm', namespace: `person:${uid}` }
  }
  // 频道类但没有聊天元数据（空间日记、qzone、无频道事件）→ self 域
  return { sourceClass: 'channel', namespace: 'self' }
}

/**
 * 跨域硬禁令（§6.4）：该来源只允许写自己的命名空间。
 * 返回 {ok, reason}。
 */
export function nsAllowed(st, namespace) {
  const ns = String(namespace || '')
  switch (st.sourceClass) {
    case 'owner_dm': return ns === 'owner' ? ok() : deny(`主人私聊只允许写 owner 域，请求 ${ns}`)
    case 'private_dm': return ns === st.namespace ? ok() : deny(`私聊只允许写 ${st.namespace}，请求 ${ns}`)
    case 'group_chat': return ns === st.namespace ? ok() : deny(`群聊只允许写 ${st.namespace}，不得写主人事实（请求 ${ns}）`)
    case 'learning': return ns === 'knowledge' ? ok() : deny(`学习来源只允许写 knowledge 域，不得改主人档案（请求 ${ns}）`)
    case 'model_thought': return ns === 'self' ? ok() : deny(`模型思考只允许写 self 域（请求 ${ns}）`)
    case 'channel': return ns === st.namespace ? ok() : deny(`该频道只允许写 ${st.namespace}（请求 ${ns}）`)
    case 'admin': return ok() // 管理员按授权范围放行，范围由 grant（后续阶段）收紧
    case 'external': return deny('外部插件默认只读，写入需授权')
    default: return deny(`未知来源 ${st.sourceClass}`)
  }
}

/**
 * 规则引擎 v1（确定性，非提示词）：候选是否可自动确认落库。
 * 双闸：调用方须有 confirm:auto 权限，且命中规则。
 */
export function autoConfirm(caller, st, kind, nsOk, context = {}) {
  if (!nsOk) return false
  if (!caller.perms.has('*') && !caller.perms.has('confirm:auto')) return false
  if (context.hasConflict) return false // 存在事实冲突：必须转入主人问询裁决！

  const sc = st.sourceClass
  const autoMem = context.config || context.cfg?.autoMem || {}

  // 1. 主人私聊显式指令 (/remember) 写入 P1 核心槽位且通过安全与保护分级
  if (autoMem.ownerRememberP1Auto && context.isOwnerExplicit && sc === 'owner_dm') {
    if (context.forbidden || context.hasConflict) return false
    if (context.retentionClass === 'P1') {
      return true
    }
  }

  // P0 与 P1 核心保护记忆：除已严格验真的主人私聊显式指令外，严禁任何自治或降级免审入库，一律强制待审
  if (context.retentionClass === 'P0' || context.retentionClass === 'P1') {
    return false
  }

  // AUTO-MEM-003: 熔断中或触发高负面情绪锁或未能通过 G7 价值观审查，严禁任何自治自动入库
  if (context.circuitBroken || context.emotionLocked) {
    return false
  }
  if (context.g7Result && context.g7Result !== 'G7_PASS') {
    return false
  }

  // 2. Tier 1 完全自治（明确开启时）：大肥鱼自身经历、情绪、普通观点和兴趣
  if (autoMem.tier1?.enabled) {
    if (sc === 'model_thought' || kind === 'trait_candidate' || kind === 'habit') {
      const confidence = Number(context.confidence) || 0.8
      if (confidence >= 0.75 && !context.hasConflict && context.retentionClass !== 'P0' && context.retentionClass !== 'P1') {
        return true
      }
    }
  }

  // 3. Tier 2 条件自治（明确开启时）：普通事实、外部学习、认知合并
  if (autoMem.tier2?.enabled) {
    if (sc === 'learning' || sc === 'channel' || sc === 'group_chat' || sc === 'private_dm') {
      const confidence = Number(context.confidence) || 0.8
      if (confidence >= 0.75 && !context.hasConflict && context.retentionClass !== 'P0' && context.retentionClass !== 'P1') {
        if (kind === 'episode' || kind === 'knowledge' || kind === 'fact') {
          return true
        }
      }
    }
  }

  // 4. 原始兜底逻辑（保持向后兼容）
  if (sc === 'model_thought' || sc === 'external') return false // 模型不能自我确认；外部只读
  if (kind === 'episode' || kind === 'knowledge') return true    // 情景/知识：低风险，限本域
  if (kind === 'rule' || kind === 'trait_candidate' || kind === 'reflection') return false // 规则与性格/反思演变，永远人工确认（冲突防线）
  // 事实 / 项目 / 待办：
  if (sc === 'group_chat' || sc === 'private_dm' || sc === 'channel') return true // 限本域
  if (sc === 'learning') return nsOk                              // 知识域内的事实
  if (sc === 'owner_dm') return false                             // 主人档案类 → 主人确认
  if (sc === 'admin') return false                                // 管理员走显式 confirm
  return false
}

function ok() { return { ok: true, reason: '' } }
function deny(reason) { return { ok: false, reason } }

/** M4 Clean Core：白名单好友列表（主人 10000001、霜降 2285820154、灵魂契合 3434358819）。 */
export const DEFAULT_RELATIONSHIP_WHITELIST = ['10000001', '2285820154', '3434358819']

export function isWhitelistedFriend(cfg, userId) {
  const base = cfg?.relationshipWhitelist || [cfg?.ownerQQ, ...DEFAULT_RELATIONSHIP_WHITELIST]
  return base.map(String).includes(String(userId))
}

/**
 * M4 Clean Core 关系权限与确定性前置过滤：
 * 1. 主人拥有最高记忆权限；
 * 2. 唯有白名单好友才允许建立/进入 L3 长期关系记忆；
 * 3. 普通群友、陌生人、公域群聊严禁污染 L3；
 * 4. 机器自动化任务（B站/抖音/爬虫/流水日志）严格过滤，禁止提议 L3 规则与身份认知。
 */
export function checkFrontFilter({ caller, st, namespace, kind, layer = 'L3', about, meta = {} }, cfg) {
  if (caller?.perms?.has('*')) return ok()

  const sc = st?.sourceClass || ''
  const ns = String(namespace || '')

  // 1. 自动化学习与视频流水过滤：严禁提议 L3 长期规则或身份
  if (sc === 'learning' || caller?.base === 'learning') {
    if (layer === 'L3' || kind === 'rule' || ns === 'owner' || ns.startsWith('person:')) {
      return deny('自动化任务与视频流水禁止提议或写入 L3 长期规则与身份认知')
    }
  }

  // 2. 群聊与公域内容：严禁直接污染 L3
  if (sc === 'group_chat') {
    if (layer === 'L3' || ns === 'owner' || ns.startsWith('person:') || kind === 'rule') {
      return deny('群聊与公域内容严禁污染 L3 长期记忆')
    }
  }

  // 3. 关系记忆前置过滤：非白名单好友禁止建立 L3 关系档案
  if (ns.startsWith('person:') && layer === 'L3') {
    const uid = ns.slice(7)
    if (!isWhitelistedFriend(cfg, uid)) {
      return deny(`非白名单好友（${uid}）不能进入长期关系记忆（L3）`)
    }
  }

  // 4. about 人物属性过滤：如声明关于特定人物的 L3 记忆，人物必须为白名单好友
  if (about && layer === 'L3') {
    if (!isWhitelistedFriend(cfg, about)) {
      return deny(`目标人物（${about}）非白名单好友，不能建立 L3 长期人物画像`)
    }
  }

  return ok()
}

// ============================================================================
// M5 隐私硬隔离：代码级访问控制网关（PRIVATE_OWNER / SHARED / PUBLIC）
// ============================================================================

export const VISIBILITY = {
  PRIVATE_OWNER: 'PRIVATE_OWNER',
  SHARED: 'SHARED',
  PUBLIC: 'PUBLIC',
  PUBLIC_PERSONA: 'PUBLIC_PERSONA',
}

export const VISIBILITY_LEVELS = {
  PUBLIC: 1,
  PUBLIC_PERSONA: 1,
  SHARED: 2,
  PRIVATE_OWNER: 3,
}

/**
 * 校验并解析可信 requester 身份上下文：
 * 1. 外部插件（external）、自动化流水（learning）、模型自省（model_thought）无权指定 requester 身份；
 * 2. 只有受信任平台渠道（qq-plugin / wechat / channel_adapter）允许携带经过平台协议网关验证的 requester；
 * 3. tools / extract-worker 等其他渠道无论传入什么，一律降级为 untrusted_channel_anonymous；
 * 4. Admin 凭证不得通过携带 requester 冒充私聊主人 (R-03 / R-10)；
 * 5. 主人身份必须与经过验证的 QQ/渠道私聊上下文绑定，群聊中的主人请求降级为 group，严禁作为私聊凭证。
 */
export function resolveTrustedRequester(caller, rawRequester, cfg) {
  const anonymous = (kind = 'anonymous') => ({ userId: null, chatId: null, groupId: null, kind })

  if (rawRequester === null || rawRequester === undefined || rawRequester === '') return anonymous()

  // 1. 外部插件（external）、自动化流水（learning）、模型自省（model_thought）无权指定 requester
  if (!caller || caller.base === 'external' || caller.base === 'learning' || caller.base === 'model_thought') {
    return anonymous('untrusted_caller_anonymous')
  }

  // 内部恢复专用只读身份
  if (caller.base === 'internal_restore') {
    return anonymous('internal_restore')
  }

  // 2. 只有受信任平台渠道（qq-plugin / wechat / channel_adapter）允许携带经过平台协议网关验证的 requester
  const isTrustedChannel = caller.base === 'channel' && TRUSTED_CHANNELS.has(caller.name)
  const isAdmin = caller.base === 'admin' && caller.perms?.has('*')

  if (!isTrustedChannel) {
    if (isAdmin) {
      // Admin 无法通过携带 requester 冒充主人私聊
      return anonymous('admin')
    }
    // 非白名单渠道（tools / extract-worker 等）一律降级为 untrusted
    return anonymous('untrusted_channel_anonymous')
  }

  // 3. B4.2-R3 兼容旧版 qq-plugin 契约：现役插件在私聊中直接发送 `requester: ownerQQ`（字符串/数字）。
  //    该兼容仅对受信任渠道生效；非白名单渠道已在上面 fail-closed，绝不采信裸 requester。
  //    归一化为显式私聊身份：{userId, chatId:`private:${uid}`, groupId:null, kind:'private'}。
  if (typeof rawRequester === 'string' || typeof rawRequester === 'number') {
    const uid = String(rawRequester).trim()
    if (!uid) return anonymous('untrusted_channel_anonymous')
    return { userId: uid, chatId: `private:${uid}`, groupId: null, kind: 'private' }
  }

  // 非结构化 requester（数组 / 函数 / 布尔等）一律拒绝，禁止隐式默认身份
  if (typeof rawRequester !== 'object' || Array.isArray(rawRequester)) {
    return anonymous('untrusted_channel_anonymous')
  }

  const reqUser = rawRequester.userId ? String(rawRequester.userId) : null
  const ownerQQ = String(String(cfg?.ownerQQ || '').trim())
  const reqGroupId = rawRequester.groupId ? String(rawRequester.groupId) : null
  const rawKind = String(rawRequester.kind || '').toLowerCase()

  // 4. groupId 永远优先：只要存在群标识，一律按群聊成员处理（即使 payload 自称 private）
  //    群聊中的主人只是普通群成员，绝不能被当作主人私聊凭证访问 PRIVATE_OWNER。
  if (reqGroupId || rawKind === 'group') {
    return {
      userId: reqUser,
      chatId: rawRequester.chatId ? String(rawRequester.chatId) : null,
      groupId: reqGroupId,
      kind: 'group',
    }
  }

  const reqKind = rawKind || (reqUser ? 'private' : 'unknown')

  // 5. 主人身份必须与经过验证的私聊上下文绑定 (R-03 / R-10)：非明确 private 一律降级为 group
  if (reqUser === ownerQQ && reqKind !== 'private') {
    return {
      userId: reqUser,
      chatId: rawRequester.chatId ? String(rawRequester.chatId) : null,
      groupId: null,
      kind: 'group',
    }
  }

  return {
    userId: reqUser,
    chatId: rawRequester.chatId ? String(rawRequester.chatId) : null,
    groupId: null,
    kind: reqKind,
  }
}

/**
 * R3-A: 建立唯一不可变身份权限上下文 AuthContext
 * 包含：
 * - caller: 调用者身份 { name, base, perms }
 * - trustedRequester: 经过白名单网关鉴权的可信请求者 { userId, chatId, groupId, kind }
 * - isOwnerPrivate: 是否确凿属于主人合法私聊上下文（三个条件同时满足）
 * - isAdmin: 是否属于具备系统管理权限的调用方（管理权限与主人私密严格分离）
 */
export function createAuthContext({ caller = null, rawRequester = null, cfg = null, chatMeta = null } = {}) {
  const effectiveRaw = rawRequester || (chatMeta ? { userId: chatMeta.userId, kind: chatMeta.kind, groupId: chatMeta.groupId, chatId: chatMeta.chatId } : null)
  const trustedRequester = resolveTrustedRequester(caller, effectiveRaw, cfg)
  const ownerQQ = String(String(cfg?.ownerQQ || '').trim())
  const reqUser = trustedRequester.userId ? String(trustedRequester.userId) : null
  const hasGroupId = Boolean(trustedRequester.groupId)

  // isOwnerPrivate 必须同时满足：
  // 1. trustedRequester.userId === ownerQQ
  // 2. trustedRequester.kind === 'private'
  // 3. 不存在有效 groupId
  const isOwnerPrivate = Boolean(
    reqUser &&
    reqUser === ownerQQ &&
    trustedRequester.kind === 'private' &&
    !hasGroupId
  )

  const isAdmin = Boolean(
    caller?.base === 'admin' ||
    (caller?.perms?.has('*') && caller?.name === 'admin')
  )

  return Object.freeze({
    caller: caller ? Object.freeze({ ...caller, perms: caller.perms }) : null,
    trustedRequester: Object.freeze({ ...trustedRequester }),
    isOwnerPrivate,
    isAdmin,
  })
}

/**
 * 确定性记录级隐私访问鉴权（代码强制执行，非提示词）。
 * @param {object} record - 包含 visibility, allowedEntities (或 allowed_entities_json) 的记录
 * @param {object|null} authCtxOrRequester - AuthContext 实例或兼容旧签名的 requester
 * @param {object} [cfg] - 系统配置
 * @param {object} [caller] - API 调用者 (旧签名兼容)
 * @returns {boolean} 是否允许访问
 */
export function checkPrivacyAccess(record, authCtxOrRequester, cfg, caller) {
  let authCtx = null
  let requester = null
  let effectiveCaller = caller

  if (authCtxOrRequester && typeof authCtxOrRequester === 'object' && 'isOwnerPrivate' in authCtxOrRequester) {
    authCtx = authCtxOrRequester
    requester = authCtx.trustedRequester
    effectiveCaller = authCtx.caller
  } else {
    requester = authCtxOrRequester
  }

  // 1. 独立恢复与完整性冒烟校验专用只读身份 (不伪造 owner，严格限制在 recovery 验证)
  if (effectiveCaller?.base === 'internal_restore' && effectiveCaller?.perms?.has('restore:verify')) return true

  const vis = record?.visibility || VISIBILITY.PRIVATE_OWNER

  // 2. 公域内容无条件放行 (含公共人格规则 PUBLIC_PERSONA) - 修复 B-12：主人群聊或其他合法调用方均能正常召回公域记忆
  if (vis === VISIBILITY.PUBLIC || vis === 'PUBLIC_PERSONA' || vis === VISIBILITY.PUBLIC_PERSONA) {
    return true
  }

  const ownerQQ = String(String(cfg?.ownerQQ || '').trim())
  const reqUser = requester?.userId ? String(requester.userId) : null
  const isGroup = Boolean(requester?.groupId || requester?.kind === 'group' || requester?.chatKind === 'group')
  const isPrivate = !isGroup && (requester?.kind === 'private' || requester?.chatKind === 'private' || (!requester?.groupId && reqUser))
  const isOwnerPrivate = authCtx ? authCtx.isOwnerPrivate : Boolean(reqUser && reqUser === ownerQQ && isPrivate)

  // 3. 主人私有记忆（PRIVATE_OWNER）：仅合法主人私聊可访问 (Fail-Closed)
  // 主人群聊、Admin（无主人私聊上下文）、外部插件一律拒绝 (B-03, B-10, B-12)
  if (vis === VISIBILITY.PRIVATE_OWNER) {
    return isOwnerPrivate
  }

  // 4. 共享记忆（SHARED）：必须在允许实体白名单内
  if (vis === VISIBILITY.SHARED) {
    if (isOwnerPrivate) return true
    if (!requester) return false

    let allowed = record?.allowedEntities ?? record?.allowed_entities_json ?? []
    if (typeof allowed === 'string') {
      try { allowed = JSON.parse(allowed) } catch { allowed = [] }
    }
    if (!Array.isArray(allowed)) allowed = []

    const allowedSet = new Set(allowed.map(String))
    const reqChat = requester?.chatId ? String(requester.chatId) : null
    const reqGroup = requester?.groupId ? String(requester.groupId) : null

    if (reqUser && allowedSet.has(reqUser)) return true
    if (reqChat && allowedSet.has(reqChat)) return true
    if (reqGroup && (allowedSet.has(reqGroup) || allowedSet.has(`group:${reqGroup}`))) return true

    return false
  }

  // 默认最小权限拒绝
  return false
}

/**
 * 隐私降级防护：严禁将高私密级别记忆静默降级为低私密级别 (B-04 / B-05)。
 * 禁止通过 '*' 隐式获得权限，只接受 isOwnerPrivate 或明确授予的 'privacy:downgrade'。
 */
export function checkVisibilityDowngrade(oldVis, newVis, authCtxOrOptions = {}, cfg = null) {
  const oldLevel = VISIBILITY_LEVELS[oldVis] || 3
  const newLevel = VISIBILITY_LEVELS[newVis] || 3
  if (newLevel < oldLevel) {
    let authCtx = null
    if (authCtxOrOptions && typeof authCtxOrOptions === 'object' && 'isOwnerPrivate' in authCtxOrOptions) {
      authCtx = authCtxOrOptions
    } else if (authCtxOrOptions?.caller) {
      authCtx = createAuthContext({
        caller: authCtxOrOptions.caller,
        rawRequester: authCtxOrOptions.requester,
        cfg: cfg || authCtxOrOptions.cfg,
      })
    }

    const isOwnerPrivate = Boolean(authCtx?.isOwnerPrivate)
    // 严格检查是否显式授予了 privacy:downgrade 权限，禁止由 '*' 通配符静默继承 (B-05)
    const hasExplicitPerm = Boolean(authCtx?.caller?.perms && typeof authCtx.caller.perms.has === 'function' && authCtx.caller.perms.has('privacy:downgrade'))

    if (!isOwnerPrivate && !hasExplicitPerm) {
      return {
        ok: false,
        reason: `禁止降低隐私级别（${oldVis} -> ${newVis}）：仅主人可信私聊上下文或具备明确 privacy:downgrade 授权方可操作`,
      }
    }
  }
  return { ok: true, reason: '' }
}

