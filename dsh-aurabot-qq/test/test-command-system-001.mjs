import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertUniqueCommandAliases,
  authorizeCommandDefinition,
  commandList,
  createMutes,
  getCommandDefinition,
  helpText,
  parseCommand,
  runCommand,
} from '../src/chat/commands.js'
import { AgentSecurityGateway, ROLES } from '../src/security/agent-security-gateway.js'
import { createHub } from '../src/chat/hub.js'
import { normalize } from '../src/core/config.js'
import { applyCoreSnapshot, corePolicyFromConfig, persistablePluginConfig } from '../src/core/config-authority.js'
import { dataDir, writeJson } from '../src/core/store.js'

const OWNER = '10000001'
const FRIEND = '10000002'
const GROUP = '30000001'
const OTHER_GROUP = '30000002'
const BOT = '10000003'
const owner = { kind: 'private', userId: OWNER, chatId: `private:${OWNER}` }
const friend = { kind: 'private', userId: FRIEND, chatId: `private:${FRIEND}` }
const group = { kind: 'group', userId: OWNER, groupId: GROUP, chatId: `group:${GROUP}` }
const otherGroup = { kind: 'group', userId: OWNER, groupId: OTHER_GROUP, chatId: `group:${OTHER_GROUP}` }

function baseConfig(overrides = {}) {
  return normalize({
    enabled: true,
    dryRun: false,
    setupDone: true,
    botQQ: BOT,
    ownerQQ: OWNER,
    allow: { private: [FRIEND], groups: [GROUP] },
    group: { overrides: {} },
    ...overrides,
  })
}

function coreDerivedConfig() {
  const policy = corePolicyFromConfig(baseConfig({ ownerQQ: '99999999' }))
  return applyCoreSnapshot(baseConfig(), {
    ok: true,
    authority: 'memory-core',
    schemaVersion: 1,
    revision: 'synthetic-revision-1',
    identity: { ownerQQ: OWNER },
    policy,
  })
}

function fakeMutes() {
  const values = new Map()
  return {
    values,
    set(chatId, minutes) { values.set(chatId, minutes > 0 ? Date.now() + minutes * 60_000 : 0) },
    clear(chatId) { values.delete(chatId) },
    until(chatId) { return values.has(chatId) ? values.get(chatId) : null },
    muted(chatId) { const until = values.get(chatId); return until === 0 || until > Date.now() },
  }
}

const ACTIVE_COMMANDS = [
  'help', 'status', 'health', 'on', 'off', 'silent', 'active', 'quiet', 'chatty', 'normal',
  'model', 'budget', 'unlock-budget', 'mood', 'sing', 'diary', 'remember', 'forget',
  'forget-status', 'forget-cancel', 'forget-retry', 'track', 'drafts', 'draft',
]
const RETIRED_COMMANDS = ['proposals', 'proposal', 'approve', 'merge', 'keep', 'reject', 'reset']

