import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

export function instanceIdentity(cfg) {
  return createHash('sha256').update(JSON.stringify([
    realpathSync.native(cfg.root).toLowerCase(),
    realpathSync.native(cfg.dataDirAbs).toLowerCase(),
    realpathSync.native(cfg.configPath).toLowerCase(),
  ])).digest('hex')
}

// The OS releases SQLite's lock when the owning process exits, including a crash.
// Keep this separate from the application database so denied starts never open it.
export function acquireInstanceLock(dataDir, name = 'writer') {
  mkdirSync(dataDir, { recursive: true })
  const canonicalDir = realpathSync.native(dataDir)
  const db = new DatabaseSync(join(canonicalDir, `.memory-core-${name}.lock.sqlite`))
  try {
    db.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE')
  } catch (error) {
    db.close()
    throw error
  }
  return () => db.close()
}
