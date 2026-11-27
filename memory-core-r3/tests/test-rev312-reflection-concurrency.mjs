// AURABOT-REV3.1.2 / TASK-05：Reflection 并发重复隔离回归
//
// 场景（审计已复现）：失败计数已达 2，两个同游标 Reflection 周期同时等待 LLM，
// 都拿到坏格式后各自提交毒丸隔离 → SQLite 出现 2 条同批 anomaly_log、游标重复推进。
// 本测试用真实 SQLite + 真实 runReflectionCycle，通过可控 gate 让两个周期在 LLM 处重叠，
// 验证：只有 1 个周期能提交隔离，另一个以 stale 拒绝；anomaly_log 仅 1 条；游标只推进一次；
// 后续新经历不被并发旧结果跳过。
//
// 独立运行：node --test tests/test-rev312-reflection-concurrency.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createTestEnv, insertEpisode, runCycle, badJsonLlm, makeLlm, candidatesJson, makeCandidate,
  readFailState, dbSnapshot,
} from './reflection-test-helpers.mjs'
import { getMeta } from '../src/db.js'
import { ensurePendingDeleteSchema, registerPendingDelete, cancelPendingDelete } from '../src/pending-delete.js'

const CURSOR_KEY = 'last_reflection_episode_seq'
const POISON_TYPE = 'REFLECTION_PARSE_POISON_PILL'

function poisonAnomalyCount(db) {
  return db.prepare('SELECT count(*) AS c FROM anomaly_log WHERE anomaly_type = ?').get(POISON_TYPE).c
}
function logState(tag, db, results) {
  console.log(`[DB-STATE][${tag}] snap=${JSON.stringify(dbSnapshot(db))} cursor=${JSON.stringify(getMeta(db, CURSOR_KEY))} failState=${JSON.stringify(readFailState(db))} results=${JSON.stringify(results)}`)
}

/** 让两次 ask 都进入后再一起放行，制造真实重叠窗口。 */
function makeConcurrentBadLlm() {
  let started = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  return {
    ask: async () => {
      started++
      if (started === 2) release()
      await gate
      return '抱歉，我作为 AI 助手无法以 JSON 格式输出，这是一段普通文本回答。'
    },
  }
}

test('R3.1.2-C1 并发同批毒丸隔离：只允许一个周期提交，anomaly_log 恰 1 条、游标只推进一次', async () => {
  const env = createTestEnv()
  try {
    for (let seq = 21; seq <= 30; seq++) {
      insertEpisode(env.db, { id: `ep_conc_${seq}`, seq, text: `第 ${seq} 条经历：老爹在和我一起梳理记忆核心的并发边界` })
    }

    // 先串行把失败计数推进到 2（游标仍 0，批次上界 30，失败状态 count=2）
    const r1 = await runCycle(env, badJsonLlm())
    const r2 = await runCycle(env, badJsonLlm())
    assert.equal(r1.retryCount, 1)
    assert.equal(r2.retryCount, 2)
    const before = readFailState(env.db)
    assert.deepEqual(
      { cursor: before.cursor, firstSeq: before.firstSeq, maxSeq: before.maxSeq, count: before.count },
      { cursor: 0, firstSeq: 21, maxSeq: 30, count: 2 },
    )
    assert.equal(getMeta(env.db, CURSOR_KEY), null)
    assert.equal(poisonAnomalyCount(env.db), 0)

    // 重试期间插入新经历 31~35
    for (let seq = 31; seq <= 35; seq++) {
      insertEpisode(env.db, { id: `ep_conc_${seq}`, seq, text: `并发期间新经历 ${seq}：老爹继续补录当天的相处细节` })
    }

    // 两个周期同时朝同一游标返回坏格式
    const llm = makeConcurrentBadLlm()
    const [c1, c2] = await Promise.all([runCycle(env, llm), runCycle(env, llm)])

    const all = [c1, c2]
    logState('C1', env.db, all)

    const isolated = all.filter((r) => r.poisonPillIsolated === true)
    const stale = all.filter((r) => r.stale === true)
    assert.equal(isolated.length, 1, '并发同批只允许一个周期成功提交毒丸隔离')
    assert.equal(stale.length, 1, '另一个周期必须被判定为过期（stale），不得重复隔离')
    assert.equal(stale[0].supersededByConcurrentReflection, true)
    assert.equal(stale[0].ok, false)

    // 数据库最终状态必须原子且唯一
    assert.equal(poisonAnomalyCount(env.db), 1, 'anomaly_log 只能有 1 条同批毒丸隔离记录')
    assert.equal(getMeta(env.db, CURSOR_KEY), '30', '游标只能推进一次，且只到首次批次上界 30')
    assert.equal(readFailState(env.db), null, '失败状态必须清理且无重复清理残留')

    const anomaly = env.db.prepare('SELECT * FROM anomaly_log WHERE anomaly_type = ?').get(POISON_TYPE)
    const detail = JSON.parse(anomaly.detail_json)
    assert.equal(detail.maxSeq, 30)
    assert.equal(detail.failCount, 3)

    // 新经历 31~35 不得因并发旧结果被跳过：下一轮正常成功并推进到 35
    const good = makeLlm(candidatesJson([
      {
        text: '并发保护让我更懂得原子提交的必要性',
        kind: 'reflection', layer: 'L2', dimension: 'relationship',
        about: '10000001', aboutName: '老爹', importance: 0.7,
        evidenceEpisodes: ['ep_conc_31', 'ep_conc_35'],
        stance: 'SELF_ENDORSE', value_alignment: 'HEALTHY_QUIRKY',
      },
    ]))
    const r4 = await runCycle(env, good)
    assert.equal(r4.ok, true)
    assert.equal(getMeta(env.db, CURSOR_KEY), '35', '并发隔离后下一轮必须正常处理 31~35 并推进到 35')
    assert.equal(r4.processedEpisodes, 5)
    assert.equal(proposalsCount(env.db, 'ep_conc_31'), 1)
  } finally {
    env.cleanup()
  }
})

