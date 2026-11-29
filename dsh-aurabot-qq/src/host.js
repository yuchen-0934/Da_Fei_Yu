// Aurabot · 宿主半边（DSH 插件入口）
//
// 让 DSH 里的 AI 以独立 QQ 号「大肥鱼」住在 QQ 里：
//   SnowLuma（OneBot v11）⇄ 本插件 ⇄ DSH 会话（Aurabot 自带的 preset + 人格）
// 面板在侧栏「自动化任务」下面（网页半边见 client/client.js），这里提供它要的 /aurabot/api/* 接口。
//
// 这个文件只管「核心」：配置、QQ 网关、聊天中枢、人格、面板接口、模块内核和联动。
// 表情、语音、记忆、空间、B 站、翻唱、生图……都是模块（src/modules/），能单独关掉，也能用自己写的替换。
//
// ⚠ 安全默认：总开关关、试运行开。不手动打开，一句都不会真的发到 QQ。

import { createHash } from 'node:crypto'
import { readFileSync, existsSync, writeFileSync, unlinkSync, statSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { loadConfigWithLegacy, saveConfig, publicConfig, mergeFromPanel, secretConfigPaths, registerAllSecretsFromConfig } from './core/config.js'
import { applyCoreSnapshot, configAuthorityMetadata, corePolicyFromConfig, corePolicyLeavesMatch, failClosedCoreConfig, isCoreEnabled, persistablePluginConfig, splitConfigPatch } from './core/config-authority.js'
import { createLogger } from './core/logger.js'
import { registerSecret, redact } from './core/redact.js'
import { createOneBotClient } from './onebot/client.js'
import { createSnowLumaManager, DOWNLOAD_PAGE } from './snowluma/manager.js'
import { createHub, workspaceDirOf, assertWorkspaceDirValid } from './chat/hub.js'
import { createLocal, fileOf, toImageBuffer } from './local/local.js'
import { defaultModel, askModel, modelReasoning, modelVision, clearReasoningCache, clearVisionCache } from './core/llm.js'
import { mimeOf } from './chat/inbound.js'
import { dataDir, ensureDir, readJson, writeJson } from './core/store.js'
import { createUpdateChecker, changelogSection } from './core/update.js'
import { parseCommand, runCommand, createMutes, commandList } from './chat/commands.js'
import { listPersonas, readPersona, savePersona, deletePersona, currentPersonaText, rulesText, seedPersonas } from './persona/personas.js'
import { createModules, API_VERSION } from './core/modules.js'
import { createBridge } from './core/bridge.js'
import { createBehaviorGate } from './core/behavior-gate.js'
import { createBehaviorContext } from './core/behavior-context.js'
import { createDangerGuard } from './security/danger.js'
import { verifyPersonaBeforeStartup } from './security/core-integrity.js'
import { BUILTINS } from './modules/index.js'
import { InboundSpoolManager, InboundDedupManager } from './chat/spool.js'
import { ReconciliationManager } from './chat/reconcile.js'
import { createIdentityResolver, resolveInboundEventIdentity } from './identity-scope.js'
import { createDshCompactionBridge, resolveScopedDshService } from './chat/compaction-bridge.js'

export const name = 'aurabot'
export const inject = ['agents', 'sessions', 'webServer', 'connection', 'timer', 'workspaceRegistry', 'attachments', 'systemPrompt', 'llm']

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PKG = (() => {
  try { return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) } catch (error) { return { version: '?' } }
})()
const VERSION = PKG.version
const PREFIX = '/aurabot/api'
const HOP_BY_HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'cookie', 'authorization', 'content-length'])

export function managementRequestRejection(ctx, req) {
  const requestRejection = ctx.connection?.requestRejection
  return typeof requestRejection === 'function' ? requestRejection.call(ctx.connection, req) : 401
}

function createUpstreamAuth(upstream, authFile) {
  let token = ''
  let cookie = ''
  let pending = null
  return async () => {
    const text = readFileSync(authFile, 'utf8')
    const match = text.match(/http:\/\/127\.0\.0\.1(?::\d+)?\/\?token=[A-Za-z0-9_-]+/)
    if (!match) throw new Error('[AURABOT_UI_ONLY_AUTH_INVALID] Web launch 凭据文件格式无效')
    const url = new URL(match[0])
    if (url.origin !== upstream) throw new Error('[AURABOT_UI_ONLY_AUTH_INVALID] Web launch 凭据与上游不一致')
    const nextToken = url.searchParams.get('token')
    if (!nextToken) throw new Error('[AURABOT_UI_ONLY_AUTH_INVALID] Web launch token 缺失')
    if (nextToken !== token) {
      token = nextToken
      cookie = ''
    }
    if (cookie) return cookie
    if (pending) return pending
    pending = (async () => {
      const response = await fetch(`${upstream}/connect?token=${encodeURIComponent(token)}`, { redirect: 'manual', cache: 'no-store' })
      if (response.status !== 302 && response.status !== 303) throw new Error('[AURABOT_UI_ONLY_AUTH_REJECTED] Web launch 凭据未获接受')
      const cookies = response.headers.getSetCookie()
        .map((value) => value.split(';')[0])
        .filter((value) => /^dsh-auth-[^=]+=.+/.test(value))
      if (!cookies.length) throw new Error('[AURABOT_UI_ONLY_AUTH_REJECTED] Web 未签发认证 Cookie')
      cookie = cookies.join('; ')
      return cookie
    })().finally(() => { pending = null })
    return pending
  }
}

function uiOnlyUpstream(value) {
  let url
  try { url = new URL(String(value || '')) } catch (error) { throw new Error('[AURABOT_UI_ONLY_UPSTREAM_INVALID] upstream 必须是固定的 127.0.0.1 HTTP 源') }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('[AURABOT_UI_ONLY_UPSTREAM_INVALID] upstream 必须是固定的 127.0.0.1 HTTP 源')
  }
  return url.origin
}

function applyUiOnly(ctx, config) {
  const upstream = uiOnlyUpstream(config.upstream)
  if (!config.authFile) throw new Error('[AURABOT_UI_ONLY_AUTH_FILE_REQUIRED] uiOnly 必须显式配置受限 Web launch 凭据文件')
  const upstreamAuth = createUpstreamAuth(upstream, config.authFile)
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: PREFIX,
    handler: async (req, res) => {
      const rejection = managementRequestRejection(ctx, req)
      if (rejection) {
        res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
        return
      }
      const requestUrl = new URL(req.url, 'http://aurabot.invalid')
      const target = new URL(requestUrl.pathname + requestUrl.search, upstream)
      if (target.pathname !== PREFIX && !target.pathname.startsWith(PREFIX + '/')) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        res.end('not found')
        return
      }
      const headers = {}
      for (const [name, value] of Object.entries(req.headers)) {
        if (!HOP_BY_HOP_HEADERS.has(name) && !name.startsWith('sec-') && name !== 'origin') headers[name] = value
      }
      try {
        headers.cookie = await upstreamAuth()
        const response = await fetch(target, {
          method: req.method,
          headers,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Readable.toWeb(req),
          duplex: 'half',
          redirect: 'manual',
        })
        const responseHeaders = {}
        for (const [name, value] of response.headers) {
          if (!HOP_BY_HOP_HEADERS.has(name) && name !== 'set-cookie' && name !== 'content-encoding') responseHeaders[name] = value
        }
        responseHeaders['cache-control'] = 'no-store'
        res.writeHead(response.status, responseHeaders)
        if (req.method === 'HEAD' || response.body === null) res.end()
        else await pipeline(Readable.fromWeb(response.body), res)
      } catch (error) {
        if (res.headersSent) { res.destroy(); return }
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: false, message: 'Aurabot 后端暂不可用' }))
      }
    },
  }), 'aurabot: UI-only 同源代理')
}

