import { dataDir, readJson, writeJson } from '../core/store.js'
import { isRollingBudgetReason } from '../security/llm-circuit-breakers.js'

const CATEGORY_ORDER = ['system', 'chat', 'group', 'model', 'memory', 'task', 'life']
const CATEGORY_LABELS = {
  system: '系统', chat: '聊天', group: '群聊', model: '模型与预算',
  memory: '记忆', task: '任务与草稿', life: '生活',
}

const COMMAND_DEFINITIONS = [
  { name: 'help', aliases: ['帮助', '命令', 'h'], usage: '', description: '查看可用命令', category: 'system', permission: 'owner', scope: 'any', availability: 'active', handler: 'help' },
  { name: 'status', aliases: ['状态'], usage: '', description: '查看当前运行状态', category: 'system', permission: 'owner', scope: 'any', availability: 'active', handler: 'status' },
  { name: 'health', aliases: ['健康'], usage: '', description: '查看只读健康快照，未知数据会明确标注', category: 'system', permission: 'owner', scope: 'any', availability: 'active', handler: 'health' },
  { name: 'on', aliases: ['上线', '开机'], usage: '', description: '打开总开关，不解除静音', category: 'chat', permission: 'owner', scope: 'any', availability: 'active', handler: 'on' },
  { name: 'off', aliases: ['下线', '关机'], usage: '', description: '关闭普通聊天和主动行为，保留主人管理命令', category: 'chat', permission: 'owner', scope: 'any', availability: 'active', handler: 'off' },
  { name: 'silent', aliases: ['闭嘴', '安静', '静音', 'shutup', 'mute'], usage: '[分钟]', description: '当前聊天静音；省略分钟数直到 /active', category: 'chat', permission: 'owner', scope: 'any', availability: 'active', handler: 'silent' },
  { name: 'active', aliases: ['说话', '醒醒', '解除静音', '取消闭嘴', 'unmute'], usage: '', description: '解除当前聊天静音，不改变总开关', category: 'chat', permission: 'owner', scope: 'any', availability: 'active', handler: 'active' },
  { name: 'quiet', aliases: ['少说', '话少', '别插话'], usage: '', description: '当前群不插话', category: 'group', permission: 'owner', scope: 'group', availability: 'active', handler: 'quiet' },
  { name: 'chatty', aliases: ['多说', '话多', '话痨'], usage: '', description: '当前群多说两句', category: 'group', permission: 'owner', scope: 'group', availability: 'active', handler: 'chatty' },
  { name: 'normal', aliases: ['正常'], usage: '', description: '当前群恢复默认插话策略', category: 'group', permission: 'owner', scope: 'group', availability: 'active', handler: 'normal' },
  { name: 'model', aliases: ['模型', '换模型'], usage: '[看列表|序号|完整名称|默认]', description: '查看或切换 Core 管理的模型', category: 'model', permission: 'owner', scope: 'any', availability: 'active', handler: 'model' },
  { name: 'budget', aliases: ['预算', '推理预算'], usage: '', description: '只读查看推理预算和静默状态', category: 'model', permission: 'owner', scope: 'any', availability: 'active', handler: 'budget' },
  { name: 'unlock-budget', aliases: ['解锁预算', '恢复预算'], usage: '', description: '仅解除可人工恢复的滚动预算静默锁', category: 'model', permission: 'owner', scope: 'any', availability: 'active', handler: 'unlock-budget' },
  { name: 'mood', aliases: ['心情'], usage: '', description: '查看 Core 四维情绪快照', category: 'system', permission: 'owner', scope: 'any', availability: 'active', handler: 'mood' },
  { name: 'sing', aliases: ['唱歌', '唱', '点歌', '翻唱'], usage: '<歌名>', description: '唱一首歌', category: 'life', permission: 'owner', scope: 'any', availability: 'active', handler: 'sing' },
  { name: 'diary', aliases: ['日记'], usage: '', description: '马上写一篇空间日记', category: 'life', permission: 'owner', scope: 'any', availability: 'active', handler: 'diary' },
  { name: 'remember', aliases: ['记住', '记一下'], usage: '<内容>', description: '登记一条 L1 经历事件，不自动写入长期记忆', category: 'memory', permission: 'owner', scope: 'any', availability: 'active', handler: 'remember' },
  { name: 'forget', aliases: ['遗忘'], usage: '<memoryId>', description: '登记记忆删除意图', category: 'memory', permission: 'owner', scope: 'private', availability: 'active', handler: 'forget' },
  { name: 'forget-status', aliases: ['遗忘状态'], usage: '', description: '查看未完成的删除事件和隐私屏障', category: 'memory', permission: 'owner', scope: 'private', availability: 'active', handler: 'forget-status' },
  { name: 'forget-cancel', aliases: ['取消遗忘'], usage: '<eventId>', description: '取消尚未执行的删除意图', category: 'memory', permission: 'owner', scope: 'private', availability: 'active', handler: 'forget-cancel' },
  { name: 'forget-retry', aliases: ['重试遗忘'], usage: '[eventId]', description: '幂等重试删除并核对墓碑回执', category: 'memory', permission: 'owner', scope: 'private', availability: 'active', handler: 'forget-retry' },
  { name: 'track', aliases: ['追踪', '双轨', '轨道', '任务'], usage: '[status|goals|create|run|pause|resume|cancel|life ...]', description: '查看或操作 Core 双轨任务', category: 'task', permission: 'owner', scope: 'private', availability: 'active', handler: 'track' },
  { name: 'drafts', aliases: ['草稿', '草稿箱', '探索草稿'], usage: '', description: '查看 Core 探索草稿', category: 'task', permission: 'owner', scope: 'private', availability: 'active', handler: 'drafts' },
  { name: 'draft', aliases: ['草稿详情', '草稿操作'], usage: '<list|show|adopt|reject ...>', description: '查看或裁定 Core 探索草稿', category: 'task', permission: 'owner', scope: 'private', availability: 'active', handler: 'draft' },
]

