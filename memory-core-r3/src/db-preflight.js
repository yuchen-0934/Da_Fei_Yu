import {
  existsSync,
  statSync,
  openSync,
  readSync,
  closeSync,
  copyFileSync,
  mkdtempSync,
  rmSync,
  readFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const SQLITE_MAGIC = 'SQLite format 3\0'

function getFileMetadata(filePath) {
  if (!existsSync(filePath)) return null
  const st = statSync(filePath)
  if (!st.isFile()) return { isFile: false, size: st.size }
  const hash = createHash('sha256').update(readFileSync(filePath)).digest('hex')
  return { isFile: true, size: st.size, mtimeMs: st.mtimeMs, hash }
}

/**
 * 权威数据库前置检查（Fail-Closed 零副作用快照验证）。
 * 必须在 openDb() 之前执行：禁止在权威目录自动建库、建表、初始化身份或产生 WAL/SHM。
 * 核心设计：
 * 1. 实例锁已在调用前持有，防止并发冲突；
 * 2. 复制前后检查源文件哈希与状态，快照不稳定直接拒绝；
 * 3. 仅在隔离临时副本上通过 SQLite 进行完整性、Schema 与身份校验；
 * 4. 失败或通过均不污染权威数据库目录，校验结束后清理副本。
 */
export function assertAuthoritativeDbReady(dbPath, cfg = {}) {
  if (!dbPath || typeof dbPath !== 'string') {
    throw new Error('AUTHORITATIVE_DB_PATH_MISSING: 未指定权威数据库路径')
  }
  if (!existsSync(dbPath)) {
    throw new Error(`AUTHORITATIVE_DB_MISSING: 权威数据库不存在 (${dbPath})`)
  }
  const st = statSync(dbPath)
  if (!st.isFile()) {
    throw new Error(`AUTHORITATIVE_DB_NOT_FILE: 权威数据库路径不是常规文件 (${dbPath})`)
  }
  if (st.size === 0) {
    throw new Error(`AUTHORITATIVE_DB_EMPTY: 权威数据库为空文件 (${dbPath})`)
  }
  if (st.size < 100) {
    throw new Error(`AUTHORITATIVE_DB_CORRUPT: 权威数据库文件过小 (${st.size} bytes)`)
  }

  // 0. 回滚日志守卫：只要发现 rollback journal 文件存在，无论大小，一律 Fail-Closed 拒绝启动
  // 严禁通过任何 SQLite 引擎打开存在回滚日志的数据库，避免脏数据读入或未授权自动回滚
  const journalPath = `${dbPath}-journal`
  if (existsSync(journalPath)) {
    throw new Error(`AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT: 检测到未提交的 SQLite 回滚日志 (${journalPath})，为防止脏数据覆盖或不可信自动回滚，已拒绝启动`)
  }

  // 1. 底层只读文件头校验：校验 SQLite 魔数，文件非 SQLite 时直接报错，绝不传给 SQLite 引擎
  const fd = openSync(dbPath, 'r')
  try {
    const header = Buffer.alloc(16)
    const bytesRead = readSync(fd, header, 0, 16, 0)
    if (bytesRead < 16 || header.toString('utf8', 0, 16) !== SQLITE_MAGIC) {
      throw new Error(`AUTHORITATIVE_DB_CORRUPT: 非有效 SQLite 文件头 (${dbPath})`)
    }
  } finally {
    closeSync(fd)
  }

  // 2. 快照前状态捕获：计算 .db 与现有 -wal 的哈希与元数据
  const walPath = `${dbPath}-wal`
  const dbMetaBefore = getFileMetadata(dbPath)
  const walMetaBefore = getFileMetadata(walPath)

  // 3. 隔离快照建立：复制到安全的系统临时目录
  const tempDir = mkdtempSync(join(tmpdir(), 'mc-preflight-'))
  const snapshotDbPath = join(tempDir, 'snapshot.db')
  const snapshotWalPath = join(tempDir, 'snapshot.db-wal')

  try {
    copyFileSync(dbPath, snapshotDbPath)
    if (walMetaBefore && walMetaBefore.isFile) {
      copyFileSync(walPath, snapshotWalPath)
    }

    // 3.1 副本一致性校验：检查复制件 SHA256 与源文件初始指纹完全一致
    const snapshotDbMeta = getFileMetadata(snapshotDbPath)
    if (!snapshotDbMeta || snapshotDbMeta.size !== dbMetaBefore.size || snapshotDbMeta.hash !== dbMetaBefore.hash) {
      throw new Error('AUTHORITATIVE_DB_SNAPSHOT_CORRUPT: 数据库临时快照哈希与源文件指纹不一致')
    }
    if (walMetaBefore && walMetaBefore.isFile) {
      const snapshotWalMeta = getFileMetadata(snapshotWalPath)
      if (!snapshotWalMeta || snapshotWalMeta.size !== walMetaBefore.size || snapshotWalMeta.hash !== walMetaBefore.hash) {
        throw new Error('AUTHORITATIVE_DB_SNAPSHOT_CORRUPT: WAL 临时快照哈希与源文件指纹不一致')
      }
    }

    // 允许测试注入快照期间源文件并发变更
    if (typeof cfg?._onAfterCopy === 'function') {
      cfg._onAfterCopy()
    }

    // 4. 快照后源文件状态复验：比较复制前后源文件的存在性、大小、SHA256、mtime；任何异常均 Fail-Closed
    const dbMetaAfter = getFileMetadata(dbPath)
    const walMetaAfter = getFileMetadata(walPath)

    if (
      !dbMetaAfter ||
      !dbMetaAfter.isFile ||
      dbMetaBefore.size !== dbMetaAfter.size ||
      dbMetaBefore.hash !== dbMetaAfter.hash ||
      dbMetaBefore.mtimeMs !== dbMetaAfter.mtimeMs
    ) {
      throw new Error('AUTHORITATIVE_DB_SNAPSHOT_UNSTABLE: 数据库在快照期间发生变化，存在并发写入或快照不稳定')
    }

    const walExistedBefore = Boolean(walMetaBefore && walMetaBefore.isFile)
    const walExistsAfter = Boolean(walMetaAfter && walMetaAfter.isFile)
    if (walExistedBefore !== walExistsAfter) {
      throw new Error('AUTHORITATIVE_DB_SNAPSHOT_UNSTABLE: WAL 文件在快照期间出现或消失')
    }
    if (walExistedBefore) {
      if (
        !walMetaAfter ||
        !walMetaAfter.isFile ||
        walMetaBefore.size !== walMetaAfter.size ||
        walMetaBefore.hash !== walMetaAfter.hash ||
        walMetaBefore.mtimeMs !== walMetaAfter.mtimeMs
      ) {
        throw new Error('AUTHORITATIVE_DB_SNAPSHOT_UNSTABLE: WAL 文件在快照期间发生变化，存在并发写入或快照不稳定')
      }
    }

    // 检查快照期间是否出现了回滚日志
    if (existsSync(journalPath)) {
      throw new Error(`AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT: 快照期间检测到 SQLite 回滚日志 (${journalPath})`)
    }

    // 5. 在隔离临时副本上运行 SQLite 校验（完整性、必需表结构、必需列、有效身份）
    let roDb
    let dbIdentityId = ''
    try {
      roDb = new DatabaseSync(snapshotDbPath, { readOnly: true })
      const integrityCheck = roDb.prepare('PRAGMA integrity_check').all().map((row) => Object.values(row)[0])
      if (integrityCheck.length !== 1 || integrityCheck[0] !== 'ok') {
        throw new Error(`AUTHORITATIVE_DB_CORRUPT: PRAGMA integrity_check 失败 (${integrityCheck.join('; ')})`)
      }

      const foreignKeyViolations = roDb.prepare('PRAGMA foreign_key_check').all()
      if (foreignKeyViolations.length > 0) {
        throw new Error(`AUTHORITATIVE_DB_FOREIGN_KEY_VIOLATION: PRAGMA foreign_key_check 发现 ${foreignKeyViolations.length} 条违规`)
      }

      const tables = new Set(
        roDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name)
      )
      if (!tables.has('meta') || !tables.has('memories')) {
        throw new Error('AUTHORITATIVE_DB_UNINITIALIZED: 缺少核心表 (meta / memories)')
      }

      // 完整运行必需表结构检查
      const REQUIRED_TABLES = [
        'meta', 'schema_info', 'persons', 'memories', 'episodes', 'proposals',
        'audit_log', 'evidence', 'tombstones', 'anomaly_log',
        'inquiries', 'token_budget_ledger', 'token_audit_log',
      ]
      const missingTables = REQUIRED_TABLES.filter((t) => !tables.has(t))
      if (missingTables.length > 0) {
        throw new Error(
          `AUTHORITATIVE_DB_SCHEMA_INCOMPATIBLE: [SCHEMA_INCOMPATIBLE] 数据库缺少运行必需表结构: ${missingTables.map((t) => `table:${t}`).join(', ')}`
        )
      }

      // 完整运行必需关键列检查
      const missingCols = []
      if (tables.has('token_budget_ledger')) {
        const cols = new Set(roDb.prepare('PRAGMA table_info(token_budget_ledger)').all().map((r) => r.name))
        if (!cols.has('tokens_consumed')) missingCols.push('column:token_budget_ledger.tokens_consumed')
      }
      if (tables.has('token_audit_log')) {
        const cols = new Set(roDb.prepare('PRAGMA table_info(token_audit_log)').all().map((r) => r.name))
        for (const c of ['trigger_type', 'estimated_tokens', 'actual_tokens']) {
          if (!cols.has(c)) missingCols.push(`column:token_audit_log.${c}`)
        }
      }
      if (tables.has('inquiries')) {
        const cols = new Set(roDb.prepare('PRAGMA table_info(inquiries)').all().map((r) => r.name))
        if (!cols.has('topic')) missingCols.push('column:inquiries.topic')
        if (!cols.has('question')) missingCols.push('column:inquiries.question')
      }
      if (missingCols.length > 0) {
        throw new Error(
          `AUTHORITATIVE_DB_SCHEMA_INCOMPATIBLE: [SCHEMA_INCOMPATIBLE] 数据库缺少关键列结构: ${missingCols.join(', ')}`
        )
      }

      // 身份校验
      const row = roDb.prepare("SELECT value FROM meta WHERE key = 'identity_id' LIMIT 1").get()
      dbIdentityId = row && row.value ? String(row.value).trim() : ''
      if (!dbIdentityId) {
        throw new Error('AUTHORITATIVE_DB_IDENTITY_MISSING: meta.identity_id 无有效身份')
      }
      if (cfg.identityId && String(cfg.identityId).trim() && dbIdentityId !== String(cfg.identityId).trim()) {
        const configuredHash = createHash('sha256').update(String(cfg.identityId).trim()).digest('hex')
        const databaseHash = createHash('sha256').update(dbIdentityId).digest('hex')
        throw new Error(
          `MEMORY_CORE_IDENTITY_MISMATCH: 配置与数据库身份不一致 (config_sha256=${configuredHash}, db_sha256=${databaseHash})`
        )
      }
    } catch (err) {
      if (
        err.message &&
        (err.message.startsWith('AUTHORITATIVE_DB_') ||
          err.message.startsWith('MEMORY_CORE_IDENTITY_MISMATCH'))
      ) {
        throw err
      }
      throw new Error(`AUTHORITATIVE_DB_CORRUPT: 只读校验失败 (${err.message})`)
    } finally {
      try { roDb?.close() } catch {}
    }

    return {
      dbPath,
      dbMeta: dbMetaAfter,
      walMeta: walMetaAfter,
      identityId: dbIdentityId,
      integrityCheck: 'ok',
      foreignKeyViolations: 0,
    }
  } finally {
    // 6. 必须清理临时副本，保持环境干净
    try { rmSync(tempDir, { recursive: true, force: true }) } catch {}
  }
}

