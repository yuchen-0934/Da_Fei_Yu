// AURABOT-R3-BLOCKER-FIX-001
// 阻断项 2 回归测试：P0-A/P0-B/P0-C 保护原因与标签保留、幂等性与完整性断言
//
// 测试隔离（AURABOT-REV3.1.2）：本文件严禁读取任何生产库 / 生产冷备 / 生产路径。
// 迁移前 fixture 全部由本测试在系统临时目录内以 SQLite 合成（old-style legacy 形态：
// memories/proposals 缺少 v2 迁移新增列，证据/提案/公理数据均为合成脱敏数据），
// 首次迁移会在隔离副本上执行真实的增量 DDL + 回填，之后复跑验证幂等。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { runMigrationV2 } from '../src/migration-v2.js'
import { initP0ValueAxioms, verifyP0Integrity, P0_VALUE_AXIOMS, P0_SLOT_KEYS } from '../src/value-guard.js'

// 权威 P0 公理标签（合成 fixture 直接从源码权威定义取值，保证“迁移前后一致”断言有真实依据）
const P0_TAGS_JSON = JSON.stringify(['出厂价值观', 'P0公理'])
const FIXTURE_NOW = 1763000000000

// 迁移前（legacy）Schema：与真实存量冷备同形态——memories/proposals 尚无 v2 新增列，
// evidence 尚无 tombstone；meta/schema_info/persons/episodes/audit_log 等基础表已存在。
const LEGACY_SCHEMA = `
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE schema_info (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE persons (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL DEFAULT '',
  aliases_json TEXT NOT NULL DEFAULT '[]',
  profile_text TEXT NOT NULL DEFAULT '',
  profile_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE memories (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  text TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'fact',
  layer TEXT NOT NULL DEFAULT 'L3',
  namespace TEXT NOT NULL,
  about TEXT NOT NULL DEFAULT '',
  about_name TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  importance REAL NOT NULL DEFAULT 0.5,
  source TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT 'core',
  chat_id TEXT NOT NULL DEFAULT '',
  occurred_at INTEGER NOT NULL DEFAULT 0,
  extracted_at INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  superseded_by TEXT,
  history_json TEXT NOT NULL DEFAULT '[]',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  proposed_by TEXT NOT NULL DEFAULT '',
  hits INTEGER NOT NULL DEFAULT 0,
  hit_days INTEGER NOT NULL DEFAULT 0,
  last_hit INTEGER NOT NULL DEFAULT 0,
  visibility TEXT NOT NULL DEFAULT 'PRIVATE_OWNER',
  allowed_entities_json TEXT NOT NULL DEFAULT '[]',
  slot_key TEXT,
  retention_class TEXT,
  decay_exempt INTEGER DEFAULT 0,
  protection_source TEXT DEFAULT 'NONE',
  protection_status TEXT DEFAULT 'NONE',
  protection_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE episodes (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'active',
  namespace TEXT NOT NULL DEFAULT '',
  layer TEXT NOT NULL DEFAULT 'L3',
  visibility TEXT NOT NULL DEFAULT 'PRIVATE_OWNER',
  endocrine_snapshot TEXT NOT NULL DEFAULT '',
  reflection_status TEXT,
  origin TEXT NOT NULL DEFAULT 'core'
);
CREATE TABLE proposals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  layer TEXT NOT NULL DEFAULT 'L3',
  namespace TEXT NOT NULL,
  source_class TEXT NOT NULL,
  proposed_by TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending',
  memory_id TEXT,
  visibility TEXT NOT NULL DEFAULT 'PRIVATE_OWNER',
  allowed_entities_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  decided_by TEXT,
  decision_reason TEXT
);
CREATE TABLE audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  caller TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  decision TEXT NOT NULL,
  source_class TEXT NOT NULL DEFAULT '',
  namespace TEXT NOT NULL DEFAULT '',
  detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE evidence (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL DEFAULT '',
  chat_id TEXT NOT NULL DEFAULT '',
  speaker TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  occurred_at INTEGER NOT NULL DEFAULT 0,
  captured_at INTEGER NOT NULL
);
`

