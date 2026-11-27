// AURABOT-REV3.1.1-MINIMAL-REPAIR-001 / B 组：毒丸批次上界与游标推进边界
// 契约：首次解析失败时固定 cursor/firstSeq/maxSeq；后续重试只针对 seq<=maxSeq 的同批次；
//       第 3 次隔离游标只推进到首次 maxSeq（如 30），期间新插入 31~35 不得被跳过。
// 独立运行：node tests/test-reflection-poison-batch-001.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  OWNER_QQ, CURSOR_KEY,
  createTestEnv, insertEpisode, runCycle, badJsonLlm, makeLlm, makeCandidate, candidatesJson,
  readFailState,
} from './reflection-test-helpers.mjs'
import { getMeta } from '../src/db.js'

const count = (env, table) => env.db.prepare(`SELECT count(*) AS c FROM ${table}`).get().c

function logState(tag, env) {
  console.log(`[DB-STATE][${tag}] proposals=${count(env, 'proposals')} anomaly_log=${count(env, 'anomaly_log')} sync_events=${count(env, 'sync_events')} meta=${count(env, 'meta')} cursor=${JSON.stringify(getMeta(env.db, CURSOR_KEY))} failState=${JSON.stringify(readFailState(env.db))}`)
}

test('B1 毒丸批次上界锁定首次 maxSeq=30：重试期间插入 31~35 不被跳过，隔离游标恰为 30', async () => {
  const env = createTestEnv()
  try {
    for (let seq = 21; seq <= 30; seq++) {
      insertEpisode(env.db, { id: `ep_b1_${seq}`, seq, text: `第 ${seq} 条经历：老爹在和我一起梳理记忆核心的批次边界` })
    }

    // 第 1 次解析失败：锁定 cursor=0 / firstSeq=21 / maxSeq=30
    const r1 = await runCycle(env, badJsonLlm())
    assert.equal(r1.ok, false)
    assert.equal(r1.parseFailure, true)
    assert.equal(r1.retryCount, 1)
    const state1 = readFailState(env.db)
    assert.deepEqual(
      { cursor: state1.cursor, firstSeq: state1.firstSeq, maxSeq: state1.maxSeq, count: state1.count },
      { cursor: 0, firstSeq: 21, maxSeq: 30, count: 1 },
      '首次失败应固定批次边界 cursor=0/firstSeq=21/maxSeq=30'
    )
    assert.equal(getMeta(env.db, CURSOR_KEY), null)

    // 重试等待期间新插入 seq 31~35
    for (let seq = 31; seq <= 35; seq++) {
      insertEpisode(env.db, { id: `ep_b1_${seq}`, seq, text: `重试期间新经历 ${seq}：老爹继续补录当天的相处细节` })
    }

    // 第 2 次解析失败：仍锁定同一批次（seq<=30），新经历不得改变上界
    const r2 = await runCycle(env, badJsonLlm())
    assert.equal(r2.parseFailure, true)
    assert.equal(r2.retryCount, 2)
    assert.equal(r2.processedEpisodes, 10, '第 2 次重试只应处理首次批次的 10 条（seq 21~30），不得把 31~35 混入')
    const state2 = readFailState(env.db)
    assert.equal(state2.maxSeq, 30, '重试期间新插入经历不得重置/扩大批次上界')
    assert.equal(state2.count, 2)
    assert.equal(getMeta(env.db, CURSOR_KEY), null, '重试期间游标不前移')

    // 第 3 次：毒丸隔离，游标只推进到首次 maxSeq=30
    const r3 = await runCycle(env, badJsonLlm())
    assert.equal(r3.ok, false)
    assert.equal(r3.poisonPillIsolated, true)
    assert.equal(r3.failCount, 3)
    const cursorAfterPoison = getMeta(env.db, CURSOR_KEY)
    assert.equal(cursorAfterPoison, '30', '毒丸隔离后游标必须恰好推进到首次批次上界 30，不得越过到 35')
    assert.equal(readFailState(env.db), null, '毒丸隔离后失败状态必须原子清理')

    const anomaly = env.db.prepare("SELECT * FROM anomaly_log WHERE anomaly_type = 'REFLECTION_PARSE_POISON_PILL'").get()
    assert.ok(anomaly, '必须写入毒丸隔离异常记录')
    assert.equal(anomaly.severity, 'HIGH')
    const detail = JSON.parse(anomaly.detail_json)
    assert.equal(detail.failCount, 3)
    assert.equal(detail.maxSeq, 30, '毒丸异常详情的批次上界应为首次 maxSeq=30')
    logState('B1-after-poison', env)

    // 下一轮成功：31~35 仍是待反思经历，能被真实提炼为提案并推进游标到 35
    const good = makeLlm(candidatesJson([
      makeCandidate({
        text: '跟老爹一起梳理批次边界的过程让我更懂得守住范围的必要性',
        kind: 'reflection',
        layer: 'L2',
        dimension: 'relationship',
        about: OWNER_QQ,
        evidenceEpisodes: ['ep_b1_31', 'ep_b1_35'],
      }),
    ]))
    const r4 = await runCycle(env, good)
    assert.equal(r4.ok, true, '毒丸隔离后的下一轮应恢复正常')
    assert.equal(r4.candidatesGenerated, 1, '31~35 未被跳过，应提炼出 1 条提案')
    assert.equal(getMeta(env.db, CURSOR_KEY), '35', '下一轮成功推进到真实批次上界 35')
    assert.equal(readFailState(env.db), null, '成功推进后失败状态保持清除')
    const proposals = env.db.prepare('SELECT * FROM proposals').all()
    assert.equal(proposals.length, 1)
    assert.match(proposals[0].evidence_json, /ep_b1_31/)
    assert.match(proposals[0].evidence_json, /ep_b1_35/)
    logState('B1-final', env)
  } finally {
    env.cleanup()
  }
})

test('B2 重试期间成功：按锁定批次只推进到首次 maxSeq，失败状态清除，后续批次再正常推进', async () => {
  const env = createTestEnv()
  try {
    for (let seq = 41; seq <= 45; seq++) {
      insertEpisode(env.db, { id: `ep_b2_${seq}`, seq, text: `第 ${seq} 条经历：老爹提醒我重试期间不要被新经历带偏批次` })
    }
    const r1 = await runCycle(env, badJsonLlm())
    assert.equal(r1.retryCount, 1)
    assert.equal(readFailState(env.db).maxSeq, 45)

    for (let seq = 46; seq <= 48; seq++) {
      insertEpisode(env.db, { id: `ep_b2_${seq}`, seq, text: `重试期间新经历 ${seq}：老爹继续记录相处的日常片段` })
    }

    // 第 2 次返回合法 []：应只在锁定的首次批次内成功，游标推进到 45 而非 48
    const r2 = await runCycle(env, makeLlm(candidatesJson([])))
    assert.equal(r2.ok, true)
    assert.equal(getMeta(env.db, CURSOR_KEY), '45', '重试成功只应推进到首次批次上界 45')
    assert.equal(readFailState(env.db), null, '失败状态已清除')

    // 下一轮处理 46~48：正常推进到 48
    const r3 = await runCycle(env, makeLlm(candidatesJson([])))
    assert.equal(r3.ok, true)
    assert.equal(getMeta(env.db, CURSOR_KEY), '48', '后续批次正常推进到 48')
    assert.equal(readFailState(env.db), null)
    logState('B2-final', env)
  } finally {
    env.cleanup()
  }
})
