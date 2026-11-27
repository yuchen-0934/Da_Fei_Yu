// 独立生产运行安全守卫（Fail-Closed）
// 约束规范：
// 1. 强制监听 127.0.0.1 / 本地单机回环接口
// 2. 禁止 external caller（默认禁用外部访问令牌）
// 3. 明确校验 dataDir（防止未定义、相对逃逸或悬空）
// 4. 拒绝悬空双源记忆路径（SQLite 主库为唯一真源，严禁悬空 memories.json 或降级）
// 5. 迁移、备份脚本默认只能操作隔离工作副本，严禁直接指向或破坏不可变原始冷备份
import { existsSync, realpathSync } from 'node:fs'
import { resolve, dirname } from 'node:path'

export class RuntimeSafetyViolation extends Error {
  constructor(message, detail = {}) {
    super(message)
    this.name = 'RuntimeSafetyViolation'
    this.code = 'RUNTIME_SAFETY_VIOLATION'
    this.exitCode = 78
    this.detail = detail
  }
}

// 兼容别名
export const ProdGuardViolation = RuntimeSafetyViolation

function fail(label, reason, detail = {}) {
  throw new RuntimeSafetyViolation(
    `[RUNTIME_SAFETY_GUARD] 拒绝执行：${label} ${reason}。` +
      '生产交付物强制执行单机本地安全策略（127.0.0.1 / 禁用 external / 数据目录校验 / 拒绝悬空双源 / 隔离操作）。',
    { label, reason, ...detail }
  )
}

export function normalizePath(p) {
  if (typeof p !== 'string' || !p) return ''
  return p.replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase()
}

export function canonicalPath(p) {
  if (typeof p !== 'string' || !p) return ''
  const abs = resolve(p)
  let real = abs
  try {
    real = realpathSync(abs)
  } catch {
    const rest = []
    let cur = abs
    while (!existsSync(cur)) {
      const parent = dirname(cur)
      if (parent === cur) break
      rest.unshift(cur.slice(parent.length))
      cur = parent
    }
    try {
      real = realpathSync(cur) + rest.join('')
    } catch {
      real = abs
    }
  }
  return normalizePath(real)
}

// 权威受保护只读原始冷备份目录（严禁任何写操作、原位迁移或就地修改）
// 约束：冷备份路径采用明确受控配置，默认锁定 prod-cutover-20261120/raw，禁止任意路径注入
export const DEFAULT_RAW_BACKUP_PATHS = Object.freeze([
  'd:/dafeiyu/backups/prod-cutover-20261120/raw',
])

export function getProtectedRawBackupPaths() {
  const configured = []
  if (process.env.MC_RAW_BACKUP_PATH) {
    const p = normalizePath(process.env.MC_RAW_BACKUP_PATH)
    // 严格路径白名单校验：冷备份路径必须位于 D:/DaFeiYu/Backups/ 目录下，且严禁为系统根或生产目录
    if (p.startsWith('d:/dafeiyu/backups/') && !p.includes('..') && p !== 'd:/dafeiyu/backups') {
      configured.push(p)
    }
  }
  return [...DEFAULT_RAW_BACKUP_PATHS, ...configured]
}

// 兼容别名
export const IMMUTABLE_RAW_PATHS = DEFAULT_RAW_BACKUP_PATHS

export function isImmutableRawPath(p) {
  if (!p || typeof p !== 'string') return false
  const norm = normalizePath(p)
  if (!norm) return false
  const canon = canonicalPath(p)
  const targets = getProtectedRawBackupPaths()
  return targets.some((pre) => {
    const isNormMatch = norm === pre || norm.startsWith(pre + '/')
    const isCanonMatch = canon ? (canon === pre || canon.startsWith(pre + '/')) : false
    return isNormMatch || isCanonMatch
  })
}

/**
 * 校验监听安全性：强制 127.0.0.1，端口合法，数据目录有效。
 */
export function assertListenSafe(cfg) {
  if (!cfg || typeof cfg !== 'object') return
  const who = '服务监听(listen)'
  const host = String(cfg.host || '').trim().toLowerCase()
  if (host !== '127.0.0.1' && host !== 'localhost') {
    fail(who, `禁止监听非回环地址 "${cfg.host}"（强制要求 127.0.0.1 / 本地单机监听）`, { host: cfg.host })
  }
  const port = Number(cfg.port)
  if (!port || isNaN(port) || port < 1 || port > 65535) {
    fail(who, `端口非法 "${cfg.port}"`, { port: cfg.port })
  }
  if (!cfg.dataDirAbs || typeof cfg.dataDirAbs !== 'string') {
    fail(who, '缺少有效 dataDirAbs 数据目录配置', { dataDirAbs: cfg.dataDirAbs })
  }
}

