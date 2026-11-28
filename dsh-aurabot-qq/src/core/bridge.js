// 联动：让 DSH 里别的插件、别的会话，还有电脑上别的程序也能用她。
//
// 1. 别的 DSH 插件：ctx.get('aurabot') 拿到服务对象（同一个进程里直接调，不用密钥）
// 2. DSH 里别的会话（比如平时写代码的会话）：面板里打开后，注册几个全局工具（aurabot_*），
//    那边的 AI 能让她发 QQ、查她的记忆、调用模块。她自己的 QQ 会话里会屏蔽这些工具。
// 3. 别的程序：开放 HTTP 接口 /aurabot/api/open/*，要带密钥（请求头 Authorization: Bearer 密钥）
//
// 能发给谁：白名单里的人和群（或者只能发给主人，看设置）。总开关、试运行照常管着。

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { defineTool } from '../tools/tools.js'
import { DELIVERY_STATUS } from '../onebot/client.js'

export const MESSAGE_TYPES = {
  OWNER_REPLY: 'owner_reply',             // 响应主人触发的回复，豁免全局行为闸门冷却与静默
  PROACTIVE_MESSAGE: 'proactive_message', // 主动发起的问候/搭话，受行为闸门严格管控
  TASK_NOTIFICATION: 'task_notification', // 异步工作轨或系统重要通知，静默时段阻断，但豁免普通搭话冷却
  OWNER_INQUIRY: 'owner_inquiry',         // 主人问询或审批提示
  GROUP_INTERACTION: 'group_interaction', // 群内主动发言/互动，受群组限速与行为闸门控制
}

const RING = 300

function receiptOutcome(receipt) {
  const status = receipt?.deliveryStatus ?? receipt?.delivery_status ?? receipt?.delivery
  if (status === DELIVERY_STATUS.UNKNOWN) return DELIVERY_STATUS.UNKNOWN
  if (receipt?.ok === true && (!status || status === DELIVERY_STATUS.DELIVERED)) return DELIVERY_STATUS.DELIVERED
  if (receipt?.ok === false || receipt instanceof Error) return DELIVERY_STATUS.FAILED
  return DELIVERY_STATUS.FAILED
}

