// 永久数字身份模块（M4-Portability 核心基石）
// 规则：
//   1. 唯一、持久的 identity_id，不依赖设备路径、IP、QQ 登录态或大模型名称；
//   2. 导出、恢复之后保持不变；恢复到新设备不能自动生成另一套正式身份；
//   3. 新建测试实例与恢复已有身份必须明确区分；
//   4. 存储于 SQLite meta 表，受单写者与一致性快照保护。

import { getMeta, setMeta } from './db.js'
import { recordSyncEvent } from './sync-ledger.js'
import { requireIdentityId } from './runtime-config.js'

export const PERMANENT_IDENTITY_KEY = 'identity_id'
export const DEFAULT_IDENTITY_NAME = '大肥鱼 (Aurabot)'

/** 获取当前数据库的永久数字身份；未初始化则返回 null。 */
export function getIdentity(db) {
  const id = getMeta(db, PERMANENT_IDENTITY_KEY)
  if (!id) return null
  return {
    identity_id: id,
    name: getMeta(db, 'identity_name') || DEFAULT_IDENTITY_NAME,
    creator: getMeta(db, 'identity_creator') || '',
    created_at: Number(getMeta(db, 'identity_created_at')) || 0,
    version: getMeta(db, 'identity_version') || '1.0',
    continuity_status: getMeta(db, 'continuity_status') || 'active',
  }
}

/** 库里是否已有真实记忆资产（用于禁止给非空旧库补绑新身份）。 */
export function hasExistingData(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('memories','episodes','evidence','persons')").all()
  for (const { name } of tables) {
    if (db.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get()) return true
  }
  return false
}

/** 初始化永久数字身份；身份 ID 必须显式提供，禁止猜测默认身份。 */
export function initIdentity(db, {
  identityId = '',
  identity_id = '',
  name = DEFAULT_IDENTITY_NAME,
  creator = '',
  now = Date.now(),
} = {}) {
  const requestedId = requireIdentityId(identityId || identity_id)
  const existing = getIdentity(db)
  if (existing) {
    if (existing.identity_id !== requestedId) {
      throw new Error(`永久身份冲突：当前库已绑定身份 ${existing.identity_id}，拒绝变更为 ${requestedId}（换设备不换鱼）`)
    }
    return existing
  }
  if (hasExistingData(db)) {
    throw new Error('[MEMORY_CORE_IDENTITY_MISSING_ON_NONEMPTY_DB] 数据库已有记忆资产但缺少永久身份；拒绝为旧库补绑新身份，请先从权威备份恢复身份')
  }

  const finalId = requestedId
  setMeta(db, PERMANENT_IDENTITY_KEY, finalId)
  setMeta(db, 'identity_name', String(name))
  setMeta(db, 'identity_creator', String(creator || ''))
  setMeta(db, 'identity_created_at', String(now))
  setMeta(db, 'identity_version', '1.0')
  setMeta(db, 'continuity_status', 'active')

  recordSyncEvent(db, {
    eventType: 'META_SET',
    sourceNode: finalId,
    payload: { key: PERMANENT_IDENTITY_KEY, value: finalId },
    timestamp: now,
  })

  return {
    identity_id: finalId,
    name,
    creator: String(creator || ''),
    created_at: now,
    version: '1.0',
    continuity_status: 'active',
  }
}

/** 新库显式初始化；旧库只读自身身份，配置身份与库身份不一致时拒绝启动。 */
export function resolveCoreIdentity(db, { identityId = '', creator = '' } = {}) {
  const existing = getIdentity(db)
  if (existing) {
    const configuredId = String(identityId || '').trim()
    if (configuredId && configuredId !== existing.identity_id) {
      throw new Error(`[MEMORY_CORE_IDENTITY_MISMATCH] 配置 identityId=${configuredId}，数据库 identity_id=${existing.identity_id}；拒绝绑定异身`)
    }
    return existing
  }
  return initIdentity(db, { identityId, creator })
}

/** 校验恢复环境的 identity_id 是否与预期一致。 */
export function verifyIdentityMatch(db, expectedIdentityId) {
  const cur = getIdentity(db)
  if (!cur) {
    return { ok: false, error: '数据库缺少永久数字身份（未初始化身份）' }
  }
  if (expectedIdentityId && cur.identity_id !== expectedIdentityId) {
    return {
      ok: false,
      error: `永久身份不匹配：期望 ${expectedIdentityId}，恢复库为 ${cur.identity_id}（禁止覆盖为异身）`,
      actual: cur.identity_id,
      expected: expectedIdentityId,
    }
  }
  return { ok: true, identity: cur }
}
