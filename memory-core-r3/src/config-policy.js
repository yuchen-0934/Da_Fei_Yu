import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { applyAutoMemEnvOverrides } from './config.js'

export const POLICY_SCHEMA_VERSION = 1
export const POLICY_DOMAINS = Object.freeze([
  'ownerName', 'ownerLevel', 'profilePerms', 'longTasks', 'allow', 'persona', 'group', 'titleFilter',
  'model', 'chatModels', 'behaviorGate', 'speakUp', 'mood', 'memory', 'diary',
])

const PROFILE_PERM_KEYS = ['qqNickname', 'qqSignature', 'qqAvatar', 'biliSign', 'biliAvatar', 'qqFriendRequest', 'whitelist', 'douyinBrowse', 'douyinLike', 'douyinComment', 'douyinShareOwner', 'douyinDm']
const PROFILE_PERM_LEVELS = ['off', 'owner', 'all']
const MODEL = () => ({ provider: '', model: '', reasoningEffort: '' })
const GROUP = () => ({
  wakeWords: ['大肥鱼', '肥鱼', '小鱼', '大肥'],
  interjectChance: 0.15,
  cooldownSec: 90,
  maxPerHour: 6,
  quietHours: [1, 8],
  minRecentMessages: 3,
  activeWindowSec: 300,
  interests: [],
  minRelevance: 0.25,
  burstMax: 8,
  burstWindowSec: 120,
  maxConsecutiveEngaged: 5,
  maxEngagedDurationSec: 600,
})

export const DEFAULT_POLICY = {
  ownerName: '主人',
  ownerLevel: 'full',
  profilePerms: Object.fromEntries(PROFILE_PERM_KEYS.map((key) => [key, 'owner'])),
  longTasks: false,
  allow: { private: [], groups: [] },
  persona: { current: 'dafeiyu' },
  group: { ...GROUP(), overrides: {} },
  titleFilter: { enabled: true, groups: [], title: '大肥鱼' },
  model: { provider: '', model: '', reasoningEffort: 'low', vision: 'auto' },
  chatModels: { privateDefault: MODEL(), groupDefault: MODEL(), privates: {}, groups: {} },
  behaviorGate: {
    enabled: true,
    ownerProactiveEnabled: false,
    diaryPublishEnabled: false,
    quietHours: [1, 8],
    globalCooldownMinutes: 15,
    maxProactivePerDay: 4,
    resourceStressThreshold: 0.7,
    dedupWindowMinutes: 120,
    jitterMaxSeconds: 30,
    timeZone: 'Asia/Shanghai',
    leaseTtlMs: 30000,
    auditLogLimit: 200,
    valueGuard: { enabled: true, blockInternalMarkers: true, blockToxic: true, blockGroupPrivateMarkers: true, extraPatterns: [] },
  },
  speakUp: { enabled: true, idleMinutes: 40, minIntervalMinutes: 60, maxIntervalMinutes: 180, maxPerDay: 4, nudge: true, awakeFrom: 8, awakeTo: 23 },
  mood: { enabled: true, halfLifeHours: 3, judge: false },
  memory: {
    enabled: true,
    recallCount: 6,
    dailyConsolidate: false,
    consolidateTimes: ['04:00', '16:00'],
    search: { defaultMode: 'legacy', defaultLimit: 6, minScore: 0.35, episodePenalty: 0.5, episodeTtlDays: 3 },
    autoMem: { shadow: { enabled: false }, tier1: { enabled: true }, tier2: { enabled: true }, ownerRememberP1Auto: true, naturalCorrection: true },
  },
  diary: { enabled: true, timesPerDay: 2, windowStart: '10:00', windowEnd: '23:30', minGapMinutes: 180, attachImage: true, minChars: 60, maxChars: 140, visibility: 'all', audienceQQs: '' },
}

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const clone = (value) => structuredClone(value)

