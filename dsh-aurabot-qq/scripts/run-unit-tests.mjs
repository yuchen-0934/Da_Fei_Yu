import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const testDir = join(fileURLToPath(new URL('..', import.meta.url)), 'test')
const files = readdirSync(testDir)
  .filter((name) => /^test-.*\.mjs$/.test(name) && name !== 'test-compaction-e2e-dsh.mjs' && name !== 'test-speakup-continuity-e2e-dsh.mjs' && name !== 'test-external-runtime-preflight.mjs')
  .sort()
  .map((name) => join(testDir, name))

if (files.length === 0) {
  console.error('No synthetic unit test files found')
  process.exit(1)
}

const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...files], { stdio: 'inherit' })
if (result.error) {
  console.error(result.error.message)
  process.exit(1)
}
process.exitCode = result.status ?? 1