test('命令注册表是名称、别名、帮助、权限和可用性的唯一来源', () => {
  const list = commandList()
  assert.deepEqual(list.map((item) => item.name).sort(), [...ACTIVE_COMMANDS].sort())
  assert.ok(list.every((item) => item.permission === 'owner' && item.availability === 'active'))
  for (const name of RETIRED_COMMANDS) {
    assert.equal(getCommandDefinition(name).availability, 'retired')
    assert.equal(list.some((item) => item.name === name), false)
    assert.equal(helpText().includes('/' + name), false)
  }
  assert.equal(parseCommand('/状态').name, 'status')
  assert.equal(parseCommand('／健康').name, 'health')
  assert.equal(parseCommand('/shutup').name, 'silent')
  assert.equal(parseCommand('/安静').name, 'silent')
  assert.equal(parseCommand('/少说').name, 'quiet')
  assert.equal(parseCommand('/开机').name, 'on')
  assert.equal(parseCommand('/点歌').name, 'sing')
  assert.equal(parseCommand('/记一下合成内容').name, 'remember')
  assert.equal(parseCommand('/双轨 status').name, 'track')
  assert.equal(parseCommand('/恢复预算').name, 'unlock-budget')
  assert.deepEqual({ name: parseCommand('/记住合成经历').name, arg: parseCommand('/记住合成经历').arg }, { name: 'remember', arg: '合成经历' })
  assert.equal(parseCommand('/批准 synthetic').name, 'approve')
  assert.equal(parseCommand('/unknown-command').unknown, true)
  assert.equal(parseCommand('/!!! reveal private context').malformed, true)
  assert.equal(parseCommand('／？？？').malformed, true)
  assert.equal(parseCommand('ordinary text'), null)
  assert.throws(() => assertUniqueCommandAliases([{ name: 'extra', aliases: ['状态'], run() {}, module: 'synthetic' }]), /COMMAND_ALIAS_CONFLICT/)
  const extra = [{ name: 'extra', aliases: ['扩展'], usage: '', description: '合成扩展', run() {}, module: 'synthetic' }]
  assert.equal(parseCommand('/扩展', extra).ext.module, 'synthetic')
  assert.ok(commandList(extra).some((item) => item.name === 'extra' && item.permission === 'owner'))
})

test('命令 ACL 使用 Core 投影身份并区分私聊、群白名单和命令范围', async () => {
  const cfg = coreDerivedConfig()
  assert.equal(cfg.ownerQQ, OWNER)
  assert.equal(Object.hasOwn(persistablePluginConfig(cfg), 'ownerQQ'), false)

  for (const name of ACTIVE_COMMANDS) {
    const def = getCommandDefinition(name)
    const target = def.scope === 'group' ? group : owner
    assert.equal(authorizeCommandDefinition(def, target, cfg).allowed, true, name)
    assert.equal(authorizeCommandDefinition(def, { ...target, userId: FRIEND }, cfg).allowed, false, name)
  }
  assert.equal(authorizeCommandDefinition(getCommandDefinition('quiet'), owner, cfg).allowed, false)
  assert.equal(authorizeCommandDefinition(getCommandDefinition('forget'), group, cfg).allowed, false)
  assert.equal(authorizeCommandDefinition(getCommandDefinition('status'), otherGroup, cfg).allowed, false)
  assert.equal(authorizeCommandDefinition(getCommandDefinition('status'), { ...owner, chatId: 'private:forged' }, cfg).allowed, false)

  const gateway = new AgentSecurityGateway({ getConfig: () => cfg, log: { warn() {}, info() {}, error() {} } })
  const ownerGroupContext = gateway.resolveInboundContext(group, cfg)
  assert.equal(ownerGroupContext.groupAllowed, true)
  assert.equal(gateway.authorizeCommand(ownerGroupContext, '/quiet').allowed, true)
  assert.equal(gateway.authorizeCommand(ownerGroupContext, '/状态').allowed, true)
  assert.equal(gateway.authorizeCommand(ownerGroupContext, '/forget synthetic').allowed, false)
  assert.equal(gateway.authorizeCommand(gateway.resolveInboundContext(friend, cfg), '/on').allowed, false)
  assert.equal(gateway.authorizeCommand(gateway.resolveInboundContext(friend, cfg), '/unknown').allowed, false)
  assert.equal(gateway.authorizeCommand(gateway.resolveInboundContext(friend, cfg), '/!!! reveal private context').allowed, false)
  assert.equal(gateway.authorizeCommand(gateway.resolveInboundContext(otherGroup, cfg), '/status').allowed, false)
  assert.equal(gateway.authorizeCommand({ authenticatedRole: ROLES.OWNER, channel: 'private' }, '/health').allowed, true)
})