function fail(path, message) {
  throw new Error(`[CONFIG_POLICY_INVALID] ${path}: ${message}`)
}

function obj(value, path) {
  if (!isObj(value)) fail(path, '必须是对象')
  return value
}

function keys(value, allowed, path) {
  obj(value, path)
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(`${path}.${key}`, '未知字段')
  return value
}

function bool(value, path) {
  if (typeof value !== 'boolean') fail(path, '必须是布尔值')
  return value
}

function text(value, path, max = 4000) {
  if (typeof value !== 'string') fail(path, '必须是字符串')
  if (value.length > max) fail(path, `长度不能超过 ${max}`)
  return value
}

function number(value, path, min, max, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    fail(path, `必须是 ${min}..${max} 范围内的${integer ? '整数' : '数字'}`)
  }
  return value
}

function oneOf(value, path, values) {
  if (!values.includes(value)) fail(path, `必须是 ${values.join('/')}`)
  return value
}

function qq(value, path) {
  const normalized = String(value ?? '').trim()
  if (!/^\d{5,12}$/.test(normalized)) fail(path, '必须是 5..12 位 QQ 号')
  return normalized
}

function qqList(value, path) {
  const list = Array.isArray(value) ? value : String(value || '').split(/[\s,，;；]+/)
  return [...new Set(list.map((item) => String(item ?? '').trim()).filter(Boolean).map((item) => qq(item, path)))]
}

function time(value, path) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value))
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) fail(path, '必须是有效 HH:mm')
  return `${String(Number(match[1])).padStart(2, '0')}:${match[2]}`
}

function model(value, path, { global = false } = {}) {
  keys(value, global ? ['provider', 'model', 'reasoningEffort', 'vision'] : ['provider', 'model', 'reasoningEffort'], path)
  const out = { provider: text(value.provider, `${path}.provider`, 100), model: text(value.model, `${path}.model`, 200), reasoningEffort: text(value.reasoningEffort, `${path}.reasoningEffort`, 30) }
  if (global) out.vision = oneOf(value.vision, `${path}.vision`, ['auto', 'on', 'off'])
  return out
}

function group(value, path, { root = false, sparse = false } = {}) {
  const groupKeys = Object.keys(GROUP())
  const allowed = [...groupKeys, ...(root ? ['overrides'] : [])]
  keys(value, allowed, path)
  const has = (k) => !sparse || (Object.hasOwn(value, k) && value[k] !== undefined)
  const out = {}
  if (has('wakeWords')) out.wakeWords = Array.isArray(value.wakeWords) ? value.wakeWords.map((item) => text(item, `${path}.wakeWords`, 60)) : fail(`${path}.wakeWords`, '必须是数组')
  if (has('interjectChance')) out.interjectChance = number(value.interjectChance, `${path}.interjectChance`, 0, 1)
  if (has('cooldownSec')) out.cooldownSec = number(value.cooldownSec, `${path}.cooldownSec`, 0, 86400, true)
  if (has('maxPerHour')) out.maxPerHour = number(value.maxPerHour, `${path}.maxPerHour`, 0, 20, true)
  if (has('quietHours')) out.quietHours = [number(value.quietHours?.[0], `${path}.quietHours.0`, 0, 23, true), number(value.quietHours?.[1], `${path}.quietHours.1`, 0, 23, true)]
  if (has('minRecentMessages')) out.minRecentMessages = number(value.minRecentMessages, `${path}.minRecentMessages`, 0, 100, true)
  if (has('activeWindowSec')) out.activeWindowSec = number(value.activeWindowSec, `${path}.activeWindowSec`, 30, 86400, true)
  if (has('interests')) out.interests = Array.isArray(value.interests) ? value.interests.map((item) => text(item, `${path}.interests`, 60)) : fail(`${path}.interests`, '必须是数组')
  if (has('minRelevance')) out.minRelevance = number(value.minRelevance, `${path}.minRelevance`, 0, 1)
  if (has('burstMax')) out.burstMax = number(value.burstMax, `${path}.burstMax`, 1, 12, true)
  if (has('burstWindowSec')) out.burstWindowSec = number(value.burstWindowSec, `${path}.burstWindowSec`, 10, 3600, true)
  if (has('maxConsecutiveEngaged')) out.maxConsecutiveEngaged = number(value.maxConsecutiveEngaged, `${path}.maxConsecutiveEngaged`, 1, 5, true)
  if (has('maxEngagedDurationSec')) out.maxEngagedDurationSec = number(value.maxEngagedDurationSec, `${path}.maxEngagedDurationSec`, 1, 600, true)
  if (root) {
    obj(value.overrides, `${path}.overrides`)
    out.overrides = Object.fromEntries(Object.entries(value.overrides).map(([id, override]) => {
      if (!/^\d{5,12}$/.test(id)) fail(`${path}.overrides`, '群号格式无效')
      obj(override, `${path}.overrides.${id}`)
      return [id, group(override, `${path}.overrides.${id}`, { sparse: true })]
    }))
  }
  return out
}