const RETIRED_COMMAND_DEFINITIONS = [
  { name: 'proposals', aliases: ['提案', '待审', '候选'], usage: '', description: '已退役', category: 'memory', permission: 'owner', scope: 'any', availability: 'retired', handler: 'retired', retirement: '手动记忆提案审批命令已退役；Core 中的历史提案和 API 均保留。' },
  { name: 'proposal', aliases: ['提案详情'], usage: '', description: '已退役', category: 'memory', permission: 'owner', scope: 'any', availability: 'retired', handler: 'retired', retirement: '手动记忆提案审批命令已退役；Core 中的历史提案和 API 均保留。' },
  { name: 'approve', aliases: ['批准', '审批', '通过'], usage: '', description: '已退役', category: 'memory', permission: 'owner', scope: 'any', availability: 'retired', handler: 'retired', retirement: '手动记忆提案审批命令已退役；Core 中的历史提案和 API 均保留。' },
  { name: 'merge', aliases: ['合并'], usage: '', description: '已退役', category: 'memory', permission: 'owner', scope: 'any', availability: 'retired', handler: 'retired', retirement: '手动记忆提案审批命令已退役；Core 中的历史提案和 API 均保留。' },
  { name: 'keep', aliases: ['保留'], usage: '', description: '已退役', category: 'memory', permission: 'owner', scope: 'any', availability: 'retired', handler: 'retired', retirement: '手动记忆提案审批命令已退役；Core 中的历史提案和 API 均保留。' },
  { name: 'reject', aliases: ['拒绝', '否决'], usage: '', description: '已退役', category: 'memory', permission: 'owner', scope: 'any', availability: 'retired', handler: 'retired', retirement: '手动记忆提案审批命令已退役；Core 中的历史提案和 API 均保留。' },
  { name: 'reset', aliases: ['重开', '重置'], usage: '', description: '已退役', category: 'system', permission: 'owner', scope: 'any', availability: 'retired', handler: 'retired', retirement: '/reset 已从 QQ 命令系统退役；现有会话历史未被删除。' },
]

function namesOf(def) {
  return [def.name, ...(def.aliases || [])].map((name) => String(name).toLowerCase())
}

function buildCommandMap(extra = []) {
  const map = new Map()
  for (const def of [...COMMAND_DEFINITIONS, ...RETIRED_COMMAND_DEFINITIONS, ...extra]) {
    for (const name of namesOf(def)) {
      if (map.has(name)) throw new Error(`[COMMAND_ALIAS_CONFLICT] /${name}`)
      map.set(name, def)
    }
  }
  return map
}

export function assertUniqueCommandAliases(extra = []) {
  buildCommandMap(extra)
  return true
}

export function getCommandDefinition(name, extra = []) {
  return buildCommandMap(extra).get(String(name || '').toLowerCase()) || null
}