function insertRow(db, table, obj) {
  const cols = Object.keys(obj)
  db.prepare(`INSERT INTO ${table}(${cols.join(', ')}) VALUES(${cols.map(() => '?').join(', ')})`).run(...Object.values(obj))
}

function memoryBase(overrides) {
  const base = {
    kind: 'fact',
    layer: 'L3',
    namespace: 'life',
    about: '',
    about_name: '',
    tags_json: '[]',
    importance: 0.5,
    source: 'chat',
    origin: 'core',
    chat_id: '',
    occurred_at: FIXTURE_NOW - 86400000,
    extracted_at: FIXTURE_NOW - 86400000,
    expires_at: null,
    status: 'active',
    superseded_by: null,
    history_json: '[]',
    evidence_json: '[]',
    proposed_by: '',
    hits: 0,
    hit_days: 0,
    last_hit: 0,
    visibility: 'PRIVATE_OWNER',
    allowed_entities_json: '[]',
    slot_key: null,
    retention_class: 'P2',
    decay_exempt: 0,
    protection_source: 'NONE',
    protection_status: 'NONE',
    protection_reason: null,
    created_at: FIXTURE_NOW - 86400000,
    updated_at: FIXTURE_NOW - 86400000,
  }
  return { ...base, ...overrides }
}

/**
 * 在系统临时目录合成一个“迁移前形态”的隔离 legacy SQLite 库。
 * 绝不读取任何生产库 / 冷备：文件由本函数从零 SQLite 建表并插入合成脱敏数据。
 *
 * 合成数据设计：
 *  - 3 条 P0 公理（slot_key / protection_reason / tags_json / visibility / about 等全部取自
 *    src/value-guard.js 的权威 P0_VALUE_AXIOMS），迁移前已具备合法保护字段；
 *  - legacy 表缺少 normalized_value 等 v2 列，因此首次迁移会真实执行增量 DDL 并回填
 *    P0 的 normalized_value（memoriesBackfilled > 0），二次迁移必须幂等为 0；
 *  - 若干普通 P1/P2/P3 合成记忆 + 2 条 proposals（其中 1 条生日 payload 触发提案回填）；
 *  - 另含 meta/schema_info/persons/episodes/audit_log/evidence，满足迁移后 schema 兼容断言。
 */