test('R3.1.2-C2 并发失败计数更新：只允许一个周期写入 count=1，另一个 stale，绝不丢更新/重复计数', async () => {
  const env = createTestEnv()
  try {
    insertEpisode(env.db, { id: 'ep_conc2_1', seq: 10, text: '老爹要求并发失败计数也不能出现丢更新' })

    const llm = makeConcurrentBadLlm()
    const [c1, c2] = await Promise.all([runCycle(env, llm), runCycle(env, llm)])
    const all = [c1, c2]
    logState('C2', env.db, all)

    const parseFailures = all.filter((r) => r.parseFailure === true)
    const stale = all.filter((r) => r.stale === true)
    assert.equal(parseFailures.length, 1, '并发失败计数只允许一个周期成功提交')
    assert.equal(stale.length, 1)
    assert.equal(parseFailures[0].retryCount, 1)
    const state = readFailState(env.db)
    assert.ok(state, '失败状态必须存在')
    assert.equal(state.count, 1, '失败计数只能是 1（不得重复加或丢更新）')
    assert.equal(state.maxSeq, 10)
    assert.equal(state.cursor, 0)
    assert.equal(poisonAnomalyCount(env.db), 0)
    assert.equal(getMeta(env.db, CURSOR_KEY), null)

    // 串行补一次：应稳定累加到 2
    const r3 = await runCycle(env, badJsonLlm())
    assert.equal(r3.retryCount, 2)
    assert.equal(readFailState(env.db).count, 2)
  } finally {
    env.cleanup()
  }
})

test('R3.1.2-C3 并发成功推进与毒丸隔离竞争：过期周期不得回退已推进游标', async () => {
  const env = createTestEnv()
  try {
    for (let seq = 41; seq <= 45; seq++) insertEpisode(env.db, { id: `ep_conc3_${seq}`, seq, text: `第 ${seq} 条并发竞争经历` })
    await runCycle(env, badJsonLlm())
    await runCycle(env, badJsonLlm())
    assert.equal(readFailState(env.db).count, 2)

    // 周期 A：返回合法 [] 成功推进；周期 B：返回坏格式尝试隔离。两者在 LLM 处重叠。
    let started = 0
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const wait = async (value) => { started++; if (started === 2) release(); await gate; return value }
    const goodLlm = { ask: () => wait('[]') }
    const badLlm = { ask: () => wait('不是 JSON') }
    const [a, b] = await Promise.all([runCycle(env, goodLlm), runCycle(env, badLlm)])
    logState('C3', env.db, [a, b])

    // 只允许其中一个提交；另一个 stale。若成功周期先提交，游标=45 且不得被回退。
    const committed = [a, b].filter((r) => r.stale !== true)
    assert.equal(committed.length, 1, '并发竞争只允许一个周期提交')
    const staleOne = [a, b].find((r) => r.stale === true)
    assert.ok(staleOne)
    const cursor = getMeta(env.db, CURSOR_KEY)
    if (a.stale !== true) {
      assert.equal(cursor, '45', '成功周期提交后游标为 45')
      assert.equal(a.ok, true)
    } else {
      // B 获胜（隔离）：游标只到上界 45，A 的过期成功结果不得再写
      assert.equal(b.poisonPillIsolated, true)
      assert.equal(cursor, '45')
      assert.equal(a.ok, false)
    }
    assert.equal(readFailState(env.db), null)
    assert.ok(poisonAnomalyCount(env.db) <= 1)
  } finally {
    env.cleanup()
  }
})