export function parseCommand(text, extra = []) {
  const source = String(text || '').trim()
  if (!/^[/／]/.test(source)) return null
  const m = source.match(/^[/／]\s*([A-Za-z0-9一-龥_-]+)\s*([\s\S]*)$/)
  if (!m) return { name: 'unknown', arg: '', unknown: true, malformed: true }
  const word = m[1].toLowerCase()
  const map = buildCommandMap(extra)
  const exact = map.get(word)
  if (exact) return { name: exact.name, arg: m[2].trim(), ext: exact.module ? exact : undefined }
  const prefix = [...map.keys()].filter((key) => /[一-龥]/.test(key) && word.startsWith(key)).sort((a, b) => b.length - a.length)[0]
  if (prefix) {
    const def = map.get(prefix)
    return { name: def.name, arg: (m[1].slice(prefix.length) + ' ' + m[2]).trim(), ext: def.module ? def : undefined }
  }
  return { name: word, arg: m[2].trim(), unknown: true }
}

export function commandList(extra = []) {
  assertUniqueCommandAliases(extra)
  return [...COMMAND_DEFINITIONS, ...extra]
    .filter((def) => def.availability !== 'retired' && def.availability !== 'disabled' && !def.hidden)
    .map((def) => ({
      name: def.name,
      aliases: [...(def.aliases || [])],
      desc: def.description,
      description: def.description,
      usage: def.usage || '',
      category: def.category || 'extension',
      permission: def.permission || 'owner',
      scope: def.scope || 'any',
      availability: def.availability || 'active',
      handler: def.handler || 'extension',
    }))
}

export function helpText(extra = []) {
  const groups = new Map()
  for (const def of commandList(extra)) {
    const category = CATEGORY_ORDER.includes(def.category) ? def.category : 'extension'
    if (!groups.has(category)) groups.set(category, [])
    groups.get(category).push(def)
  }
  const lines = ['可用命令（仅主人可用）']
  for (const category of [...CATEGORY_ORDER, 'extension']) {
    const items = groups.get(category)
    if (!items?.length) continue
    lines.push('', CATEGORY_LABELS[category] || '扩展')
    for (const def of items) {
      const aliases = def.aliases.length ? `（${def.aliases.map((a) => '/' + a).join('、')}）` : ''
      const usage = def.usage ? ` ${def.usage}` : ''
      lines.push(`/${def.name}${usage} — ${def.description}${aliases}`)
    }
  }
  return lines.join('\n')
}

function validCommandMessage(msg) {
  if (!msg || (msg.kind !== 'private' && msg.kind !== 'group')) return false
  const userId = String(msg.userId || '')
  const chatId = String(msg.chatId || '')
  if (!userId || !chatId) return false
  if (msg.kind === 'private') return chatId === `private:${userId}`
  const groupId = String(msg.groupId || '')
  return Boolean(groupId) && chatId === `group:${groupId}`
}

function commandScopeError(def, msg) {
  if (def.scope === 'private' && msg.kind !== 'private') {
    return def.name === 'forget-retry' ? '重试删除只接受主人私聊。' : '这个命令只接受主人私聊。'
  }
  if (def.scope === 'group' && msg.kind !== 'group') return '这个命令只能在白名单群里使用。'
  return null
}

export function authorizeCommandDefinition(def, msg, cfg) {
  if (!validCommandMessage(msg)) return { allowed: false, reason: '命令来源无效，已拒绝。' }
  const scopeError = commandScopeError(def, msg)
  if (scopeError) return { allowed: false, reason: scopeError }
  if (String(msg.userId) !== String(cfg?.ownerQQ || '')) {
    const reason = def.scope === 'private' ? commandScopeError(def, { ...msg, kind: 'group' }) : null
    return { allowed: false, reason: reason || '只有主人能使用命令。' }
  }
  if (msg.kind === 'group' && !cfg?.allow?.groups?.includes(String(msg.groupId))) {
    return { allowed: false, reason: '这个群没有开放命令权限。' }
  }
  return { allowed: true }
}

export function authorizeCommandContext(def, context = {}) {
  const msg = {
    kind: context.channel === 'group' ? 'group' : context.channel === 'private' ? 'private' : '',
    userId: context.userId || context.requesterId,
    chatId: context.chatId,
    groupId: context.groupId,
  }
  const hasBoundary = context.userId !== undefined || context.requesterId !== undefined || context.chatId !== undefined || context.groupId !== undefined
  if (hasBoundary && !validCommandMessage(msg)) return { allowed: false, reason: '命令来源无效，已拒绝。' }
  if (!context.isOwner && context.authenticatedRole !== 'owner') return { allowed: false, reason: '只有主人能使用命令。' }
  const scopeError = commandScopeError(def, msg)
  if (scopeError) return { allowed: false, reason: scopeError }
  if (msg.kind === 'group' && context.groupAllowed !== true) {
    return { allowed: false, reason: '这个群没有开放命令权限。' }
  }
  return { allowed: true }
}

