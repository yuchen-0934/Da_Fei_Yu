// 配置加载：默认 config/default.json，可用环境变量 MC_CONFIG 指向别的配置文件。
// dataDir 相对包根解析；token 表在加载时建成 Map 供权限网关查。
import { readFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertConfigSafe } from './runtime-safety.js'
import { requireOwnerQQ } from './runtime-config.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function normalizeAutoMem(value = {}) {
  return {
    shadow: { enabled: Boolean(value?.shadow?.enabled ?? value?.shadow ?? false) },
    tier1: { enabled: Boolean(value?.tier1?.enabled ?? value?.tier1 ?? true) },
    tier2: { enabled: Boolean(value?.tier2?.enabled ?? value?.tier2 ?? true) },
    ownerRememberP1Auto: Boolean(value?.ownerRememberP1Auto ?? true),
    naturalCorrection: Boolean(value?.naturalCorrection ?? true),
  }
}

export function applyAutoMemEnvOverrides(cfg) {
  const autoMem = normalizeAutoMem(cfg.autoMem)
  if (process.env.MC_AUTO_MEM_SHADOW !== undefined) autoMem.shadow.enabled = process.env.MC_AUTO_MEM_SHADOW === 'true'
  if (process.env.MC_AUTO_MEM_TIER1 !== undefined) autoMem.tier1.enabled = process.env.MC_AUTO_MEM_TIER1 !== 'false'
  if (process.env.MC_AUTO_MEM_TIER2 !== undefined) autoMem.tier2.enabled = process.env.MC_AUTO_MEM_TIER2 !== 'false'
  if (process.env.MC_OWNER_REMEMBER_P1_AUTO !== undefined) autoMem.ownerRememberP1Auto = process.env.MC_OWNER_REMEMBER_P1_AUTO !== 'false'
  if (process.env.MC_AUTO_MEM_NATURAL_CORRECTION !== undefined) autoMem.naturalCorrection = process.env.MC_AUTO_MEM_NATURAL_CORRECTION !== 'false'
  cfg.autoMem = autoMem
  return autoMem
}

export function loadConfig(file, { applyEnvOverrides = true } = {}) {
  const defaultPath = resolve(ROOT, 'config/default.json')
  const path = file || process.env.MC_CONFIG || defaultPath
  if (!existsSync(path)) {
    throw new Error(`[MEMORY_CORE_CONFIG_REQUIRED] 配置文件不存在：${path}；禁止静默退回开发配置`)
  }
  const cfg = JSON.parse(readFileSync(path, 'utf8'))
  cfg.root = ROOT
  cfg.configPath = path
  cfg.dataDirAbs = resolve(ROOT, cfg.dataDir || 'data-sandbox')
  // 相对源路径统一锚定到本仓根（禁止 cwd / 环境变量改变数据源指向）
  for (const key of ['memoriesJson', 'chatlogDir']) {
    if (cfg.source && typeof cfg.source[key] === 'string') cfg.source[key] = resolve(ROOT, cfg.source[key])
  }
  if (cfg.extract && typeof cfg.extract.chatlogArchiveDir === 'string') {
    cfg.extract.chatlogArchiveDir = resolve(ROOT, cfg.extract.chatlogArchiveDir)
  }
  cfg.search = {
    defaultMode: 'legacy',
    defaultLimit: 6,
    minScore: 0.35,
    episodePenalty: 0.5,
    episodeTtlDays: 3,
    ...(cfg.search || {}),
  }
  cfg.autoMem = normalizeAutoMem(cfg.autoMem)
  if (applyEnvOverrides) applyAutoMemEnvOverrides(cfg)

  // 旧的条件式 isDev 闸门已下线：改为 loadConfig 末尾的无条件 Fail-Closed 守卫。
  // 已移除 DSH_HOME 动态改写：环境变量不得改变数据源指向（R3 隔离红线）。

  // R3 永久研发隔离：端口/路径/凭据全部 Fail-Closed（无普通环境变量旁路）。
  assertConfigSafe(cfg, path)
  cfg.ownerQQ = requireOwnerQQ(cfg)
  const tokens = new Map()
  for (const [name, c] of Object.entries(cfg.callers || {})) {
    if (!c.token) throw new Error(`caller ${name} 缺少 token`)
    if (tokens.has(c.token)) throw new Error(`token 重复：${name}`)
    tokens.set(c.token, { name, base: c.base, perms: new Set(c.perms || []) })
  }
  cfg.tokenMap = tokens
  return cfg
}