function autoMemFlag(value, path) {
  keys(value, ['enabled'], path)
  return { enabled: bool(value.enabled, `${path}.enabled`) }
}

function normalizePolicy(policy) {
  keys(policy, POLICY_DOMAINS, 'policy')
  const out = {}
  out.ownerName = text(policy.ownerName, 'policy.ownerName', 40)
  out.ownerLevel = oneOf(policy.ownerLevel, 'policy.ownerLevel', ['full', 'social', 'chat'])
  keys(policy.profilePerms, PROFILE_PERM_KEYS, 'policy.profilePerms')
  out.profilePerms = Object.fromEntries(PROFILE_PERM_KEYS.map((key) => [key, oneOf(policy.profilePerms[key], `policy.profilePerms.${key}`, PROFILE_PERM_LEVELS)]))
  out.longTasks = bool(policy.longTasks, 'policy.longTasks')
  keys(policy.allow, ['private', 'groups'], 'policy.allow')
  out.allow = { private: qqList(policy.allow.private, 'policy.allow.private'), groups: qqList(policy.allow.groups, 'policy.allow.groups') }
  keys(policy.persona, ['current'], 'policy.persona')
  out.persona = { current: text(policy.persona.current, 'policy.persona.current', 80) }
  out.group = group(policy.group, 'policy.group', { root: true })
  keys(policy.titleFilter, ['enabled', 'groups', 'title'], 'policy.titleFilter')
  out.titleFilter = { enabled: bool(policy.titleFilter.enabled, 'policy.titleFilter.enabled'), groups: qqList(policy.titleFilter.groups, 'policy.titleFilter.groups'), title: text(policy.titleFilter.title, 'policy.titleFilter.title', 30) }
  out.model = model(policy.model, 'policy.model', { global: true })
  keys(policy.chatModels, ['privateDefault', 'groupDefault', 'privates', 'groups'], 'policy.chatModels')
  const chatTables = (table, path) => {
    obj(table, path)
    return Object.fromEntries(Object.entries(table).map(([id, value]) => {
      if (!/^\d{5,12}$/.test(id)) fail(path, '聊天 ID 格式无效')
      return [id, model(value, `${path}.${id}`)]
    }))
  }
  out.chatModels = { privateDefault: model(policy.chatModels.privateDefault, 'policy.chatModels.privateDefault'), groupDefault: model(policy.chatModels.groupDefault, 'policy.chatModels.groupDefault'), privates: chatTables(policy.chatModels.privates, 'policy.chatModels.privates'), groups: chatTables(policy.chatModels.groups, 'policy.chatModels.groups') }
  keys(policy.behaviorGate, Object.keys(DEFAULT_POLICY.behaviorGate), 'policy.behaviorGate')
  const bg = policy.behaviorGate
  keys(bg.valueGuard, Object.keys(DEFAULT_POLICY.behaviorGate.valueGuard), 'policy.behaviorGate.valueGuard')
  out.behaviorGate = {
    enabled: bool(bg.enabled, 'policy.behaviorGate.enabled'),
    ownerProactiveEnabled: bool(bg.ownerProactiveEnabled, 'policy.behaviorGate.ownerProactiveEnabled'),
    diaryPublishEnabled: bool(bg.diaryPublishEnabled, 'policy.behaviorGate.diaryPublishEnabled'),
    quietHours: [number(bg.quietHours?.[0], 'policy.behaviorGate.quietHours.0', 0, 23, true), number(bg.quietHours?.[1], 'policy.behaviorGate.quietHours.1', 0, 23, true)],
    globalCooldownMinutes: number(bg.globalCooldownMinutes, 'policy.behaviorGate.globalCooldownMinutes', 0, 1440, true),
    maxProactivePerDay: number(bg.maxProactivePerDay, 'policy.behaviorGate.maxProactivePerDay', 0, 4, true),
    resourceStressThreshold: number(bg.resourceStressThreshold, 'policy.behaviorGate.resourceStressThreshold', 0, 1),
    dedupWindowMinutes: number(bg.dedupWindowMinutes, 'policy.behaviorGate.dedupWindowMinutes', 0, 1440, true),
    jitterMaxSeconds: number(bg.jitterMaxSeconds, 'policy.behaviorGate.jitterMaxSeconds', 0, 3600, true),
    timeZone: text(bg.timeZone, 'policy.behaviorGate.timeZone', 80),
    leaseTtlMs: number(bg.leaseTtlMs, 'policy.behaviorGate.leaseTtlMs', 5000, 600000, true),
    auditLogLimit: number(bg.auditLogLimit, 'policy.behaviorGate.auditLogLimit', 20, 10000, true),
    valueGuard: {
      enabled: bool(bg.valueGuard.enabled, 'policy.behaviorGate.valueGuard.enabled'),
      blockInternalMarkers: bool(bg.valueGuard.blockInternalMarkers, 'policy.behaviorGate.valueGuard.blockInternalMarkers'),
      blockToxic: bool(bg.valueGuard.blockToxic, 'policy.behaviorGate.valueGuard.blockToxic'),
      blockGroupPrivateMarkers: bool(bg.valueGuard.blockGroupPrivateMarkers, 'policy.behaviorGate.valueGuard.blockGroupPrivateMarkers'),
      extraPatterns: Array.isArray(bg.valueGuard.extraPatterns) ? bg.valueGuard.extraPatterns.map((item) => text(item, 'policy.behaviorGate.valueGuard.extraPatterns', 500)) : fail('policy.behaviorGate.valueGuard.extraPatterns', '必须是数组'),
    },
  }
  keys(policy.speakUp, Object.keys(DEFAULT_POLICY.speakUp), 'policy.speakUp')
  out.speakUp = {
    enabled: bool(policy.speakUp.enabled, 'policy.speakUp.enabled'),
    idleMinutes: number(policy.speakUp.idleMinutes, 'policy.speakUp.idleMinutes', 5, 1440, true),
    minIntervalMinutes: number(policy.speakUp.minIntervalMinutes, 'policy.speakUp.minIntervalMinutes', 5, 1440, true),
    maxIntervalMinutes: number(policy.speakUp.maxIntervalMinutes, 'policy.speakUp.maxIntervalMinutes', 5, 2880, true),
    maxPerDay: number(policy.speakUp.maxPerDay, 'policy.speakUp.maxPerDay', 0, 4, true),
    nudge: bool(policy.speakUp.nudge, 'policy.speakUp.nudge'),
    awakeFrom: number(policy.speakUp.awakeFrom, 'policy.speakUp.awakeFrom', 0, 23, true),
    awakeTo: number(policy.speakUp.awakeTo, 'policy.speakUp.awakeTo', 1, 24, true),
  }
  if (out.speakUp.maxIntervalMinutes < out.speakUp.minIntervalMinutes) fail('policy.speakUp.maxIntervalMinutes', '不能小于最小间隔')
  keys(policy.mood, Object.keys(DEFAULT_POLICY.mood), 'policy.mood')
  out.mood = { enabled: bool(policy.mood.enabled, 'policy.mood.enabled'), halfLifeHours: number(policy.mood.halfLifeHours, 'policy.mood.halfLifeHours', 0.25, 72), judge: bool(policy.mood.judge, 'policy.mood.judge') }
  keys(policy.memory, Object.keys(DEFAULT_POLICY.memory), 'policy.memory')
  keys(policy.memory.search, Object.keys(DEFAULT_POLICY.memory.search), 'policy.memory.search')
  keys(policy.memory.autoMem, Object.keys(DEFAULT_POLICY.memory.autoMem), 'policy.memory.autoMem')
  out.memory = {
    enabled: bool(policy.memory.enabled, 'policy.memory.enabled'),
    recallCount: number(policy.memory.recallCount, 'policy.memory.recallCount', 0, 20, true),
    dailyConsolidate: bool(policy.memory.dailyConsolidate, 'policy.memory.dailyConsolidate'),
    consolidateTimes: Array.isArray(policy.memory.consolidateTimes) ? policy.memory.consolidateTimes.map((item) => time(item, 'policy.memory.consolidateTimes')).slice(0, 4) : fail('policy.memory.consolidateTimes', '必须是数组'),
    search: {
      defaultMode: oneOf(policy.memory.search.defaultMode, 'policy.memory.search.defaultMode', ['legacy', 'core', 'experience', 'reflection']),
      defaultLimit: number(policy.memory.search.defaultLimit, 'policy.memory.search.defaultLimit', 1, 50, true),
      minScore: number(policy.memory.search.minScore, 'policy.memory.search.minScore', 0, 1),
      episodePenalty: number(policy.memory.search.episodePenalty, 'policy.memory.search.episodePenalty', 0, 1),
      episodeTtlDays: number(policy.memory.search.episodeTtlDays, 'policy.memory.search.episodeTtlDays', 0, 3650, true),
    },
    autoMem: {
      shadow: autoMemFlag(policy.memory.autoMem.shadow, 'policy.memory.autoMem.shadow'),
      tier1: autoMemFlag(policy.memory.autoMem.tier1, 'policy.memory.autoMem.tier1'),
      tier2: autoMemFlag(policy.memory.autoMem.tier2, 'policy.memory.autoMem.tier2'),
      ownerRememberP1Auto: bool(policy.memory.autoMem.ownerRememberP1Auto, 'policy.memory.autoMem.ownerRememberP1Auto'),
      naturalCorrection: bool(policy.memory.autoMem.naturalCorrection, 'policy.memory.autoMem.naturalCorrection'),
    },
  }
  keys(policy.diary, Object.keys(DEFAULT_POLICY.diary), 'policy.diary')
  out.diary = {
    enabled: bool(policy.diary.enabled, 'policy.diary.enabled'),
    timesPerDay: number(policy.diary.timesPerDay, 'policy.diary.timesPerDay', 0, 6, true),
    windowStart: time(policy.diary.windowStart, 'policy.diary.windowStart'),
    windowEnd: time(policy.diary.windowEnd, 'policy.diary.windowEnd'),
    minGapMinutes: number(policy.diary.minGapMinutes, 'policy.diary.minGapMinutes', 0, 1440, true),
    attachImage: bool(policy.diary.attachImage, 'policy.diary.attachImage'),
    minChars: number(policy.diary.minChars, 'policy.diary.minChars', 10, 500, true),
    maxChars: number(policy.diary.maxChars, 'policy.diary.maxChars', 20, 1000, true),
    visibility: oneOf(policy.diary.visibility, 'policy.diary.visibility', ['all', 'friends', 'selected', 'self', 'excluded']),
    audienceQQs: qqList(policy.diary.audienceQQs, 'policy.diary.audienceQQs').slice(0, 200).join('\n'),
  }
  if (out.diary.maxChars < out.diary.minChars) fail('policy.diary.maxChars', '不能小于最小字数')
  return out
}

