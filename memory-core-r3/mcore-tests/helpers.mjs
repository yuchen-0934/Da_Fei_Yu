// 测试公共工具：断言、隔离临时库、生产数据只读访问。
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../src/config.js'
import { openDb } from '../src/db.js'
import { createStore } from '../src/store.js'
import { migrate } from '../src/migrate.js'
import { initIdentity } from '../src/identity.js'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// B-19 注记：以下变量为旧版集成测试遗留定义，B4.2 起所有测试套件严格自包含运行，严禁依赖真实生产路径。
export const PROD_MEMORY_JS = join(process.env.DSH_HOME || 'D:/DSH/DSH-Home', 'profiles/desktop/node_modules/dsh-aurabot-qq/src/features/memory.js')

let passed = 0
let failed = 0
const failures = []

export function ok(cond, msg) {
  if (cond) { passed++ }
  else { failed++; failures.push(msg); console.error(`  ✗ ${msg}`) }
}

export function eq(a, b, msg) {
  const same = JSON.stringify(a) === JSON.stringify(b)
  if (same) passed++
  else { failed++; failures.push(`${msg} — 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); console.error(`  ✗ ${msg} — 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`) }
}

export function section(name) { console.log(`\n== ${name}`) }

export function finish(name) {
  console.log(`\n[${name}] passed=${passed} failed=${failed}`)
  if (failed) { console.error(failures.join('\n')); process.exit(1) }
}

/** 建一个隔离的临时库并跑迁移（用生产 memories.json 只读源）。cfg 的 dataDir 指向临时目录——
 *  绝不能沿用默认配置指向真实 data/（否则 backup/restore 类测试会碰到真实数据目录）。 */
export function tempStore({ withData = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mcore-test-'))
  const base = loadConfig()
  const cfgPath = join(dir, 'cfg.json')
  writeFileSync(cfgPath, JSON.stringify({ ...JSON.parse(readFileSync(base.configPath, 'utf8')), dataDir: dir }))
  const cfg = loadConfig(cfgPath)
  const dbPath = join(dir, 'memory-core.db') // 与 backup()/生产布局同名同路径
  if (withData) migrate({ cfg, dbPath, log: () => {} })
  const db = openDb(dbPath)
  initIdentity(db, { identityId: cfg.identityId, creator: cfg.ownerQQ })
  const store = createStore({ db, cfg })
  return { dir, cfg, db, dbPath, store, cleanup: () => { try { db.close() } catch {} try { rmSync(dir, { recursive: true, force: true }) } catch {} } }
}

export function prodMemories() {
  const dshPath = join(process.env.DSH_HOME || 'D:/DSH/DSH-Home', 'plugins-data/aurabot/memories.json')
  const vaultPath = 'D:/DaFeiYu/Memory/Continuity/home-a/memories.json'
  const p = existsSync(dshPath) ? dshPath : (existsSync(vaultPath) ? vaultPath : dshPath)
  if (!existsSync(p)) throw new Error(`生产记忆库不存在：${p}`)
  return JSON.parse(readFileSync(p, 'utf8').replace(/^﻿/, ''))
}
