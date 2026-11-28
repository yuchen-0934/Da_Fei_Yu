// 记忆核心服务入口：配置 → 打开 SQLite（唯一写者）→ 权限网关 → HTTP API。
// 运行隔离（设计 §3.2）：独立进程，与 DSH/QQ 插件/微信端生命周期解耦。
// 降级约定（设计 §3.4/§8）：本服务挂掉时外围应走本地只读缓存/outbox，而不是直接碰数据库文件。
import { loadConfig } from './config.js'
import { openDb } from './db.js'
import { createStore } from './store.js'
import { createApi } from './api.js'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { acquireInstanceLock, instanceIdentity } from './instance-lock.js'
import { resolveCoreIdentity } from './identity.js'
import { initP0ValueAxioms } from './value-guard.js'
import { assertListenSafe } from './runtime-safety.js'
import { assertAuthoritativeDbReady, assertAuthoritativeDbFingerprintMatches } from './db-preflight.js'
import { createConfigPolicy } from './config-policy.js'

// node:sqlite 的实验性警告会污染日志；其余警告照常输出
process.removeAllListeners('warning')
process.on('warning', (w) => {
  if (!/SQLite is an experimental feature/i.test(w.message)) console.warn(w)
})

const cfg = loadConfig(undefined, { applyEnvOverrides: false })
const dbPath = resolve(cfg.dataDirAbs, 'memory-core.db')
const releaseInstance = acquireInstanceLock(cfg.dataDirAbs)
const identity = instanceIdentity(cfg)
let dbFingerprint = null
try {
  dbFingerprint = assertAuthoritativeDbReady(dbPath, cfg)
  assertAuthoritativeDbFingerprintMatches(dbPath, dbFingerprint)
} catch (err) {
  console.error(`[memory-core] FAIL-CLOSED: ${err.message}`)
  releaseInstance()
  process.exit(1)
}
const db = openDb(dbPath)
const coreIdentity = resolveCoreIdentity(db, { identityId: cfg.identityId, creator: cfg.ownerQQ })
const configPolicy = createConfigPolicy({ cfg })
const store = createStore({ db, cfg })
// Fail-Closed：锚点特质 / P0 公理初始化失败必须停机，禁止带病监听
store.ensureAnchorTraits()
initP0ValueAxioms(db, cfg)
const server = createApi({ cfg, store, configPolicy })
server.prependListener('request', (_req, res) => res.setHeader('X-Memory-Core-Instance', identity))

assertListenSafe(cfg)
server.listen(cfg.port, cfg.host, () => {
  console.log(`[memory-core] listening on http://${cfg.host}:${cfg.port} pid=${process.pid}`)
  console.log(`[memory-core] db = ${dbPath}`)
  console.log(`[memory-core] health: GET /health   callers: ${Object.keys(cfg.callers).join(', ')}`)
  const h = store.health()
  const identityHash = createHash('sha256').update(coreIdentity.identity_id).digest('hex')
  console.log(`[memory-core] identity_sha256: ${identityHash} continuity=${coreIdentity.continuity_status}`)
  console.log(`[memory-core] counts: memories=${h.counts.memories} episodes=${h.counts.episodes} persons=${h.counts.persons} evidence=${h.counts.evidence} migrated=${h.migrated}`)
})

// 单实例守门（唯一写者不变量）：端口被占说明已有服务在跑，直接退出而不是双开写库
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`[memory-core] 端口 ${cfg.port} 已被占用——已有实例在运行，本进程退出（唯一写者保护）`)
    try { db.close() } catch {}
    releaseInstance()
    process.exit(1)
  }
  console.error('[memory-core] 服务错误：', e)
  process.exit(1)
})

function shutdown() {
  console.log('[memory-core] shutting down…')
  server.close(() => { db.close(); releaseInstance(); process.exit(0) })
  setTimeout(() => process.exit(0), 3000).unref()
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