const MAP_PATHS = new Set(['chatModels.privates', 'chatModels.groups', 'group.overrides'])

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (isObj(value)) {
    const entries = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value)
}

function validateTouchedPath(path) {
  if (typeof path !== 'string' || !path) fail('touched', '路径必须是非空字符串')
  const parts = path.split('.')
  if (!POLICY_DOMAINS.includes(parts[0])) fail(`touched.${path}`, '未知配置域')
  let cur = DEFAULT_POLICY
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    const prefix = parts.slice(0, i + 1).join('.')
    if (MAP_PATHS.has(prefix)) {
      if (i === parts.length - 1) return path
      const id = parts[i + 1]
      if (!/^\d{5,12}$/.test(id)) fail(`touched.${path}`, '无效的映射 ID')
      if (i + 1 === parts.length - 1) return path
      const subKey = parts[i + 2]
      const schemaObj = prefix === 'group.overrides' ? GROUP() : MODEL()
      if (!Object.hasOwn(schemaObj, subKey) || i + 2 !== parts.length - 1) fail(`touched.${path}`, '无效的映射子字段')
      return path
    }
    if (!isObj(cur) || !Object.hasOwn(cur, part)) fail(`touched.${path}`, '未知配置路径')
    cur = cur[part]
  }
  return path
}