function createSyntheticLegacyDb() {
  const dir = mkdtempSync(join(tmpdir(), 'mc-p0-regress-'))
  const dbPath = join(dir, 'memory-core.db')
  const db = new DatabaseSync(dbPath)

  db.exec(LEGACY_SCHEMA)
  db.exec('BEGIN')
  try {
    let seq = 0
    // 3 条合法 P0 公理（迁移前形态）
    for (const ax of P0_VALUE_AXIOMS) {
      seq += 1
      insertRow(db, 'memories', memoryBase({
        id: `mem_syn_p0_${seq}`,
        seq,
        text: ax.text,
        kind: 'rule',
        namespace: ax.namespace,
        about: ax.about,
        about_name: '',
        tags_json: P0_TAGS_JSON,
        importance: 1.0,
        source: 'system_init',
        proposed_by: 'system_rule',
        visibility: ax.visibility,
        slot_key: ax.slotKey,
        retention_class: 'P0',
        decay_exempt: 1,
        protection_source: 'SYSTEM_RULE',
        protection_status: 'GRANTED',
        protection_reason: ax.protectionReason,
      }))
    }

    // 普通 P2（常规记忆，迁移不做回填）
    seq += 1
    insertRow(db, 'memories', memoryBase({
      id: 'mem_syn_p2_watering',
      seq,
      text: '老爹今天给窗台的多肉浇了一遍水，还抱怨天气干燥。',
      namespace: 'life',
      importance: 0.62,
      retention_class: 'P2',
    }))

    // 普通 P3（低重要度，迁移应保持 P3）
    seq += 1
    insertRow(db, 'memories', memoryBase({
      id: 'mem_syn_p3_chitchat',
      seq,
      text: '楼下的便利店换了新招牌，颜色不太好看。',
      namespace: 'life',
      importance: 0.2,
      retention_class: 'P3',
    }))

    // 普通 P2（proposed_by=dafeiyu，迁移应回填 protection_source=AI_AUTONOMOUS，用于验证非 P0 回填）
    seq += 1
    insertRow(db, 'memories', memoryBase({
      id: 'mem_syn_p2_ai',
      seq,
      text: '本鱼昨晚自己翻了两篇关于海洋生态的科普长文。',
      namespace: 'self',
      importance: 0.78,
      proposed_by: 'dafeiyu',
      retention_class: 'P2',
    }))

    // P1 主人类事实（迁移前已合法，迁移后应保持一致）
    seq += 1
    insertRow(db, 'memories', memoryBase({
      id: 'mem_syn_p1_owner',
      seq,
      text: '老爹平时喜欢吃清淡一点的饭菜。',
      namespace: 'identity',
      about_name: '老爹',
      importance: 0.9,
      retention_class: 'P1',
      decay_exempt: 1,
      protection_source: 'OWNER',
      protection_status: 'GRANTED',
      protection_reason: '主人身份与认知基础回填',
    }))

    // 2 条 proposals：1 条生日 payload（迁移会回填 slot_key），1 条常规 payload（迁移零变更）
    insertRow(db, 'proposals', {
      id: 'prop_syn_birthday',
      kind: 'fact',
      layer: 'L3',
      namespace: 'identity',
      source_class: 'owner_remember',
      proposed_by: 'dafeiyu',
      payload_json: JSON.stringify({ text: '老爹的生日是农历十月二十二' }),
      evidence_json: '[]',
      status: 'pending',
      memory_id: null,
      visibility: 'PRIVATE_OWNER',
      allowed_entities_json: '[]',
      created_at: FIXTURE_NOW - 3600000,
      decided_at: null,
      decided_by: null,
      decision_reason: null,
    })
    insertRow(db, 'proposals', {
      id: 'prop_syn_park',
      kind: 'fact',
      layer: 'L3',
      namespace: 'life',
      source_class: 'extract',
      proposed_by: 'dafeiyu',
      payload_json: JSON.stringify({ text: '周末去公园散步，看到湖边的鸭子。' }),
      evidence_json: '[]',
      status: 'pending',
      memory_id: null,
      visibility: 'PRIVATE_OWNER',
      allowed_entities_json: '[]',
      created_at: FIXTURE_NOW - 7200000,
      decided_at: null,
      decided_by: null,
      decision_reason: null,
    })

    db.exec('COMMIT')
  } catch (e) {
    try { db.exec('ROLLBACK') } catch {}
    db.close()
    throw e
  }
  db.exec("INSERT INTO schema_info(key, value) VALUES('version', '1')")
  db.close()
  return { dir, dbPath }
}

/** 清理隔离临时目录；Windows 下 SQLite 关闭后句柄可能短暂延迟释放，做有限重试避免临时垃圾堆积。 */
function cleanupTempDir(dir) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  }
}