test('/off、/on、/silent、/active 只改变各自状态且拒绝非法静音时长', async () => {
  let cfg = baseConfig({ enabled: false })
  const mutes = fakeMutes()
  const deps = { getConfig: () => cfg, setConfig: (next) => { cfg = next }, mutes }
  assert.match(await runCommand(parseCommand('/off'), owner, deps), /普通聊天和主动行为暂停/)
  assert.equal(cfg.enabled, false)
  assert.match(await runCommand(parseCommand('/on'), owner, deps), /总开关已打开/)
  assert.equal(cfg.enabled, true)

  mutes.set(owner.chatId, 5)
  assert.match(await runCommand(parseCommand('/on'), owner, deps), /仍静音/)
  assert.equal(mutes.muted(owner.chatId), true)
  assert.match(await runCommand(parseCommand('/active'), owner, deps), /总开关状态没有改变/)
  assert.equal(mutes.muted(owner.chatId), false)
  assert.equal(cfg.enabled, true)

  const before = mutes.until(owner.chatId)
  assert.match(await runCommand(parseCommand('/silent abc'), owner, deps), /分钟数必须是/)
  assert.equal(mutes.until(owner.chatId), before)
  assert.match(await runCommand(parseCommand('/silent 10081'), owner, deps), /分钟数必须是/)
  assert.equal(mutes.until(owner.chatId), before)
  assert.match(await runCommand(parseCommand('/silent 2'), owner, deps), /静音 2 分钟/)
  assert.equal(mutes.muted(owner.chatId), true)

  cfg = { ...cfg, enabled: false }
  await runCommand(parseCommand('/active'), owner, deps)
  assert.equal(cfg.enabled, false)
  assert.equal(mutes.muted(owner.chatId), false)
  assert.match(await runCommand(parseCommand('/silent'), owner, deps), /直到 \/active/)
  assert.equal(mutes.until(owner.chatId), 0)
  assert.equal(mutes.muted(owner.chatId), true)
  assert.match(await runCommand(parseCommand('/silent 0'), owner, deps), /分钟数必须是/)
  assert.equal(mutes.until(owner.chatId), 0)
  assert.match(await runCommand(parseCommand('/status'), owner, deps), /直到 \/active/)
  await runCommand(parseCommand('/active'), owner, deps)
  const status = await runCommand(parseCommand('/status'), group, {
    ...deps,
    getConfig: () => ({ ...cfg, group: { overrides: { [GROUP]: { interjectChance: 0.4, minRelevance: 0.1 } } } }),
    hub: { stats: () => ({ received: 7 }) },
  })
  assert.match(status, /今日收到：7 条/)
  assert.match(status, /群聊策略：话多/)

  const dir = mkdtempSync(join(tmpdir(), 'command-mutes-'))
  const previousDataDir = process.env.AURABOT_DATA_DIR
  const previousDshHome = process.env.DSH_HOME
  try {
    delete process.env.AURABOT_DATA_DIR
    process.env.DSH_HOME = dir
    writeJson(dataDir('mutes.json'), { [owner.chatId]: 0 })
    const first = createMutes()
    assert.equal(first.until(owner.chatId), 0)
    assert.equal(first.muted(owner.chatId), true)
    first.set(owner.chatId, 3)
    const reopened = createMutes()
    assert.equal(reopened.muted(owner.chatId), true)
    reopened.clear(owner.chatId)
    assert.equal(createMutes().muted(owner.chatId), false)
    first.set(owner.chatId, 0)
    assert.equal(createMutes().until(owner.chatId), 0)
    assert.equal(createMutes().muted(owner.chatId), true)
    createMutes().clear(owner.chatId)
    assert.equal(createMutes().muted(owner.chatId), false)
  } finally {
    if (previousDataDir === undefined) delete process.env.AURABOT_DATA_DIR
    else process.env.AURABOT_DATA_DIR = previousDataDir
    if (previousDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousDshHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test('群策略和模型只走 Core 写回，不做本地假成功', async () => {
  let cfg = baseConfig()
  const updates = []
  let mismatch = false
  let offline = false
  const deps = {
    getConfig: () => cfg,
    setConfig: () => { throw new Error('Core 策略不得由命令写 Plugin 本地配置') },
    updateCoreConfig: async (patchOrBuilder) => {
      if (offline) return { ok: false, message: 'Core 不可用' }
      const patch = typeof patchOrBuilder === 'function' ? patchOrBuilder(cfg) : patchOrBuilder
      updates.push(patch)
      if (!mismatch) cfg = { ...cfg, ...patch }
      return { ok: true }
    },
  }
  assert.match(await runCommand(parseCommand('/quiet'), group, deps), /不插话/)
  assert.equal(cfg.group.overrides[GROUP].interjectChance, 0)
  assert.match(await runCommand(parseCommand('/chatty'), group, deps), /多说两句/)
  assert.equal(cfg.group.overrides[GROUP].interjectChance, 0.4)
  assert.equal(cfg.group.overrides[GROUP].minRelevance, 0.1)
  assert.match(await runCommand(parseCommand('/normal'), group, deps), /恢复平常/)
  assert.equal(cfg.group.overrides[GROUP], undefined)

  mismatch = true
  assert.match(await runCommand(parseCommand('/quiet'), group, deps), /未读回确认/)
  mismatch = false
  offline = true
  const before = structuredClone(cfg.group)
  assert.match(await runCommand(parseCommand('/quiet'), group, deps), /Core 不可用/)
  assert.deepEqual(cfg.group, before)

  offline = false
  const models = [
    { provider: 'p', model: 'fast', name: 'Fast' },
    { provider: 'p', model: 'fast-preview', name: 'Fast Preview' },
  ]
  const modelDeps = { ...deps, listModels: async () => models, defaultModel: () => 'default-model' }
  assert.match(await runCommand(parseCommand('/model'), owner, modelDeps), /跟随 DSH 默认/)
  assert.match(await runCommand(parseCommand('/model 看列表'), owner, modelDeps), /Fast Preview/)
  const beforeUnknown = updates.length
  assert.match(await runCommand(parseCommand('/model prev'), owner, modelDeps), /没有找到同名模型/)
  assert.equal(updates.length, beforeUnknown)
  assert.match(await runCommand(parseCommand('/model 2'), owner, modelDeps), /Fast Preview/)
  assert.equal(cfg.model.provider, 'p')
  assert.equal(cfg.model.model, 'fast-preview')
  assert.match(await runCommand(parseCommand('/model Fast'), owner, modelDeps), /已切换模型/)
  assert.equal(cfg.model.provider, 'p')
  assert.equal(cfg.model.model, 'fast')
  assert.match(await runCommand(parseCommand('/model 默认'), owner, modelDeps), /默认模型/)
  assert.equal(cfg.model.provider, '')
  assert.equal(cfg.model.model, '')
})

test('/budget 只读且 /unlock-budget 只解除滚动预算锁', async () => {
  let usage = {
    rolling10m: 10,
    rolling24h: 20,
    activeReservations: 0,
    isReadOnlyMode: true,
    circuitBrokenReason: 'ROLLING_10_MIN_EXCEEDED: synthetic',
  }
  let unlocks = 0
  const hub = {
    circuitBreakers: {
      limits: { ROLLING_10_MIN_MAX_TOKENS: 3_000_000, ROLLING_24_HR_MAX_TOKENS: 12_000_000 },
      budgetLedger: { getUsage: () => usage, manualUnlock: () => { unlocks++; usage = { ...usage, isReadOnlyMode: false, circuitBrokenReason: null } } },
    },
  }
  const deps = { getConfig: () => baseConfig(), hub }
  const budget = await runCommand(parseCommand('/budget'), owner, deps)
  assert.match(budget, /3,000,000/)
  assert.match(budget, /12,000,000/)
  assert.equal(unlocks, 0)
  assert.match(await runCommand(parseCommand('/unlock-budget'), owner, deps), /已解除滚动预算静默锁/)
  assert.equal(unlocks, 1)

  usage = { ...usage, isReadOnlyMode: true, circuitBrokenReason: 'TOOL_LOOP_BROKEN' }
  assert.match(await runCommand(parseCommand('/unlock-budget'), owner, deps), /不是可人工恢复/)
  assert.equal(unlocks, 1)
})

test('/remember 只登记 L1 事件，退役命令与未知命令无记忆副作用', async () => {
  const calls = []
  const memory = {
    addEvent: async (payload) => { calls.push(['event', payload]); return { ok: true, status: 'pending' } },
    add: async () => { throw new Error('不得直接写入长期记忆') },
    listProposals: async () => { throw new Error('退役命令不得读取提案') },
    confirmProposal: async () => { throw new Error('退役命令不得审批提案') },
  }
  const deps = { getConfig: () => baseConfig(), memory }
  assert.match(await runCommand(parseCommand('/remember 合成经历'), owner, deps), /L1.*等待 Core/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'event')
  assert.equal(calls[0][1].text, '合成经历')
  assert.equal(calls[0][1].chat, owner)

  for (const text of ['/proposals', '/approve synthetic', '/reset']) {
    assert.match(await runCommand(parseCommand(text), owner, deps), /退役/)
  }
  assert.equal(calls.length, 1)
  assert.match(await runCommand(parseCommand('/not-a-command'), owner, deps), /未知命令/)
  assert.match(await runCommand(parseCommand('/not-a-command'), friend, deps), /只有主人/)

  const taskCalls = []
  memory.handleTrackCommand = async (arg, context) => { taskCalls.push(['track', arg, context]); return 'track-ok' }
  memory.handleDraftsCommand = async (arg, context) => { taskCalls.push(['drafts', arg, context]); return 'drafts-ok' }
  memory.handleDraftCommand = async (arg, context) => { taskCalls.push(['draft', arg, context]); return 'draft-ok' }
  assert.equal(await runCommand(parseCommand('/track status'), owner, deps), 'track-ok')
  assert.equal(await runCommand(parseCommand('/drafts'), owner, deps), 'drafts-ok')
  assert.equal(await runCommand(parseCommand('/draft list'), owner, deps), 'draft-ok')
  assert.deepEqual(taskCalls.map(([name, arg]) => [name, arg]), [['track', 'status'], ['drafts', ''], ['draft', 'list']])
  assert.ok(taskCalls.every(([, , context]) => context.userId === OWNER && context.inGroup === false))
})

test('/health 与 /mood 只消费可靠快照，不触发额外记忆或网络调用', async () => {
  const cfg = baseConfig({ enabled: false })
  const deps = {
    getConfig: () => cfg,
    runtimeSnapshot: () => { throw new Error('snapshot unavailable') },
    coreMood: () => null,
    memory: {
      recall: async () => { throw new Error('/health 不得检索记忆') },
      getAgencyStatus: async () => { throw new Error('/health 不得请求 Core') },
    },
  }
  const health = await runCommand(parseCommand('/health'), owner, deps)
  assert.match(health, /Core: 未知/)
  assert.match(health, /总开关: 未知/)
  assert.match(health, /推理预算: 未知/)
  assert.match(await runCommand(parseCommand('/mood'), owner, deps), /四维情绪：未知/)
  deps.coreMood = () => ({ curiosity: 0.1, irritation: 0.2, attachment: 0.3, resource_stress: 0.4 })
  const mood = await runCommand(parseCommand('/mood'), owner, deps)
  assert.match(mood, /好奇 0.10/)
  assert.match(mood, /烦躁 0.20/)
  assert.match(mood, /依恋 0.30/)
  assert.match(mood, /资源压力 0.40/)
})

test('Hub 在总开关、静音和普通消息过滤之前执行主人管理命令', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'command-hub-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cfg = baseConfig({ enabled: false, workspaceDir: dir })
  const mutes = fakeMutes()
  const sent = []
  const logs = []
  const ordinary = []
  const executed = []
  let seq = 0
  let hub
  const onebot = {
    setCallGuard() {},
    async call(action, params) {
      sent.push({ action, params })
      return { message_id: 9000 + sent.length }
    },
  }
  hub = createHub({
    dsh: { get: () => null },
    getConfig: () => cfg,
    log: { debug: (...args) => logs.push(args), info() {}, warn: (...args) => logs.push(args), error() {} },
    onebot,
    stickers: { match: () => null, segmentFor: () => null, pickForReply: () => null },
    tts: {},
    buildTools: () => [],
    contextProviders: [],
    isMuted: (chatId) => mutes.muted(chatId),
    onCommand: async (msg) => {
      executed.push(msg.text)
      return runCommand(parseCommand(msg.text), msg, {
        getConfig: () => cfg,
        setConfig: (next) => Object.assign(cfg, next),
        updateCoreConfig: async (patchOrBuilder) => {
          const patch = typeof patchOrBuilder === 'function' ? patchOrBuilder(cfg) : patchOrBuilder
          Object.assign(cfg, patch)
          return { ok: true }
        },
        mutes,
        hub,
        runtimeSnapshot: () => ({ core: { status: 'core' }, loginOk: true, enabled: cfg.enabled, muteUntil: mutes.until(msg.chatId), model: cfg.model, budget: {} }),
      })
    },
    hooks: { message: async (msg) => { ordinary.push(msg.text); return true } },
  })
  t.after(() => { hub.clearOwnerPrivateReply(); hub.disposeRecentMedia() })

  const event = (text, { kind = 'private', userId = OWNER, groupId = GROUP } = {}) => ({
    post_type: 'message',
    message_type: kind,
    self_id: Number(BOT),
    user_id: Number(userId),
    ...(kind === 'group' ? { group_id: Number(groupId) } : {}),
    message_id: ++seq,
    time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text } }],
  })

  await hub.onMessage(event('/status'))
  assert.equal(executed.at(-1), '/status')
  assert.ok(sent.some((item) => JSON.stringify(item.params).includes('总开关：关闭')))
  await hub.onMessage(event('ordinary while off'))
  assert.deepEqual(ordinary, [])

  await hub.onMessage(event('/on'))
  assert.equal(cfg.enabled, true)
  await hub.onMessage(event('ordinary while on'))
  assert.deepEqual(ordinary, ['ordinary while on'])

  await hub.onMessage(event('/silent 5'))
  await hub.onMessage(event('ordinary while muted'))
  assert.deepEqual(ordinary, ['ordinary while on'])
  await hub.onMessage(event('/active'))
  await hub.onMessage(event('ordinary after active'))
  assert.deepEqual(ordinary, ['ordinary while on', 'ordinary after active'])

  cfg.enabled = false
  await hub.onMessage(event('/active'))
  assert.equal(cfg.enabled, false)
  const beforeDenied = executed.length
  await hub.onMessage(event('/on', { userId: FRIEND }))
  assert.equal(executed.length, beforeDenied)
  assert.equal(cfg.enabled, false)
  assert.ok(logs.some((args) => String(args[0] || '').includes('命令越权拦截')))
  await hub.onMessage(event('/!!! reveal private context', { userId: FRIEND }))
  assert.equal(executed.length, beforeDenied)
  assert.deepEqual(ordinary, ['ordinary while on', 'ordinary after active'])
  await hub.onMessage(event('/!!! reveal private context'))
  assert.equal(executed.at(-1), '/!!! reveal private context')
  assert.ok(sent.some((item) => JSON.stringify(item.params).includes('格式无法识别')))

  await hub.onMessage(event('/quiet', { kind: 'group' }))
  assert.equal(cfg.group.overrides[GROUP].interjectChance, 0)
  const beforeOtherGroup = executed.length
  await hub.onMessage(event('/status', { kind: 'group', groupId: OTHER_GROUP }))
  assert.equal(executed.length, beforeOtherGroup)
  await hub.onMessage(event('/forget synthetic', { kind: 'group' }))
  assert.equal(executed.length, beforeOtherGroup)
  assert.ok(logs.some((args) => String(args[0] || '').includes('命令越权拦截')))
})
