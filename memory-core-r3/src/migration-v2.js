// AUTO-MEM-001 增量数据库迁移与存量数据回填脚本
// 用法:
//   node src/migration-v2.js [--dry-run] [--db <path>] [--owner <ownerQQ>]

import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { mkdirSync, existsSync } from 'node:fs'
import { inferDeterministicSlot, normalizeSlotValue } from './slot.js'
import { initP0ValueAxioms, verifyP0Integrity, P0_VALUE_AXIOMS, P0_SLOT_KEYS } from './value-guard.js'
import { checkSchemaCompatibility } from './db.js'
import { assertArgvSafe, assertProductionFree, runGuarded } from './runtime-safety.js'
import { acquireInstanceLock } from './instance-lock.js'

export function runMigrationV2({ dbPath = 'data/memory-core.db', dryRun = false, ownerQQ = '' } = {}) {
  // 统一前置安全守卫：无论是 CLI 还是代码导入调用，都必须在打开数据库及任何写操作前执行
  assertProductionFree('runMigrationV2', [dbPath, path.resolve(dbPath)])

  const canonicalDbPath = path.resolve(dbPath)
  const journalPath = `${canonicalDbPath}-journal`
  if (existsSync(journalPath)) {
    throw new Error(`AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT: 检测到未提交的 SQLite 回滚日志 (${journalPath})，拒绝迁移`)
  }

  const releaseLock = acquireInstanceLock(path.dirname(canonicalDbPath))
  try {
    if (existsSync(journalPath)) {
      throw new Error(`AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT: 检测到未提交的 SQLite 回滚日志 (${journalPath})，拒绝迁移`)
    }
    mkdirSync(path.dirname(dbPath), { recursive: true })
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('PRAGMA journal_mode = WAL;')

  // Owner 前置校验：任何 DDL / 回填之前必须能确定主人，失败时零写入
  const tableExists = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
  let effectiveOwnerQQ = ''
  if (!dryRun) {
    const bondOwnerRaw = tableExists('memories')
      ? String(db.prepare('SELECT about FROM memories WHERE slot_key = ?').get(P0_SLOT_KEYS.OWNER_BOND)?.about || '').trim()
      : ''
    const bondOwner = bondOwnerRaw === '__OWNER__' ? '' : bondOwnerRaw
    const identityCreator = tableExists('meta')
      ? String(db.prepare("SELECT value FROM meta WHERE key = 'identity_creator'").get()?.value || '').trim()
      : ''
    const explicitOwner = String(ownerQQ || '').trim()
    if (explicitOwner && bondOwner && explicitOwner !== bondOwner) {
      db.close()
      throw new Error(`[MEMORY_CORE_OWNER_MISMATCH] 迁移 ownerQQ=${explicitOwner} 与既有 P0 羁绊主人 ${bondOwner} 不一致；拒绝迁移`)
    }
    effectiveOwnerQQ = explicitOwner || bondOwner || identityCreator
    if (!effectiveOwnerQQ) {
      db.close()
      throw new Error('[MEMORY_CORE_OWNER_QQ_REQUIRED] 迁移必须显式提供 ownerQQ（--owner），或从既有 P0/身份元数据取得；拒绝半迁移')
    }
  }

  const report = {
    dryRun,
    dbPath,
    tablesChecked: [],
    columnsAdded: [],
    memoriesTotal: 0,
    memoriesBackfilled: 0,
    memoriesP0: 0,
    memoriesP1: 0,
    memoriesP2: 0,
    memoriesP3: 0,
    proposalsTotal: 0,
    proposalsBackfilled: 0,
    episodesTotal: 0,
    changes: [],
  }

  // 整个写阶段单事务：任何一步失败全部回滚，杜绝半迁移
  if (!dryRun) db.exec('BEGIN IMMEDIATE')
  try {
  // 1. 检查并补齐新表
  const newTables = [
    {
      name: 'tombstones',
      sql: `CREATE TABLE IF NOT EXISTS tombstones (
        id TEXT PRIMARY KEY,
        target_id TEXT,
        slot_key TEXT,
        normalized_value TEXT,
        reason TEXT,
        revoked_by TEXT,
        created_at INTEGER NOT NULL
      );`,
    },
    {
      name: 'anomaly_log',
      sql: `CREATE TABLE IF NOT EXISTS anomaly_log (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        severity TEXT NOT NULL,
        details_json TEXT,
        created_at INTEGER NOT NULL
      );`,
    },
    {
      name: 'inquiries',
      sql: `CREATE TABLE IF NOT EXISTS inquiries (
        id TEXT PRIMARY KEY,
        topic TEXT NOT NULL DEFAULT '',
        question TEXT NOT NULL,
        proposal_id TEXT,
        target_memory_id TEXT,
        target_id TEXT,
        slot_key TEXT NOT NULL DEFAULT '',
        options_json TEXT,
        context_summary TEXT,
        priority INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'pending',
        answer TEXT,
        resolution_result TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );`,
    },
    {
      name: 'token_budget_ledger',
      sql: `CREATE TABLE IF NOT EXISTS token_budget_ledger (
        period_key TEXT PRIMARY KEY,
        period_type TEXT NOT NULL,
        calls_count INTEGER NOT NULL DEFAULT 0,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        tokens_consumed INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );`,
    },
    {
      name: 'token_audit_log',
      sql: `CREATE TABLE IF NOT EXISTS token_audit_log (
        request_id TEXT PRIMARY KEY,
        task_type TEXT NOT NULL DEFAULT 'unknown',
        trigger_type TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_prompt_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_completion_tokens INTEGER NOT NULL DEFAULT 0,
        actual_prompt_tokens INTEGER NOT NULL DEFAULT 0,
        actual_completion_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_tokens INTEGER NOT NULL DEFAULT 0,
        actual_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        batch_size INTEGER NOT NULL DEFAULT 1,
        budget_remaining_tokens INTEGER NOT NULL DEFAULT 0,
        budget_remaining_calls INTEGER NOT NULL DEFAULT 0,
        circuit_state TEXT NOT NULL DEFAULT 'NORMAL',
        status TEXT NOT NULL DEFAULT 'reserved',
        created_at INTEGER NOT NULL,
        completed_at INTEGER
      );`,
    },
  ]

  for (const t of newTables) {
    if (!dryRun) {
      db.exec(t.sql)
    }
    report.tablesChecked.push(t.name)
  }

  // 2. 检查并为 memories / proposals / evidence 补充字段
  function addColumnIfNotExists(table, col, def) {
    const tableExists = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name = ?").get(table)
    if (!tableExists) return
    const cols = db.prepare(`PRAGMA table_info(${table})`).all()
    if (!cols.some((c) => c.name === col)) {
      if (!dryRun) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def};`)
      }
      report.columnsAdded.push(`${table}.${col}`)
    }
  }

  const memoryCols = [
    ['slot_key', 'TEXT'],
    ['normalized_value', 'TEXT'],
    ['retention_class', "TEXT DEFAULT 'P2'"],
    ['decay_exempt', 'INTEGER DEFAULT 0'],
    ['protection_source', "TEXT DEFAULT 'NONE'"],
    ['protection_status', "TEXT DEFAULT 'NONE'"],
    ['protection_reason', 'TEXT'],
    ['protection_history', 'TEXT'],
    ['source_msg_id', 'TEXT'],
    ['event_id', 'TEXT'],
    ['first_person_understanding', 'TEXT'],
    ['tombstone', 'INTEGER DEFAULT 0'],
  ]
  for (const [col, def] of memoryCols) {
    addColumnIfNotExists('memories', col, def)
  }

  const proposalCols = [
    ['slot_key', 'TEXT'],
    ['normalized_value', 'TEXT'],
    ['retention_class', "TEXT DEFAULT 'P2'"],
    ['decay_exempt', 'INTEGER DEFAULT 0'],
    ['protection_source', "TEXT DEFAULT 'NONE'"],
    ['protection_status', "TEXT DEFAULT 'NONE'"],
    ['protection_reason', 'TEXT'],
    ['first_person_understanding', 'TEXT'],
  ]
  for (const [col, def] of proposalCols) {
    addColumnIfNotExists('proposals', col, def)
  }

  addColumnIfNotExists('evidence', 'tombstone', 'INTEGER DEFAULT 0')

  // 2.1 存量库 Schema 追平（R3 封版收口）：补齐新版 src/db.js 运行必需的 token / inquiry 列。
  //     仅执行幂等 ALTER TABLE ADD COLUMN，绝不改写既有记录；用于消除 [SCHEMA_INCOMPATIBLE]。
  const tokenLedgerCols = [['tokens_consumed', 'INTEGER NOT NULL DEFAULT 0']]
  for (const [col, def] of tokenLedgerCols) addColumnIfNotExists('token_budget_ledger', col, def)

  const tokenAuditCols = [
    ['trigger_type', "TEXT NOT NULL DEFAULT ''"],
    ['input_tokens', 'INTEGER NOT NULL DEFAULT 0'],
    ['output_tokens', 'INTEGER NOT NULL DEFAULT 0'],
    ['estimated_tokens', 'INTEGER NOT NULL DEFAULT 0'],
    ['actual_tokens', 'INTEGER NOT NULL DEFAULT 0'],
    ['duration_ms', 'INTEGER NOT NULL DEFAULT 0'],
    ['batch_size', 'INTEGER NOT NULL DEFAULT 1'],
    ['budget_remaining_tokens', 'INTEGER NOT NULL DEFAULT 0'],
    ['budget_remaining_calls', 'INTEGER NOT NULL DEFAULT 0'],
    ['circuit_state', "TEXT NOT NULL DEFAULT 'NORMAL'"],
  ]
  for (const [col, def] of tokenAuditCols) addColumnIfNotExists('token_audit_log', col, def)

  const inquiryCols = [
    ['topic', "TEXT NOT NULL DEFAULT ''"],
    ['proposal_id', 'TEXT'],
    ['target_memory_id', 'TEXT'],
    ['answer', 'TEXT'],
  ]
  for (const [col, def] of inquiryCols) addColumnIfNotExists('inquiries', col, def)

  // 3. 回填存量 memories
  const memoryRows = db.prepare('SELECT * FROM memories').all()
  report.memoriesTotal = memoryRows.length

  for (const row of memoryRows) {
    const text = String(row.text || row.content || '')
    let slotKey = row.slot_key || null
    let normalizedVal = row.normalized_value || null
    let retClass = row.retention_class || 'P2'
    let decayExempt = Number(row.decay_exempt) || 0
    let protSource = row.protection_source || 'NONE'
    let protStatus = row.protection_status || 'NONE'
    let protReason = row.protection_reason || null

    let needsUpdate = false

    // 优先识别既有 P0 记录（retention_class='P0' 或 slot_key LIKE 'p0.%'）
    const isP0 = (row.retention_class === 'P0') || (slotKey && String(slotKey).startsWith('p0.'))
    if (isP0) {
      retClass = 'P0'
      decayExempt = 1
      protStatus = 'GRANTED'
      protSource = 'SYSTEM_RULE'

      // 严格匹配权威 P0 公理定义，禁止在迁移中被重新分类或覆盖权威保护信息
      const ax = P0_VALUE_AXIOMS.find((a) => a.slotKey === slotKey || a.text === text)
      if (ax) {
        slotKey = ax.slotKey
        normalizedVal = ax.slotKey
        retClass = ax.retentionClass
        decayExempt = ax.decayExempt
        protStatus = ax.protectionStatus
        protSource = ax.protectionSource
        protReason = ax.protectionReason
      } else {
        if (!protReason || !String(protReason).trim()) {
          protReason = 'P0 出厂核心价值观公理'
        }
      }

      // 仅在字段缺失或发生实际纠偏时才执行写操作（确保幂等，不执行无意义 UPDATE）
      const curSlot = row.slot_key || null
      const curNorm = row.normalized_value || null
      const curRet = row.retention_class || 'P2'
      const curDecay = Number(row.decay_exempt) || 0
      const curSource = row.protection_source || 'NONE'
      const curStatus = row.protection_status || 'NONE'
      const curReason = row.protection_reason || null

      if (
        curSlot !== slotKey ||
        curNorm !== normalizedVal ||
        curRet !== retClass ||
        curDecay !== Number(decayExempt) ||
        curSource !== protSource ||
        curStatus !== protStatus ||
        curReason !== protReason
      ) {
        needsUpdate = true
      }
    } else if (/农历十月二十二|2002-11-26|生日/.test(text)) {
      slotKey = 'owner.identity.birthday'
      normalizedVal = '2002-LUNAR-10-22'
      retClass = 'P1'
      decayExempt = 1
      protSource = 'OWNER'
      protStatus = 'GRANTED'
      protReason = '主人核心生日档案确定性回填'
    } else if (row.namespace === 'identity' || /老大|主人|大肥鱼/.test(row.about_name || '')) {
      if (!slotKey) {
        const inf = inferDeterministicSlot(text)
        if (inf) {
          slotKey = inf.slotKey
          normalizedVal = inf.normalizedValue
        }
      }
      retClass = 'P1'
      decayExempt = 1
      protSource = 'OWNER'
      protStatus = 'GRANTED'
      protReason = '主人身份与认知基础回填'
    } else {
      // 常规记忆回填
      if (!slotKey) {
        const inf = inferDeterministicSlot(text)
        if (inf) {
          slotKey = inf.slotKey
          normalizedVal = inf.normalizedValue
        }
      }
      let tags = []
      try {
        tags = JSON.parse(row.tags_json || '[]')
      } catch {}
      if (tags.some((t) => ['permanent', '契约', '底线'].includes(String(t).toLowerCase()))) {
        retClass = 'P0'
        decayExempt = 1
        protSource = 'SYSTEM'
        protStatus = 'GRANTED'
        if (!protReason || !String(protReason).trim()) {
          protReason = '系统底线与契约标签回填'
        }
      } else {
        retClass = Number(row.importance) < 0.3 ? 'P3' : 'P2'
        decayExempt = 0
        protSource = row.proposed_by === 'dafeiyu' ? 'AI_AUTONOMOUS' : 'NONE'
        protStatus = 'NONE'
      }
    }

    // 检查字段是否有实际变动（确保迁移幂等，重复运行零写入）
    if (!isP0) {
      const curSlot = row.slot_key || null
      const curNorm = row.normalized_value || null
      const curRet = row.retention_class || 'P2'
      const curDecay = Number(row.decay_exempt) || 0
      const curSource = row.protection_source || 'NONE'
      const curStatus = row.protection_status || 'NONE'
      const curReason = row.protection_reason || null

      if (
        curSlot !== slotKey ||
        curNorm !== normalizedVal ||
        curRet !== retClass ||
        curDecay !== (decayExempt ? 1 : 0) ||
        curSource !== protSource ||
        curStatus !== protStatus ||
        curReason !== protReason
      ) {
        needsUpdate = true
      }
    }

    if (retClass === 'P0') report.memoriesP0++
    else if (retClass === 'P1') report.memoriesP1++
    else if (retClass === 'P2') report.memoriesP2++
    else if (retClass === 'P3') report.memoriesP3++

    if (needsUpdate) {
      report.memoriesBackfilled++
      report.changes.push({
        id: row.id,
        text: text.slice(0, 30),
        slotKey,
        retClass,
        decayExempt,
        protStatus,
      })
      if (!dryRun) {
        db.prepare(`
          UPDATE memories SET
            slot_key = ?,
            normalized_value = ?,
            retention_class = ?,
            decay_exempt = ?,
            protection_source = ?,
            protection_status = ?,
            protection_reason = ?
          WHERE id = ?
        `).run(
          slotKey || '',
          normalizedVal || '',
          retClass || 'P2',
          decayExempt ? 1 : 0,
          protSource || 'NONE',
          protStatus || 'NONE',
          protReason || '',
          row.id
        )
      }
    }
  }

  // 4. 回填存量 proposals
  const propRows = db.prepare('SELECT * FROM proposals').all()
  report.proposalsTotal = propRows.length

  for (const p of propRows) {
    let payload = {}
    try {
      payload = JSON.parse(p.payload_json || '{}')
    } catch {}
    const text = String(payload.text || '')
    let slotKey = p.slot_key || ''
    let normalizedVal = p.normalized_value || ''
    let retClass = p.retention_class || 'P2'

    if (/农历十月二十二|2002-11-26|生日/.test(text)) {
      slotKey = 'owner.identity.birthday'
      normalizedVal = '2002-LUNAR-10-22'
      retClass = 'P1'
    } else {
      const inf = inferDeterministicSlot(text)
      if (inf) {
        slotKey = inf.slotKey || ''
        normalizedVal = inf.normalizedValue || ''
      }
    }

    const curSlot = p.slot_key || ''
    const curNorm = p.normalized_value || ''
    const curRet = p.retention_class || 'P2'

    if (curSlot !== (slotKey || '') || curNorm !== (normalizedVal || '') || curRet !== (retClass || 'P2')) {
      report.proposalsBackfilled++
      if (!dryRun) {
        db.prepare(`
          UPDATE proposals SET
            slot_key = ?,
            normalized_value = ?,
            retention_class = ?
          WHERE id = ?
        `).run(
          slotKey || '',
          normalizedVal || '',
          retClass || 'P2',
          p.id
        )
      }
    }
  }

  // 5. 校验 episodes
  const epRows = db.prepare('SELECT COUNT(*) as c FROM episodes').get()
  report.episodesTotal = epRows.c

  // 6. 幂等固化出厂 P0 价值观公理（owner 已在写前前置校验）
  if (!dryRun) {
    let p0Res
    try {
      p0Res = initP0ValueAxioms(db, { ownerQQ: effectiveOwnerQQ })
    } catch (e) {
      throw new Error(`[P0_AXIOMS_FAIL] 初始化 P0 价值观公理失败: ${e.message}`)
    }
    report.p0AxiomsInitialized = p0Res?.length || 0
    const p0Verify = verifyP0Integrity(db, effectiveOwnerQQ)
    if (!p0Verify.ok) {
      throw new Error(`[P0_INTEGRITY_FAIL] P0 核心公理完整性校验未通过: ${p0Verify.missing.join(', ')}`)
    }
    report.p0IntegrityOk = true
  }
    if (!dryRun) db.exec('COMMIT')
    } catch (e) {
      if (!dryRun) { try { db.exec('ROLLBACK') } catch {} }
      db.close()
      throw e
    }

    // 7. 迁移后 Schema 兼容性断言（Fail-Closed）：必须与当前 src/db.js 要求完全一致，
    //    否则拒绝以“迁移成功”收尾，避免生产维护窗口出现静默半迁移。
    let stillMissing = []
    if (!dryRun) {
      stillMissing = checkSchemaCompatibility(db)
      report.schemaCompatibleAfter = stillMissing.length === 0
      report.stillMissing = stillMissing
    } else {
      report.schemaCompatibleAfter = null
    }
    db.close()
    if (stillMissing.length > 0) {
      throw new Error(`[SCHEMA_INCOMPATIBLE] 迁移完成后仍缺少必要结构：${stillMissing.join(', ')}。拒绝以“迁移成功”收尾。`)
    }
    return report
    } finally {
      try { db?.close() } catch {}
    }
  } finally {
    releaseLock()
  }
}

// CLI 执行入口
if (process.argv[1] && process.argv[1].endsWith('migration-v2.js')) {
  const args = process.argv.slice(2)
  const dryRun = args.includes('--dry-run')
  let dbPath = 'data/memory-core.db'
  const dbIdx = args.indexOf('--db')
  if (dbIdx >= 0 && args[dbIdx + 1]) {
    dbPath = args[dbIdx + 1]
  }
  let ownerQQ = ''
  const ownerIdx = args.indexOf('--owner')
  if (ownerIdx >= 0 && args[ownerIdx + 1]) {
    ownerQQ = args[ownerIdx + 1]
  }

  runGuarded(() => {
    // R3 永久研发隔离：显式传入生产路径 / 生产端口一律拒绝（本仓无生产授权旁路）
    assertArgvSafe(args)
    assertProductionFree('migration-v2', [dbPath, path.resolve(dbPath)])
    console.log(`[MIGRATION-V2] 启动增量迁移 (dryRun: ${dryRun}, db: ${dbPath})`)
    let result
    try {
      result = runMigrationV2({ dbPath, dryRun, ownerQQ })
    } catch (e) {
      if (e && e.code === 'PROD_PATH_FORBIDDEN') throw e
      console.error(`[MIGRATION-V2] 失败：${e.message}`)
      process.exit(1)
    }
    console.log('[MIGRATION-V2] 迁移完成报告:')
    console.log(JSON.stringify(result, null, 2))
  })
}