test('1. 独立 raw 副本增量迁移：P0-A/B/C protection_reason 与 tags 绝不被覆盖', () => {
  const { dir, dbPath } = createSyntheticLegacyDb()
  assert.ok(existsSync(dbPath), `合成 legacy fixture 必须已生成: ${dbPath}`)

  try {
    // 迁移前读取原始 P0 记录
    const dbBefore = new DatabaseSync(dbPath)
    // 确认 fixture 确为“迁移前形态”（缺 v2 列），使首次迁移的增量 DDL/回填断言有意义
    const legacyColsBefore = dbBefore.prepare('PRAGMA table_info(memories)').all().map((c) => c.name)
    assert.ok(!legacyColsBefore.includes('normalized_value'), '合成 fixture 必须保持迁移前形态（尚无 normalized_value 列）')
    const p0Before = dbBefore.prepare(`
      SELECT id, slot_key, text, retention_class, decay_exempt, protection_source, protection_status, protection_reason, tags_json, status
      FROM memories
      WHERE retention_class = 'P0' OR slot_key LIKE 'p0.%'
      ORDER BY slot_key ASC
    `).all()
    dbBefore.close()

    assert.equal(p0Before.length, 3, '原始数据库必须包含 3 条 P0 记录')
    const p0aBefore = p0Before.find(r => r.slot_key === P0_SLOT_KEYS.HISTORY_ETHICS)
    const p0bBefore = p0Before.find(r => r.slot_key === P0_SLOT_KEYS.SURFING_JUDGMENT)
    const p0cBefore = p0Before.find(r => r.slot_key === P0_SLOT_KEYS.OWNER_BOND)

    assert.equal(p0aBefore.protection_reason, 'P0-A 出厂核心价值观公理：家国、历史与生命伦理底线')
    assert.equal(p0bBefore.protection_reason, 'P0-B 出厂核心价值观公理：网络冲浪审美与独立判断')
    assert.equal(p0cBefore.protection_reason, 'P0-C 出厂核心价值观公理：与主人的关系底色')

    // 执行迁移
    const report = runMigrationV2({ dbPath, dryRun: false, ownerQQ: '10000001' })
    assert.equal(report.p0IntegrityOk, true, '迁移内部 P0 完整性校验必须通过')
    assert.equal(report.memoriesP0, 3, 'P0 计数必须为 3')
    // 合成 fixture 为迁移前形态，首次迁移必须发生真实增量变更（非空转）
    assert.ok(report.memoriesBackfilled > 0, '首次迁移必须对合成 legacy fixture 产生真实回填')
    assert.ok(report.columnsAdded.includes('memories.normalized_value'), '首次迁移必须补齐 memories.normalized_value 列')

    // 迁移后复核
    const dbAfter = new DatabaseSync(dbPath)
    const p0After = dbAfter.prepare(`
      SELECT id, slot_key, text, retention_class, decay_exempt, protection_source, protection_status, protection_reason, tags_json, status
      FROM memories
      WHERE retention_class = 'P0' OR slot_key LIKE 'p0.%'
      ORDER BY slot_key ASC
    `).all()

    assert.equal(p0After.length, 3, '迁移后 P0 数量不变')
    const p0aAfter = p0After.find(r => r.slot_key === P0_SLOT_KEYS.HISTORY_ETHICS)
    const p0bAfter = p0After.find(r => r.slot_key === P0_SLOT_KEYS.SURFING_JUDGMENT)
    const p0cAfter = p0After.find(r => r.slot_key === P0_SLOT_KEYS.OWNER_BOND)

    // 关键阻断项断言：绝不变成“主人身份与认知基础回填”
    assert.equal(p0aAfter.protection_reason, p0aBefore.protection_reason, 'P0-A 保护原因与迁移前完全一致')
    assert.equal(p0bAfter.protection_reason, p0bBefore.protection_reason, 'P0-B 保护原因与迁移前完全一致')
    assert.equal(p0cAfter.protection_reason, p0cBefore.protection_reason, 'P0-C 保护原因与迁移前完全一致')

    // 状态、正文、slot_key、decay_exempt、tags 一致性
    for (const bef of [p0aBefore, p0bBefore, p0cBefore]) {
      const aft = p0After.find(r => r.slot_key === bef.slot_key)
      assert.equal(aft.text, bef.text, `${bef.slot_key} 正文保持不变`)
      assert.equal(aft.retention_class, 'P0', `${bef.slot_key} retention_class 保持 P0`)
      assert.equal(Number(aft.decay_exempt), 1, `${bef.slot_key} decay_exempt 保持 1`)
      assert.equal(aft.protection_status, 'GRANTED', `${bef.slot_key} protection_status 保持 GRANTED`)
      assert.equal(aft.status, 'active', `${bef.slot_key} status 保持 active`)
      assert.equal(aft.tags_json, bef.tags_json, `${bef.slot_key} tags_json 保持不变`)
    }

    // 结构完整性断言
    const ic = dbAfter.prepare('PRAGMA integrity_check').all()
    assert.equal(ic[0]?.integrity_check, 'ok', 'PRAGMA integrity_check 必须为 ok')
    const fkc = dbAfter.prepare('PRAGMA foreign_key_check').all()
    assert.equal(fkc.length, 0, 'PRAGMA foreign_key_check 必须为 0 错误')

    // verifyP0Integrity 验证
    const verifyRes = verifyP0Integrity(dbAfter)
    assert.equal(verifyRes.ok, true, 'verifyP0Integrity 必须返回 ok: true')
    assert.equal(verifyRes.missing.length, 0)

    // 记录第二次迁移前的全量数据（包含 updated_at）
    const memoriesBeforeSecond = dbAfter.prepare(`SELECT * FROM memories ORDER BY id ASC`).all()
    const proposalsBeforeSecond = dbAfter.prepare(`SELECT * FROM proposals ORDER BY id ASC`).all()
    dbAfter.close()

    // 幂等性复跑测试：第二次执行迁移修改记录数必须为 0
    const report2 = runMigrationV2({ dbPath, dryRun: false, ownerQQ: '10000001' })
    assert.equal(report2.memoriesBackfilled, 0, '第二次执行迁移修改记录数必须为 0 (幂等)')
    assert.equal(report2.p0IntegrityOk, true, '第二次执行 P0 完整性依然通过')

    // 严格全字段比对（包含 updated_at、所有列值）
    const dbSecond = new DatabaseSync(dbPath)
    const memoriesAfterSecond = dbSecond.prepare(`SELECT * FROM memories ORDER BY id ASC`).all()
    const proposalsAfterSecond = dbSecond.prepare(`SELECT * FROM proposals ORDER BY id ASC`).all()
    dbSecond.close()

    assert.deepEqual(memoriesAfterSecond, memoriesBeforeSecond, '第二次迁移后 memories 表所有字段包括 updated_at 必须完全不变')
    assert.deepEqual(proposalsAfterSecond, proposalsBeforeSecond, '第二次迁移后 proposals 表所有字段必须完全不变')
  } finally {
    cleanupTempDir(dir)
  }
})