function proposalsCount(db, episodeId) {
  return db.prepare('SELECT count(*) AS c FROM proposals WHERE evidence_json LIKE ?').get(`%${episodeId}%`).c
}

test('ignoreCursor 重扫已有游标之前的经历，保留持久化游标', async () => {
  const env = createTestEnv()
  try {
    insertEpisode(env.db, { id: 'manual-rescan', seq: 21, text: '合成记录用于手动反思。' })
    await runCycle(env, makeLlm('[]'))
    assert.equal(getMeta(env.db, CURSOR_KEY), '21')
    const result = await runCycle(env, makeLlm(candidatesJson([makeCandidate({
      text: '应当整理合成记录',
      kind: 'reflection',
      layer: 'L2',
      evidenceEpisodes: ['manual-rescan'],
    })])), { ignoreCursor: true })
    assert.equal(result.ok, true)
    assert.equal(result.candidatesGenerated, 1)
    assert.equal(getMeta(env.db, CURSOR_KEY), '21')
  } finally {
    env.cleanup()
  }
})

test('待遗忘经历不交给模型或推进游标，取消后恢复反思', async () => {
  const env = createTestEnv()
  try {
    insertEpisode(env.db, { id: 'forget-episode', seq: 21, text: '合成的近期经历' })
    ensurePendingDeleteSchema(env.db)
    const intent = registerPendingDelete(env.db, {
      eventId: 'forget-episode-intent', targetType: 'episode', targetId: 'forget-episode',
    })
    assert.equal(intent.ok, true)
    let modelCalls = 0
    const llm = { ask: async () => { modelCalls++; return '[]' } }
    const blocked = await runCycle(env, llm)
    assert.equal(blocked.reason, 'REFLECTION_FORGET_BARRIER')
    assert.equal(modelCalls, 0)
    assert.equal(getMeta(env.db, CURSOR_KEY), null)
    assert.equal(cancelPendingDelete(env.db, { eventId: 'forget-episode-intent' }).ok, true)
    assert.equal((await runCycle(env, llm)).ok, true)
    assert.equal(modelCalls, 1)
    assert.equal(getMeta(env.db, CURSOR_KEY), '21')
  } finally {
    env.cleanup()
  }
})

test('间接依赖已待遗忘的经历不会进入 Reflection，取消后恢复', async () => {
  const env = createTestEnv()
  try {
    ensurePendingDeleteSchema(env.db)
    insertEpisode(env.db, { id: 'rev315-root', seq: 1, text: '合成源事件' })
    insertEpisode(env.db, { id: 'rev315-derived', seq: 2, text: '合成派生事件' })
    env.db.prepare("UPDATE episodes SET reflection_status = 'done' WHERE id = ?").run('rev315-root')
    env.db.prepare('UPDATE episodes SET evidence_json = ? WHERE id = ?')
      .run(JSON.stringify([{ ref: 'episode/rev315-root' }]), 'rev315-derived')
    assert.equal(registerPendingDelete(env.db, {
      eventId: 'rev315-intent', targetType: 'episode', targetId: 'rev315-root',
    }).ok, true)
    const llm = { ask: async (_system, prompt) => { assert.match(prompt, /合成派生事件/); return '[]' } }
    const blocked = await runCycle(env, { ask: async () => assert.fail('派生经历不得交给模型') })
    assert.equal(blocked.reason, 'REFLECTION_FORGET_BARRIER')
    assert.equal(getMeta(env.db, CURSOR_KEY), null)
    assert.equal(cancelPendingDelete(env.db, { eventId: 'rev315-intent' }).ok, true)
    assert.equal((await runCycle(env, llm)).ok, true)
    assert.equal(getMeta(env.db, CURSOR_KEY), '2')
  } finally {
    env.cleanup()
  }
})