export function createBridge({ ctx, getConfig, setConfig, hub, mods, log, version, apiVersion, overview, behaviorGate = null, behaviorContext = null }) {
  const events = [] // 最近发生的事（收到的消息、她发出去的话、模块发的事件），别的程序轮询用
  let seq = 0
  let toolOffs = []
  let toolNames = []

  function record(type, data) {
    events.push({ seq: ++seq, at: Date.now(), type, ...data })
    if (events.length > RING) events.shift()
  }

  // ---------- 能发给谁 ----------
  function canSend(target) {
    const cfg = getConfig()
    const [kind, id] = String(target || '').split(':')
    if (!id || !['private', 'group'].includes(kind)) return '目标要写成 private:QQ号 或 group:群号'
    const bridgeCfg = cfg.bridge || {}
    const allowCfg = cfg.allow || {}
    if (bridgeCfg.allowTargets === 'owner') return kind === 'private' && id === cfg.ownerQQ ? '' : '设置成了只能发给主人'
    const ok = kind === 'group' ? (allowCfg.groups || []) : [cfg.ownerQQ, ...(allowCfg.private || [])]
    return ok.includes(id) ? '' : '不在白名单里，不能发'
  }
  const ownerTarget = () => `private:${getConfig().ownerQQ}`

  // ---------- 大家共用的几个操作 ----------
  const ops = {
    info: async () => {
      const o = await overview()
      return {
        ok: true, version, apiVersion,
        online: o.onebot.state === 'connected', login: o.onebot.login,
        enabled: o.config.enabled, dryRun: o.config.dryRun, mood: o.mood?.label || '',
        modules: mods.status().map((m) => ({ id: m.id, name: m.name, running: m.running })),
      }
    },
    /** 让她把一段话发出去（双层闸门：Tier 1 权限白名单 + Tier 2 统一行为决策）。target 不填 = 发给主人。 */
    send: async ({ target, text, type = 'proactive_message', force = false } = {}) => {
      const t = String(target || ownerTarget())
      // Tier 1 权限门禁
      const why = canSend(t)
      if (why) return { ok: false, stage: 'permission_gate', message: why }
      if (!String(text || '').trim()) return { ok: false, message: '要说点什么' }

      const normType = Object.values(MESSAGE_TYPES).includes(type) ? type : MESSAGE_TYPES.PROACTIVE_MESSAGE
      const cfg = getConfig()
      if (!cfg.enabled) {
        return { ok: false, stage: 'disabled', deliveryStatus: 'disabled', delivered: false, type: normType, message: '总开关关着，没真发' }
      }
      if (cfg.dryRun) {
        log.info?.(`[Bridge] dryRun：${t} ${String(text)}`)
        return { ok: true, stage: 'dry_run', deliveryStatus: 'dry_run', delivered: false, type: normType, message: '试运行，只进了日志' }
      }

      // Tier 2 行为决策闸门 (Behavior Gate)
      let reservationId = null
      if (behaviorGate && !force) {
        if (normType === MESSAGE_TYPES.PROACTIVE_MESSAGE || normType === MESSAGE_TYPES.GROUP_INTERACTION) {
          let endocrine = null
          if (behaviorContext) {
            try {
              const snap = await behaviorContext.snapshot()
              endocrine = snap?.mental
            } catch {}
          }
          const check = behaviorGate.canAct({ source: 'bridge', text: String(text), force, endocrine, chatId: t })
          if (!check.allowed) {
            log.info?.(`[Bridge] 行为闸门拦截: ${check.reason}`)
            return { ok: false, stage: 'behavior_gate', message: `行为闸门拦截: ${check.reason}`, reason: check.reason }
          }
          reservationId = check.reservationId
        } else if (normType === MESSAGE_TYPES.TASK_NOTIFICATION) {
          const cfg = getConfig()
          const hour = behaviorGate.businessHour?.(Date.now(), cfg.behaviorGate?.timeZone || 'Asia/Shanghai') ?? new Date().getHours()
          if (behaviorGate.inQuietHours?.(hour, cfg.behaviorGate?.quietHours || [1, 8])) {
            return { ok: false, stage: 'behavior_gate', message: '当前处于静默时段，任务通知暂缓' }
          }
        }
      }

      try {
        const receipt = await hub.deliver(t, String(text))
        const outcome = receiptOutcome(receipt)
        if (outcome === DELIVERY_STATUS.UNKNOWN) {
          if (behaviorGate && reservationId) {
            behaviorGate.commitAct({ reservationId, source: 'bridge', success: true, text: String(text) })
          }
          log.warn?.(`[Bridge] 投递结果未知，保留对账: ${t}`)
          return { ok: false, stage: 'delivery_unknown', deliveryStatus: DELIVERY_STATUS.UNKNOWN, delivered: false, type: normType, message: '投递结果未知，不会自动重发' }
        }
        if (outcome !== DELIVERY_STATUS.DELIVERED) {
          if (behaviorGate && reservationId) {
            behaviorGate.commitAct({ reservationId, source: 'bridge', success: false, text: String(text) })
          }
          return { ok: false, stage: 'delivery_failed', deliveryStatus: DELIVERY_STATUS.FAILED, delivered: false, type: normType, message: '未取得真实成功回执' }
        }
        if (behaviorGate && reservationId) {
          behaviorGate.commitAct({ reservationId, source: 'bridge', success: true, text: String(text) })
        }
        return { ok: true, stage: 'delivered', deliveryStatus: DELIVERY_STATUS.DELIVERED, delivered: true, type: normType, message: '发出去了' }
      } catch (err) {
        const outcome = receiptOutcome(err)
        if (outcome === DELIVERY_STATUS.UNKNOWN) {
          if (behaviorGate && reservationId) {
            behaviorGate.commitAct({ reservationId, source: 'bridge', success: true, error: err.message })
          }
          log.warn?.(`[Bridge] 投递结果未知，保留对账: ${err.message}`)
          return { ok: false, stage: 'delivery_unknown', deliveryStatus: DELIVERY_STATUS.UNKNOWN, delivered: false, type: normType, message: '投递结果未知，不会自动重发' }
        }
        if (behaviorGate && reservationId) {
          behaviorGate.commitAct({ reservationId, source: 'bridge', success: false, error: err.message })
        }
        log.warn?.(`[Bridge] 投递失败: ${err.message}`)
        return { ok: false, stage: 'delivery_error', deliveryStatus: DELIVERY_STATUS.FAILED, delivered: false, type: normType, message: `投递失败: ${err.message}` }
      }
    },
    /** 让她自己想一想再说（走她的人格和记忆）。to 填了就把她的回答发过去。 */
    think: async ({ prompt, to, type = 'proactive_message', force = false } = {}) => {
      if (!String(prompt || '').trim()) return { ok: false, message: 'prompt 不能空' }
      if (to) {
        const why = canSend(to)
        if (why) return { ok: false, stage: 'permission_gate', message: why }
      }
      const reply = await hub.runSystemTurn('bridge', '联动', `【系统提醒·来自联动接口】${prompt}\n（只写你要说的话。不想说就输出 [沉默]）`)
      const text = String(reply || '').trim()
      if (to && text && text !== '[沉默]') {
        return ops.send({ target: to, text, type, force })
      }
      return { ok: true, reply: text }
    },
    /** 调某个模块导出的函数：call('memory', 'recall', '香菜')。模块导出了什么看面板「扩展」和 API.md。 */
    call: async ({ module, method, args } = {}) => {
      const m = mods.use(String(module || ''))
      if (!m) return { ok: false, message: `模块「${module}」没在跑` }
      const fn = m[String(method || '')]
      if (typeof fn !== 'function') return { ok: false, message: `模块「${module}」没有 ${method} 这个函数` }
      const r = await fn.apply(m, Array.isArray(args) ? args : args === undefined ? [] : [args])
      return { ok: true, result: safeJson(r) }
    },
    events: ({ after = 0, limit = 100 } = {}) => ({ ok: true, seq, list: events.filter((e) => e.seq > Number(after || 0)).slice(0, Math.min(300, Number(limit) || 100)) }),
  }

  // ---------- 1. 给别的 DSH 插件的服务 ----------
  const service = {
    version, apiVersion,
    ...ops,
    /** 拿某个模块导出的东西（同进程，直接是对象本身）。 */
    use: (id) => mods.use(id),
    modules: () => mods.status(),
    /** 听她这边的事件：'message'（收到）、'reply'（她发出去）、模块 emit 的事件……返回取消函数 */
    on: (event, fn) => mods.listen(event, fn),
    hub,
  }
  try {
    if (typeof ctx.provide === 'function') ctx.provide('aurabot', service)
  } catch (error) {
    log.debug('没能登记 aurabot 服务：', error.message)
  }

  // ---------- 2. 给 DSH 别的会话的全局工具 ----------
  const str = (description) => ({ type: 'string', description })
  function builtinTools() {
    return [
      defineTool({
        name: 'aurabot_qq_send',
        description: '让 QQ 上的「大肥鱼」（Aurabot 插件里的 AI 伙伴）替你发一条 QQ 消息。target 写 private:QQ号 或 group:群号，不填就发给主人。text 是要发的话，可以用 ||| 分多条、<voice>…</voice> 发语音。',
        properties: {
          target: str('private:QQ号 / group:群号，可不填（发给主人）'),
          text: str('要发的话'),
          type: str('消息类型: owner_reply | proactive_message | task_notification | owner_inquiry | group_interaction，默认 proactive_message'),
        },
        required: ['text'],
        execute: async (args) => ops.send(args),
      }),
      defineTool({
        name: 'aurabot_status',
        description: '看看 QQ 上的「大肥鱼」现在的状态：在不在线、心情、开着哪些模块。',
        execute: async () => ops.info(),
      }),
      defineTool({
        name: 'aurabot_call',
        description: '调用大肥鱼某个模块导出的函数（高级）。比如 module=memory, method=recall, args=["香菜"] 查她的记忆；module=memory, method=add, args=[{"text":"…"}] 让她记住一件事。模块和函数列表用 aurabot_status 看，说明在她的数据目录 modules/API.md。',
        properties: { module: str('模块 id'), method: str('函数名'), args: { type: 'array', items: {}, description: '参数列表' } },
        required: ['module', 'method'],
        execute: async (args) => ops.call(args),
      }),
    ]
  }

  function refresh() {
    for (const off of toolOffs) { try { off() } catch (error) {} }
    toolOffs = []
    toolNames = []
    if (!getConfig().bridge.dshTools) return
    const tools = ctx.get?.('tools')
    if (!tools || typeof tools.register !== 'function') {
      log.warn('DSH 没有提供全局工具注册，联动工具挂不上')
      return
    }
    for (const t of [...builtinTools(), ...mods.dshTools().map(wrapModuleTool)]) {
      try {
        toolOffs.push(tools.register(t))
        toolNames.push(t.name)
      } catch (error) {
        log.warn(`联动工具 ${t.name} 挂不上：`, error.message)
      }
    }
    if (toolNames.length) log.info(`DSH 会话里能用的联动工具：${toolNames.join('、')}`)
  }
  /** 模块用 api.dshTool() 加的工具：允许直接给 defineTool 的参数，也允许给做好的工具。 */
  function wrapModuleTool(t) {
    return t.parameters && t.output ? t : defineTool(t)
  }

  // ---------- 3. 给别的程序的 HTTP 接口 ----------
  function ensureToken() {
    const cfg = getConfig()
    if (cfg.bridge.token) return cfg.bridge.token
    const token = 'ab_' + randomBytes(24).toString('base64url')
    setConfig({ ...cfg, bridge: { ...cfg.bridge, token } })
    return token
  }
  function resetToken() {
    const cfg = getConfig()
    setConfig({ ...cfg, bridge: { ...cfg.bridge, token: '' } })
    return ensureToken()
  }
  function authorized(req) {
    const cfg = getConfig()
    if (!cfg.bridge.http || !cfg.bridge.token) return false
    const h = req.headers || {}
    const auth = String(h.authorization || h.Authorization || '')
    let given = auth.startsWith('Bearer ') ? auth.slice(7).trim() : String(h['x-aurabot-token'] || '')
    if (!given) try { given = new URL(req.url, 'http://x').searchParams.get('token') || '' } catch (error) {}
    const a = Buffer.from(given)
    const b = Buffer.from(cfg.bridge.token)
    return a.length === b.length && timingSafeEqual(a, b)
  }

  // 记事件：收到的消息、她发出去的话
  mods.listen('activity', (a) => {
    if (a.kind === 'in') record('message', { chatId: a.chatId, userId: a.userId, nickname: a.nickname, text: a.text })
    else if (a.kind === 'out') record('reply', { chatId: a.chatId, text: a.reply })
  })
  mods.listen('open/event', (type, data) => record(String(type), data && typeof data === 'object' ? { data } : { data: String(data) }))

  return {
    ops, service, refresh, ensureToken, resetToken, authorized,
    deniedTools: () => toolNames.slice(),
    examples: (base) => examples(base, getConfig().bridge.token),
  }
}

function safeJson(v) {
  try { return JSON.parse(JSON.stringify(v ?? null)) } catch (error) { return String(v) }
}

/** 面板上给的示例（复制就能用）。 */
function examples(base, token) {
  const t = token || '<密钥>'
  return {
    curl: `curl -X POST ${base}/aurabot/api/open/send -H "Authorization: Bearer ${t}" -H "content-type: application/json" -d "{\\"text\\":\\"下班啦\\"}"`,
    powershell: `Invoke-RestMethod -Method Post -Uri ${base}/aurabot/api/open/send -Headers @{Authorization='Bearer ${t}'} -ContentType 'application/json' -Body '{"text":"下班啦"}'`,
    python: `import requests\nrequests.post("${base}/aurabot/api/open/send", headers={"Authorization": "Bearer ${t}"}, json={"text": "下班啦"})`,
    // 不写进 inject：写了就变成「没装 Aurabot 这个插件就不启动」；用的时候再 ctx.get
    plugin: `// 别的 DSH 插件里\nexport function apply(ctx) {\n  // 用的时候再拿（Aurabot 没装 / 没启动时是 undefined）\n  ctx.get('aurabot')?.send({ text: '构建完成啦' })\n}`,
  }
}
