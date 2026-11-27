// Fish Portable v1 校验模块（M4-Portability 核心实现）
// 严格校验便携包的真实性与一致性：
//   1. 检查清单与格式版本；
//   2. 校验 checksums.sha256 中声明的全部文件哈希；
//   3. 独立打开 memory.sqlite 验证 SQLite PRAGMA integrity_check 与 foreign_key_check；
//   4. 核对 identity_id 与各表计数。

import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { PORTABLE_FORMAT } from './portable-export.js'

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * 校验便携包完整性。
 * @param {string} packageDir - 便携包根目录
 * @param {string} [expectedIdentityId] - 期望的永久身份 ID（可选）
 */
export function verifyPortable(packageDir, expectedIdentityId = null) {
  const root = resolve(packageDir)
  if (!existsSync(root)) {
    return { ok: false, code: 'PACKAGE_DIR_NOT_FOUND', error: `便携包目录不存在：${root}` }
  }

  // 1. 检查根清单 manifest.json
  const manifestPath = join(root, 'manifest.json')
  if (!existsSync(manifestPath)) {
    return { ok: false, code: 'MANIFEST_MISSING', error: '缺少 manifest.json' }
  }
  let manifest = null
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (e) {
    return { ok: false, code: 'MANIFEST_INVALID_JSON', error: `manifest.json 解析错误：${e.message}` }
  }
  if (manifest.format !== PORTABLE_FORMAT) {
    return { ok: false, code: 'UNSUPPORTED_FORMAT', error: `不支持的便携格式：${manifest.format}` }
  }

  // 2. 校验全包校验和 checksums.sha256
  const checksumsPath = join(root, 'checksums.sha256')
  if (!existsSync(checksumsPath)) {
    return { ok: false, code: 'CHECKSUMS_MISSING', error: '缺少 checksums.sha256' }
  }
  const lines = readFileSync(checksumsPath, 'utf8').split(/\r?\n/).filter(Boolean)
  const verifiedFiles = []

  for (const line of lines) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 2) continue
    const expectedHash = parts[0]
    const relFile = parts.slice(1).join(' ')
    const targetFile = join(root, relFile)

    if (!existsSync(targetFile)) {
      return { ok: false, code: 'FILE_MISSING', error: `清单中文件缺失：${relFile}`, file: relFile }
    }
    const actualHash = sha256File(targetFile)
    if (actualHash !== expectedHash) {
      return {
        ok: false,
        code: 'HASH_MISMATCH',
        error: `文件哈希不匹配：${relFile}`,
        file: relFile,
        expected: expectedHash,
        actual: actualHash,
      }
    }
    verifiedFiles.push(relFile)
  }

  // 3. 校验数据库一致性快照
  const dbFileRel = manifest.database?.file || 'memory/memory.sqlite'
  const dbFileAbs = join(root, dbFileRel)
  if (!existsSync(dbFileAbs)) {
    return { ok: false, code: 'DB_SNAPSHOT_MISSING', error: `数据库快照缺失：${dbFileRel}` }
  }
  const dbSha = sha256File(dbFileAbs)
  if (manifest.database?.sha256 && dbSha !== manifest.database.sha256) {
    return {
      ok: false,
      code: 'DB_SHA_MISMATCH',
      error: '数据库快照与 manifest 哈希不一致',
      expected: manifest.database.sha256,
      actual: dbSha,
    }
  }

  let dbIntegrity = 'unknown'
  let fkCheck = []
  let actualCounts = {}
  let snapIdentityId = null

  const db = new DatabaseSync(dbFileAbs)
  try {
    const integrityRow = db.prepare('PRAGMA integrity_check').get()
    dbIntegrity = integrityRow ? String(Object.values(integrityRow)[0]) : 'failed'
    if (!/ok/i.test(dbIntegrity)) {
      return { ok: false, code: 'DB_CORRUPTED', error: `数据库完整性损坏：${dbIntegrity}` }
    }

    fkCheck = db.prepare('PRAGMA foreign_key_check').all()
    if (fkCheck.length > 0) {
      return { ok: false, code: 'DB_FK_VIOLATION', error: `存在外键损坏：${fkCheck.length} 处` }
    }

    const count = (sql) => db.prepare(sql).get().n
    actualCounts = {
      memories: count('SELECT COUNT(*) n FROM memories'),
      episodes: count('SELECT COUNT(*) n FROM episodes'),
      proposals: count('SELECT COUNT(*) n FROM proposals'),
      audit_log: count('SELECT COUNT(*) n FROM audit_log'),
      evidence: count('SELECT COUNT(*) n FROM evidence'),
      relations: count('SELECT COUNT(*) n FROM relations'),
      persons: count('SELECT COUNT(*) n FROM persons'),
      insights: count('SELECT COUNT(*) n FROM insights'),
      styles: count('SELECT COUNT(*) n FROM styles'),
    }

    const idRow = db.prepare("SELECT value FROM meta WHERE key='identity_id'").get()
    snapIdentityId = idRow?.value || null
  } finally {
    db.close()
  }

  // 4. 身份一致性核查
  if (!snapIdentityId) {
    return { ok: false, code: 'IDENTITY_MISSING', error: '数据库缺少永久数字身份' }
  }
  if (manifest.identity?.identity_id && snapIdentityId !== manifest.identity.identity_id) {
    return {
      ok: false,
      code: 'IDENTITY_MISMATCH',
      error: `快照身份与清单不一致（库中: ${snapIdentityId} vs 清单: ${manifest.identity.identity_id}）`,
    }
  }
  if (expectedIdentityId && snapIdentityId !== expectedIdentityId) {
    return {
      ok: false,
      code: 'EXPECTED_IDENTITY_MISMATCH',
      error: `永久身份不匹配：期望 ${expectedIdentityId}，便携包为 ${snapIdentityId}`,
      expected: expectedIdentityId,
      actual: snapIdentityId,
    }
  }

  return {
    ok: true,
    code: 'VERIFIED',
    packageDir: root,
    manifest,
    identityId: snapIdentityId,
    verifiedFilesCount: verifiedFiles.length,
    counts: actualCounts,
    integrity: dbIntegrity,
  }
}
