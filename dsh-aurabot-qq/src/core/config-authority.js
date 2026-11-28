export const CORE_POLICY_KEYS = Object.freeze([
  'ownerName', 'ownerLevel', 'profilePerms', 'longTasks', 'allow', 'persona', 'group', 'titleFilter',
  'model', 'chatModels', 'behaviorGate', 'speakUp', 'mood', 'memory', 'diary',
])

export const MEMORY_TECHNICAL_KEYS = Object.freeze(['coreUrl', 'coreToken', 'credentialDir', 'adminToken', 'timeoutMs', 'useCore', 'resilient'])
export const MEMORY_POLICY_KEYS = Object.freeze(['enabled', 'recallCount', 'dailyConsolidate', 'consolidateTimes', 'search', 'autoMem'])
export const HOST_CONFIG_KEYS = Object.freeze(['uiOnly', 'upstream', 'authFile'])
export const SECRET_CONFIG_PATHS = Object.freeze([
  'snowluma.webuiPassword', 'snowluma.httpToken', 'snowluma.wsToken', 'imageGen.apiKey', 'song.neteaseCookie',
  'bili.cookie', 'bili.sessdata', 'bili.biliJct', 'bridge.token', 'memory.coreToken', 'memory.adminToken',
])

export function isCoreEnabled(cfg) {
  return Boolean(cfg?.memory?.useCore || process.env.AURABOT_USE_MEMORY_CORE === '1')
}

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const clone = (value) => structuredClone(value)

function merge(base, patch) {
  if (!isObj(patch)) return clone(base)
  const out = clone(base)
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    out[key] = isObj(value) && isObj(out[key]) ? merge(out[key], value) : clone(value)
  }
  return out
}

export function splitConfigPatch(incoming = {}) {
  const core = {}
  const plugin = {}
  for (const [key, value] of Object.entries(incoming || {})) {
    if (key === 'ownerQQ') continue
    if (key === 'memory') {
      if (!isObj(value)) throw new Error('[AURABOT_CONFIG_INVALID] memory 必须是对象')
      const allowed = new Set([...MEMORY_POLICY_KEYS, ...MEMORY_TECHNICAL_KEYS])
      core.memory = {}
      plugin.memory = {}
      for (const [field, fieldValue] of Object.entries(value)) {
        if (field === 'coreTokenSet' || field === 'adminTokenSet') continue
        if (!allowed.has(field)) throw new Error(`[AURABOT_CONFIG_INVALID] memory.${field}: 未知字段`)
        if (MEMORY_POLICY_KEYS.includes(field)) core.memory[field] = clone(fieldValue)
        else plugin.memory[field] = clone(fieldValue)
      }
      if (!Object.keys(core.memory).length) delete core.memory
      if (!Object.keys(plugin.memory).length) delete plugin.memory
    } else if (CORE_POLICY_KEYS.includes(key)) core[key] = clone(value)
    else plugin[key] = clone(value)
  }
  return { core, plugin }
}

function pickPresent(template, shape) {
  if (!isObj(shape) || !isObj(template)) return clone(template)
  const out = {}
  for (const key of Object.keys(shape)) {
    if (template[key] !== undefined) out[key] = pickPresent(template[key], shape[key])
  }
  return out
}

export function corePolicyFromConfig(cfg, shape = null) {
  const policy = {}
  for (const key of CORE_POLICY_KEYS) {
    if (cfg[key] === undefined || (shape && !Object.hasOwn(shape, key))) continue
    policy[key] = shape ? pickPresent(cfg[key], shape[key]) : clone(cfg[key])
  }
  if (policy.group) delete policy.group.ownerBrief
  if (policy.memory) {
    policy.memory = Object.fromEntries(['enabled', 'recallCount', 'dailyConsolidate', 'consolidateTimes', 'search', 'autoMem'].filter((key) => policy.memory[key] !== undefined).map((key) => [key, clone(policy.memory[key])]))
    if (!Object.keys(policy.memory).length) delete policy.memory
  }
  return policy
}

