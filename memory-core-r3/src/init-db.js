// 独立、显式授权的首次安装初始化入口。
// 仅在显式传入 --confirm-init 时执行，且拒绝覆盖已存在的非空数据库。
import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { loadConfig } from './config.js'
import { openDb } from './db.js'
import { createStore } from './store.js'
import { resolveCoreIdentity } from './identity.js'
import { initP0ValueAxioms } from './value-guard.js'
import { acquireInstanceLock } from './instance-lock.js'

if (!process.argv.includes('--confirm-init')) {
  console.error('[memory-core:init-db] 拒绝执行：首次安装初始化必须显式传入 --confirm-init')
  process.exit(1)
}

const cfg = loadConfig()
const dbPath = resolve(cfg.dataDirAbs, 'memory-core.db')
if (existsSync(`${dbPath}-journal`)) {
  console.error(`[memory-core:init-db] 拒绝执行：检测到 SQLite 回滚日志 (${dbPath}-journal)`)
  process.exit(1)
}
if (existsSync(dbPath) && statSync(dbPath).size > 0) {
  console.error(`[memory-core:init-db] 拒绝覆盖：权威数据库已存在且非空 (${dbPath})`)
  process.exit(1)
}

const releaseLock = acquireInstanceLock(cfg.dataDirAbs)
try {
  if (existsSync(`${dbPath}-journal`)) {
    console.error(`[memory-core:init-db] 拒绝执行：检测到 SQLite 回滚日志 (${dbPath}-journal)`)
    process.exit(1)
  }
  if (existsSync(dbPath) && statSync(dbPath).size > 0) {
    console.error(`[memory-core:init-db] 拒绝覆盖：权威数据库已存在且非空 (${dbPath})`)
    process.exit(1)
  }
  const db = openDb(dbPath)
  try {
    const coreIdentity = resolveCoreIdentity(db, { identityId: cfg.identityId, creator: cfg.ownerQQ })
    const store = createStore({ db, cfg })
    store.ensureAnchorTraits()
    initP0ValueAxioms(db, cfg)
    console.log(`[memory-core:init-db] 初始化成功：db=${dbPath} identity=${coreIdentity.identity_id}`)
  } finally {
    db.close()
  }
} finally {
  releaseLock()
}
