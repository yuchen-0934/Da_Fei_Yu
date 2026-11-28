import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createQzone } from '../src/features/qzone.js'

const dayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

function makeQzone(t, initialState) {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-repair-diary-'))
  const previous = process.env.AURABOT_DATA_DIR
  process.env.AURABOT_DATA_DIR = dir
  t.after(() => {
    if (previous === undefined) delete process.env.AURABOT_DATA_DIR
    else process.env.AURABOT_DATA_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  })
  writeFileSync(join(dir, 'diary.json'), JSON.stringify(initialState))
  let turns = 0
  const qzone = createQzone({
    getConfig: () => ({
      enabled: true,
      dryRun: true,
      ownerQQ: '10000001',
      diary: { enabled: true, visibility: 'self', timesPerDay: 3, windowStart: '08:00', windowEnd: '23:00', minGapMinutes: 30, minChars: 1, maxChars: 100, attachImage: false },
    }),
    onebot: { call: async () => { throw new Error('dryRun must not call OneBot') } },
    hub: {
      canaryProactiveBlocked: () => false,
      chatLogOf: () => [],
      runSystemTurn: async () => { turns++; return '合成日记正文' },
    },
    log: { info() {}, warn() {}, debug() {}, error() {} },
  })
  return { qzone, state: () => JSON.parse(readFileSync(join(dir, 'diary.json'), 'utf8')), turns: () => turns }
}

test('P2-DIARY-01：多个过期槽只执行最近一个，其他槽显式跳过', async (t) => {
  const now = new Date()
  const nowMin = now.getHours() * 60 + now.getMinutes()
  const early = Math.max(0, nowMin - 30)
  const recent = Math.max(0, nowMin - 5)
  const future = Math.min(1439, nowMin + 30)
  const env = makeQzone(t, { plan: { day: dayKey(now), times: [early, recent, future], done: [] }, history: [], pending: null })
  const result = await env.qzone.tick()
  assert.equal(result.ok, true)
  assert.equal(result.dryRun, true)
  assert.equal(env.turns(), 1)
  assert.deepEqual(env.state().plan.done, [early, recent])
  assert.equal(env.state().history.length, 1)
  assert.equal(env.state().history[0].dryRun, true)
})

test('P2-DIARY-02：未到时间不补跑，pending 未知占位仍阻止自动重发', async (t) => {
  const now = new Date()
  const nowMin = now.getHours() * 60 + now.getMinutes()
  const future = Math.min(1439, nowMin + 30)
  const waiting = makeQzone(t, { plan: { day: dayKey(now), times: [future], done: [] }, history: [], pending: null })
  assert.equal(await waiting.qzone.tick(), undefined)
  assert.equal(waiting.turns(), 0)

  const due = Math.max(0, nowMin - 1)
  const pending = makeQzone(t, {
    plan: { day: dayKey(now), times: [due], done: [] },
    history: [],
    pending: { at: Date.now() - 1000, text: '合成未知发布', slot: String(due), visibility: 'self' },
  })
  const result = await pending.qzone.tick()
  assert.equal(result.uncertain, true)
  assert.equal(result.retryable, false)
  assert.equal(pending.turns(), 0)
  assert.ok(pending.state().plan.done.includes(due))
  assert.equal(pending.state().pending.text, '合成未知发布')
})