export function applyCoreSnapshot(cfg, snapshot) {
  if (!snapshot || snapshot.ok !== true || snapshot.authority !== 'memory-core' || snapshot.schemaVersion !== 1 || !isObj(snapshot.policy) || typeof snapshot.revision !== 'string' || !snapshot.revision) {
    throw new Error('[CORE_CONFIG_SNAPSHOT_INVALID]')
  }
  for (const key of CORE_POLICY_KEYS) {
    if (snapshot.policy[key] === undefined) throw new Error(`[CORE_CONFIG_SNAPSHOT_INCOMPLETE] 缺少配置域 ${key}`)
  }
  if (!isObj(snapshot.policy.memory)) throw new Error('[CORE_CONFIG_SNAPSHOT_INCOMPLETE] memory 必须是对象')
  for (const key of ['enabled', 'recallCount', 'dailyConsolidate', 'consolidateTimes']) {
    if (snapshot.policy.memory[key] === undefined) throw new Error(`[CORE_CONFIG_SNAPSHOT_INCOMPLETE] 缺少配置域 memory.${key}`)
  }
  const out = clone(cfg)
  for (const key of CORE_POLICY_KEYS) {
    if (key === 'memory') {
      const technical = Object.fromEntries(MEMORY_TECHNICAL_KEYS.filter((name) => out.memory && Object.hasOwn(out.memory, name)).map((name) => [name, clone(out.memory[name])]))
      out.memory = { ...clone(snapshot.policy.memory), ...technical }
    } else {
      out[key] = clone(snapshot.policy[key])
    }
  }
  const ownerQQ = String(snapshot.identity?.ownerQQ ?? '').trim()
  if (!/^\d{5,12}$/.test(ownerQQ)) throw new Error('[CORE_OWNER_IDENTITY_REQUIRED]')
  out.ownerQQ = ownerQQ
  return out
}