export function createMutes() {
  const path = dataDir('mutes.json')
  const data = readJson(path, {})
  const save = () => writeJson(path, data)
  return {
    set(chatId, minutes) { data[chatId] = minutes > 0 ? Date.now() + minutes * 60_000 : 0; save() },
    clear(chatId) { if (chatId in data) { delete data[chatId]; save() } },
    until(chatId) { return Object.hasOwn(data, chatId) ? data[chatId] : null },
    muted(chatId, now = Date.now()) {
      if (!Object.hasOwn(data, chatId)) return false
      const until = data[chatId]
      if (until === 0 || until > now) return true
      delete data[chatId]
      save()
      return false
    },
  }
}

function tokenText(value) {
  return Number.isFinite(Number(value)) ? Math.round(Number(value)).toLocaleString('zh-CN') : '未知'
}

function stateText(value) {
  const state = String(value || '').toUpperCase()
  if (state === 'CORE' || state === 'UP' || state === 'RUNNING') return '在线'
  if (state === 'ERROR' || state === 'FAILED') return '异常'
  if (state === 'STOPPED' || state === 'DOWN') return '停止'
  return '未知'
}

function boolText(value, yes = '开启', no = '关闭') {
  return value === true ? yes : value === false ? no : '未知'
}

function muteText(until, now = Date.now()) {
  if (until === 0) return '静音中（直到 /active）'
  if (until === null || until === undefined) return until === null ? '未静音' : '未知'
  return until > now ? `静音中（${new Date(until).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} 解除）` : '未静音'
}

function mentalSnapshot(value) {
  const mental = value?.mental || value
  if (!mental || typeof mental !== 'object' || mental.coreOffline === true) return null
  const keys = ['curiosity', 'irritation', 'attachment', 'resource_stress']
  if (!keys.every((key) => Number.isFinite(Number(mental[key])))) return null
  return Object.fromEntries(keys.map((key) => [key, Number(mental[key])]))
}

function moodText(value) {
  const mental = mentalSnapshot(value)
  if (!mental) return 'Core 四维情绪：未知（无可靠快照或 Core 离线）'
  return `Core 四维情绪：好奇 ${mental.curiosity.toFixed(2)} · 烦躁 ${mental.irritation.toFixed(2)} · 依恋 ${mental.attachment.toFixed(2)} · 资源压力 ${mental.resource_stress.toFixed(2)}`
}

function healthText(snapshot = {}) {
  const core = snapshot.core || snapshot.coreState || {}
  const budget = snapshot.budget || {}
  const model = currentModelText({ model: snapshot.model }, [], snapshot.defaultModel)
  return [
    '运行状态（只读快照）',
    `• Core: ${stateText(core.status)}${core.source ? `（${core.source}）` : ''}`,
    `• QQ 网关: ${snapshot.loginOk === true ? '已登录' : snapshot.loginOk === false ? '未登录' : '未知'}`,
    `• 总开关: ${boolText(snapshot.enabled)}`,
    `• 当前聊天: ${muteText(snapshot.muteUntil)}`,
    `• 模型: ${model}`,
    `• 推理预算: ${budget.isReadOnlyMode === true ? `静默（${budget.circuitBrokenReason || '原因未知'}）` : budget.isReadOnlyMode === false ? '正常' : '未知'}`,
  ].join('\n')
}

function budgetText(cb) {
  const ledger = cb?.budgetLedger
  if (!ledger || typeof ledger.getUsage !== 'function') return '推理预算状态未知：预算账本未连接。'
  let usage
  try { usage = ledger.getUsage() } catch { return '推理预算状态未知：预算账本读取失败。' }
  if (!usage || typeof usage !== 'object') return '推理预算状态未知。'
  const limit10 = cb?.limits?.ROLLING_10_MIN_MAX_TOKENS
  const limit24 = cb?.limits?.ROLLING_24_HR_MAX_TOKENS
  const lock = usage.isReadOnlyMode === true ? `静默（${usage.circuitBrokenReason || '原因未知'}）` : usage.isReadOnlyMode === false ? '正常' : '未知'
  return [
    '推理预算（只读）',
    `• 近 10 分钟: ${tokenText(usage.rolling10m)} / ${tokenText(limit10)} tokens`,
    `• 近 24 小时: ${tokenText(usage.rolling24h)} / ${tokenText(limit24)} tokens`,
    `• 活跃预留: ${tokenText(usage.activeReservations)} tokens`,
    `• 静默状态: ${lock}`,
  ].join('\n')
}

function modelEntries(value) {
  if (Array.isArray(value)) return value.filter((item) => item && typeof item === 'object')
  if (Array.isArray(value?.models)) return value.models.filter((item) => item && typeof item === 'object')
  return []
}

function modelKey(item) {
  return item.provider && item.model ? `${item.provider}/${item.model}` : String(item.model || item.name || '')
}

