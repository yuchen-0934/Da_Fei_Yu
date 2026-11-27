import { DatabaseSync } from 'node:sqlite'

export class FileLockBusyError extends Error {
  constructor(lockPath, cause) {
    super(`文件锁竞争超时：${lockPath}`)
    this.name = 'FileLockBusyError'
    this.code = 'OUTBOX_BUSY'
    this.cause = cause
  }
}

// SQLite 的进程级写锁在进程崩溃时由操作系统释放，不依赖可复用的 PID 或可误删的陈旧锁文件。
export function acquireFileLock(lockPath, { timeoutMs = 5000 } = {}) {
  const timeout = Math.max(1, Math.min(60000, Number(timeoutMs) || 5000))
  let db
  try {
    db = new DatabaseSync(lockPath)
    db.exec(`PRAGMA busy_timeout = ${timeout}`)
    db.exec('CREATE TABLE IF NOT EXISTS lock_state (id INTEGER PRIMARY KEY CHECK (id = 1), acquired_at INTEGER NOT NULL)')
    db.exec('BEGIN IMMEDIATE')
    db.prepare('INSERT INTO lock_state(id, acquired_at) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET acquired_at=excluded.acquired_at')
      .run(Date.now())
    let released = false
    return () => {
      if (released) return
      released = true
      try { db.exec('ROLLBACK') } catch {}
      db.close()
    }
  } catch (error) {
    try { db?.close() } catch {}
    if (String(error?.code || '').includes('BUSY') || String(error?.errstr || '').includes('locked')) {
      throw new FileLockBusyError(lockPath, error)
    }
    throw error
  }
}

export function withFileLock(lockPath, options, fn) {
  const release = acquireFileLock(lockPath, options)
  try {
    return fn()
  } finally {
    release()
  }
}
