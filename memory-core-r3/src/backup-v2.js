// backup-v2.js — artifact-first consistent backup for memory-core (W2-A patch, isolated testkit copy)
// Design goals (task-12 requirements 1-8):
//  1) no snapshot file => never report/leave success
//  2) snapshot must pass PRAGMA integrity_check (+ source pre-check before VACUUM)
//  3) metadata file must bind file name + byte size + SHA256 + integrity + counts
//  4) snapshot is re-opened as an independent DB (restore drill) and table counts read back
//  5) every failure is a structured JSON error (code/error/cwd/node/version/argv) and exit 2
//  6) success marker is written ONLY after all checks pass, and contains snapshot+SHA256+integrity
//  7) rotation only deletes snapshots that have verified metadata and are past retention; atomic tmp->rename
//  8) all paths absolute (never depends on cwd); node/executable self-reported
import {
  mkdirSync, existsSync, statSync, renameSync, rmSync, readdirSync,
  writeFileSync, readFileSync, copyFileSync, chmodSync
} from 'node:fs'
import { resolve, join, dirname, isAbsolute, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { assertArgvSafe, assertProductionFree } from './runtime-safety.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCHEMA = 'backup-meta-v2'
let TMP_PATH = null

function emit(o) {
  try { process.stdout.write(JSON.stringify(o) + '\n') } catch { /* ignore */ }
}
function emitErr(o) {
  try { process.stderr.write(JSON.stringify(o) + '\n') } catch { /* ignore */ }
}
function cleanupTmp() {
  if (TMP_PATH && existsSync(TMP_PATH)) {
    try { chmodSync(TMP_PATH, 0o666) } catch { /* ignore */ }
    try { rmSync(TMP_PATH, { force: true }) } catch { /* ignore */ }
  }
  TMP_PATH = null
}
function fail(code, msg, extra = {}) {
  cleanupTmp()
  const o = {
    ok: false, code, error: String(msg), cwd: process.cwd(),
    node: process.execPath, nodeVersion: process.version,
    argv: process.argv.slice(2), ts: new Date().toISOString(), ...extra
  }
  emit(o); emitErr(o)
  process.exit(2)
}
function sha256File(p) { return createHash('sha256').update(readFileSync(p)).digest('hex') }
function pad2(n) { return String(n).padStart(2, '0') }
function localDate(d = new Date()) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` }
function uniq() { return `${process.pid}-${randomBytes(4).toString('hex')}` }
function readJson(p) { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
function writeJsonAtomic(p, obj) {
  const tmp = `${p}.${uniq()}.tmp`
  writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8')
  try { renameSync(tmp, p) } catch (e) {
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw e
  }
}

async function loadSqlite() {
  try { return await import('node:sqlite') } catch (e) {
    fail('NODE_SQLITE_UNAVAILABLE', `node:sqlite import failed on ${process.version}: ${e.message}`)
  }
}

/** Verify a success marker against the artifacts it points to (artifact-first success test). */
export function verifyMarker({ markerPath, dataDirAbs, deep = true }) {
  if (!existsSync(markerPath)) return { ok: false, code: 'MARKER_MISSING', markerPath }
  const m = readJson(markerPath)
  if (!m) return { ok: false, code: 'MARKER_INVALID', markerPath }
  if (m.ok !== true || !m.snapshot) return { ok: false, code: 'MARKER_NOT_OK', markerPath }
  const snap = resolve(m.snapshot)
  const dataAbs = resolve(dataDirAbs)
  // 跨平台：Windows 用 '\\'、Linux 用 '/'，统一用 path.relative 判断是否落在数据目录内
  const rel = relative(dataAbs, snap)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    return { ok: false, code: 'SNAPSHOT_OUTSIDE_DATA', snapshot: snap, dataDirAbs: dataAbs }
  }
  if (!existsSync(snap)) return { ok: false, code: 'SNAPSHOT_MISSING', snapshot: snap }
  const bytes = statSync(snap).size
  if (bytes !== m.bytes) return { ok: false, code: 'SIZE_MISMATCH', snapshot: snap, expect: m.bytes, actual: bytes }
  const h = sha256File(snap)
  if (h !== m.sha256) return { ok: false, code: 'SHA_MISMATCH', snapshot: snap, expect: m.sha256, actual: h }
  const meta = readJson(snap + '.json')
  if (!meta) return { ok: false, code: 'META_MISSING', snapshot: snap }
  if (String(meta.integrity).toLowerCase() !== 'ok') return { ok: false, code: 'META_INTEGRITY', snapshot: snap, integrity: meta.integrity }
  if (meta.sha256 !== h) return { ok: false, code: 'META_SHA_MISMATCH', snapshot: snap }
  if (!meta.counts || typeof meta.counts.memories !== 'number' || typeof meta.counts.episodes !== 'number') {
    return { ok: false, code: 'META_COUNTS', snapshot: snap }
  }
  return { ok: true, markerPath, snapshot: snap, sha256: h, bytes, integrity: meta.integrity, counts: meta.counts }
}

/** Rotate: only delete files that are verified (meta exists, integrity ok, sha matches) and expired. */
function rotate(dir, keepDays, now, finalPath, log) {
  const removed = []
  let entries = []
  try { entries = readdirSync(dir) } catch { return removed }
  for (const f of entries) {
    const p = join(dir, f)
    if (p === finalPath) continue
    if (f.endsWith('.tmp')) {
      try { if (now - statSync(p).mtimeMs > 24 * 3600_000) { rmSync(p, { force: true }); removed.push({ file: f, reason: 'stale-tmp' }) } } catch { /* ignore */ }
      continue
    }
    if (!f.endsWith('.db')) continue
    const meta = readJson(p + '.json')
    if (!meta) { log.push({ file: f, kept: 'unverified-no-meta' }); continue }
    if (String(meta.integrity).toLowerCase() !== 'ok') { log.push({ file: f, kept: 'unverified-integrity' }); continue }
    let fileSha = null
    try { fileSha = sha256File(p) } catch { log.push({ file: f, kept: 'unreadable' }); continue }
    if (fileSha !== meta.sha256) { log.push({ file: f, kept: 'sha-mismatch' }); continue }
    let age = now - statSync(p).mtimeMs
    if (age > keepDays * 86400_000) {
      try {
        rmSync(p, { force: true }); rmSync(p + '.json', { force: true })
        removed.push({ file: f, reason: 'expired-verified' })
      } catch { log.push({ file: f, kept: 'delete-failed' }) }
    }
  }
  return removed
}

/** Core backup. Returns marker object (also emitted to stdout). Throws via fail() on any problem. */
export async function backupV2(opts = {}) {
  const { DatabaseSync } = await loadSqlite()
  const root = resolve(opts.root || join(HERE, '..'))
  const dataDir = opts.dataDir || 'data'
  const dataAbs = isAbsolute(dataDir) ? resolve(dataDir) : resolve(root, dataDir)
  const keepDays = Number(opts.keep ?? 7)
  const now = Number(opts.now ?? Date.now())
  const dbPath = join(dataAbs, 'memory-core.db')
  const dir = join(dataAbs, 'backups')

  if (!existsSync(dbPath)) fail('DB_MISSING', `database not found: ${dbPath}`, { root, dataDirAbs: dataAbs })
  if (existsSync(`${dbPath}-journal`)) fail('DB_ROLLBACK_JOURNAL_PRESENT', `rollback journal present: ${dbPath}-journal`)
  if (existsSync(dir) && !statSync(dir).isDirectory()) fail('BACKUP_DIR_NOT_DIR', `backups path is not a directory: ${dir}`)
  try { mkdirSync(dir, { recursive: true }) } catch (e) { fail('BACKUP_DIR', `cannot create backups dir: ${dir} (${e.code || e.message})`) }

  // --- source pre-check: never silently "back up" an already-corrupt source ---
  let srcConn = null
  let srcCounts = { memories: null, episodes: null }
  try {
    srcConn = new DatabaseSync(dbPath, { readOnly: true })
    let integ = ''
    try {
      const row = srcConn.prepare('PRAGMA integrity_check').get()
      integ = row ? String(Object.values(row)[0]) : ''
    } catch (e) { fail('SRC_INTEGRITY_ERROR', e.message, { dbPath }) }
    if (!/^ok$/i.test(integ)) fail('SRC_INTEGRITY_FAIL', `source integrity_check=${integ}`, { dbPath, integrity: integ })
    for (const t of ['memories', 'episodes']) {
      try { srcCounts[t] = srcConn.prepare(`SELECT count(*) AS n FROM ${t}`).get().n } catch { srcCounts[t] = null }
    }
  } catch (e) {
    if (e && e.__isFail) throw e
    fail('DB_OPEN', e.message, { dbPath })
  }

  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-')
  let finalPath = join(dir, `memory-core-${stamp}.db`)
  while (existsSync(finalPath) || existsSync(finalPath + '.json')) {
    finalPath = join(dir, `memory-core-${stamp}-${uniq()}.db`)
  }
  const tmpPath = `${finalPath}.${uniq()}.tmp`
  TMP_PATH = tmpPath

  // --- 1) VACUUM INTO temp file (single source of truth; WAL content included) ---
  try {
    srcConn.exec(`VACUUM INTO '${tmpPath.replace(/'/g, "''")}'`)
  } catch (e) {
    fail('VACUUM', e.message, { tmpPath })
  } finally {
    try { srcConn.close() } catch { /* ignore */ }
  }
  if (!existsSync(tmpPath)) fail('SNAPSHOT_MISSING', `snapshot not created: ${tmpPath}`)
  if (statSync(tmpPath).size === 0) fail('SNAPSHOT_EMPTY', `snapshot is empty: ${tmpPath}`)

  // --- 2) integrity_check on the snapshot ---
  let integ = 'unknown'
  let tables = 0
  let snapCounts = { memories: null, episodes: null }
  try {
    const chk = new DatabaseSync(tmpPath)
    try {
      const row = chk.prepare('PRAGMA integrity_check').get()
      integ = row ? String(Object.values(row)[0]) : ''
      tables = chk.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table'").get().n
      for (const t of ['memories', 'episodes']) {
        try { snapCounts[t] = chk.prepare(`SELECT count(*) AS n FROM ${t}`).get().n } catch { snapCounts[t] = null }
      }
    } finally { chk.close() }
  } catch (e) { fail('INTEGRITY_ERROR', e.message, { tmpPath }) }
  if (!/^ok$/i.test(integ)) fail('INTEGRITY_FAIL', `snapshot integrity_check=${integ}`, { tmpPath, integrity: integ })

  // --- 3) restore drill: copy snapshot to an isolated file and read it back ---
  const drill = join(dataAbs, `.restore-check-${uniq()}.db`)
  let drillCounts = { memories: null, episodes: null }
  try {
    copyFileSync(tmpPath, drill)
    const v = new DatabaseSync(drill)
    try {
      const row = v.prepare('PRAGMA integrity_check').get()
      const di = row ? String(Object.values(row)[0]) : ''
      if (!/^ok$/i.test(di)) fail('RESTORE_INTEGRITY_FAIL', `restore copy integrity_check=${di}`, { drill })
      for (const t of ['memories', 'episodes']) {
        try { drillCounts[t] = v.prepare(`SELECT count(*) AS n FROM ${t}`).get().n } catch { drillCounts[t] = null }
      }
    } finally { v.close() }
  } catch (e) {
    if (e && e.__isFail) throw e
    fail('RESTORE_READ_FAIL', e.message, { drill })
  } finally {
    try { chmodSync(drill, 0o666) } catch { /* ignore */ }
    try { rmSync(drill, { force: true }) } catch { /* ignore */ }
  }

  // --- 4) atomic landing (rename). If target appeared concurrently, pick a new name and retry. ---
  let landed = false
  let lastErr = null
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      renameSync(tmpPath, finalPath)
      landed = true
      TMP_PATH = null
      break
    } catch (e) {
      lastErr = e
      if (existsSync(finalPath) || existsSync(finalPath + '.json')) {
        finalPath = join(dir, `memory-core-${stamp}-${uniq()}.db`)
        continue
      }
      try { await new Promise(r => setTimeout(r, 120)) } catch { /* ignore */ }
    }
  }
  if (!landed) fail('RENAME', `rename failed: ${lastErr && lastErr.message}`, { tmpPath, finalPath })

  // --- 5) post-landing self-proof: size + SHA256 + metadata (atomic) ---
  const size = statSync(finalPath).size
  const sha = sha256File(finalPath)
  const meta = {
    schema: SCHEMA, snapshot: finalPath, sha256: sha, bytes: size,
    srcBytes: statSync(dbPath).size, integrity: integ, tables,
    counts: snapCounts, srcCounts, restoreCounts: drillCounts,
    countsDrift: (srcCounts.memories !== snapCounts.memories) || (srcCounts.episodes !== snapCounts.episodes),
    createdAt: new Date(now).toISOString(), root, dataDirAbs: dataAbs,
    node: process.execPath, nodeVersion: process.version
  }
  try { writeJsonAtomic(finalPath + '.json', meta) } catch (e) { fail('META_WRITE', e.message, { finalPath }) }

  // --- 6) rotation (only verified+expired snapshots) ---
  const rotateLog = []
  const removed = opts.noRotate ? [] : rotate(dir, keepDays, now, finalPath, rotateLog)

  // --- 7) final self-check, then success marker (only after everything passed) ---
  const shaAgain = sha256File(finalPath)
  if (shaAgain !== sha) fail('HASH_DRIFT', 'snapshot hash changed after rename', { finalPath })
  if (!existsSync(finalPath)) fail('VANISHED', 'snapshot disappeared after rename', { finalPath })
  const markerPath = join(dataAbs, `.daily-${localDate(new Date(now))}`)
  const marker = {
    ok: true, schema: 'daily-marker-v2', snapshot: finalPath, sha256: sha, bytes: size,
    integrity: integ, counts: snapCounts, removed, rotateLog,
    markerPath, ts: new Date(now).toISOString(),
    cwd: process.cwd(), node: process.execPath, nodeVersion: process.version
  }
  if (!opts.deferMarker) {
    try { writeJsonAtomic(markerPath, marker) } catch (e) { fail('MARKER_WRITE', e.message, { markerPath }) }
    const selfCheck = verifyMarker({ markerPath, dataDirAbs: dataAbs })
    if (!selfCheck.ok) fail('MARKER_VERIFY_FAILED', `post-write marker verification failed: ${selfCheck.code}`, { markerPath, selfCheck })
  }
  emit(marker)
  return marker
}