function currentModelText(cfg, entries, fallback) {
  const value = cfg?.model
  const current = typeof value === 'string' ? value : value?.provider && value?.model ? modelKey(value) : ''
  if (!current || current === 'default') {
    const label = typeof fallback === 'string' ? fallback : fallback?.name || fallback?.model || ''
    return label ? `跟随 DSH 默认（${label}）` : '跟随 DSH 默认'
  }
  const match = entries.find((item) => modelKey(item) === current || item.name === current || item.model === current)
  return match ? `${match.name || match.model}（${modelKey(match)}）` : current
}

function groupPolicyText(cfg, msg) {
  if (msg.kind !== 'group') return '不适用'
  const chance = cfg?.group?.overrides?.[msg.groupId]?.interjectChance
  if (chance === 0) return '不插话'
  if (chance === 0.4) return '话多'
  return Number.isFinite(Number(chance)) && chance !== null && chance !== undefined ? `自定义（${chance}）` : '默认'
}

async function groupPreference(kind, msg, deps) {
  const { getConfig, updateCoreConfig } = deps
  if (typeof updateCoreConfig !== 'function') return 'Core 配置当前不可用，未修改本群设置。'
  let result
  try {
    result = await updateCoreConfig((cfg) => {
      const overrides = { ...(cfg.group?.overrides || {}) }
      if (kind === 'normal') delete overrides[msg.groupId]
      else if (kind === 'quiet') overrides[msg.groupId] = { ...(overrides[msg.groupId] || {}), interjectChance: 0 }
      else overrides[msg.groupId] = { ...(overrides[msg.groupId] || {}), interjectChance: 0.4, minRelevance: 0.1 }
      return { group: { ...(cfg.group || {}), overrides } }
    })
  } catch {
    return 'Core 配置保存失败，未修改本群设置。'
  }
  if (!result?.ok) return result?.message || 'Core 配置保存失败，未修改本群设置。'
  const latest = getConfig()
  const override = latest?.group?.overrides?.[msg.groupId]
  const matched = kind === 'normal'
    ? override === undefined
    : kind === 'quiet'
      ? override?.interjectChance === 0
      : override?.interjectChance === 0.4 && override?.minRelevance === 0.1
  if (!matched) return 'Core 配置已提交但未读回确认，未把它当成本次设置成功。'
  return kind === 'quiet' ? '这个群之后不插话。' : kind === 'chatty' ? '这个群之后多说两句。' : '这个群恢复平常。'
}

async function modelCommand(cmd, deps) {
  const { getConfig, updateCoreConfig, listModels } = deps
  const arg = String(cmd.arg || '').trim()
  let entries = []
  if (typeof listModels === 'function') {
    try { entries = modelEntries(await listModels()) } catch { entries = [] }
  }
  if (!arg) return `当前模型：${currentModelText(getConfig(), entries, typeof deps.defaultModel === 'function' ? deps.defaultModel() : '')}`
  if (arg === '看列表' || arg === '列表') {
    if (!entries.length) return '模型列表暂时不可用。'
    return ['可用模型：', ...entries.map((item, index) => `${index + 1}. ${item.name || item.model}（${modelKey(item)}）`)].join('\n')
  }
  if (arg === '默认') {
    if (typeof updateCoreConfig !== 'function') return 'Core 配置当前不可用，未修改模型。'
    let result
    try { result = await updateCoreConfig({ model: { provider: '', model: '' } }) } catch { return 'Core 配置保存失败，未修改模型。' }
    if (!result?.ok) return result?.message || 'Core 配置保存失败，未修改模型。'
    const effective = getConfig()?.model || {}
    if (effective.provider || effective.model) return 'Core 配置已提交但未读回确认，未把它当成模型切换成功。'
    return '已切换为默认模型。'
  }
  let selected = null
  if (/^\d+$/.test(arg)) selected = entries[Number(arg) - 1] || null
  else selected = entries.find((item) => item.name === arg || item.model === arg || modelKey(item) === arg) || null
  if (!selected) return /^\d+$/.test(arg) ? '模型序号不存在，请用 /model 看列表 核对。' : '没有找到同名模型，请用 /model 看列表 后选择完整名称或序号。'
  const key = modelKey(selected)
  if (!key) return '这个模型缺少有效标识，未修改模型。'
  if (typeof updateCoreConfig !== 'function') return 'Core 配置当前不可用，未修改模型。'
  let result
  try { result = await updateCoreConfig({ model: { provider: selected.provider, model: selected.model } }) } catch { return 'Core 配置保存失败，未修改模型。' }
  if (!result?.ok) return result?.message || 'Core 配置保存失败，未修改模型。'
  const effective = getConfig()?.model || {}
  if (effective.provider !== selected.provider || effective.model !== selected.model) return 'Core 配置已提交但未读回确认，未把它当成模型切换成功。'
  return `已切换模型：${selected.name || selected.model}（${key}）。`
}

