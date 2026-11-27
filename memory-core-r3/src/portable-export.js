// Fish Portable v1 完整导出模块（M4-Portability 核心实现）
// 目标：版本化完整记忆导出包，满足「换设备不换鱼」的最高原则。
// 包结构：
//   fish-portable-v1/
//   ├── manifest.json              # 导出元数据、身份、模式版本、计数清单
//   ├── memory/
//   │   └── memory.sqlite          # VACUUM INTO 产生的一致性完整快照
//   ├── identity/
//   │   └── continuity.json        # 永久身份、人格、核心约定与熟人白名单
//   ├── assets/
//   │   ├── attachments/           # 实际附件与引用文件
//   │   └── manifest.json          # 附件清单与 SHA256
//   ├── config/
//   │   └── portable-config.json   # 脱敏的可迁移配置（无真实 token/密钥）
//   ├── checksums.sha256           # 全包文件哈希清单
//   └── recovery.md                # 人工恢复指引

import {
  mkdirSync, existsSync, statSync, writeFileSync, readFileSync,
  readdirSync, copyFileSync, renameSync, rmSync, cpSync
} from 'node:fs'
import { resolve, join, relative } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { getIdentity } from './identity.js'
import { DEFAULT_RELATIONSHIP_WHITELIST } from './policy.js'
import { requireOwnerQQ } from './runtime-config.js'

export const PORTABLE_FORMAT = 'fish-portable-v1'
export const PORTABLE_VERSION = 1

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/** 收集目录下所有相对路径文件 */
function listFilesRecursive(dir, base = dir) {
  const result = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      result.push(...listFilesRecursive(full, base))
    } else if (entry.isFile()) {
      result.push(relative(base, full).replace(/\\/g, '/'))
    }
  }
  return result
}

/**
 * 完整导出 Fish Portable v1 包。
 * @param {object} param0
 * @param {DatabaseSync} param0.db - 源数据库连接
 * @param {string} param0.dbPath - 源数据库物理路径
 * @param {object} param0.cfg - 配置对象
 * @param {string} param0.outDir - 目标输出目录
 * @param {string} [param0.label] - 导出附注
 * @param {string} [param0.assetsDir] - 外部附件目录（可选）
 */