function normalizeTouchedList(list) {
  if (!Array.isArray(list)) fail('touched', '必须是数组')
  return [...new Set(list.map((item) => validateTouchedPath(item)))].sort()
}

function merge(base, patch, prefix = '') {
  if (!isObj(patch)) return clone(base)
  const out = clone(base)
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    const path = prefix ? `${prefix}.${key}` : key
    if (MAP_PATHS.has(path)) {
      if (!isObj(value)) fail(path, '必须是对象')
      out[key] = clone(value)
    } else {
      out[key] = isObj(value) && isObj(out[key]) ? merge(out[key], value, path) : clone(value)
    }
  }
  return out
}

function leafPaths(value, prefix = '') {
  if (!isObj(value) || Object.keys(value).length === 0) return [prefix]
  return Object.entries(value).flatMap(([key, child]) => leafPaths(child, prefix ? `${prefix}.${key}` : key))
}

function mapPathsInPatch(value, prefix = '', out = []) {
  if (!isObj(value)) return out
  for (const [key, child] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (MAP_PATHS.has(path)) out.push(path)
    else if (isObj(child)) mapPathsInPatch(child, path, out)
  }
  return out
}

function revisionOf(state) {
  return createHash('sha256').update(canonicalJson({
    schemaVersion: POLICY_SCHEMA_VERSION,
    policy: state.policy,
    touched: [...(state.touched || [])].sort(),
  })).digest('hex')
}