// ---------------- CLI ----------------
function parseArgs(argv) {
  const o = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--root') o.root = argv[++i]
    else if (a === '--data-dir') o.dataDir = argv[++i]
    else if (a === '--keep') o.keep = argv[++i]
    else if (a === '--marker') o.marker = argv[++i]
    else if (a === '--verify') o.verify = true
    else if (a === '--selfcheck') o.selfcheck = true
    else if (a === '--defer-marker') o.deferMarker = true
    else if (a === '--no-rotate') o.noRotate = true
    else o._.push(a)
  }
  return o
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])).toLowerCase() === realpathSync(fileURLToPath(import.meta.url)).toLowerCase()) {
  const args = parseArgs(process.argv.slice(2))
  const root = resolve(args.root || join(HERE, '..'))
  const dataDirAbs = isAbsolute(args.dataDir || 'data') ? resolve(args.dataDir) : resolve(root, args.dataDir || 'data')
  // 保护原始冷备份：备份脚本严禁将只读原始冷备份作为目标
  assertArgvSafe(process.argv.slice(2))
  assertProductionFree('backup-v2', [dataDirAbs])
  if (args.selfcheck) {
    let sqliteOk = true
    let ver = ''
    try { const m = await import('node:sqlite'); ver = (m && m.DatabaseSync) ? 'ok' : 'missing-DatabaseSync' } catch (e) { sqliteOk = false; ver = e.message }
    emit({
      ok: sqliteOk, mode: 'selfcheck', root, dataDirAbs,
      node: process.execPath, nodeVersion: process.version, sqlite: ver,
      dbExists: existsSync(join(dataDirAbs, 'memory-core.db'))
    })
    process.exit(sqliteOk ? 0 : 2)
  }
  if (args.verify) {
    const markerPath = args.marker ? resolve(args.marker) : join(dataDirAbs, `.daily-${localDate(new Date())}`)
    const r = verifyMarker({ markerPath, dataDirAbs })
    emit(r)
    process.exit(r.ok ? 0 : 3)
  }
  await backupV2({ root, dataDir: args.dataDir || 'data', keep: args.keep || 7, deferMarker: args.deferMarker, noRotate: args.noRotate })
}