function canonicalValue(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalValue(item)).join(',')}]`
  if (isObj(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalValue(value[k])}`).join(',')}}`
  return JSON.stringify(value)
}

const CORE_MAP_PATHS = new Set(['chatModels.privates', 'chatModels.groups', 'group.overrides'])

export function corePolicyLeavesMatch(policy, patch, prefix = '') {
  if (!isObj(patch)) return canonicalValue(policy) === canonicalValue(patch)
  if (!isObj(policy)) return false
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    const path = prefix ? `${prefix}.${key}` : key
    if (CORE_MAP_PATHS.has(path)) {
      if (canonicalValue(policy[key]) !== canonicalValue(value)) return false
    } else if (isObj(value)) {
      if (!corePolicyLeavesMatch(policy[key], value, path)) return false
    } else if (canonicalValue(policy[key]) !== canonicalValue(value)) {
      return false
    }
  }
  return true
}

export function persistablePluginConfig(cfg) {
  const out = clone(cfg)
  delete out.ownerQQ
  for (const key of CORE_POLICY_KEYS) {
    if (key === 'memory') {
      out.memory = Object.fromEntries(MEMORY_TECHNICAL_KEYS.filter((name) => cfg.memory && Object.hasOwn(cfg.memory, name)).map((name) => [name, clone(cfg.memory[name])]))
    } else {
      delete out[key]
    }
  }
  delete out.tabs
  return out
}

export function failClosedCoreConfig(cfg) {
  const out = clone(cfg)
  out.ownerQQ = ''
  out.behaviorGate = { ...(out.behaviorGate || {}), ownerProactiveEnabled: false, diaryPublishEnabled: false }
  out.speakUp = { ...(out.speakUp || {}), enabled: false }
  out.diary = { ...(out.diary || {}), enabled: false }
  out.memory = { ...(out.memory || {}), enabled: false }
  return out
}

const HOT_RELOAD = new Set(['ownerName', 'ownerLevel', 'profilePerms', 'longTasks', 'allow', 'persona', 'group', 'titleFilter', 'model', 'chatModels', 'behaviorGate', 'speakUp', 'mood', 'diary'])

export function configAuthorityMetadata({ cfg, coreState, persistedCore = {}, hostConfig = {}, publicEffective = null, publicPersisted = null, secretPaths = [] } = {}) {
  const effective = publicEffective || cfg
  const persisted = publicPersisted || cfg
  const coreStatus = coreState?.status || 'unavailable'
  const blockedReason = coreState?.error || (coreStatus === 'core' ? '' : 'Core 策略不可用；已禁止 Core 所属设置的修改与敏感主动行为')
  const coreEnvOverrides = isObj(persistedCore.envOverrides) ? persistedCore.envOverrides : {}
  const effectiveCorePolicy = isObj(persistedCore.effectivePolicy) ? persistedCore.effectivePolicy : (persistedCore.policy || {})
  const groups = {}
  const secrets = [...SECRET_CONFIG_PATHS, ...secretPaths]
  groups.ownerQQ = { authority: 'core', editable: false, hotReload: false, requiresReload: false, requiresRestart: false, source: coreState?.source || 'unavailable', status: coreStatus, blockedReason, persistedValue: persistedCore.identity?.ownerQQ ?? '', effectiveValue: persistedCore.identity?.ownerQQ ?? effective.ownerQQ ?? '', runtimeValue: effective.ownerQQ ?? '' }
  for (const key of CORE_POLICY_KEYS) {
    const mixedMemory = key === 'memory'
    const envOverrides = Object.fromEntries(Object.entries(coreEnvOverrides).filter(([path]) => path === key || path.startsWith(`${key}.`)))
    groups[key] = {
      authority: mixedMemory ? 'core+plugin' : 'core',
      editable: coreStatus === 'core',
      hotReload: HOT_RELOAD.has(key),
      requiresReload: mixedMemory,
      requiresRestart: mixedMemory,
      source: mixedMemory ? `${coreState?.source || 'unavailable'}+plugin-config` : coreState?.source || 'unavailable',
      status: coreStatus,
      blockedReason,
      envOverrides,
      persistedValue: mixedMemory
        ? { ...(publicPersisted?.memory || {}), ...(persistedCore.policy?.memory || {}) }
        : persistedCore.policy?.[key] ?? null,
      effectiveValue: mixedMemory
        ? { ...(publicEffective?.memory || {}), ...(effectiveCorePolicy?.memory || {}) }
        : effectiveCorePolicy?.[key] ?? effective[key] ?? null,
      runtimeValue: effective[key] ?? null,
    }
  }
  for (const [key, value] of Object.entries(effective || {})) {
    if (key === 'ownerQQ' || CORE_POLICY_KEYS.includes(key) || groups[key]) continue
    const secretFields = secrets.filter((path) => path.startsWith(`${key}.`))
    const onlySecret = secretFields.length > 0 && Object.keys(value || {}).every((field) => secretFields.includes(`${key}.${field}`))
    const mixedSecret = secretFields.length > 0 && !onlySecret
    const requiresRestart = key === 'workspaceDir'
    groups[key] = {
      authority: mixedSecret ? 'plugin+secret' : secretFields.length ? 'secret' : 'plugin',
      editable: true,
      hotReload: !requiresRestart,
      requiresReload: false,
      requiresRestart,
      source: mixedSecret ? 'plugin-config+secret-store-or-adapter' : secretFields.length ? 'secret-store-or-adapter' : 'plugin-config',
      status: 'ok',
      blockedReason: '',
      envOverrides: {},
      persistedValue: persisted[key] ?? null,
      effectiveValue: value ?? null,
      runtimeValue: value ?? null,
    }
  }
  for (const key of HOST_CONFIG_KEYS) {
    groups[key] = { authority: 'dsh', editable: false, hotReload: false, requiresReload: false, requiresRestart: true, source: 'dsh-profile', status: 'ok', blockedReason: '', envOverrides: {}, persistedValue: hostConfig[key] ?? null, effectiveValue: hostConfig[key] ?? null, runtimeValue: hostConfig[key] ?? null }
  }
  return {
    schemaVersion: 1,
    core: {
      status: coreStatus,
      source: coreState?.source || 'unavailable',
      revision: coreState?.revision || null,
      fetchedAt: coreState?.fetchedAt || null,
      coreUrl: cfg?.memory?.coreUrl || '',
      identityId: persistedCore.identity?.identityId || null,
      blockedReason,
    },
    groups,
  }
}

export function mergePluginPatch(current, patch) {
  return merge(current, patch)
}