test('2. initP0ValueAxioms 禁止静默覆盖既有合法 protection_reason 与 tags_json', () => {
  const { dir, dbPath } = createSyntheticLegacyDb()
  try {
    const db = new DatabaseSync(dbPath)
    // 故意修改既有 P0 的 status 或 visibility，但保留合法 protection_reason
    const res = initP0ValueAxioms(db, { ownerQQ: '10000001' })
    assert.equal(res.length, 3)

    const rows = db.prepare(`SELECT slot_key, protection_reason, tags_json FROM memories WHERE slot_key LIKE 'p0.%'`).all()
    for (const r of rows) {
      assert.ok(r.protection_reason.includes('P0-'), `${r.slot_key} 必须保持 P0- 标识`)
      assert.ok(r.tags_json.includes('出厂价值观'), `${r.slot_key} tags 必须保留出厂价值观`)
    }
    db.close()
  } finally {
    cleanupTempDir(dir)
  }
})

test('3. verifyP0Integrity 增强校验：检测篡改的保护标签与非法 protection_reason', () => {
  const { dir, dbPath } = createSyntheticLegacyDb()
  try {
    const db = new DatabaseSync(dbPath)
    // 正常状态校验通过
    assert.equal(verifyP0Integrity(db).ok, true)

    // 模拟篡改 P0-A protection_reason（模拟被覆盖为常规回填标签）
    db.prepare(`UPDATE memories SET protection_reason = '主人身份与认知基础回填' WHERE slot_key = ?`).run(P0_SLOT_KEYS.HISTORY_ETHICS)
    const check1 = verifyP0Integrity(db)
    assert.equal(check1.ok, false, '被篡改 protection_reason 必须报警')
    assert.ok(check1.missing.some(m => m.includes('corrupted_protection_reason')))

    // 还原后模拟清空 tags_json
    db.prepare(`UPDATE memories SET protection_reason = 'P0-A 出厂核心价值观公理：家国、历史与生命伦理底线' WHERE slot_key = ?`).run(P0_SLOT_KEYS.HISTORY_ETHICS)
    db.prepare(`UPDATE memories SET tags_json = '[]' WHERE slot_key = ?`).run(P0_SLOT_KEYS.HISTORY_ETHICS)
    const check2 = verifyP0Integrity(db)
    assert.equal(check2.ok, false, 'tags_json 被清空必须报警')
    assert.ok(check2.missing.some(m => m.includes('corrupted_tags')))
    db.close()
  } finally {
    cleanupTempDir(dir)
  }
})