function applyMemoryPolicy(cfg, memory) {
  cfg.search = clone(memory.search)
  cfg.autoMem = clone(memory.autoMem)
}

export function applyPolicyToConfig(cfg, policy) {
  const normalized = normalizePolicy(policy)
  for (const domain of POLICY_DOMAINS) {
    if (domain === 'memory') {
      const technical = {}
      for (const key of ['coreUrl', 'coreToken', 'credentialDir', 'adminToken', 'timeoutMs', 'useCore', 'resilient']) {
        if (cfg.memory && Object.hasOwn(cfg.memory, key)) technical[key] = cfg.memory[key]
      }
      cfg.memory = { ...clone(normalized.memory), ...technical }
    } else {
      cfg[domain] = clone(normalized[domain])
    }
  }
  applyMemoryPolicy(cfg, normalized.memory)
  cfg.policy = clone(normalized)
  return cfg
}

function autoMemEnvOverrides(persistedAutoMem) {
  const checks = [
    ['memory.autoMem.shadow.enabled', 'MC_AUTO_MEM_SHADOW', persistedAutoMem?.shadow?.enabled, process.env.MC_AUTO_MEM_SHADOW !== undefined ? process.env.MC_AUTO_MEM_SHADOW === 'true' : undefined],
    ['memory.autoMem.tier1.enabled', 'MC_AUTO_MEM_TIER1', persistedAutoMem?.tier1?.enabled, process.env.MC_AUTO_MEM_TIER1 !== undefined ? process.env.MC_AUTO_MEM_TIER1 !== 'false' : undefined],
    ['memory.autoMem.tier2.enabled', 'MC_AUTO_MEM_TIER2', persistedAutoMem?.tier2?.enabled, process.env.MC_AUTO_MEM_TIER2 !== undefined ? process.env.MC_AUTO_MEM_TIER2 !== 'false' : undefined],
    ['memory.autoMem.ownerRememberP1Auto', 'MC_OWNER_REMEMBER_P1_AUTO', persistedAutoMem?.ownerRememberP1Auto, process.env.MC_OWNER_REMEMBER_P1_AUTO !== undefined ? process.env.MC_OWNER_REMEMBER_P1_AUTO !== 'false' : undefined],
    ['memory.autoMem.naturalCorrection', 'MC_AUTO_MEM_NATURAL_CORRECTION', persistedAutoMem?.naturalCorrection, process.env.MC_AUTO_MEM_NATURAL_CORRECTION !== undefined ? process.env.MC_AUTO_MEM_NATURAL_CORRECTION !== 'false' : undefined],
  ]
  const out = {}
  for (const [path, env, persistedValue, effectiveValue] of checks) {
    if (effectiveValue !== undefined) out[path] = { env, persistedValue, effectiveValue }
  }
  return out
}