/**
 * 在正式 openDb() 打开前复验权威文件指纹与状态，防御 TOCTOU 竞态。
 */
export function assertAuthoritativeDbFingerprintMatches(dbPath, fingerprint) {
  if (!fingerprint || !fingerprint.dbMeta) {
    throw new Error('AUTHORITATIVE_DB_FINGERPRINT_MISSING: 缺失数据库初始指纹')
  }
  const journalPath = `${dbPath}-journal`
  if (existsSync(journalPath)) {
    throw new Error(`AUTHORITATIVE_DB_ROLLBACK_JOURNAL_PRESENT: 检测到未提交的 SQLite 回滚日志 (${journalPath})`)
  }
  const currentDbMeta = getFileMetadata(dbPath)
  if (
    !currentDbMeta ||
    !currentDbMeta.isFile ||
    currentDbMeta.size !== fingerprint.dbMeta.size ||
    currentDbMeta.hash !== fingerprint.dbMeta.hash ||
    currentDbMeta.mtimeMs !== fingerprint.dbMeta.mtimeMs
  ) {
    throw new Error('AUTHORITATIVE_DB_TOCTOU_DRIFT: 预检通过后正式打开前数据库状态发生漂移')
  }
  const walPath = `${dbPath}-wal`
  const currentWalMeta = getFileMetadata(walPath)
  const walExistedBefore = Boolean(fingerprint.walMeta && fingerprint.walMeta.isFile)
  const walExistsNow = Boolean(currentWalMeta && currentWalMeta.isFile)
  if (walExistedBefore !== walExistsNow) {
    throw new Error('AUTHORITATIVE_DB_TOCTOU_DRIFT: 预检通过后正式打开前 WAL 文件状态发生变化')
  }
  if (walExistedBefore) {
    if (
      !currentWalMeta ||
      !currentWalMeta.isFile ||
      currentWalMeta.size !== fingerprint.walMeta.size ||
      currentWalMeta.hash !== fingerprint.walMeta.hash ||
      currentWalMeta.mtimeMs !== fingerprint.walMeta.mtimeMs
    ) {
      throw new Error('AUTHORITATIVE_DB_TOCTOU_DRIFT: 预检通过后正式打开前 WAL 文件内容发生漂移')
    }
  }
}