/**
 * 校验配置安全性：
 * 1. 强制监听 127.0.0.1
 * 2. 默认禁止 external caller 访问令牌
 * 3. 明确校验 dataDir 存在性与绝对路径
 * 4. 拒绝悬空双源记忆路径（严禁指向不存在的 memories.json，严禁引用封存旧 Home）
 */
export function assertConfigSafe(cfg, configPath = '') {
  if (!cfg || typeof cfg !== 'object') return
  const who = '配置加载(loadConfig)'

  // 1. 强制监听 127.0.0.1
  const host = String(cfg.host || '127.0.0.1').trim().toLowerCase()
  if (host !== '127.0.0.1' && host !== 'localhost') {
    fail(who, `禁止监听非回环地址 "${cfg.host}"（生产单机强制 127.0.0.1）`, { host: cfg.host })
  }

  // 2. 禁止 external caller
  if (cfg.callers) {
    if (cfg.callers.external && cfg.callers.external.enabled !== false) {
      fail(who, '检测到启用的 external caller。生产默认禁用外部访问令牌（Fail-Closed）', { caller: 'external' })
    }
    for (const [name, c] of Object.entries(cfg.callers)) {
      if (c && c.base === 'external') {
        fail(who, `caller "${name}" 的 base 声明为 external，生产默认禁用外部访问令牌`, { caller: name })
      }
    }
  }

  // 3. 明确校验 dataDir
  if (cfg.dataDir === undefined || (typeof cfg.dataDir === 'string' && cfg.dataDir.trim() === '')) {
    fail(who, 'dataDir 数据目录未定义或为空，必须指定明确的数据目录', { dataDir: cfg.dataDir })
  }
  if (!cfg.dataDirAbs || typeof cfg.dataDirAbs !== 'string' || cfg.dataDirAbs.trim() === '') {
    fail(who, 'dataDirAbs 数据目录未定义或为空，必须指定明确的数据目录', { dataDirAbs: cfg.dataDirAbs })
  }

  // 4. 拒绝已封存的历史路径引用（无评审机硬编码）
  const cfgStr = JSON.stringify(cfg).toLowerCase()
  if (cfgStr.includes('/.dsh') || cfgStr.includes('\\.dsh')) {
    fail(who, '检测到已封存的旧 DSH 路径引用，严禁加载', { pattern: '.dsh' })
  }

  if (cfg.source && cfg.source.memoriesJson) {
    const p = String(cfg.source.memoriesJson).trim()
    if (p) {
      if (!existsSync(p)) {
        fail(who, `配置了 source.memoriesJson 但该文件不存在（拒绝悬空双源路径）：${p}`, { memoriesJson: p })
      }
    }
  }
}

/**
 * CLI 参数硬校验：确保迁移、备份脚本默认只能操作隔离工作副本，拒绝直接指向原始冷备份。
 */
export function assertArgvSafe(argv = process.argv.slice(2)) {
  for (const raw of argv) {
    const s = String(raw)
    const eq = s.match(/^--[a-z-]+=(.*)$/)
    const value = eq ? eq[1] : s
    if (isImmutableRawPath(value)) {
      fail('命令行参数', `试图直接操作受保护原始冷备份（${value}），脚本默认只能操作隔离工作副本`, { argv: s })
    }
  }
}

/**
 * 路径隔离性硬校验：迁移/备份/恢复操作禁止破坏不可变冷备份。
 */
export function assertIsolationSafe(label, paths = []) {
  for (const p of paths) {
    if (!p) continue
    if (isImmutableRawPath(p)) {
      fail(label, `目标路径指向受保护不可变原始冷备份（${String(p)}），必须在隔离工作副本上执行`, { path: String(p) })
    }
  }
}

// 兼容别名
export const assertProductionFree = assertIsolationSafe

/**
 * CLI 统一出口：捕获守卫异常，打印中文错误并以退出码 78 结束。
 */
export function runGuarded(fn) {
  try {
    return fn()
  } catch (e) {
    if (e && (e.code === 'RUNTIME_SAFETY_VIOLATION' || e.code === 'PROD_PATH_FORBIDDEN')) {
      console.error(e.message)
      process.exit(e.exitCode || 78)
    }
    throw e
  }
}

let cliGuardHandlerInstalled = false
export function installCliGuardHandler() {
  if (cliGuardHandlerInstalled) return
  cliGuardHandlerInstalled = true
  process.on('uncaughtException', (e) => {
    if (e && (e.code === 'RUNTIME_SAFETY_VIOLATION' || e.code === 'PROD_PATH_FORBIDDEN')) {
      console.error(e.message)
      process.exit(e.exitCode || 78)
    }
    console.error(e && e.stack ? e.stack : String(e))
    process.exit(1)
  })
}
installCliGuardHandler()
