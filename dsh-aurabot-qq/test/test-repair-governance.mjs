import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { verifyExternalRuntime } from '../scripts/verify-external-runtime.mjs'

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

test('G1：DSH 与 SnowLuma 生产 Wrapper 各自执行组件预检', () => {
  const dsh = read('scripts/run-dsh-web.ps1')
  const snow = read('scripts/run-snowluma.ps1')
  assert.match(dsh, /verify-external-runtime\.mjs/)
  assert.match(dsh, /--component dsh/)
  assert.doesNotMatch(dsh, /--component snowluma/)
  assert.match(snow, /verify-external-runtime\.mjs/)
  assert.match(snow, /--component snowluma/)
  assert.doesNotMatch(snow, /--component dsh/)
  assert.match(dsh, /LASTEXITCODE -ne 0[\s\S]*拒绝启动/)
  assert.match(snow, /LASTEXITCODE -ne 0[\s\S]*拒绝启动/)
})

test('G1：拒绝未知预检组件，不静默退回全量检查', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-governance-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assert.throws(() => verifyExternalRuntime({ rootDir: dir, components: ['invalid'] }), /COMPONENTS_INVALID/)
})

test('G2：本地单测入口排除真实 DSH 集成套件', () => {
  const pkg = JSON.parse(read('package.json'))
  const runner = read('scripts/run-unit-tests.mjs')
  assert.equal(pkg.scripts['test:unit'], 'node scripts/run-unit-tests.mjs')
  assert.equal(pkg.scripts['test:dsh-integration'], 'node --test test/test-compaction-e2e-dsh.mjs test/test-speakup-continuity-e2e-dsh.mjs')
  assert.match(runner, /name !== 'test-compaction-e2e-dsh\.mjs'/)
  assert.match(runner, /name !== 'test-speakup-continuity-e2e-dsh\.mjs'/)
  assert.match(read('README.md'), /DSH_MODULES_DIR/)
})

test('G5/G6：权威恢复文档包含组件对应关系与计数口径，不含凭据字段', () => {
  const doc = read('docs/AUTHORITY-BACKUP-AND-RESTORE.md')
  assert.match(doc, /aurabot-core-pre-v2-authority-2026-11-28/)
  assert.match(doc, /aurabot-plugin-pre-v2-authority-2026-11-28-r1/)
  assert.match(doc, /memory-core-r3-pre-v2-authority-20261128\.bundle/)
  assert.match(doc, /dsh-aurabot-qq-pre-v2-authority-20261128-r1\.bundle/)
  assert.match(doc, /active=19/)
  assert.match(doc, /archived=1/)
  assert.match(doc, /total=20/)
  assert.doesNotMatch(doc, /Bearer\s+[A-Za-z0-9_-]{16,}|api[_-]?key\s*[:=]\s*\S+|cookie\s*[:=]\s*\S+/i)
})
