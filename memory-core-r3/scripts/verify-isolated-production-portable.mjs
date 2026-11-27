// 隔离生产副本便携性验证：只读快照 → 导出 → 校验 → 恢复 → 完整性与行数对账。
// 绝不写入生产库/生产配置；ownerQQ 等敏感值仅运行时从快照读取，不落盘、不打印。
// 用法: node scripts/verify-isolated-production-portable.mjs --source <生产db路径>
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { exportPortable } from '../src/portable-export.js'
import { restorePortable } from '../src/portable-restore.js'
import { verifyPortable } from '../src/portable-verify.js'

const idx = process.argv.indexOf('--source')
const source = idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : 'D:/DaFeiYu/Runtime/Data/MemoryCore/memory-core.db'
if (!fs.existsSync(source)) {
  console.error('源数据库不存在：' + source)
  process.exit(1)
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-prod-portable-'))
const snapshot = path.join(work, 'snapshot.db')
const src = new DatabaseSync(source, { readOnly: true })
src.exec(`VACUUM INTO '${snapshot.replace(/'/g, "''")}'`)
src.close()

const snap = new DatabaseSync(snapshot, { readOnly: true })
const identityId = snap.prepare("SELECT value FROM meta WHERE key='identity_id'").get()?.value
const ownerQQ = snap.prepare("SELECT about FROM memories WHERE slot_key='p0.axiom.owner_bond'").get()?.about
const integrity = snap.prepare('PRAGMA integrity_check').get().integrity_check
const countMem = snap.prepare('SELECT COUNT(*) n FROM memories').get().n
const countEp = snap.prepare('SELECT COUNT(*) n FROM episodes').get().n
const countEv = snap.prepare('SELECT COUNT(*) n FROM evidence').get().n
snap.close()
if (!identityId || !ownerQQ) {
  console.error('快照缺少身份或主人羁绊，拒绝继续')
  process.exit(1)
}
if (integrity !== 'ok') {
  console.error('快照完整性失败：' + integrity)
  process.exit(1)
}

const cfg = { identityId, ownerQQ, host: '127.0.0.1', port: 17931, callers: { admin: { base: 'admin', perms: ['*'] } } }
const packageDir = path.join(work, 'portable')
exportPortable({ dbPath: snapshot, cfg, outDir: packageDir, label: 'isolated production replica verification' })
const verified = verifyPortable(packageDir, identityId)
if (!verified.ok || verified.integrity !== 'ok') {
  console.error('便携包校验失败')
  process.exit(1)
}

const target = path.join(work, 'restored')
const restored = restorePortable({ packageDir, targetDataDir: target, expectedIdentityId: identityId, cfg })
if (!restored.ok) {
  console.error('恢复失败')
  process.exit(1)
}
const rdb = new DatabaseSync(path.join(target, 'memory-core.db'), { readOnly: true })
const rIntegrity = rdb.prepare('PRAGMA integrity_check').get().integrity_check
const rMem = rdb.prepare('SELECT COUNT(*) n FROM memories').get().n
const rEp = rdb.prepare('SELECT COUNT(*) n FROM episodes').get().n
const rEv = rdb.prepare('SELECT COUNT(*) n FROM evidence').get().n
const rIdentity = rdb.prepare("SELECT value FROM meta WHERE key='identity_id'").get()?.value
rdb.close()

const ok = rIntegrity === 'ok' && rMem === countMem && rEp === countEp && rEv === countEv && rIdentity === identityId
console.log(JSON.stringify({
  ok,
  snapshotIntegrity: integrity,
  restoredIntegrity: rIntegrity,
  identityStable: rIdentity === identityId,
  counts: { memories: [countMem, rMem], episodes: [countEp, rEp], evidence: [countEv, rEv] },
  packageVerified: verified.ok,
}, null, 2))
fs.rmSync(work, { recursive: true, force: true })
process.exit(ok ? 0 : 1)