export async function runCommand(cmd, msg, deps = {}) {
  const cfg = deps.getConfig?.() || {}
  const def = getCommandDefinition(cmd?.name) || {
    name: String(cmd?.name || 'unknown'), permission: 'owner', scope: 'any', availability: 'active', handler: 'unknown',
  }
  const access = authorizeCommandDefinition(def, msg, cfg)
  if (!access.allowed) return access.reason
  if (def.availability === 'retired') return def.retirement || '这个命令已退役。'
  if (cmd?.malformed) return '这个斜杠命令格式无法识别，用 /help 查看可用命令。'
  if (cmd?.unknown || def.handler === 'unknown') return `未知命令：/${cmd?.name || ''}。用 /help 查看可用命令。`

  const {
    setConfig, updateCoreConfig, mutes, hub, memory, qzone, song, listModels,
    defaultModel, runtimeSnapshot, coreMood,
  } = deps

  switch (def.handler) {
    case 'help':
      return helpText(deps.extraCommands || [])
    case 'status': {
      const enabled = cfg.enabled === true ? '开启' : cfg.enabled === false ? '关闭' : '未知'
      const received = typeof hub?.stats === 'function' ? hub.stats().received : undefined
      return [
        `总开关：${enabled}`, `本聊天：${muteText(mutes?.until?.(msg.chatId))}`, `群聊策略：${groupPolicyText(cfg, msg)}`,
        `模型：${currentModelText(cfg, [], defaultModel?.())}`, `今日收到：${received ?? '未知'} 条`,
        moodText(coreMood?.()),
      ].join('\n')
    }
    case 'health': {
      let snapshot = {}
      try { snapshot = runtimeSnapshot?.() || {} } catch { snapshot = {} }
      return healthText(snapshot)
    }
    case 'on': {
      setConfig?.({ ...cfg, enabled: true })
      return '总开关已打开；如果本聊天仍静音，用 /active 解除。'
    }
    case 'off': {
      setConfig?.({ ...cfg, enabled: false })
      return '总开关已关闭：普通聊天和主动行为暂停，主人管理命令仍可使用。'
    }
    case 'silent': {
      const arg = String(cmd.arg || '').trim()
      if (arg && !/^\d+$/.test(arg)) return '用法：/silent [分钟]；分钟数必须是 1 到 10080 的整数。'
      const minutes = arg ? Number(arg) : 0
      if (arg && (minutes < 1 || minutes > 10080)) return '用法：/silent [分钟]；分钟数必须是 1 到 10080 的整数。'
      mutes?.set?.(msg.chatId, minutes)
      return minutes ? `本聊天静音 ${minutes} 分钟。` : '本聊天已静音，直到 /active。'
    }
    case 'active': {
      mutes?.clear?.(msg.chatId)
      return '本聊天已解除静音；总开关状态没有改变。'
    }
    case 'quiet':
    case 'chatty':
    case 'normal':
      return groupPreference(def.handler, msg, deps)
    case 'model':
      return modelCommand(cmd, deps)
    case 'budget':
      return budgetText(hub?.circuitBreakers)
    case 'unlock-budget': {
      const ledger = hub?.circuitBreakers?.budgetLedger
      if (!ledger || typeof ledger.getUsage !== 'function' || typeof ledger.manualUnlock !== 'function') return '预算账本未连接，未解除任何锁。'
      const usage = ledger.getUsage()
      if (!usage?.isReadOnlyMode) return '当前没有预算静默锁。'
      if (!isRollingBudgetReason(usage.circuitBrokenReason)) return '当前只读锁不是可人工恢复的滚动预算锁，未解除。'
      ledger.manualUnlock('owner')
      return '已解除滚动预算静默锁；其他熔断和安全门禁没有改变。'
    }
    case 'mood':
      return moodText(coreMood?.())
    case 'sing': {
      if (!song) return '翻唱功能不可用'
      const match = String(cmd.arg || '').match(/^(.*?)\s+([+-]\d{1,2})$/)
      const name = (match ? match[1] : cmd.arg || '').trim()
      if (!name) return '唱哪首？比如 /sing 小幸运 田馥甄'
      const result = await song.request({ song: name, pitch: match ? Number(match[2]) : undefined, chatId: msg.chatId })
      return result?.message || '这首歌暂时唱不了。'
    }
    case 'diary': {
      if (!qzone) return '空间日记没开'
      const result = await qzone.writeDiary()
      return result?.ok ? (result.dryRun ? '写好了，不过现在是试运行，没真发' : '写好发出去啦，去空间看看') : `没写成：${result?.message || '不知道为啥'}`
    }
    case 'remember': {
      const text = String(cmd.arg || '').trim()
      if (!text) return '用法：/remember <内容>'
      if (typeof memory?.addEvent !== 'function') return '经历记录当前不可用：Core 事件通道未连接。'
      let result
      try {
        result = await memory.addEvent({ text, chat: msg, source: 'owner-remember', tags: ['explicit'] })
      } catch { return '经历没有记上：Core 事件通道调用失败。' }
      if (result?.ok === false) return result?.message || '经历没有记上：Core 事件通道不可用。'
      if (result?.queued || result?.state === 'PERSISTED_LOCAL' || result?.syncState === 'SYNC_PENDING') {
        return '已保存为本地待同步经历（L1），不会自动升级长期记忆。'
      }
      if (result?.status === 'pending' || result?.state === 'PROPOSAL_PENDING') {
        return '已提交为 L1 经历事件，等待 Core 处理；不会自动写入长期记忆。'
      }
      return '已登记为 L1 经历事件；是否进入长期记忆由 Core 后续决定。'
    }
    case 'forget': {
      const id = String(cmd.arg || '').trim()
      if (!id || /\s/.test(id)) return '请输入单个记忆 ID，例如 /forget <ID>。'
      if (!memory?.forget) return '当前记忆服务未提供主人遗忘入口。'
      const result = await memory.forget(id, msg)
      if (result?.error === 'FORGET_LOCAL_PERSIST_FAILED') {
        return '遗忘请求未能完整保存。当前进程仍会屏蔽相关记忆，重启后的本地屏障未获确认。'
      }
      if (result?.queued) {
        return result.barrier?.degraded
          ? '遗忘请求已登记（本地屏障已生效）。Core 当前不可达，删除尚未真正完成，我会继续重试并通知你结果。'
          : '遗忘请求已登记，隐私屏障已生效；Core 确认墓碑后我会告诉你。'
      }
      if (result?.ok && result.receipt?.tombstoneId) return 'Core 已确认遗忘。'
      return 'Core 尚未确认遗忘。'
    }
    case 'forget-status': {
      if (!memory?.pendingForgets) return '当前记忆服务未提供删除状态查询。'
      const st = await memory.pendingForgets()
      const local = st?.localEventIds || []
      const core = st?.core?.pending || []
      if (!local.length && !core.length) return '当前没有未完成的遗忘请求。'
      const lines = ['🔒 【未完成的遗忘请求】隐私屏障生效中：']
      for (const e of core.slice(0, 10)) {
        lines.push(`· ${e.eventId} → ${e.targetId}（Core ${e.state}${e.degraded ? ' / 需人工重试' : ''}${e.attempts ? ' / 尝试 ' + e.attempts : ''}）`)
      }
      for (const id of local.slice(0, 10)) {
        if (!core.some((e) => e.eventId === id)) lines.push(`· ${id}（本地待同步）`)
      }
      lines.push('\n取消删除需主人显式授权：/forget-cancel <eventId>')
      lines.push('重试投递：/forget-retry [eventId]')
      return lines.join('\n')
    }
    case 'forget-cancel': {
      const eventId = String(cmd.arg || '').trim()
      if (!eventId) return '请提供要取消的删除事件 ID：/forget-cancel <eventId>'
      if (!memory?.cancelForget) return '当前记忆服务未提供取消删除入口。'
      const r = await memory.cancelForget(eventId, msg, '主人私聊显式取消')
      return r?.ok ? `已取消删除请求 ${eventId}，隐私屏障随之解除。` : `取消失败：${r?.error || '未知原因'}`
    }
    case 'forget-retry': {
      if (!memory?.retryForget) return '当前记忆服务未提供删除重试入口。'
      const eventId = String(cmd.arg || '').trim()
      if (eventId && /\s/.test(eventId)) return '一次只能重试一个删除事件：/forget-retry <eventId>'
      const r = await memory.retryForget(eventId)
      if (!r) return '重试失败：删除服务没有返回结果，隐私屏障保持，删除尚未完成。'
      if (r.error === 'NOT_FOUND') return `NOT_FOUND：没有找到 eventId 为 ${eventId || '（空）'} 的删除请求或墓碑回执，本次未改变任何状态。`
      if (r.error === 'CANCELLED') return `该删除请求 ${eventId} 已被主人取消，不再重试；隐私屏障已随之解除。`
      if (r.error === 'CORE_UNAVAILABLE') return 'Core 暂时不可达，无法核对这条 eventId 是否存在；本地没有对应删除事件，隐私屏障保持，删除尚未完成。'
      if (r.error === 'OUTBOX_UNLOCK_FAILED') {
        const reset = r.coreReset != null ? `Core 重置计数已清零（${r.coreReset} 条）` : 'Core 未确认重置'
        return `重试失败：Core 已响应（${reset}），但本地 Outbox 解锁写入失败，隐私屏障保持，删除尚未完成；磁盘恢复后可用同一 eventId 安全重试。`
      }
      if (r.error === 'LOCAL_EVENT_MISSING') return '重试失败：Core 仍记录该删除未完成，但本地已没有原始 Outbox 事件，无法安全重投；隐私屏障保持，请人工核对。'
      if (r.ok === false) return `重试失败：${r.error || '未知原因'}，隐私屏障保持，删除尚未完成。`
      if (r.alreadyConfirmed) return `该删除此前已经完成（墓碑回执 ${r.tombstoneId || '已确认'}），无需再重试。`
      if (r.confirmed && r.newlyConfirmed) return `已核对 Core 真实状态与匹配墓碑，该删除完成（tombstone ${r.tombstoneId || '已确认'}）。`

      const parts = []
      if (r.coreOk === false) parts.push('Core 暂时不可达，已恢复本地重试资格，等它恢复后自动补投')
      else if (r.coreReset != null) parts.push(`Core 重试计数已清零（${r.coreReset} 条）`)
      if (r.outboxReset > 0) parts.push(`本地已解除隔离并重新排队 ${r.outboxReset} 条${eventId ? '' : '遗忘事件'}`)
      else if (eventId) parts.push('该 eventId 当前不在本地隔离队列中')
      else parts.push('本地没有处于隔离状态的删除（遗忘事件）')

      let flush = null
      if (r.coreOk !== false && typeof memory.tick === 'function') {
        flush = await Promise.resolve().then(() => memory.tick()).catch(() => null)
      }
      const receipts = Array.isArray(flush?.receipts) ? flush.receipts : []
      if (flush && (flush.acked || 0) > 0) parts.push(`本次投递 ack ${flush.acked || 0} 条（全队列）`)
      let pending = null
      if (typeof memory.pendingForgets === 'function') {
        const st = await Promise.resolve().then(() => memory.pendingForgets()).catch(() => null)
        if (st && Array.isArray(st.localEventIds)) pending = st.localEventIds
      }
      if (eventId) {
        const receipt = receipts.find((x) => x && x.eventId === eventId)
        if (receipt) parts.push(`已收到匹配墓碑确认，该删除完成（tombstone ${receipt.tombstoneId}）`)
        else if (pending && pending.includes(eventId)) parts.push('尚未收到该 eventId 的匹配墓碑回执，隐私屏障保持，删除尚未完成')
        else if (r.outboxReset > 0) parts.push('本地队列已无该事件，但未收到匹配墓碑回执，不能确认删除完成；屏障状态请用 /forget-status 核对')
        else parts.push('未发生新的投递，也未收到匹配墓碑回执，删除尚未确认')
      } else {
        if (receipts.length) parts.push(`本次收到 ${receipts.length} 条匹配墓碑回执`)
        if (pending && pending.length) parts.push(`仍有 ${pending.length} 条未完成，隐私屏障保持`)
        else if (receipts.length) parts.push('本次确认的遗忘事件已全部完成')
        else if (r.outboxReset > 0) parts.push('已重新排队但尚未收到匹配墓碑回执，不能确认删除完成')
        else parts.push('尚未收到墓碑确认（未匹配到回执），删除尚未确认')
      }
      return parts.join('；') + '。'
    }
    case 'track': {
      if (typeof memory?.handleTrackCommand !== 'function') return '双轨引擎未就绪'
      return (await memory.handleTrackCommand(cmd.arg || '', { userId: msg.userId, inGroup: false })) || '双轨引擎未就绪'
    }
    case 'drafts': {
      if (typeof memory?.handleDraftsCommand !== 'function') return '草稿服务未就绪'
      return (await memory.handleDraftsCommand(cmd.arg || '', { userId: msg.userId, inGroup: false })) || '草稿服务未就绪'
    }
    case 'draft': {
      if (typeof memory?.handleDraftCommand !== 'function') return '草稿审批服务未就绪'
      return (await memory.handleDraftCommand(cmd.arg || '', { userId: msg.userId, inGroup: false })) || '草稿审批服务未就绪'
    }
    default:
      return `未知命令：/${cmd?.name || ''}。用 /help 查看可用命令。`
  }
}