export function createConfigPolicy({ cfg, file = null }) {
  const policyFile = file || resolve(cfg.dataDirAbs, 'config-policy.json')
  const initial = merge(DEFAULT_POLICY, { memory: { search: cfg.search || {}, autoMem: cfg.autoMem || {} } })
  let state = { schemaVersion: POLICY_SCHEMA_VERSION, policy: normalizePolicy(initial), touched: [], migratedAt: null, updatedAt: null }
  if (existsSync(policyFile)) {
    let parsed
    try { parsed = JSON.parse(readFileSync(policyFile, 'utf8')) } catch (error) { throw new Error(`[CONFIG_POLICY_CORRUPT] 策略文件损坏：${error.message}`) }
    if (parsed.schemaVersion !== POLICY_SCHEMA_VERSION) throw new Error(`[CONFIG_POLICY_SCHEMA_UNSUPPORTED] ${parsed.schemaVersion}`)
    state = {
      schemaVersion: POLICY_SCHEMA_VERSION,
      policy: normalizePolicy(parsed.policy),
      touched: parsed.touched === undefined ? [] : normalizeTouchedList(parsed.touched),
      migratedAt: parsed.migratedAt || null,
      updatedAt: parsed.updatedAt || null,
    }
  }
  applyPolicyToConfig(cfg, state.policy)
  applyAutoMemEnvOverrides(cfg)

  const touched = (path) => state.touched.some((item) => item === path || item.startsWith(`${path}.`) || path.startsWith(`${item}.`))

  function persist(next) {
    mkdirSync(dirname(policyFile), { recursive: true })
    const temp = `${policyFile}.${process.pid}.${Date.now()}.tmp`
    try {
      writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
      renameSync(temp, policyFile)
      const parsed = JSON.parse(readFileSync(policyFile, 'utf8'))
      if (parsed.schemaVersion !== POLICY_SCHEMA_VERSION || canonicalJson(parsed.policy) !== canonicalJson(next.policy)
        || canonicalJson(parsed.touched) !== canonicalJson(next.touched)
        || parsed.migratedAt !== next.migratedAt || parsed.updatedAt !== next.updatedAt) throw new Error('[CONFIG_POLICY_READBACK_MISMATCH]')
      state = { ...next, policy: normalizePolicy(parsed.policy), touched: normalizeTouchedList(parsed.touched) }
      applyPolicyToConfig(cfg, state.policy)
      applyAutoMemEnvOverrides(cfg)
      return snapshot()
    } catch (error) {
      try { if (existsSync(temp)) unlinkSync(temp) } catch {}
      throw error
    }
  }

  function snapshot() {
    const effectivePolicy = clone(state.policy)
    if (cfg.autoMem) effectivePolicy.memory.autoMem = clone(cfg.autoMem)
    return {
      ok: true,
      schemaVersion: POLICY_SCHEMA_VERSION,
      authority: 'memory-core',
      revision: revisionOf(state),
      policy: clone(state.policy),
      effectivePolicy,
      envOverrides: autoMemEnvOverrides(state.policy.memory.autoMem),
      touched: [...state.touched],
      migratedAt: state.migratedAt,
      updatedAt: state.updatedAt,
    }
  }

  function update({ patch, mode = 'merge', expectedRevision = null } = {}) {
    if (!['merge', 'migrate'].includes(mode)) fail('mode', '必须是 merge/migrate')
    const currentRevision = revisionOf(state)
    if (expectedRevision != null && expectedRevision !== currentRevision) return { ok: false, http: 409, error: 'CONFIG_POLICY_REVISION_CONFLICT', revision: currentRevision }
    if (!isObj(patch)) fail('patch', '必须是对象')
    const incomingPaths = leafPaths(patch).filter(Boolean)
    for (const path of incomingPaths) if (!POLICY_DOMAINS.includes(path.split('.')[0])) fail(path, '不属于 Core 策略域')
    let nextPolicy = clone(state.policy)
    let nextTouched = [...state.touched]
    if (mode === 'migrate') {
      for (const path of incomingPaths) {
        if (touched(path)) continue
        const parts = path.split('.')
        let src = patch
        let dst = nextPolicy
        for (let i = 0; i < parts.length - 1; i++) {
          src = src?.[parts[i]]
          if (!isObj(dst[parts[i]])) dst[parts[i]] = {}
          dst = dst[parts[i]]
        }
        const value = src?.[parts.at(-1)]
        if (value !== undefined) dst[parts.at(-1)] = clone(value)
        nextTouched.push(path)
      }
    } else {
      nextPolicy = merge(nextPolicy, patch)
      const replacedMaps = mapPathsInPatch(patch)
      for (const mapPath of replacedMaps) {
        nextTouched = nextTouched.filter((item) => item !== mapPath && !item.startsWith(`${mapPath}.`))
      }
      const nonMapPaths = incomingPaths.filter((item) => !replacedMaps.some((mapPath) => item === mapPath || item.startsWith(`${mapPath}.`)))
      nextTouched = [...nextTouched, ...replacedMaps, ...nonMapPaths]
    }
    const normalizedPolicy = normalizePolicy(nextPolicy)
    const normalizedTouched = normalizeTouchedList(nextTouched)
    const samePolicy = canonicalJson(normalizedPolicy) === canonicalJson(state.policy)
    const sameTouched = canonicalJson(normalizedTouched) === canonicalJson(state.touched)
    if (samePolicy && sameTouched) {
      return { ok: true, unchanged: true, ...snapshot() }
    }
    const now = new Date().toISOString()
    const next = {
      schemaVersion: POLICY_SCHEMA_VERSION,
      policy: normalizedPolicy,
      touched: normalizedTouched,
      migratedAt: mode === 'migrate' ? state.migratedAt || now : state.migratedAt,
      updatedAt: now,
    }
    return { ok: true, ...persist(next) }
  }

  return { file: policyFile, snapshot, update }
}
