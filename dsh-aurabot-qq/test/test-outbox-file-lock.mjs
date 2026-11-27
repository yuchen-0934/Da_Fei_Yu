import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const LOCK_MODULE = pathToFileURL(fileURLToPath(new URL('../src/features/offline/file-lock.mjs', import.meta.url))).href

function runChild(lockPath, holdMs, timeoutMs) {
  const script = `
    import { acquireFileLock } from ${JSON.stringify(LOCK_MODULE)}
    try {
      const release = acquireFileLock(${JSON.stringify(lockPath)}, { timeoutMs: ${timeoutMs} })
      console.log('LOCKED')
      setTimeout(() => { release(); process.exit(0) }, ${holdMs})
    } catch (error) {
      console.error(error.code || error.message)
      process.exit(3)
    }`
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  let stdout = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  child.stdout.on('data', (chunk) => { stdout += chunk })
  const ready = new Promise((done, reject) => {
    child.stdout.on('data', () => { if (stdout.includes('LOCKED')) done() })
    child.once('error', reject)
  })
  const exited = new Promise((done, reject) => {
    child.on('error', reject)
    child.on('exit', (code) => done({ code, stderr }))
  })
  return { ready, exited }
}

test('跨进程锁竞争显式失败，崩溃后由 SQLite 释放并可重新获取', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qq-outbox-lock-'))
  const lockPath = resolve(dir, 'outbox.jsonl.lock.sqlite')
  try {
    const holder = runChild(lockPath, 2000, 2000)
    await Promise.race([holder.ready, holder.exited.then((result) => { throw new Error(`holder exited ${result.code}: ${result.stderr}`) })])
    const contender = await runChild(lockPath, 0, 100).exited
    assert.equal(contender.code, 3)
    assert.match(contender.stderr, /OUTBOX_BUSY/)
    assert.equal((await holder.exited).code, 0)

    const crashed = spawn(process.execPath, ['--input-type=module', '-e',
      `import { acquireFileLock } from ${JSON.stringify(LOCK_MODULE)}; acquireFileLock(${JSON.stringify(lockPath)}, { timeoutMs: 1000 }); process.exit(9)`],
    { stdio: 'ignore' })
    assert.equal(await new Promise((done) => crashed.on('exit', done)), 9)
    assert.equal((await runChild(lockPath, 0, 1000).exited).code, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
