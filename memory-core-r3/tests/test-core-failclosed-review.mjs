// 统一候选内部复核补强：身份/主人 fail-closed、配置与路径禁猜测、迁移原子性、健康真实化。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from '../src/db.js'
import { initIdentity, resolveCoreIdentity, getIdentity } from '../src/identity.js'
import { createStore } from '../src/store.js'
import { initP0ValueAxioms } from '../src/value-guard.js'
import { loadConfig } from '../src/config.js'
import { evaluateInShadow, initShadowDb, closeShadowDb } from '../src/shadow.js'
import { runMigrationV2 } from '../src/migration-v2.js'
import { exportPortable } from '../src/portable-export.js'
import { restorePortable } from '../src/portable-restore.js'

const OWNER_A = '10000001'
const OWNER_B = '10000002'
const ID_A = 'review-test-identity-a'

function makeDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-failclosed-'))
  const dbPath = path.join(dir, 'memory-core.db')
  const db = openDb(dbPath)
  t.after(() => {
    try { db.close() } catch {}
    try { closeShadowDb() } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return { dir, dbPath, db }
}

function addMemory(db, { id, seq, text = '合成记忆', chat = `private:${OWNER_A}` }) {
  db.prepare(`INSERT INTO memories (id, seq, text, kind, namespace, origin, source, chat_id, occurred_at, status, retention_class, evidence_json, created_at, updated_at)
    VALUES (?, ?, ?, 'fact', 'owner', 'legacy', 'auto', ?, ?, 'active', 'P2', '[]', ?, ?)`)
    .run(id, seq, text, chat, Date.now(), Date.now(), Date.now())
}

test('非空旧库缺身份：initIdentity / resolveCoreIdentity / createStore 全部拒绝接管', (t) => {
  const { db } = makeDb(t)
  addMemory(db, { id: 'mem-orphan', seq: 1 })
  assert.throws(() => initIdentity(db, { identityId: ID_A, creator: OWNER_A }), /IDENTITY_MISSING_ON_NONEMPTY_DB/)
  assert.throws(() => resolveCoreIdentity(db, { identityId: ID_A, creator: OWNER_A }), /IDENTITY_MISSING_ON_NONEMPTY_DB/)
  assert.throws(() => createStore({ db, cfg: { ownerQQ: OWNER_A, identityId: ID_A } }), /IDENTITY_MISSING_ON_NONEMPTY_DB/)
  assert.equal(getIdentity(db), null)
})

test('空库显式初始化必须保留永久 identityId（不得随机替换）', (t) => {
  const { db } = makeDb(t)
  const identity = initIdentity(db, { identityId: 'explicit-permanent-id', creator: OWNER_A })
  assert.equal(identity.identity_id, 'explicit-permanent-id')
  assert.equal(getIdentity(db).identity_id, 'explicit-permanent-id')
})

test('配置主人与既有 P0 羁绊不一致：initP0ValueAxioms 与 createStore 拒绝改绑', (t) => {
  const { db } = makeDb(t)
  initIdentity(db, { identityId: ID_A, creator: OWNER_A })
  initP0ValueAxioms(db, { ownerQQ: OWNER_A })
  assert.throws(() => initP0ValueAxioms(db, { ownerQQ: OWNER_B }), /OWNER_MISMATCH/)
  assert.throws(() => createStore({ db, cfg: { ownerQQ: OWNER_B, identityId: ID_A } }), /OWNER_MISMATCH/)
  const bond = db.prepare("SELECT about FROM memories WHERE slot_key = 'p0.axiom.owner_bond'").get()
  assert.equal(bond.about, OWNER_A)
})

test('缺配置文件直接报错，禁止静默退回开发配置', () => {
  const missing = path.join(os.tmpdir(), 'definitely-missing-mc-config-9x8y7z.json')
  assert.throws(() => loadConfig(missing), /MEMORY_CORE_CONFIG_REQUIRED/)
})

test('影子评估库必须显式路径，且单例尊重路径切换', (t) => {
  const { dir, db } = makeDb(t)
  assert.throws(() => initShadowDb(''), /SHADOW_DB_PATH_REQUIRED/)
  assert.throws(
    () => evaluateInShadow({ mainDb: db, sourceType: 'chat_extract', callerId: OWNER_A, ownerId: OWNER_A, text: '测试' }),
    /SHADOW_DB_PATH_REQUIRED/,
  )
  const pathA = path.join(dir, 'shadow-a.db')
  const pathB = path.join(dir, 'shadow-b.db')
  evaluateInShadow({ mainDb: db, sourceType: 'chat_extract', callerId: OWNER_A, ownerId: OWNER_A, text: '甲', shadowDbPath: pathA })
  evaluateInShadow({ mainDb: db, sourceType: 'chat_extract', callerId: OWNER_A, ownerId: OWNER_A, text: '乙', shadowDbPath: pathB })
  closeShadowDb()
  const a = new DatabaseSync(pathA)
  const b = new DatabaseSync(pathB)
  assert.equal(a.prepare('SELECT COUNT(*) n FROM shadow_eval_log').get().n, 1)
  assert.equal(b.prepare('SELECT COUNT(*) n FROM shadow_eval_log').get().n, 1)
  a.close()
  b.close()
})

test('迁移缺 owner 元数据：任何写入前失败，零半迁移', (t) => {
  const { db, dbPath } = makeDb(t)
  addMemory(db, { id: 'mem-legacy', seq: 1, text: '今天天气不错' })
  db.close()
  assert.throws(() => runMigrationV2({ dbPath, ownerQQ: '' }), /OWNER_QQ_REQUIRED/)
  const check = openDb(dbPath)
  try {
    const row = check.prepare('SELECT slot_key, retention_class FROM memories WHERE id = ?').get('mem-legacy')
    assert.equal(row.slot_key || '', '')
    assert.equal(check.prepare("SELECT COUNT(*) n FROM memories WHERE slot_key LIKE 'p0.%'").get().n, 0)
  } finally {
    check.close()
  }
})

test('迁移 owner 与既有羁绊冲突：拒绝且零写入；显式 --owner 正常迁移', (t) => {
  const { db, dbPath } = makeDb(t)
  initIdentity(db, { identityId: ID_A, creator: OWNER_A })
  initP0ValueAxioms(db, { ownerQQ: OWNER_A })
  addMemory(db, { id: 'mem-legacy-2', seq: 2, text: '普通存量记忆' })
  db.close()
  assert.throws(() => runMigrationV2({ dbPath, ownerQQ: OWNER_B }), /OWNER_MISMATCH/)
  const report = runMigrationV2({ dbPath, ownerQQ: OWNER_A })
  assert.equal(report.p0IntegrityOk, true)
  const check = openDb(dbPath)
  try {
    assert.equal(check.prepare("SELECT about FROM memories WHERE slot_key = 'p0.axiom.owner_bond'").get().about, OWNER_A)
  } finally {
    check.close()
  }
})

test('health 不得把缺 P0 / 缺身份的库伪装成 ok', (t) => {
  const { db, dir } = makeDb(t)
  initIdentity(db, { identityId: ID_A, creator: OWNER_A })
  const store = createStore({ db, cfg: { ownerQQ: OWNER_A, identityId: ID_A, dataDirAbs: dir } })
  assert.equal(store.health().status, 'degraded')
  initP0ValueAxioms(db, { ownerQQ: OWNER_A })
  const healthy = store.health()
  assert.equal(healthy.status, 'ok')
  assert.equal(healthy.p0Integrity.ok, true)
})

test('便携恢复：配置主人与恢复库羁绊不一致必须拒绝', (t) => {
  const { db, dbPath, dir } = makeDb(t)
  initIdentity(db, { identityId: ID_A, creator: OWNER_A })
  initP0ValueAxioms(db, { ownerQQ: OWNER_A })
  addMemory(db, { id: 'mem-portable-owner', seq: 1 })
  const cfgA = { identityId: ID_A, ownerQQ: OWNER_A, host: '127.0.0.1', port: 17931, callers: { admin: { base: 'admin', perms: ['*'] } } }
  const packageDir = path.join(dir, 'portable')
  exportPortable({ db, dbPath, cfg: cfgA, outDir: packageDir, label: 'owner mismatch review' })
  const cfgB = { ...cfgA, ownerQQ: OWNER_B }
  assert.throws(
    () => restorePortable({ packageDir, targetDataDir: path.join(dir, 'restored'), expectedIdentityId: ID_A, cfg: cfgB }),
    /OWNER_MISMATCH/,
  )
})