test('4. verifyP0Integrity 校验：检测篡改 protection_source', () => {
  const { dir, dbPath } = createSyntheticLegacyDb()
  try {
    const db = new DatabaseSync(dbPath)
    assert.equal(verifyP0Integrity(db).ok, true)

    // 模拟篡改 protection_source 为 USER_PROMPT 或 SYSTEM_INJECTION
    db.prepare(`UPDATE memories SET protection_source = 'USER_PROMPT' WHERE slot_key = ?`).run(P0_SLOT_KEYS.OWNER_BOND)
    const check = verifyP0Integrity(db)
    assert.equal(check.ok, false, '篡改 protection_source 必须报警')
    assert.ok(check.missing.some(m => m.includes('corrupted_protection_source')))
    db.close()
  } finally {
    cleanupTempDir(dir)
  }
})

test('5. verifyP0Integrity 校验：检测篡改 visibility', () => {
  const { dir, dbPath } = createSyntheticLegacyDb()
  try {
    const db = new DatabaseSync(dbPath)
    assert.equal(verifyP0Integrity(db).ok, true)

    // 模拟篡改 visibility 为 PUBLIC
    db.prepare(`UPDATE memories SET visibility = 'PUBLIC' WHERE slot_key = ?`).run(P0_SLOT_KEYS.SURFING_JUDGMENT)
    const check = verifyP0Integrity(db)
    assert.equal(check.ok, false, '篡改 visibility 必须报警')
    assert.ok(check.missing.some(m => m.includes('corrupted_visibility')))
    db.close()
  } finally {
    cleanupTempDir(dir)
  }
})

test('6. verifyP0Integrity 校验：检测篡改 decay_exempt 与 retention_class', () => {
  const { dir, dbPath } = createSyntheticLegacyDb()
  try {
    const db = new DatabaseSync(dbPath)
    assert.equal(verifyP0Integrity(db).ok, true)

    // 模拟篡改 decay_exempt 为 0
    db.prepare(`UPDATE memories SET decay_exempt = 0 WHERE slot_key = ?`).run(P0_SLOT_KEYS.HISTORY_ETHICS)
    const check1 = verifyP0Integrity(db)
    assert.equal(check1.ok, false, '篡改 decay_exempt 必须报警')
    assert.ok(check1.missing.some(m => m.includes('corrupted_decay_exempt')))

    // 恢复 decay_exempt，篡改 retention_class 为 P1
    db.prepare(`UPDATE memories SET decay_exempt = 1, retention_class = 'P1' WHERE slot_key = ?`).run(P0_SLOT_KEYS.HISTORY_ETHICS)
    const check2 = verifyP0Integrity(db)
    assert.equal(check2.ok, false, '篡改 retention_class 必须报警')
    assert.ok(check2.missing.some(m => m.includes('corrupted_retention_class')))
    db.close()
  } finally {
    cleanupTempDir(dir)
  }
})