export function exportPortable({ db, dbPath, cfg, outDir, label = '', assetsDir = null }) {
  if (!db && !dbPath) throw new Error('exportPortable 需要 db 或 dbPath')
  const ownerQQ = requireOwnerQQ(cfg)
  if (!dbPath && !cfg?.dataDirAbs) {
    throw new Error('[EXPORT_PATH_REQUIRED] exportPortable 需要显式 dbPath 或 cfg.dataDirAbs；禁止从 cwd 猜测数据库路径')
  }
  const sourceDbPath = dbPath || resolve(cfg.dataDirAbs, 'memory-core.db')
  if (!existsSync(sourceDbPath)) throw new Error(`源数据库不存在：${sourceDbPath}`)

  let identity = null
  if (db) {
    identity = getIdentity(db)
  } else {
    const tempDb = new DatabaseSync(sourceDbPath)
    try { identity = getIdentity(tempDb) } finally { tempDb.close() }
  }
  if (!identity) throw new Error('[MEMORY_CORE_IDENTITY_REQUIRED] 源数据库缺少永久数字身份，拒绝导出或猜测身份')

  // 2. 准备原子暂存目录（tmp_<pid>_<random>）
  const finalOutDir = resolve(outDir)
  const tmpDir = `${finalOutDir}.tmp_${process.pid}_${randomBytes(4).toString('hex')}`
  if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true })

  const memDir = join(tmpDir, 'memory')
  const idDir = join(tmpDir, 'identity')
  const assetsOutDir = join(tmpDir, 'assets')
  const attachmentsDir = join(assetsOutDir, 'attachments')
  const configOutDir = join(tmpDir, 'config')

  mkdirSync(memDir, { recursive: true })
  mkdirSync(idDir, { recursive: true })
  mkdirSync(attachmentsDir, { recursive: true })
  mkdirSync(configOutDir, { recursive: true })

  try {
    // 3. 在线一致性快照（VACUUM INTO，WAL 安全且含已提交事务）
    const targetSqlite = join(memDir, 'memory.sqlite')
    const readerDb = new DatabaseSync(sourceDbPath)
    try {
      readerDb.exec(`VACUUM INTO '${targetSqlite.replace(/'/g, "''")}'`)
    } finally {
      readerDb.close()
    }

    // 4. 快照完整性与外键校验
    const snapDb = new DatabaseSync(targetSqlite)
    let integrity = 'unknown'
    let fkCheck = []
    let counts = {}
    let layers = { L1: 0, L2: 0, L3: 0 }
    let schemaVer = 1
    let syncSeq = 0

    try {
      const integrityRow = snapDb.prepare('PRAGMA integrity_check').get()
      integrity = integrityRow ? String(Object.values(integrityRow)[0]) : 'failed'
      if (!/ok/i.test(integrity)) {
        throw new Error(`快照完整性检查失败（${integrity}）`)
      }

      fkCheck = snapDb.prepare('PRAGMA foreign_key_check').all()
      if (fkCheck.length > 0) {
        throw new Error(`外键约束校验发现 ${fkCheck.length} 处损坏：${JSON.stringify(fkCheck)}`)
      }

      schemaVer = Number(snapDb.prepare("SELECT value FROM schema_info WHERE key='version'").get()?.value || 1)

      const countSafe = (sql) => {
        try { return snapDb.prepare(sql).get().n } catch { return 0 }
      }
      counts = {
        memories: countSafe('SELECT COUNT(*) n FROM memories'),
        episodes: countSafe('SELECT COUNT(*) n FROM episodes'),
        proposals: countSafe('SELECT COUNT(*) n FROM proposals'),
        audit_log: countSafe('SELECT COUNT(*) n FROM audit_log'),
        evidence: countSafe('SELECT COUNT(*) n FROM evidence'),
        relations: countSafe('SELECT COUNT(*) n FROM relations'),
        persons: countSafe('SELECT COUNT(*) n FROM persons'),
        insights: countSafe('SELECT COUNT(*) n FROM insights'),
        styles: countSafe('SELECT COUNT(*) n FROM styles'),
        sync_events: countSafe('SELECT COUNT(*) n FROM sync_events'),
        pacts: countSafe('SELECT COUNT(*) n FROM pacts'),
        core_bond: countSafe('SELECT COUNT(*) n FROM core_bond'),
        endocrine_state: countSafe('SELECT COUNT(*) n FROM endocrine_state'),
        self_traits: countSafe('SELECT COUNT(*) n FROM self_traits'),
      }
      syncSeq = Number(countSafe('SELECT COALESCE(MAX(sequence), 0) n FROM sync_events') || 0)

      // 层级统计
      layers.L3 = snapDb.prepare("SELECT COUNT(*) n FROM memories WHERE layer='L3' AND status='active'").get().n
      layers.L1 = snapDb.prepare("SELECT COUNT(*) n FROM episodes WHERE layer='L1' AND status='active'").get().n
      layers.L2 = snapDb.prepare("SELECT COUNT(*) n FROM episodes WHERE layer='L2' AND status='active'").get().n
        + snapDb.prepare("SELECT COUNT(*) n FROM proposals WHERE layer='L2'").get().n
    } finally {
      snapDb.close()
    }

    // 5. 身份与连续性清单（identity/continuity.json）
    const continuityData = {
      identity,
      owner_qq: String(ownerQQ),
      relationship_whitelist: cfg?.relationshipWhitelist || DEFAULT_RELATIONSHIP_WHITELIST,
      core_bond: {
        owner: String(ownerQQ),
        relation_type: 'companion_bond',
        description: '大肥鱼与主人的核心信赖契约',
      },
      exported_at: new Date().toISOString(),
      note: '换设备不换鱼：数字身份永久绑定，不因机器重装产生异身。',
    }
    writeFileSync(join(idDir, 'continuity.json'), JSON.stringify(continuityData, null, 2), 'utf8')

    // 6. 附件与外部资产（assets/）
    const assetEntries = []
    if (assetsDir && existsSync(assetsDir)) {
      for (const f of listFilesRecursive(assetsDir)) {
        const srcFile = join(assetsDir, f)
        const destFile = join(attachmentsDir, f)
        mkdirSync(resolve(destFile, '..'), { recursive: true })
        copyFileSync(srcFile, destFile)
        assetEntries.push({
          file: `attachments/${f}`,
          bytes: statSync(destFile).size,
          sha256: sha256File(destFile),
        })
      }
    }
    writeFileSync(join(assetsOutDir, 'manifest.json'), JSON.stringify({
      count: assetEntries.length,
      items: assetEntries,
    }, null, 2), 'utf8')

    // 7. 脱敏配置（config/portable-config.json）
    const sanitizedCallers = {}
    for (const [k, v] of Object.entries(cfg?.callers || {})) {
      sanitizedCallers[k] = {
        base: v.base,
        perms: Array.from(v.perms || []),
        // 关键安全红线：真实 token 绝不进入便携包！
        token_env: `MC_TOKEN_${k.toUpperCase().replace(/\W/g, '_')}`,
      }
    }
    const portableConfig = {
      host: cfg?.host || '127.0.0.1',
      port: cfg?.port || 17929,
      ownerQQ: String(ownerQQ),
      search: cfg?.search || { defaultMode: 'core', defaultLimit: 6 },
      callers: sanitizedCallers,
      sanitized: true,
      note: '外部凭据与调用方令牌已脱敏，新设备请通过环境变量或受控配置注入。',
    }
    writeFileSync(join(configOutDir, 'portable-config.json'), JSON.stringify(portableConfig, null, 2), 'utf8')

    // 8. 人工恢复指引（recovery.md）
    const recoveryMd = `# Aurabot / Fish Portable v1 恢复指引

- **永久身份 ID**：\`${identity.identity_id}\`
- **身份名称**：\`${identity.name}\`
- **导出时间**：${new Date().toISOString()}
- **模式版本**：v${schemaVer}
- **附注**：${label || '无'}

## 恢复步骤（四步完成）：
1. **完整性校验**：执行 \`node src/portable-restore.js --verify <本目录>\` 核对全部 SHA256 与 SQLite 一致性；
2. **恢复数据库**：使用 restore 工具解包至目标 \`dataDir\`；
3. **注入环境令牌**：依据 \`config/portable-config.json\` 配置各 caller 的运行令牌；
4. **验证启动**：启动 \`memory-core\` 并请求 \`/health\`，核验 \`identity.identity_id\` 严格等于 \`${identity.identity_id}\`。
`
    writeFileSync(join(tmpDir, 'recovery.md'), recoveryMd, 'utf8')

    // 9. 计算并输出全包校验和（checksums.sha256）
    const allFiles = listFilesRecursive(tmpDir).filter((f) => f !== 'checksums.sha256' && f !== 'manifest.json')
    const checksumLines = allFiles.sort().map((f) => `${sha256File(join(tmpDir, f))}  ${f}`)
    writeFileSync(join(tmpDir, 'checksums.sha256'), checksumLines.join('\n') + '\n', 'utf8')

    // 10. 根清单（manifest.json）
    const dbSize = statSync(targetSqlite).size
    const dbSha = sha256File(targetSqlite)
    const manifest = {
      format: PORTABLE_FORMAT,
      format_version: PORTABLE_VERSION,
      exported_at: new Date().toISOString(),
      exported_ts: Date.now(),
      label: String(label || ''),
      source_system: 'Aurabot',
      identity,
      schema_version: schemaVer,
      sync_seq: syncSeq,
      database: {
        file: 'memory/memory.sqlite',
        sha256: dbSha,
        bytes: dbSize,
        integrity,
        foreign_keys_ok: fkCheck.length === 0,
      },
      counts,
      layers,
      assets: {
        count: assetEntries.length,
        manifest: 'assets/manifest.json',
      },
      config: {
        file: 'config/portable-config.json',
        sanitized: true,
      },
      checksums: {
        file: 'checksums.sha256',
        items: allFiles.length,
      },
    }
    writeFileSync(join(tmpDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')

    // 11. 原子提交重命名（避免产生半成品导出包）
    if (existsSync(finalOutDir)) rmSync(finalOutDir, { recursive: true, force: true })
    mkdirSync(resolve(finalOutDir, '..'), { recursive: true })
    try {
      renameSync(tmpDir, finalOutDir)
    } catch {
      cpSync(tmpDir, finalOutDir, { recursive: true })
      rmSync(tmpDir, { recursive: true, force: true })
    }

    return {
      ok: true,
      packageDir: finalOutDir,
      manifest,
      identity,
      counts,
    }
  } catch (err) {
    if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true })
    throw err
  }
}
