// G1 生产启动预检：只校验 Memory Core 自身依赖，不探测 DSH / SnowLuma / QQ。
// 预检只读权威数据库；SQLite 完整性、外键、Schema 与身份校验在隔离快照中完成。
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

import { loadConfig } from '../src/config.js'
import { assertAuthoritativeDbReady } from '../src/db-preflight.js'

const ENTRY = fileURLToPath(import.meta.url)

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

function canonicalPath(value) {
  if (!value) throw new Error('PRODUCTION_PREFLIGHT_PATH_REQUIRED: 缺少必需路径')
  return realpathSync.native(resolve(value)).toLowerCase()
}

function requireEnv(name) {
  const value = String(process.env[name] || '').trim()
  if (!value) throw new Error(`PRODUCTION_PREFLIGHT_ENV_REQUIRED: 缺少 ${name}`)
  return value
}

function assertNodeVersion() {
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 22 || (major === 22 && minor < 5)) {
    throw new Error(`PRODUCTION_PREFLIGHT_NODE_UNSUPPORTED: Node >=22.5 required, actual=${process.versions.node}`)
  }
}

/**
 * 生产 wrapper 的纯函数预检入口。
 * 所有期望路径/端口均由 wrapper 显式传入，禁止静默使用开发默认值。
 */
export function preflightProduction({
  configPath,
  expectedRoot,
  expectedDataDir,
  expectedPort = 7921,
  requiredCallers = [],
} = {}) {
  assertNodeVersion()
  if (!configPath) throw new Error('PRODUCTION_PREFLIGHT_CONFIG_REQUIRED: 缺少 MC_CONFIG')
  if (!existsSync(configPath)) throw new Error('PRODUCTION_PREFLIGHT_CONFIG_MISSING: 生产配置不存在')
  if (!existsSync(expectedRoot)) throw new Error('PRODUCTION_PREFLIGHT_ROOT_MISSING: canonical Core 根目录不存在')
  if (!existsSync(expectedDataDir)) throw new Error('PRODUCTION_PREFLIGHT_DATA_DIR_MISSING: 权威数据目录不存在')

  const root = canonicalPath(expectedRoot)
  const dataDir = canonicalPath(expectedDataDir)
  const cfg = loadConfig(configPath)

  if (canonicalPath(cfg.root) !== root) {
    throw new Error('PRODUCTION_PREFLIGHT_ROOT_MISMATCH: 配置解析根目录不是指定 canonical Core')
  }
  if (canonicalPath(cfg.dataDirAbs) !== dataDir) {
    throw new Error('PRODUCTION_PREFLIGHT_DATA_DIR_MISMATCH: 配置未绑定指定权威数据目录')
  }
  if (cfg.host !== '127.0.0.1') {
    throw new Error(`PRODUCTION_PREFLIGHT_HOST_MISMATCH: 必须监听 127.0.0.1, actual=${cfg.host}`)
  }
  if (Number(cfg.port) !== Number(expectedPort)) {
    throw new Error(`PRODUCTION_PREFLIGHT_PORT_MISMATCH: 必须使用端口 ${expectedPort}`)
  }

  for (const name of requiredCallers) {
    const caller = cfg.callers?.[name]
    if (!caller || caller.enabled === false || !String(caller.token || '').trim()) {
      throw new Error(`PRODUCTION_PREFLIGHT_CALLER_REQUIRED: ${name}`)
    }
    if (caller.base === 'external') {
      throw new Error(`PRODUCTION_PREFLIGHT_EXTERNAL_CALLER_FORBIDDEN: ${name}`)
    }
  }

  const dbPath = join(cfg.dataDirAbs, 'memory-core.db')
  const fingerprint = assertAuthoritativeDbReady(dbPath, cfg)

  return {
    ok: true,
    node: process.versions.node,
    root,
    dataDir,
    port: Number(cfg.port),
    configSha256: sha256(readFileSync(configPath)),
    dbSha256: fingerprint.dbMeta.hash,
    identitySha256: sha256(fingerprint.identityId),
    foreignKeyViolations: fingerprint.foreignKeyViolations,
  }
}

function main() {
  try {
    const expectedPort = Number(requireEnv('MC_EXPECTED_PORT'))
    if (!Number.isInteger(expectedPort) || expectedPort < 1 || expectedPort > 65535) {
      throw new Error('PRODUCTION_PREFLIGHT_PORT_INVALID: MC_EXPECTED_PORT 非法')
    }
    const requiredCallers = String(process.env.MC_REQUIRED_CALLERS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const result = preflightProduction({
      configPath: requireEnv('MC_CONFIG'),
      expectedRoot: requireEnv('MC_EXPECTED_ROOT'),
      expectedDataDir: requireEnv('MC_EXPECTED_DATA_DIR'),
      expectedPort,
      requiredCallers,
    })
    console.log(JSON.stringify({ stage: 'production-preflight', ...result }))
  } catch (error) {
    console.error(`[memory-core-preflight] FAIL-CLOSED: ${error?.message || String(error)}`)
    process.exitCode = 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(ENTRY)) main()