export function apply(ctx, config = {}) {
  if (config.uiOnly === true) {
    applyUiOnly(ctx, config)
    return
  }
  // AURABOT-CORE-INTEGRITY-GUARD-001 (Rule G1/G2) / RESTORE-002 C-06：
  // 启动前先校验核心人格（1,422 B / 固定 SHA256）。校验失败 → 抛错，插件加载中断。
  // 必须位于 loadConfig()、seedPersonas() 和任何目录/配置写入之前；绝不允许静默回退。
  verifyPersonaBeforeStartup()
  const logger = createLogger({ dsh: ctx })
  const log = logger.child('core')
  const loadedConfig = loadConfigWithLegacy()
  let cfg = loadedConfig.config
  let persistedPluginConfig = persistablePluginConfig(cfg)
  const migrationSnapshotFile = () => dataDir('config-migration-snapshot.json')
  const canonicalJson = (v) => Array.isArray(v) ? `[${v.map(canonicalJson).join(',')}]` : (v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}` : JSON.stringify(v))
  const migrationDigest = (policy) => createHash('sha256').update(canonicalJson(policy)).digest('hex')
  const legacyMigrationDigest = (policy) => createHash('sha256').update(JSON.stringify(policy)).digest('hex')
  const writeMigrationSnapshot = (snap) => {
    writeJson(migrationSnapshotFile(), snap)
    const readBack = JSON.parse(readFileSync(migrationSnapshotFile(), 'utf8'))
    if (readBack?.schemaVersion !== 1 || readBack?.sha256 !== snap.sha256 || canonicalJson(readBack?.policy) !== canonicalJson(snap.policy)) {
      throw new Error('[AURABOT_MIGRATION_SOURCE_CORRUPT] 迁移快照写入后读回不一致')
    }
  }
  const loadOrCreateMigrationSource = () => {
    const file = migrationSnapshotFile()
    if (existsSync(file)) {
      let parsed
      try {
        parsed = JSON.parse(readFileSync(file, 'utf8'))
      } catch (error) {
        throw new Error(`[AURABOT_MIGRATION_SOURCE_CORRUPT] 迁移快照损坏：${error.message}`)
      }
      if (!parsed || parsed.schemaVersion !== 1 || typeof parsed.sourceVersion !== 'string' || !parsed.sourceVersion
        || !['pending', 'core_verified', 'completed'].includes(parsed.status)
        || typeof parsed.policy !== 'object' || parsed.policy === null || Array.isArray(parsed.policy)) {
        throw new Error('[AURABOT_MIGRATION_SOURCE_CORRUPT] 迁移快照校验失败，拒绝静默使用默认值')
      }
      const expectedCanonical = migrationDigest(parsed.policy)
      if (parsed.sha256 !== expectedCanonical) {
        if (parsed.sha256 === legacyMigrationDigest(parsed.policy)) {
          writeMigrationSnapshot({ ...parsed, sha256: expectedCanonical, updatedAt: new Date().toISOString() })
        } else {
          throw new Error('[AURABOT_MIGRATION_SOURCE_CORRUPT] 迁移快照校验失败，拒绝静默使用默认值')
        }
      }
      if (parsed.status !== 'completed') return parsed.policy
    }
    const extracted = Object.keys(loadedConfig.raw).length ? corePolicyFromConfig(cfg, loadedConfig.raw) : {}
    if (Object.keys(extracted).length > 0) {
      const now = new Date().toISOString()
      const snap = { schemaVersion: 1, sourceVersion: VERSION, status: 'pending', sha256: migrationDigest(extracted), policy: extracted, createdAt: now, updatedAt: now }
      writeMigrationSnapshot(snap)
      return extracted
    }
    return null
  }
  let legacyCorePolicy = loadOrCreateMigrationSource()
  let coreSnapshot = null
  let coreState = { status: 'unavailable', source: 'unavailable', revision: null, fetchedAt: null, error: 'Core 策略尚未加载' }
  let lastCorePolicyFetchAt = 0
  // G-02: 启动自检 workspaceDir（Fail-Closed），严禁未配置或指向用户主目录（C:\Users\*）等外部旧路径
  const wsDir = workspaceDirOf(cfg)
  assertWorkspaceDirValid(wsDir)

  let mods = null
  let bridge = null
  const getConfig = () => cfg
  const resolveIdentityScope = createIdentityResolver(getConfig)
  const secrets = () => {
    registerAllSecretsFromConfig(cfg)
    for (const k of ['webuiPassword', 'httpToken', 'wsToken']) registerSecret(cfg.snowluma[k])
    registerSecret(cfg.imageGen.apiKey)
    registerSecret(cfg.bridge.token)
    registerSecret(cfg.memory?.coreToken)
    registerSecret(cfg.memory?.adminToken)
  }
  const setConfig = (next) => {
    const before = cfg
    if (isCoreEnabled(cfg) && !coreSnapshot) throw new Error('[CORE_CONFIG_UNAVAILABLE] Core 配置真源不可用，拒绝持久化设置')
    if (JSON.stringify(corePolicyFromConfig(next)) !== JSON.stringify(corePolicyFromConfig(before)) || String(next.ownerQQ || '') !== String(before.ownerQQ || '')) {
      throw new Error('[CORE_POLICY_WRITE_FORBIDDEN] 业务配置必须通过 Core 权威写入入口修改')
    }
    if (next.workspaceDir !== undefined) {
      assertWorkspaceDirValid(workspaceDirOf(next))
    }
    cfg = saveConfig(next, { includeCoreKeys: false })
    persistedPluginConfig = persistablePluginConfig(cfg)
    // 改机器人号后旧连接的核对结果立刻失效，必须重新核对才能处理消息或完成向导。
    if (before.botQQ !== cfg.botQQ) {
      wrongAccount = ''
      if (onebotState === 'connected') onebot.restart()
    }
    secrets()
    if (bridge && before.bridge.dshTools !== cfg.bridge.dshTools) bridge.refresh()
    if (mods && (JSON.stringify(before.modules) !== JSON.stringify(cfg.modules) || before.safeMode !== cfg.safeMode)) mods.sync().catch(() => {})
    mods?.emit('config', cfg, before)
    return cfg
  }
  secrets()
  seedPersonas()

  // ---------- 人格与规则：通过提示词变量注入到 Aurabot 的两个 preset ----------
  const variable = (n, fn) => ctx.effect(() => ctx.systemPrompt.variable(n, fn), `aurabot: 变量 ${n}`)
  const rulesOpts = (kind) => (mods ? { off: mods.builtinOff(), extra: mods.rules(kind) } : {})
  // 扩展模块能整段改写人格和规则（同步：提示词变量不能等）
  const rewrite = (event, text, ...args) => { const r = mods ? mods.filterSync(event, text, ...args) : text; return typeof r === 'string' ? r : r === null ? '' : text }
  variable('aurabot_persona', () => rewrite('persona', currentPersonaText(cfg.persona.current)))
  variable('aurabot_rules_private', () => {
    const base = rewrite('rules', rulesText('private', cfg, rulesOpts('private')), 'private')
    // 危险命令确认开着时补一句：被拦下要如实告诉主人，别绕着写
    return base + (cfg.security && cfg.security.dangerConfirm
      ? '\n【危险命令】终端命令如果被安全策略拦下（删根目录/格式化/关机/下载后直接执行等），把命令原文和原因如实告诉主人，等主人回复「确认」后再重试；不要换一种写法绕过。'
      : '')
  })
  variable('aurabot_rules_social', () => rewrite('rules', rulesText('social', cfg, rulesOpts('social')), 'social'))

  // ---------- QQ 网关 ----------
  const snowluma = createSnowLumaManager({
    getConfig,
    log: logger.child('snowluma'),
    // 控制台密码由插件自动生成并保存，用户不用管
    savePassword: (pw, auto = true) => setConfig({ ...cfg, snowluma: { ...cfg.snowluma, webuiPassword: pw, passwordAuto: auto } }),
  })
  const endpoint = () => {
    const s = cfg.snowluma
    // 接自己的 OneBot 时只认填的地址；用 SnowLuma 时没填的从它的配置里读
    const auto = cfg.gateway === 'onebot' || (s.httpUrl && s.wsUrl) ? null : snowluma.endpoint()
    return {
      httpUrl: s.httpUrl || auto?.httpUrl || '',
      wsUrl: s.wsUrl || auto?.wsUrl || '',
      httpToken: s.httpToken || auto?.httpToken || '',
      wsToken: s.wsToken || auto?.wsToken || '',
    }
  }
  let onebotState = 'stopped'
  // 连上后先核对登录的是不是机器人号，核对通过前不处理任何消息；不是就断开，不再自动重连
  let loginOk = false
  let wrongAccount = ''
  // 核对期间收到的事件先攒着：核对通过就补处理，核对失败就丢掉。
  // 直接丢弃的话，刚连上那几百毫秒里主人发的消息就没了（登录核对要等一次 get_login_info 往返）。
  let verifying = false
  let pendingEvents = []
  let hub = null
  let dangerGuard = null // 危险命令确认（security.dangerConfirm 开着才生效）

  // AURABOT-INBOUND-CONTINUITY-002: 轻量入站 Spool、持久化去重表与断线自愈管理器
  const inboundDedup = new InboundDedupManager({ log: logger.child('dedup') })
  const inboundSpool = new InboundSpoolManager({ dedup: inboundDedup, log: logger.child('spool') })
  let reconcileMgr = null
  async function checkLogin() {
    verifying = true
    pendingEvents = []
    try {
      let uin = ''
      try {
        const info = await onebot.call('get_login_info', {}, { timeoutMs: 10000 })
        uin = String(info?.user_id ?? '')
      } catch (error) {
        logger.child('onebot').warn('核对登录的 QQ 号失败：', error.message)
      }
      if (onebotState !== 'connected') return
      if (!uin) {
        // 核对不了就别用，断开后由看门狗重试
        onebot.stop()
        return
      }
      if (await snowluma.confirmLogin(uin)) {
        loginOk = true
        wrongAccount = ''
        // 把核对期间攒下的补上（按到达顺序）
        const queued = pendingEvents
        pendingEvents = []
        for (const ev of queued) handleEvent(ev)
        // 触发 WS 重连历史补拉自愈（若断线 > 5s）
        if (reconcileMgr) {
          reconcileMgr.onConnected().catch((error) => log.warn('断线补拉自愈失败：', error.message))
        }
      } else {
        wrongAccount = uin
        pendingEvents = []
        onebot.stop()
      }
    } finally {
      verifying = false
    }
  }
  /** 核对通过后的事件都在这里处理（onEvent 直接调，核对期间攒下的也会补到这里）。 */
  function handleEvent(ev) {
    if (!hub) return
    // 模块能看到所有原始事件（加群、撤回、好友申请……），只看不拦
    mods?.emit('onebot', ev)
    if (ev.post_type === 'message' || ev.post_type === 'message_sent') {
      if (ev.post_type === 'message') {
        if (!resolveInboundEventIdentity(ev, resolveIdentityScope)?.valid) return
        // 更新断线自愈活跃时间戳
        if (reconcileMgr) reconcileMgr.recordActive()

        // 危险命令确认：主人的「确认 / 取消」回复先在这里截住，不交给聊天中枢
        if (dangerGuard && ev.message_type === 'private') {
          const text = Array.isArray(ev.message)
            ? ev.message.filter((seg) => seg && seg.type === 'text').map((seg) => String(seg.data?.text || '')).join('')
            : ''
          if (dangerGuard.handleReply(`private:${ev.user_id}`, ev.user_id, text)) return
        }

        // AURABOT-INBOUND-CONTINUITY-002: 第一时间追加写入入站 Spool
        inboundSpool.appendMessage(ev).then((entry) => {
          if (entry === null) {
            // 已在持久化去重表或 Spool 中已完成，幂等拦截，零重复出站
            log.debug(`[InboundDedup] 消息已处理或重复，跳过: mid=${ev.message_id}`)
            return
          }
          return hub.onMessage(ev)
        }).catch((error) => log.error('处理消息出错：', error.message))
      }
    } else if (ev.post_type === 'notice' && ev.notice_type === 'notify' && ev.sub_type === 'poke') {
      hub.onPoke(ev).catch((error) => log.error('处理戳一戳出错：', error.message))
    }
  }
  const onebot = createOneBotClient({
    endpoint,
    log: logger.child('onebot'),
    onState: (s, d) => {
      onebotState = s
      if (s !== 'connected') {
        loginOk = false
        // AURABOT-INBOUND-CONTINUITY-002: 不再粗暴置空 pendingEvents = []，保留核验期间未决事件
        if (reconcileMgr) reconcileMgr.recordDisconnect()
      } else {
        checkLogin().catch((error) => log.warn('核对登录号出错：', error.message))
      }
      logger.child('onebot').info(`QQ 网关：${s}${d ? '（' + d + '）' : ''}`)
      mods?.emit('onebot/state', s)
    },
    onEvent: (ev) => {
      // 还没核对是机器人号：核对期间先攒着，核对通过后补处理
      if (!loginOk) {
        if (verifying) {
          pendingEvents.push(ev)
          if (pendingEvents.length > 200) pendingEvents.shift()
        }
        return
      }
      handleEvent(ev)
    },
  })
  const local = createLocal({ getConfig, log: logger })
  const mutes = createMutes()

  /**
   * DSH 里能用的所有模型：[{provider, model, name, reasoning}]。
   * reasoning 是 {efforts:[...], default} 或 null（null = 这个模型不支持思考强度，
   * 面板据此把「思考强度」置灰，免得选了之后整轮报错）。
   */
  async function listModels() {
    const llm = ctx.llm || ctx.get('llm')
    const out = []
    for (const p of llm.listProviders() || []) {
      const provider = typeof p === 'string' ? p : p.provider || p.id || p.name
      try {
        for (const m of (await llm.listModels(provider)) || []) {
          const model = m.id || m.model
          out.push({ provider, model, name: m.name || model, reasoning: await modelReasoning(ctx, provider, model), vision: await modelVision(ctx, provider, model) })
        }
      } catch (error) {}
    }
    if (out.length) modelCache = out
    return out
  }
  // 最近一次查到的模型列表：按聊天选的模型已经不在 DSH 里了，就退回下一级（同步取，hub 每条消息都要用）
  let modelCache = null
  setTimeout(() => { listModels().catch(() => {}) }, 3000).unref?.()

  // 聊天中枢找表情库、语音时，找的是当时在跑的那个模块；模块关着就当没有
  const use = (id) => mods?.use(id) || null
  const stickers = {
    match: (q) => use('stickers')?.match?.(q) ?? null,
    segmentFor: (it) => use('stickers')?.segmentFor?.(it) ?? null,
    markUsed: (md5) => use('stickers')?.markUsed?.(md5),
    pickForReply: (t) => use('stickers')?.pickForReply?.(t) ?? null,
    collect: async (s, chatId) => (use('stickers')?.collect ? use('stickers').collect(s, chatId) : { ok: false, reason: '表情包模块关着' }),
    library: () => use('stickers')?.library?.() ?? { items: [] },
  }
  const tts = {
    speak: async (text) => {
      const v = use('voice')
      if (!v?.speak) throw new Error('语音模块关着')
      return v.speak(text)
    },
  }

  // 心智快照刷新节流：主人连续发消息时避免每条都打 5 个 Core 接口
  function commandRuntimeSnapshot(chatId) {
    let budget = {}
    try { budget = hub?.circuitBreakers?.budgetLedger?.getUsage?.() || {} } catch { budget = {} }
    return {
      core: coreState,
      loginOk,
      enabled: getConfig().enabled,
      muteUntil: mutes.until(chatId),
      model: getConfig().model,
      defaultModel: defaultModel(ctx, { model: {} }),
      budget,
    }
  }
  function commandCoreMood() {
    try { return behaviorContext?.peek?.()?.mental || null } catch { return null }
  }

  let lastBehaviorRefreshAt = 0
  hub = createHub({
    localApi: local,
    dsh: ctx,
    getConfig,
    log: logger.child('chat'),
    onebot,
    stickers,
    tts,
    buildTools: (where) => mods.buildTools(where),
    contextProviders: [(args) => mods.contextFor(args)],
    inboundSpool,
    onActivity: (a) => {
      mods.emit('activity', a)
      // 事件驱动失效：主人开口 / 出站消息后，下一轮行为裁决立即用最新状态
      if (a && a.kind === 'in' && a.owner) {
        try { behaviorContext?.invalidate?.() } catch (error) {}
        if (Date.now() - lastBehaviorRefreshAt > 15_000) {
          lastBehaviorRefreshAt = Date.now()
          Promise.resolve().then(() => behaviorContext?.snapshot?.()).catch(() => {})
        }
      }
    },
    // 群聊话题和她的记忆有多相关（插话判断用）
    memoryScore: (text) => use('memory')?.topicScore?.(text) ?? 0,
    // QQ 里的主人命令（模块加的命令优先）
    onCommand: async (msg) => {
      const cmd = parseCommand(msg.text, mods.commands())
      if (!cmd) return null
      if (cmd.ext) return String((await cmd.ext.run(cmd.arg, msg)) ?? '')
      const result = await runCommand(cmd, msg, { getConfig, setConfig, updateCoreConfig: (patchOrBuilder) => updateCoreBusinessConfig(patchOrBuilder), mutes, hub, memory: use('memory'), qzone: use('diary'), song: use('song'), listModels, defaultModel: () => defaultModel(ctx, { model: {} }), runtimeSnapshot: () => commandRuntimeSnapshot(msg.chatId), coreMood: commandCoreMood, extraCommands: mods.commands() })
      // 控制指令（/track pause、/silent 等）会改变主动行为前提，立即让行为上下文失效
      try { behaviorContext?.invalidate?.() } catch (error) {}
      return result
    },
    isMuted: (chatId) => mutes.muted(chatId),
    moodEffects: () => use('mood')?.effects?.() ?? null,
    availableModels: () => modelCache,
    // 模块（重）启动代际：模块热重载后工具名没变、但实例换了，hub 要据此重挂工具（issue #73）
    toolsGeneration: () => (mods ? mods.generation?.() || 0 : 0),
    getBehaviorGate: () => behaviorGate,
    hooks: {
      message: (msg) => mods.claim('message', msg),
      reply: (text, info) => mods.filter('reply', text, info),
      deniedTools: () => bridge?.deniedTools() || [],
      groupDecide: (decision, info) => mods.filter('group/decide', decision, info),
      prompt: (content, info) => mods.filter('prompt', content, info),
      items: (items, info) => mods.filter('reply/items', items, info),
      send: (message, info) => mods.filter('send', message, info),
      model: (sel, chat) => mods.filterSync('model', sel, chat),
      poke: (ev) => mods.claim('poke', ev),
    },
  })

  // ---------- 面板接口的小工具 ----------
  const send = (res, code, body, type = 'application/json; charset=utf-8') => {
    try {
      res.statusCode = code
      res.setHeader?.('content-type', type)
      res.setHeader?.('cache-control', 'no-store')
      res.end?.(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
    } catch (error) {}
  }
  const readBody = async (req) => {
    let s = ''
    try { for await (const c of req) s += c } catch (error) {}
    try { return JSON.parse(s || '{}') } catch (error) { return {} }
  }
  /** 原样读请求体（上传大文件用），超过 max 字节就报错。 */
  const readRaw = async (req, max) => {
    const parts = []
    let n = 0
    for await (const c of req) {
      const b = Buffer.isBuffer(c) ? c : Buffer.from(c)
      n += b.length
      if (n > max) throw new Error(`文件太大了（最多 ${Math.round(max / 1024 / 1024)}MB）`)
      parts.push(b)
    }
    return Buffer.concat(parts)
  }
  const query = (req) => {
    try { return Object.fromEntries(new URL(req.url, 'http://x').searchParams) } catch (error) { return {} }
  }
  // 核心自己的接口登记成精确路径；模块的接口都走一个前缀路由，请求进来再查表
  // （模块随时开关、重新加载；关着的模块的接口回「模块没开」，面板不会白屏）
  const answer = async (res, fn) => {
    try {
      const r = await fn()
      if (r !== undefined) send(res, 200, r)
    } catch (error) {
      send(res, 200, { ok: false, message: redact(String(error && error.message ? error.message : error)) })
    }
  }
  const route = (path, handler) => ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: PREFIX + path, handler: (req, res) => {
    const rejection = managementRequestRejection(ctx, req)
    if (rejection) return send(res, rejection, { ok: false, message: rejection === 401 ? 'unauthorized' : 'forbidden' })
    return answer(res, () => handler(req, res))
  } }), `aurabot: 路由 ${path}`)
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: PREFIX, // DSH 按「路径 = 前缀 或 以 前缀/ 开头」匹配，前缀本身不带结尾的 /
    handler: (req, res) => {
      const rejection = managementRequestRejection(ctx, req)
      if (rejection) return send(res, rejection, { ok: false, message: rejection === 401 ? 'unauthorized' : 'forbidden' })
      return answer(res, () => {
        let path = ''
        try { path = new URL(req.url, 'http://x').pathname } catch (error) {}
        return mods.handle(path, req, res)
      })
    },
  }), 'aurabot: 模块接口')

  // ---------- 模块 ----------
  const behaviorGate = createBehaviorGate({ getConfig, log: logger.child('behavior-gate') })
  const behaviorContext = createBehaviorContext({
    memoryAdapter: {
      get client() { return mods?.use('memory')?.client || null },
      get agency() { return mods?.use('memory')?.agency || null },
      getTraitsSafe: () => mods?.use('memory')?.getTraitsSafe?.() || [],
    },
    hub,
    getConfig,
    log: logger.child('behavior-context'),
  })

  const core = {
    hub, onebot, snowluma, local, mutes, logger, bridge: null,
    behaviorGate, behaviorContext,
    root: ROOT,
    ask: (opts) => askModel(ctx, { cfg: getConfig(), ...opts }),
    listModels,
    defaultModel: () => defaultModel(ctx, { model: {} }),
    http: { body: readBody, raw: readRaw, query, send },
    personas: { list: listPersonas, read: readPersona, current: () => currentPersonaText(cfg.persona.current) },
    getConfig, setConfig, updateCoreConfig: (patchOrBuilder) => updateCoreBusinessConfig(patchOrBuilder),
  }
  mods = createModules({ ctx, core, getConfig, setConfig, updateCoreConfig: (patchOrBuilder) => updateCoreBusinessConfig(patchOrBuilder), logger, version: VERSION, builtins: BUILTINS })
  mods.registerAllSecrets?.()
  secrets()
  bridge = createBridge({
    ctx, getConfig, setConfig, hub, mods,
    log: logger.child('bridge'),
    version: VERSION,
    apiVersion: API_VERSION,
    overview: () => overview(),
    behaviorGate,
    behaviorContext,
  })
  core.bridge = bridge
  core.modules = mods
  // 危险命令确认（可选保护）：DSH 在真正执行终端工具前会走 tools/pre-execute；
  // 这里只拦 bash / pwsh 的危险命令，其它工具和普通命令原样放行。
  dangerGuard = createDangerGuard({
    getConfig,
    log: logger.child('危险命令'),
    deliver: (chatId, text) => hub.sendText(chatId, text),
    chatOfSession: (sessionId) => { try { return hub.chatOfSession?.(sessionId) || '' } catch (error) { return '' } },
    ownerQQ: () => cfg.ownerQQ,
  })
  core.dangerGuard = dangerGuard
  core.circuitBreakers = hub.circuitBreakers
  ctx.effect(() => {
    let off = null
    try {
      off = ctx.on('tools/pre-execute', async (exec, next) => {
        const sessionId = exec.agent?.session?.id
        const check = hub.circuitBreakers.checkToolCall({
          sessionId,
          toolName: exec.name,
          args: exec.arguments,
          exec,
          agent: exec.agent,
        })
        if (!check.allowed) {
          log.warn(`[CircuitBreakers] tools/pre-execute 拦截: ${check.reason}`)
          return { kind: 'deny', reason: check.message }
        }
        return dangerGuard.preExecute(exec, next)
      })
    } catch (error) {
      log.debug('挂危险命令与熔断拦截失败：', error.message)
    }
    return () => { try { if (typeof off === 'function') off() } catch (error) {} }
  }, 'aurabot: 危险命令与熔断确认')

  // AURABOT-COMPACTION-ROOTCAUSE-001: 清理旧插件侧接管 handler，
  // 通过 DSH 官方 agentPresets.serviceFor(agent, 'compaction') 桥接隔离域内的 BasicCompactionEngine：
  // 先 await next() 让 DSH 原生 step-pressure 有机会在 470K 自动执行，再以真实 tokenMeter
  // 计量当前会话 + 本步新消息；若仍 >= 470K 则触发 DSH compaction 桥接压缩并重新计量，>= 500K Fail-Closed。
  const resolveDshService = (name) => {
    try {
      const svc = ctx.get?.(name)
      if (svc) return svc
    } catch (error) {}
    try { return ctx?.[name] } catch (error) { return undefined }
  }
  const readContextTokens = (agent) => {
    try {
      const meter = resolveDshService('tokenMeter')
      if (!meter || typeof meter.measure !== 'function' || typeof meter.estimateMessage !== 'function' || !agent?.session) {
        return { tokens: 0, error: new Error('DSH tokenMeter 服务或 agent.session 不可用') }
      }
      const measured = meter.measure(agent.session)
      if (!measured || !Number.isFinite(Number(measured.totalTokens)) || Number(measured.totalTokens) < 0) {
        return { tokens: 0, error: new Error('tokenMeter.measure 返回无效 totalTokens') }
      }
      return { tokens: Number(measured.totalTokens), error: null }
    } catch (error) {
      return { tokens: 0, error }
    }
  }
  const measurePendingInputTokens = (agent, messages = []) => {
    const meter = resolveDshService('tokenMeter')
    if (!meter || typeof meter.estimateMessage !== 'function') throw new Error('DSH tokenMeter.estimateMessage 不可用')
    let total = 0
    for (const message of messages) {
      const tokens = Number(meter.estimateMessage(message))
      if (!Number.isFinite(tokens) || tokens < 0) throw new Error('tokenMeter.estimateMessage 返回无效 Token 数')
      total += tokens
    }
    if (!Number.isSafeInteger(total)) throw new Error('tokenMeter.estimateMessage 累计 Token 数无效')
    return total
  }
  const dshCompactionBridge = createDshCompactionBridge({ resolveService: resolveDshService, log })
  const budgetAdmissions = new Map() // session:turn:step -> 同一次真实模型调用使用的完整输入计量
  const budgetKey = (agent, turn = 0, step = 0) => `${String(agent?.session?.id || '')}:${Number(turn || 0)}:${Number(step || 0)}`
  const resolveEffectiveMaxTokens = async (agent, config = {}) => {
    const candidates = [config?.maxTokens, agent?.options?.maxTokens]
    for (const value of candidates) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value)
    }
    try {
      const llm = resolveDshService('llm')
      if (llm && typeof llm.resolveModelInfo === 'function' && config?.provider && config?.model) {
        const info = await llm.resolveModelInfo(config.provider, config.model)
        if (Number.isSafeInteger(info?.defaultMaxTokens) && info.defaultMaxTokens > 0) return info.defaultMaxTokens
      }
    } catch (error) {
      log.debug('读取模型默认输出上限失败，使用 AgentLoop 显式值或保守默认值：', error.message)
    }
    return hub.MAX_OUTPUT_TOKENS_PER_CALL || 4096
  }
  const compactionHandlerWithMeter = (agent, pendingInputTokens) => async (args) => {
    const result = await dshCompactionBridge({ ...args, agent })
    const measured = readContextTokens(agent)
    if (measured.error) throw Object.assign(new Error(`DSH tokenMeter 压缩后复计失败: ${measured.error.message}`), { code: 'METER_UNAVAILABLE' })
    return { ...result, newEstimatedTokens: measured.tokens + pendingInputTokens }
  }
  hub.setCompactionHandler?.(null)
  ctx.effect(() => {
    const offs = []
    try {
      offs.push(ctx.on('agent/pre-step', async (event, next) => {
        const decision = await next()
        if (!decision || decision.kind === 'reject' || event.signal?.aborted) return decision
        const agent = event.agent || ctx.agents?.requireInitiator?.()
        const sessionId = agent?.session?.id
        const messages = decision.messages || event.messages || []
        const meterSnapshot = readContextTokens(agent)
        let pendingInputTokens = 0
        let meterError = meterSnapshot.error
        try { pendingInputTokens = measurePendingInputTokens(agent, messages) } catch (error) { meterError = error }
        const rawMaxTokens = agent?.options?.maxTokens || event.maxTokens || event.max_tokens || event.parameters?.maxTokens || event.parameters?.max_tokens || agent?.parameters?.maxTokens || agent?.parameters?.max_tokens
        const hasCompactionService = Boolean(resolveScopedDshService(resolveDshService, agent, 'compaction'))
        const check = await hub.circuitBreakers.beforeStep({
          sessionId,
          messages,
          agent,
          maxTokens: rawMaxTokens,
          signal: event.signal || null,
          contextTokens: meterSnapshot.tokens,
          pendingInputTokens,
          meterError,
          compactionHandler: hasCompactionService ? compactionHandlerWithMeter(agent, pendingInputTokens) : null,
          reserve: false,
          turn: event.turn,
          step: event.step,
        })
        if (!check.allowed) {
          log.warn(`[CircuitBreakers] agent/pre-step 熔断拦截: ${check.reason}`)
          try { agent?.cancel?.({ kind: 'hook', reason: check.reason }) } catch (e) {}
          return { kind: 'reject' }
        }
        budgetAdmissions.set(budgetKey(agent, event.turn, event.step), {
          inputTokens: check.estimatedInputTokens,
          sessionId,
          turn: event.turn,
          step: event.step,
        })
        return decision
      }))
    } catch (error) {
      log.debug('挂载 agent/pre-step 熔断钩子失败：', error.message)
    }
    try {
      // AgentLoop 的 prepareRequest() 在每次真实尝试（含重试）都经过 agent/request；
      // 此处才按最终请求配置预留一次，避免后台 followup 与 pre-step 双重预留。
      offs.push(ctx.on('agent/request', async (event, next) => {
        const config = await next()
        if (event.signal?.aborted) return config
        const agent = event.agent || ctx.agents?.requireInitiator?.()
        if (!agent?.session) throw new Error('[ReasoningBudget] agent/request 缺少有效 agent.session')
        const sessionId = agent.session.id
        const key = budgetKey(agent, event.turn, event.step)
        let admission = budgetAdmissions.get(key)
        budgetAdmissions.delete(key)
        if (!admission) {
          const meterSnapshot = readContextTokens(agent)
          const check = await hub.circuitBreakers.beforeStep({
            sessionId,
            messages: [],
            agent,
            maxTokens: agent?.options?.maxTokens,
            signal: event.signal || null,
            contextTokens: meterSnapshot.tokens,
            meterError: meterSnapshot.error,
            compactionHandler: resolveScopedDshService(resolveDshService, agent, 'compaction') ? compactionHandlerWithMeter(agent, 0) : null,
            reserve: false,
            turn: event.turn,
            step: event.step,
          })
          if (!check.allowed) throw Object.assign(new Error(`[ReasoningBudget] ${check.reason}: ${check.subReason || ''}`), { code: 'AURABOT_BUDGET_REJECTED' })
          admission = { inputTokens: check.estimatedInputTokens, sessionId, turn: event.turn, step: event.step }
        }
        const maxTokens = await resolveEffectiveMaxTokens(agent, config)
        const reserved = hub.circuitBreakers.reserveModelCall({
          sessionId,
          inputTokens: admission.inputTokens,
          maxTokens,
          turn: event.turn,
          step: event.step,
          agent,
        })
        if (!reserved.allowed) {
          throw Object.assign(new Error(`[ReasoningBudget] ${reserved.reason}: ${reserved.subReason || ''}`), { code: 'AURABOT_BUDGET_REJECTED' })
        }
        return config
      }))
    } catch (error) {
      log.debug('挂载 agent/request 预算预留钩子失败：', error.message)
    }
    try {
      offs.push(ctx.on('agent/assistant-stream', ({ frame }) => {
        if (!frame) return
        const agent = ctx.agents?.requireInitiator?.()
        if (frame.type === 'start') {
          hub.circuitBreakers.bindModelCall({
            sessionId: agent?.session?.id,
            turn: frame.turn,
            step: frame.step,
            attemptId: frame.attemptId,
          })
        } else if (frame.type === 'end' && frame.outcome?.kind === 'abandoned') {
          hub.circuitBreakers.onModelResponse({
            sessionId: agent?.session?.id,
            turn: frame.turn,
            step: frame.step,
            attemptId: frame.attemptId,
            usage: null,
            status: 'UNKNOWN',
          })
        }
      }))
    } catch (error) {
      log.debug('挂载模型调用关联钩子失败：', error.message)
    }
    try {
      offs.push(ctx.on('session/event', (session, event) => {
        const sessionId = session?.id
        try {
          if (event?.type === 'assistant/message' || event?.type === 'assistant/attempt') {
            hub.circuitBreakers.onModelResponse({
              sessionId,
              usage: hub.circuitBreakers.usageFromAssistantEvent(event),
              turn: event.data?.turn,
              step: event.data?.step,
              attemptId: event.data?.attemptId,
              status: event.type === 'assistant/attempt' ? 'FAILED' : (event.data?.interrupted ? 'UNKNOWN' : 'SETTLED'),
            })
          } else if (event?.type === 'turn/end') {
            hub.circuitBreakers.settlePendingCalls({ sessionId, turn: event.data?.turn })
            const prefix = `${String(sessionId || '')}:${Number(event.data?.turn || 0)}:`
            for (const key of budgetAdmissions.keys()) if (key.startsWith(prefix)) budgetAdmissions.delete(key)
          }
        } catch (error) {
          log.warn('模型预算结算钩子失败：', error.message)
        }
      }))
    } catch (error) {
      log.debug('挂载模型用量结算钩子失败：', error.message)
    }
    return () => { for (const off of offs) { try { if (typeof off === 'function') off() } catch (error) {} } }
  }, 'aurabot: agent pre-step 熔断保护')

  const coreCacheFile = () => dataDir('core-policy-cache.json')

  function adoptCoreSnapshot(snapshot, { source, status, error = '', fetchedAt = null }) {
    const before = cfg
    const previousOwner = cfg.ownerQQ
    coreSnapshot = snapshot
    cfg = applyCoreSnapshot(cfg, snapshot)
    coreState = { status, source, revision: snapshot.revision, fetchedAt: fetchedAt || new Date().toISOString(), error }
    secrets()
    if (previousOwner && previousOwner !== cfg.ownerQQ) log.warn('Core 主人身份与 Plugin 旧配置不一致，已以 Core 权威为准')
    if (before.model?.provider !== cfg.model?.provider || before.model?.model !== cfg.model?.model) { clearReasoningCache(); clearVisionCache() }
    mods?.emit('config', cfg, before)
  }

  function coreConfigUnavailable(response) {
    const status = response?.status || 0
    if (status === 401 || status === 403) return 'Core 配置权限不足'
    if (status === 0 || status >= 500) return 'Core 暂时离线或服务异常'
    return response?.data?.error || response?.error || 'Core 策略不可用'
  }

  async function refreshCorePolicy({ force = false } = {}) {
    if (!force && Date.now() - lastCorePolicyFetchAt < 5000) return coreState.status === 'core'
    lastCorePolicyFetchAt = Date.now()
    const client = use('memory')?.client
    if (!client?.getConfig) {
      coreSnapshot = null
      coreState = { status: 'unavailable', source: 'unavailable', revision: null, fetchedAt: null, error: 'Memory Core 客户端不可用' }
      if (isCoreEnabled(cfg)) cfg = failClosedCoreConfig(cfg)
      return false
    }
    const response = await client.getConfig().catch((error) => ({ ok: false, error: error.message }))
    const snapshot = response?.data
    if (response?.ok && snapshot?.ok === true && snapshot.authority === 'memory-core') {
      try {
        const fetchedAt = new Date().toISOString()
        adoptCoreSnapshot(snapshot, { source: 'core', status: 'core', fetchedAt })
        try {
          writeJson(coreCacheFile(), {
            ...snapshot,
            _cacheMeta: { coreUrl: cfg.memory?.coreUrl || '', identityId: snapshot.identity?.identityId || null, revision: snapshot.revision, cachedAt: fetchedAt },
          })
        } catch (error) { log.warn('Core 策略缓存写入失败：', error.message) }
        return true
      } catch (error) {
        coreSnapshot = null
        coreState = { status: 'invalid-snapshot', source: 'core', revision: null, fetchedAt: null, error: error.message }
        if (isCoreEnabled(cfg)) cfg = failClosedCoreConfig(cfg)
        return false
      }
    }
    const cached = readJson(coreCacheFile(), null)
    const currentCoreUrl = cfg.memory?.coreUrl || ''
    const cacheCoreUrl = cached?._cacheMeta?.coreUrl ?? ''
    if (cached?.ok === true && cached.authority === 'memory-core' && cacheCoreUrl === currentCoreUrl) {
      try {
        const { _cacheMeta, ...cleanCached } = cached
        adoptCoreSnapshot(cleanCached, { source: 'core-cache', status: 'stale', error: coreConfigUnavailable(response), fetchedAt: _cacheMeta?.cachedAt || cleanCached.updatedAt || null })
        return false
      } catch (error) {
        coreState = { status: 'invalid-cache', source: 'core-cache', revision: null, fetchedAt: null, error: error.message }
      }
    }
    coreSnapshot = null
    coreState = { status: 'unavailable', source: 'unavailable', revision: null, fetchedAt: null, error: coreConfigUnavailable(response) }
    if (isCoreEnabled(cfg)) cfg = failClosedCoreConfig(cfg)
    return false
  }

  async function updateCorePolicy(patch, mode = 'merge', { expectedRevision = null } = {}) {
    if (coreState.status !== 'core' || !coreSnapshot) return { ok: false, status: 503, error: 'CORE_CONFIG_UNAVAILABLE', message: 'Core 配置当前离线或权限不足，未保存任何设置' }
    const client = use('memory')?.client
    if (!client?.updateConfig) return { ok: false, status: 503, error: 'CORE_CONFIG_UPDATE_UNSUPPORTED', message: '当前 Core 不支持配置更新' }
    const rev = mode === 'migrate' ? (expectedRevision ?? coreState.revision) : expectedRevision
    if (mode === 'merge' && (typeof rev !== 'string' || !rev)) {
      return { ok: false, status: 422, error: 'CONFIG_POLICY_REVISION_REQUIRED', message: '缺少配置 Revision，拒绝写入 Core' }
    }
    const response = await client.updateConfig({ patch, mode, expectedRevision: rev }).catch((error) => ({ ok: false, status: 0, error: error.message }))
    if (!response?.ok || response?.data?.ok !== true) {
      await refreshCorePolicy({ force: true }).catch(() => {})
      const status = response?.status || 503
      const error = response?.data?.error || response?.error || 'CORE_CONFIG_UPDATE_FAILED'
      const message = response?.data?.message || (status === 401 || status === 403
        ? 'Core 配置权限不足，未保存任何设置'
        : status === 409
          ? '配置已被其他会话修改，请重新读取权威状态后再保存'
          : status === 0 || status >= 500
            ? 'Core 配置当前离线或服务异常，未保存任何设置'
            : error)
      return { ok: false, status, error, message }
    }
    const postRevision = response.data?.revision || null
    const readBack = await refreshCorePolicy({ force: true })
    if (!readBack || coreState.status !== 'core') return { ok: false, status: 503, error: 'CORE_CONFIG_READBACK_FAILED', message: 'Core 保存请求已返回成功，但权威读回失败；Plugin 设置未保存，请重新读取核对' }
    if (mode === 'merge') {
      const matched = corePolicyLeavesMatch(coreSnapshot.policy, patch)
      if (!matched) {
        if (postRevision && coreState.revision !== postRevision) {
          return { ok: false, status: 409, error: 'CORE_CONFIG_CONCURRENT_OVERWRITE', postRevision, revision: coreState.revision, message: '写入后检测到并发修改覆盖了目标字段，请基于最新配置重试' }
        }
        return { ok: false, status: 502, error: 'CORE_CONFIG_READBACK_MISMATCH', message: 'Core 保存后读回内容与提交不一致，请重新读取核对' }
      }
      if (postRevision && coreState.revision !== postRevision) {
        return { ok: true, concurrentChange: true, postRevision, revision: coreState.revision, readBack: true }
      }
    }
    return { ok: true, revision: coreState.revision, readBack: true }
  }

  async function updateCoreBusinessConfig(patchOrBuilder) {
    if (!isCoreEnabled(cfg)) return { ok: false, status: 503, error: 'CORE_CONFIG_UNAVAILABLE', message: 'Core 配置未启用或不可用，未保存任何设置' }
    const refreshed = await refreshCorePolicy({ force: true })
    if (!refreshed || coreState.status !== 'core' || !coreSnapshot) {
      return { ok: false, status: 503, error: 'CORE_CONFIG_UNAVAILABLE', message: 'Core 配置当前离线或权限不足，未保存任何设置' }
    }
    const expectedRevision = coreState.revision
    const patch = typeof patchOrBuilder === 'function' ? patchOrBuilder(cfg) : patchOrBuilder
    if (!patch || !Object.keys(patch).length) return { ok: true, unchanged: true, revision: expectedRevision }
    return updateCorePolicy(patch, 'merge', { expectedRevision })
  }

  const booted = mods.boot().then(async () => {
    mods.registerAllSecrets?.()
    secrets()
    if (isCoreEnabled(cfg) && !use('memory')) throw new Error('[MEMORY_CORE_REQUIRED] 记忆模块启动失败，Plugin 拒绝带病运行')
    if (isCoreEnabled(cfg)) await refreshCorePolicy({ force: true })
  })
  booted.then(() => bridge.refresh())

  // AURABOT-INBOUND-CONTINUITY-002: 初始化断线自愈管理器并挂载 Spool 崩溃恢复
  reconcileMgr = new ReconciliationManager({
    onebot,
    hub,
    spool: inboundSpool,
    getConfig,
    log: logger.child('reconcile'),
  })
  hub.setInboundSpool?.(inboundSpool)
  // 启动时异步触发一次未决 Spool 恢复与文件压缩
  booted.then(async () => {
    try {
      await hub.replayPendingSpool?.()
      await inboundSpool.compact?.()
    } catch (e) {
      log.warn?.('启动恢复 Spool 失败：', e.message)
    }
  }).catch(() => {})

  // ---------- 盯会话：一轮结束就发回 QQ ----------
  ctx.effect(() => {
    const off = ctx.on('session/event', (session, event) => {
      try {
        hub.onSessionEvent(session, event)
      } catch (error) {
        log.warn('会话事件处理出错：', error.message)
      }
    })
    return () => { try { if (typeof off === 'function') off() } catch (error) {} }
  }, 'aurabot: 盯会话')

  // ---------- 启动 / 看门狗 ----------
  async function watchdog() {
    if (isCoreEnabled(cfg)) await refreshCorePolicy()
    if (!cfg.enabled) {
      if (onebot.state !== 'stopped') onebot.stop()
      return
    }
    const own = cfg.gateway === 'snowluma' // 接别人的 OneBot 时不启动、不注入 SnowLuma
    const inst = snowluma.detect()
    if (own && inst.installed && cfg.snowluma.autoStart && !(await snowluma.running())) {
      const r = await snowluma.start()
      log.info('SnowLuma：', r.message)
    }
    // 上次连上的不是机器人号：等主人手动点「接入机器人号」或改设置再连
    if (wrongAccount) return
    if (onebot.state === 'stopped') onebot.start()
    if (own && cfg.snowluma.autoAttach && cfg.snowluma.webuiPassword && onebotState !== 'connected' && (await snowluma.running())) {
      const last = snowluma.lastAttach
      if (Date.now() - last.at > 60_000) {
        const r = await snowluma.attachBot()
        log.info('接入机器人号：', r.message)
      }
    }
  }
  const safe = (fn, label) => () => { Promise.resolve().then(fn).catch((error) => log.warn(`${label}出错：`, error.message)) }
  ctx.effect(() => ctx.interval(safe(watchdog, '看门狗'), 30_000), 'aurabot: 看门狗')
  setTimeout(safe(watchdog, '看门狗'), 3000).unref?.()
  ctx.effect(() => () => {
    hub.disposeRecentMedia()
    mods.dispose()
    onebot.stop()
    snowluma.dispose()
  }, 'aurabot: 收尾')

  // ---------- 面板接口 ----------
  let consentCache = { at: 0, value: null }
  async function consented(running) {
    if (!running) return null
    if (Date.now() - consentCache.at < 30_000) return consentCache.value
    let value = null
    try { value = !(await snowluma.agreements()).consentRequired } catch (error) {}
    consentCache = { at: Date.now(), value }
    return value
  }

  async function overview() {
    const inst = snowluma.detect()
    const running = inst.installed ? await snowluma.running() : false
    let login = null
    if (onebotState === 'connected') {
      try {
        const info = await onebot.call('get_login_info', {}, { timeoutMs: 5000 })
        login = { uin: String(info?.user_id ?? ''), nickname: info?.nickname || '' }
      } catch (error) {}
    }
    const diary = use('diary')
    const memory = use('memory')
    const effectivePublic = publicConfig(cfg, { declaredExtOnly: true })
    return {
      ok: true,
      version: VERSION,
      apiVersion: API_VERSION,
      config: effectivePublic,
      configAuthority: configAuthorityMetadata({ cfg, coreState, persistedCore: coreSnapshot || {}, hostConfig: config, publicEffective: effectivePublic, publicPersisted: publicConfig(persistedPluginConfig, { declaredExtOnly: true }), secretPaths: secretConfigPaths() }),
      onebot: { state: onebotState, login, endpoint: { httpUrl: endpoint().httpUrl, wsUrl: endpoint().wsUrl }, problem: onebotState === 'connected' && loginOk ? '' : await connectionProblem() },
      snowluma: { ...inst, running, consented: await consented(running), owns: snowluma.ownsProcess, lastAttach: snowluma.lastAttach, downloadPage: DOWNLOAD_PAGE, webui: snowluma.webuiUrl() },
      stats: hub.stats(),
      // 模块关着时给个空壳，面板照常显示
      mood: use('mood')?.state?.() ?? { value: 0, label: '心情模块关着', reason: '', history: [] },
      stickers: { count: stickers.library().items.length },
      diary: diary ? { next: diary.nextTime(), last: diary.history()[0] || null } : { next: 0, last: null },
      speakUp: use('speakup')?.state?.() ?? { count: 0 },
      memory: { lastConsolidate: memory?.lastConsolidate?.() ?? 0, authority: coreSnapshot ? 'core' : 'unavailable', editable: false },
      avatar: avatarInfo(),
      voice: { edgeInstalled: use('voice')?.edgeInstalled?.() ?? false },
      song: use('song')?.status?.() ?? null,
      sessions: hub.sessions(),
      workspaceDir: workspaceDirOf(cfg),
      personas: listPersonas(),
      modules: mods.status(),
      behaviorGate: behaviorGate.getStatus(),
      bridge: { dshTools: cfg.bridge.dshTools, http: cfg.bridge.http, hasToken: Boolean(cfg.bridge.token), tools: bridge.deniedTools(), toolsService: Boolean(ctx.get?.('tools')) },
    }
  }

  route('/state', async () => overview())

  route('/save', async (req) => {
    const body = await readBody(req)
    const patchBody = body && typeof body.patch === 'object' && body.patch !== null && !Array.isArray(body.patch) ? body.patch : body
    const expectedRevision = typeof body?.expectedRevision === 'string' ? body.expectedRevision : null
    if (isCoreEnabled(cfg) && !coreSnapshot) {
      const unavailable = { ok: false, status: 503, error: 'CORE_CONFIG_UNAVAILABLE', message: 'Core 配置当前离线或权限不足，未保存任何设置' }
      return { ...(await overview()), ok: false, status: 503, error: unavailable.error, message: unavailable.message, saveVerification: { ok: false, stage: 'core_unavailable', core: unavailable, plugin: { ok: false, skipped: true }, readBack: false } }
    }
    const before = cfg
    const { core, plugin } = splitConfigPatch(patchBody)
    const changedCore = Object.fromEntries(Object.entries(core).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(before[key])))
    let coreSave = null
    if (Object.keys(changedCore).length) {
      if (!expectedRevision) {
        const missing = { ok: false, status: 422, error: 'CONFIG_POLICY_REVISION_REQUIRED', message: '缺少草稿来源 Revision，拒绝保存 Core 配置' }
        return { ...(await overview()), ok: false, status: 422, error: missing.error, message: missing.message, saveVerification: { ok: false, stage: 'revision_required', core: missing, plugin: { ok: false, skipped: true }, readBack: false } }
      }
      coreSave = await updateCorePolicy(changedCore, 'merge', { expectedRevision })
      if (!coreSave.ok) {
        const stage = coreSave.status === 409 ? 'conflict' : coreSave.error === 'CORE_CONFIG_READBACK_FAILED' || coreSave.error === 'CORE_CONFIG_READBACK_MISMATCH' ? 'core_readback' : 'core_write'
        return { ...(await overview()), ok: false, status: coreSave.status, error: coreSave.error, message: coreSave.message || 'Core 配置保存失败', saveVerification: { ok: false, stage, core: coreSave, plugin: { ok: false, skipped: true }, readBack: false } }
      }
    }
    // 控制台密码不能只改配置（SnowLuma 那边还是旧的）：拿出来单独去 SnowLuma 改
    const newPw = typeof patchBody?.snowluma?.webuiPassword === 'string' ? patchBody.snowluma.webuiPassword : ''
    if (plugin.snowluma) delete plugin.snowluma.webuiPassword
    try {
      setConfig(mergeFromPanel(cfg, plugin))
    } catch (error) {
      return { ...(await overview()), ok: false, message: 'Core 策略已保存，但 Plugin 设置持久化失败：' + redact(error.message), saveVerification: { ok: false, stage: 'plugin_write', core: coreSave || { ok: true, skipped: true }, plugin: { ok: false, error: redact(error.message) }, readBack: Boolean(coreSave?.readBack) } }
    }
    let pw = null
    if (newPw && newPw !== before.snowluma.webuiPassword) pw = await snowluma.setPassword(newPw)
    const changedConn = before.gateway !== cfg.gateway || ['httpUrl', 'wsUrl', 'httpToken', 'wsToken', 'dir'].some((k) => before.snowluma[k] !== cfg.snowluma[k])
    // 换了模型：思考强度和「能不能看图」的探测结果都得重来，不然要等 10 分钟缓存过期
    const changedModel = before.model.provider !== cfg.model.provider || before.model.model !== cfg.model.model
    if (changedModel) { clearReasoningCache(); clearVisionCache() }
    if (changedConn || before.botQQ !== cfg.botQQ) wrongAccount = ''
    if (changedConn && onebot.state !== 'stopped') onebot.restart()
    if (!before.enabled && cfg.enabled) setTimeout(safe(watchdog, '看门狗'), 100)
    if (before.enabled && !cfg.enabled) onebot.stop()
    log.info(`设置已保存｜总开关 ${cfg.enabled ? '开' : '关'}｜试运行 ${cfg.dryRun ? '开' : '关'}`)
    await mods.sync().catch(() => {})
    const saveVerification = { ok: true, stage: 'verified', core: coreSave || { ok: true, skipped: true }, plugin: { ok: true, persisted: true }, readBack: true, readBackAt: new Date().toISOString() }
    if (pw && !pw.ok) return { ...(await overview()), ok: false, message: '其他设置保存了，但控制台密码没改：' + pw.message, saveVerification: { ...saveVerification, ok: false, stage: 'snowluma_password' } }
    return { ...(await overview()), message: (coreSave ? '保存好了，已真实读回 Core 与 Plugin 有效配置' : '保存好了，已真实读回 Plugin 有效配置') + (pw ? '，' + pw.message : ''), saveVerification }
  })

  route('/config/authority', async (req) => {
    if (query(req).force === '1' && isCoreEnabled(cfg)) await refreshCorePolicy({ force: true })
    return { ok: true, configAuthority: (await overview()).configAuthority }
  })
  route('/config/refresh', async () => {
    const ok = isCoreEnabled(cfg) ? await refreshCorePolicy({ force: true }) : true
    return { ...(await overview()), ok, refreshed: true }
  })
  route('/config/migrate', async () => {
    if (!legacyCorePolicy || !Object.keys(legacyCorePolicy).length) return { ok: false, message: '没有可迁移的 Plugin 旧策略' }
    const preOk = await refreshCorePolicy({ force: true })
    if (!preOk || coreState.status !== 'core' || !coreSnapshot) {
      return { ok: false, status: 503, error: 'CORE_CONFIG_UNAVAILABLE', message: 'Core 配置当前离线或权限不足，迁移未执行' }
    }
    const client = use('memory')?.client
    if (!client?.updateConfig || !client?.getConfig) {
      return { ok: false, status: 503, error: 'CORE_CONFIG_UPDATE_UNSUPPORTED', message: '当前 Core 不支持配置迁移' }
    }
    const preSnapshot = structuredClone(coreSnapshot)
    const preTouched = Array.isArray(preSnapshot.touched) ? preSnapshot.touched : []
    const isTouchedBefore = (path) => preTouched.some((item) => item === path || item.startsWith(`${path}.`) || path.startsWith(`${item}.`))
    const getAtPath = (obj, path) => path.split('.').reduce((acc, k) => (acc && typeof acc === 'object' ? acc[k] : undefined), obj)
    const leafList = (val, prefix = '') => {
      if (!val || typeof val !== 'object' || Array.isArray(val) || !Object.keys(val).length) return [prefix]
      return Object.entries(val).flatMap(([k, v]) => leafList(v, prefix ? `${prefix}.${k}` : k))
    }

    const postRes = await client.updateConfig({ patch: legacyCorePolicy, mode: 'migrate', expectedRevision: preSnapshot.revision }).catch((error) => ({ ok: false, status: 0, error: error.message }))
    const postData = postRes?.data
    if (!postRes?.ok || postData?.ok !== true || typeof postData.revision !== 'string' || !postData.policy) {
      await refreshCorePolicy({ force: true }).catch(() => {})
      return { ok: false, status: postRes?.status || 503, error: postData?.error || postRes?.error || 'CORE_MIGRATE_FAILED', message: postData?.message || 'Core 迁移写入失败，已保留迁移来源' }
    }

    const postTouched = Array.isArray(postData.touched) ? postData.touched : []
    const isTouchedAfter = (path) => postTouched.some((item) => item === path || item.startsWith(`${path}.`) || path.startsWith(`${item}.`))
    for (const path of leafList(legacyCorePolicy).filter(Boolean)) {
      if (isTouchedBefore(path)) {
        if (canonicalJson(getAtPath(postData.policy, path)) !== canonicalJson(getAtPath(preSnapshot.policy, path))) {
          return { ok: false, status: 502, error: 'CORE_MIGRATE_OVERWROTE_TOUCHED', message: `迁移异常：已触碰字段 ${path} 被覆盖，已保留迁移来源` }
        }
      } else {
        if (canonicalJson(getAtPath(postData.policy, path)) !== canonicalJson(getAtPath(legacyCorePolicy, path)) || !isTouchedAfter(path)) {
          return { ok: false, status: 502, error: 'CORE_MIGRATE_POST_MISMATCH', message: `迁移提交回执核验失败：字段 ${path} 未达到目标值，已保留迁移来源` }
        }
      }
    }

    const getRes = await client.getConfig().catch((error) => ({ ok: false, status: 0, error: error.message }))
    const getData = getRes?.data
    if (!getRes?.ok || getData?.ok !== true || getData.authority !== 'memory-core') {
      return { ok: false, status: 503, error: 'CORE_MIGRATE_READBACK_FAILED', message: 'Core 迁移已提交，但后续读取核验失败，已保留迁移来源等待对账' }
    }
    if (getData.revision !== postData.revision) {
      adoptCoreSnapshot(getData, { source: 'core', status: 'core' })
      return { ok: false, status: 409, error: 'CORE_MIGRATE_REVISION_CHANGED', message: '迁移提交后检测到并发变更，已保留迁移来源等待对账', postRevision: postData.revision, getRevision: getData.revision }
    }
    if (canonicalJson(getData.policy) !== canonicalJson(postData.policy)
      || canonicalJson([...(getData.touched || [])].sort()) !== canonicalJson([...postTouched].sort())) {
      return { ok: false, status: 502, error: 'CORE_MIGRATE_READBACK_MISMATCH', message: 'Core 读回的 policy 或 touched 与迁移回执不一致，已保留迁移来源' }
    }
    adoptCoreSnapshot(getData, { source: 'core', status: 'core' })

    const snapFile = migrationSnapshotFile()
    if (existsSync(snapFile)) {
      const existing = readJson(snapFile, null)
      if (existing) writeMigrationSnapshot({ ...existing, status: 'core_verified', updatedAt: new Date().toISOString() })
    }
    try {
      setConfig(cfg)
    } catch (error) {
      return { ok: false, status: 500, error: 'PLUGIN_CONFIG_PERSIST_FAILED', message: 'Core 迁移已核验，但 Plugin 落盘失败，已保留迁移来源：' + redact(error.message) }
    }
    legacyCorePolicy = null
    if (existsSync(snapFile)) try { unlinkSync(snapFile) } catch {}
    return { ok: true, message: '旧策略已按未触碰字段幂等迁移，Core 与 Plugin 均已读回核验', revision: getData.revision }
  })

  route('/logs', async (req) => {
    const q = query(req)
    return { ok: true, entries: logger.recent(Number(q.limit) || 300, { level: q.level || '', area: q.area || '' }) }
  })

  // SnowLuma
  route('/snowluma/start', async () => snowluma.start())
  route('/snowluma/stop', async () => snowluma.stop())
  route('/snowluma/attach', async () => {
    wrongAccount = ''
    snowluma.clearRejected()
    const r = await snowluma.attachBot()
    if (cfg.enabled && onebot.state === 'stopped') onebot.start()
    return r
  })
  route('/commands', async () => ({ ok: true, list: commandList(mods.commands()) }))
  // 更新：检查 GitHub 上有没有新版本；这次更新了什么
  const checkUpdate = createUpdateChecker({ pkg: PKG, log })
  route('/update/check', async (req) => checkUpdate({ force: query(req).force === '1' }))
  route('/changelog', async () => {
    let text = ''
    try { text = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8') } catch (error) {}
    return { ok: true, version: VERSION, notes: changelogSection(text, VERSION) }
  })
  route('/snowluma/login-check', async () => ({ ...(await snowluma.canLogin()), passwordAuto: cfg.snowluma.passwordAuto, running: await snowluma.running() }))
  route('/snowluma/agreements', async () => {
    try { return { ok: true, ...(await snowluma.agreements()) } } catch (error) { return { ok: false, message: error.message } }
  })
  route('/snowluma/consent', async (req) => {
    const b = await readBody(req)
    if (b.agree !== true) return { ok: false, message: '要先勾选「我已阅读并同意」' }
    consentCache = { at: 0, value: null }
    return snowluma.consent(b.version)
  })
  route('/snowluma/reset-password', async () => snowluma.resetPassword())
  // 控制台密码：看一眼（打开 SnowLuma 自己的控制台要用）、自己设一个
  route('/snowluma/password', async () => ({ ok: true, passwordSet: Boolean(snowluma.password()), auto: cfg.snowluma.passwordAuto }))
  route('/snowluma/set-password', async (req) => snowluma.setPassword(String((await readBody(req)).password || '')))
  route('/setup/done', async (req) => {
    const body = await readBody(req)
    if (!cfg.botQQ || !cfg.ownerQQ || cfg.botQQ === cfg.ownerQQ) return { ok: false, message: '先填好不同的机器人 QQ 和你的 QQ' }
    if (body.existingConnection && !(cfg.enabled && onebotState === 'connected' && loginOk)) return { ok: false, message: 'QQ 网关还没通过机器人号核对，请先连接并核对后再进入面板' }
    setConfig({ ...cfg, setupDone: true })
    log.info('首次使用向导完成')
    return { ...(await overview()), message: '设置完成，大肥鱼可以上线啦' }
  })
  route('/snowluma/processes', async () => {
    try { return { ok: true, list: await snowluma.processes() } } catch (error) { return { ok: false, message: error.message, list: [] } }
  })
  /** 连不上 QQ 网关时，按顺序找卡在哪一步，给一句人话。 */
  async function connectionProblem() {
    if (!cfg.enabled) return '总开关关着（右上角），打开后才会连'
    if (!cfg.botQQ) return '还没填机器人 QQ 号'
    if (cfg.gateway === 'onebot') {
      const ep = endpoint()
      if (!ep.wsUrl) return '还没填 OneBot 的 WebSocket 地址：在「连接」页填你的 OneBot v11 正向 WebSocket 地址（收消息要靠它；HTTP 可以不填）'
      if (wrongAccount) return `连上的是 ${wrongAccount}，不是机器人号 ${cfg.botQQ}，已经断开：让你的 OneBot 服务登录机器人号，再点「重新连接」`
      return `连 ${ep.wsUrl || ep.httpUrl} 没连上：确认你的 OneBot 服务开着、地址和 token 填对了（Docker 里的话，地址要用 DSH 能访问到的主机名 / 端口）`
    }
    const inst = snowluma.detect()
    if (!inst.installed && !(cfg.snowluma.wsUrl || cfg.snowluma.httpUrl)) return 'SnowLuma 没装好：' + inst.reason
    if (inst.installed && !(await snowluma.running())) return 'SnowLuma 没在运行：点上面的「启动」'
    if (snowluma.lowIntegrity) return 'SnowLuma 以「低完整性」运行，看不到 QQ 进程（多半是解压在了下载目录这类带安全标签的地方）：把它重新解压到一个普通目录（比如 D:\SnowLuma），在「连接」页改好目录再启动'
    const ep = endpoint()
    if (!ep.wsUrl && !ep.httpUrl) return 'SnowLuma 还没给机器人号开 OneBot 端口，也就是机器人号还没接入：确认机器人号的 QQ 已经登录，再点「接入机器人号」'
    if (wrongAccount) return `连上的是 ${wrongAccount}，不是机器人号 ${cfg.botQQ}，已经断开：只登着机器人号那个 QQ，再点「接入机器人号」`
    const la = snowluma.lastAttach
    if (la && la.at && !la.ok && la.message) return '接入机器人号没成功：' + la.message
    return `连 ${ep.wsUrl || ep.httpUrl} 没连上：确认机器人号的 QQ 开着、已经登录，并且 SnowLuma 控制台里这个号显示已接入`
  }
  route('/onebot/reconnect', async () => {
    if (!cfg.enabled) return { ok: false, message: await connectionProblem() }
    wrongAccount = ''
    onebot.restart()
    // 等几秒看结果，别只回一句「正在重连」
    for (let i = 0; i < 16 && !(onebotState === 'connected' && loginOk); i++) await new Promise((r) => setTimeout(r, 500))
    if (onebotState === 'connected' && loginOk) return { ok: true, message: '连上了' }
    return { ok: false, message: '没连上：' + (await connectionProblem()) }
  })
  route('/onebot/test', async () => {
    try {
      const info = await onebot.call('get_login_info', {}, { timeoutMs: 8000 })
      const uin = String(info?.user_id ?? '')
      return { ok: uin === cfg.botQQ, message: uin === cfg.botQQ ? `连上了：${info.nickname}（${uin}）` : `连上的是 ${uin}，不是机器人号 ${cfg.botQQ}！`, info }
    } catch (error) {
      return { ok: false, message: error.message }
    }
  })
  route('/test-send', async () => {
    if (!cfg.enabled) return { ok: false, message: '先打开总开关' }
    if (cfg.dryRun) return { ok: false, message: '现在是试运行，先关掉试运行再测' }
    const r = await hub.sendText(`private:${cfg.ownerQQ}`, '【Aurabot 自测】大肥鱼到此一游～')
    return r ? { ok: true, message: '发给主人了，去 QQ 看看' } : { ok: false, message: '没发出去（看日志）' }
  })

  route('/sessions/reset', async () => {
    const n = hub.resetSessions()
    return { ok: true, message: n ? `归档了 ${n} 个会话，下一条消息起她会重新开始` : '本来就没有会话' }
  })

  // 人格
  route('/personas', async () => ({ ok: true, list: listPersonas(), current: cfg.persona.current }))
  route('/persona/get', async (req) => {
    const p = readPersona(query(req).id)
    return p ? { ok: true, persona: p } : { ok: false, message: '没有这个人格' }
  })
  route('/persona/save', async (req) => {
    const b = await readBody(req)
    const p = savePersona(b.id, b)
    return { ok: true, persona: p, message: '人格已保存，下一轮起生效' }
  })
  route('/persona/delete', async (req) => {
    const b = await readBody(req)
    if (b.id === cfg.persona.current) return { ok: false, message: '正在用的人格不能删' }
    deletePersona(b.id)
    return { ok: true, list: listPersonas() }
  })
  route('/persona/use', async (req) => {
    const b = await readBody(req)
    if (!readPersona(b.id)) return { ok: false, message: '没有这个人格' }
    const result = await updateCoreBusinessConfig({ persona: { current: b.id } })
    if (!result.ok) return { ok: false, status: result.status, error: result.error, message: result.message || 'Core 配置保存失败' }
    log.info(`切换人格 → ${b.id}`)
    return { ...(await overview()), message: '切换好了，已由 Core 保存并读回，下一轮回复起生效' }
  })
  // 人格页「AI 润色」：只改面板上这一节的文字，不保存；用不用由主人在面板里选
  route('/persona/polish', async (req) => {
    const b = await readBody(req)
    const title = String(b.title || '').slice(0, 30) || '开场（她是谁）'
    const text = String(b.text || '').slice(0, 4000)
    const others = (Array.isArray(b.others) ? b.others : []).map((x) => String(x).slice(0, 30)).slice(0, 20)
    const system = '你在帮人改一个 QQ 聊天角色的人设。人设按【标题】分节，你一次只改其中一节。' +
      '只输出这一节改好后的正文：不要写标题，不要加粗、不要 Markdown 标题，不要任何解释。原来是「- 」开头的条目就继续用条目，一条一行、短句。'
    const ask = [
      `角色：${String(b.name || '她').slice(0, 30)}`,
      `要改的这一节：${title}`,
      `人设里另外几节：${others.join('、') || '无'}（只是让你知道还有哪些，别把它们的内容写进这一节）`,
      text.trim()
        ? '要求：保留原来的设定和事实，不编新的身份信息；说得更具体、更像真人；删掉重复和空话；长度别超过原来的 1.5 倍。'
        : '要求：这一节还是空的，按这个角色和这一节的标题写 4 到 8 条。',
      text.trim() ? `原文：\n${text}` : '',
    ].filter(Boolean).join('\n')
    try {
      const out = String(await askModel(ctx, { cfg: getConfig(), system, text: ask, maxTokens: 1500, temperature: 0.6 }) || '')
        .replace(/^```[a-z]*\n?|\n?```$/g, '').replace(new RegExp('^【' + title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '】\\s*'), '').trim()
      return out ? { ok: true, text: out } : { ok: false, message: '模型没给出内容，再试一次' }
    } catch (error) {
      return { ok: false, message: '润色没成功：' + error.message }
    }
  })

  // 按群头衔不理：白名单里的群（带群名）+ 这些群里现有的头衔，面板里点一个就设成要过滤的那类
  route('/groups/titles', async () => {
    const gids = (cfg.allow.groups || []).map(String)
    const groups = await Promise.all(gids.map(async (gid) => ({ groupId: gid, name: await hub.groupName(gid) })))
    if (!gids.length) return { ok: true, groups, titles: [], failed: [] }
    const { titles, failed } = await hub.titleFilter.titlesIn(gids)
    hub.titleFilter.clear()
    return { ok: true, groups, titles, failed, message: failed.length ? `有 ${failed.length} 个群的成员没拉到（她在群里吗？）` : '' }
  })

  // 本地接口
  const openFolder = (dir) => {
    mkdirSync(dir, { recursive: true })
    spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' }).unref()
    return { ok: true, message: '打开了' }
  }
  route('/local/status', async () => ({ ok: true, dir: local.dir(), list: local.status() }))
  route('/local/template', async (req) => {
    const slot = String((await readBody(req)).slot || '')
    if (!local.pathOf || !['tts', 'image', 'song', 'asr'].includes(slot)) return { ok: false, message: '没有这一项' }
    return local.template(slot)
  })
  route('/local/open', async () => openFolder(local.dir()))
  route('/local/test', async (req) => {
    const slot = String((await readBody(req)).slot || '')
    try {
      if (slot === 'tts') {
        const file = fileOf(await local.call('tts', { text: '你好呀，我是大肥鱼，这是本地语音测试。' }))
        if (!file || !existsSync(file)) return { ok: false, message: '脚本没返回音频文件' }
        return { ok: true, message: `念好了：${file}` }
      }
      if (slot === 'image') {
        const buf = await toImageBuffer(await local.call('image', { prompt: '一条胖乎乎的蓝色小鱼，可爱，插画', size: cfg.imageGen.size || '1024x1024' }))
        return { ok: true, message: `画好了（${Math.round(buf.length / 1024)} KB）`, image: buf.toString('base64') }
      }
      return { ok: false, message: '这一项没法单独试：翻唱换声去 QQ 里点首歌，语音识别发条语音条试试' }
    } catch (error) {
      return { ok: false, message: '出错了：' + error.message }
    }
  })

  // 模块（面板「扩展」页）
  route('/modules', async () => ({ ok: true, dir: mods.dir(), safeMode: cfg.safeMode, apiVersion: API_VERSION, list: mods.status(), prompt: mods.promptFor('') }))
  route('/modules/reload', async (req) => {
    const id = String((await readBody(req)).id || '')
    if (!id) { await mods.sync(); return { ok: true, message: '检查过了', list: mods.status() } }
    const m = await mods.reload(id)
    return { ok: Boolean(m && !m.error), message: m?.error ? '加载失败：' + m.error : '重新加载好了', list: mods.status() }
  })
  route('/modules/create', async (req) => {
    const b = await readBody(req)
    const r = mods.create(String(b.id || '').trim(), String(b.name || '').trim())
    if (r.ok) await mods.sync()
    return { ...r, list: mods.status(), prompt: r.ok ? mods.promptFor(String(b.id).trim()) : '' }
  })
  route('/modules/fork', async (req) => {
    const id = String((await readBody(req)).id || '')
    const r = mods.fork(id)
    if (r.ok) await mods.sync()
    return { ...r, list: mods.status(), prompt: r.ok ? mods.promptFor(id) : '' }
  })
  route('/modules/prompt', async (req) => ({ ok: true, prompt: mods.promptFor(String(query(req).id || '')) }))
  route('/modules/open', async (req) => {
    const id = String(query(req).id || '')
    return openFolder(id ? join(mods.dir(), id) : mods.dir())
  })
  // 模拟测试：不用上 QQ 就能试模块。发出去的消息只截下来给面板看，不真发
  // （模块直接调 api.onebot(...) 的操作不在此列，是真的会执行的）
  const simChat = (b) => {
    const owner = b.as !== 'other'
    const userId = owner ? cfg.ownerQQ : '10001'
    const group = b.kind === 'group'
    const groupId = String(b.groupId || cfg.allow.groups[0] || '10002')
    return { owner, userId, chat: group ? { chatId: `group:${groupId}`, kind: 'group', groupId, userId } : { chatId: `private:${userId}`, kind: 'private', userId } }
  }
  // 没有文字的（语音条、表情、图片）显示发送备注，比如「[语音·edge] 早呀」
  const sentLines = (sent) => sent.map((s) => ({ chatId: s.chatId, note: s.note, text: s.message.some((seg) => seg.type === 'text') ? s.message.map((seg) => (seg.type === 'text' ? seg.data.text : seg.type === 'reply' ? '' : `[${seg.type}]`)).join('') : s.note }))
  route('/modules/simulate', async (req) => {
    const b = await readBody(req)
    const { owner, userId, chat } = simChat(b)
    const text = String(b.text || '')
    const steps = []
    const msg = { ...chat, nickname: owner ? cfg.ownerName || '主人' : '路人', role: '', messageId: 'sim', text, mentioned: Boolean(b.mentioned), replyId: '', images: [], stickers: [], records: [], forwards: [], raw: { simulated: true } }
    const { sent } = await hub.capture(async () => {
      if (text) {
        const cmd = owner && /^\s*[/／]/.test(text) ? parseCommand(text, mods.commands()) : null
        if (cmd && cmd.ext) {
          const reply = String((await cmd.ext.run(cmd.arg, msg)) ?? '')
          steps.push(`命令 /${cmd.name}（模块「${cmd.ext.module}」）回：${reply || '（空）'}`)
          if (reply) await hub.sendText(chat.chatId, reply)
        } else if (cmd) {
          steps.push(`这是内置命令 /${cmd.name}，模拟里不执行（会真的改设置）`)
        } else if (await mods.claim('message', msg)) {
          steps.push('有模块接管了这条消息，她不会再回')
        } else {
          steps.push('没有模块接管，这条会交给她（模拟里不会真的让她想）')
        }
      }
      if (b.reply) {
        const items = await hub.deliver(chat.chatId, String(b.reply), { simulate: true })
        steps.push(items ? `她的回复经过模块改写后拆成 ${items.length} 条` : '她的回复被模块拦下了，不发')
      }
    })
    return { ok: true, steps, sent: sentLines(sent) }
  })
  route('/modules/tools', async (req) => {
    const q = query(req)
    const { owner, chat } = simChat(q)
    const level = owner && chat.kind === 'private' ? 'full' : 'social'
    return { ok: true, level, list: mods.buildTools({ chat, level, sessionId: 'sim' }).map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) }
  })
  route('/modules/tool', async (req) => {
    const b = await readBody(req)
    const { owner, userId, chat } = simChat(b)
    const level = owner && chat.kind === 'private' ? 'full' : 'social'
    const tool = mods.buildTools({ chat, level, sessionId: 'sim' }).find((t) => t.name === b.name)
    if (!tool) return { ok: false, message: `这个场合没有 ${b.name} 这个工具` }
    hub.simulateTurn('sim', [userId])
    const { result, sent } = await hub.capture(() => tool.execute(b.args && typeof b.args === 'object' ? b.args : {}, {}))
    return { ok: true, result, sent: sentLines(sent) }
  })
  route('/modules/panel', async (req, res) => {
    const src = mods.panelSource(String(query(req).id || ''))
    if (src === null) return send(res, 404, '')
    send(res, 200, src, 'text/javascript; charset=utf-8')
  })

  // 联动
  route('/bridge/token', async () => ({ ok: true, tokenSet: Boolean(cfg.bridge.http && bridge.ensureToken()) }))
  route('/bridge/token/reset', async () => { bridge.resetToken(); return { ok: true, tokenSet: true, message: '换了新密钥，旧的立刻失效；密钥不会回传面板' } })
  route('/bridge/examples', async (req) => ({ ok: true, ...bridge.examples(String(query(req).base || 'http://127.0.0.1:端口')) }))
  // 开放接口：都要带密钥
  const open = (path, fn) => route('/open' + path, async (req) => {
    if (!bridge.authorized(req)) return { ok: false, code: 401, message: cfg.bridge.http ? '密钥不对（请求头 Authorization: Bearer 密钥）' : '开放接口没打开（面板「扩展」→ 联动）' }
    return fn(req)
  })
  open('/info', async () => bridge.ops.info())
  open('/send', async (req) => bridge.ops.send(await readBody(req)))
  open('/think', async (req) => bridge.ops.think(await readBody(req)))
  open('/call', async (req) => bridge.ops.call(await readBody(req)))
  open('/events', async (req) => bridge.ops.events(query(req)))

  // 统一行为调度与心智上下文 (AURABOT-BEHAVIOR-001-A)
  route('/behavior/snapshot', async () => ({ ok: true, snapshot: await behaviorContext.snapshot() }))
  route('/behavior/gate', async () => ({ ok: true, gate: behaviorGate.getStatus() }))

  // 模型：列出 DSH 里可用的模型，测一下哪个回得快
  route('/models', async (req) => {
    try {
      if (new URL(req.url, 'http://x').searchParams.get('refresh') === '1') { clearReasoningCache(); clearVisionCache() }
      return { ok: true, list: await listModels() }
    } catch (error) {
      return { ok: false, message: error.message, list: [] }
    }
  })
  route('/model/ping', async (req) => {
    const b = await readBody(req)
    const t = Date.now()
    try {
      const text = await askModel(ctx, { cfg: { model: { provider: b.provider, model: b.model } }, system: '只回复两个字：在呢', text: '在吗', maxTokens: 800 })
      return { ok: true, ms: Date.now() - t, text: text.slice(0, 40) }
    } catch (error) {
      return { ok: false, ms: Date.now() - t, message: error.message }
    }
  })

  // 形象图
  // 头像：自定义的放在数据目录（重装插件不丢），没有就用插件自带的大肥鱼
  const AVATAR = () => dataDir('avatar.img')
  const avatarInfo = () => {
    try { return { custom: true, at: statSync(AVATAR()).mtimeMs } } catch (error) { return { custom: false, at: 0 } }
  }
  route('/avatar', async (req, res) => {
    if (existsSync(AVATAR())) {
      const buf = readFileSync(AVATAR())
      return send(res, 200, buf, mimeOf(buf))
    }
    const p = join(ROOT, 'assets', 'dafeiyu.jpg')
    if (!existsSync(p)) return send(res, 404, '')
    send(res, 200, readFileSync(p), 'image/jpeg')
  })
  route('/avatar/upload', async (req) => {
    const b = await readBody(req)
    const buf = Buffer.from(String(b.data || '').replace(/^data:[^,]+,/, ''), 'base64')
    if (!buf.length || buf.length > 5 * 1024 * 1024) return { ok: false, message: '图片太大（最多 5MB）或是空的' }
    if (!mimeOf(buf).startsWith('image/')) return { ok: false, message: '只支持 PNG、JPG、GIF、WebP 图片' }
    ensureDir(dataDir())
    writeFileSync(AVATAR(), buf)
    log.info('换了面板头像')
    return { ok: true, message: '头像换好了', avatar: avatarInfo() }
  })
  route('/avatar/reset', async () => {
    try { unlinkSync(AVATAR()) } catch (error) {}
    return { ok: true, message: '恢复成默认头像了', avatar: avatarInfo() }
  })
  route('/avatar/sync-qq', async () => {
    const buf = existsSync(AVATAR()) ? readFileSync(AVATAR()) : readFileSync(join(ROOT, 'assets', 'dafeiyu.jpg'))
    try {
      await onebot.call('set_qq_avatar', { file: 'base64://' + buf.toString('base64') })
      return { ok: true, message: '已经设成机器人号的 QQ 头像' }
    } catch (error) {
      return { ok: false, message: 'QQ 头像没换成：' + error.message }
    }
  })

  const buildId = PKG.buildId || 'aurabot-runtime-integrity-001-rc1'
  const memTarget = cfg.memory?.coreUrl || 'UNCONFIGURED'
  log.info(`[FINGERPRINT] plugin_version=${VERSION} build_id=${buildId} plugin_path=${ROOT} workspace_dir=${workspaceDirOf(cfg)} memory_core_target=${memTarget}`)
  log.info(`Aurabot v${VERSION} 已加载｜总开关 ${cfg.enabled ? '开' : '关'}｜试运行 ${cfg.dryRun ? '开' : '关'}｜工作区 ${workspaceDirOf(cfg)}`)

  const apiInstance = {
    hub, onebot, snowluma, getConfig, setConfig, updateCoreConfig: updateCoreBusinessConfig, logger, modules: mods, bridge, ready: booted,
    get stickers() { return use('stickers') },
    get qzone() { return use('diary') },
    get mood() { return use('mood') },
    get memory() { return use('memory') },
  }
  try { ctx.provide?.('aurabot', apiInstance) } catch {}
  return apiInstance
}
