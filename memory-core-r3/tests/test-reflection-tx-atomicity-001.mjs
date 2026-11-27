// AURABOT-REV3.1.1-MINIMAL-REPAIR-001 / A 组：反思持久化事务原子性五类故障注入
// 真实 openDb 临时库 + 真实 runReflectionCycle + SQLite TRIGGER RAISE(FAIL,...) 故障注入。
// 契约：事务内任何 DB 写失败 → runReflectionCycle 以异常 reject（不吞异常、不返回假 ok/假 poisonPillIsolated）。
// 说明：openDb/initIdentity 初始化自身会写 1 条 sync_events 基线，因此一致性与泄漏断言统一用「相对基线的增量」。
// 独立运行：node tests/test-reflection-tx-atomicity-001.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  OWNER_QQ, CURSOR_KEY,
  createTestEnv, insertEpisode, runCycle, badJsonLlm, makeLlm, makeCandidate, candidatesJson,
  readFailState,
} from './reflection-test-helpers.mjs'
import { getMeta } from '../src/db.js'

function cursorOf(db) {
  return getMeta(db, CURSOR_KEY)
}

function counts(env) {
  const c = (t) => env.db.prepare(`SELECT count(*) AS c FROM ${t}`).get().c
  return {
    proposals: c('proposals'),
    anomaly_log: c('anomaly_log'),
    sync_events: c('sync_events'),
    meta: c('meta'),
    episodes: c('episodes'),
  }
}

function logState(tag, env, base) {
  const snap = counts(env)
  const delta = {
    proposals: snap.proposals - base.proposals,
    anomaly_log: snap.anomaly_log - base.anomaly_log,
    sync_events: snap.sync_events - base.sync_events,
    meta: snap.meta - base.meta,
  }
  console.log(`[DB-STATE][${tag}] abs=${JSON.stringify(snap)} delta=${JSON.stringify(delta)} cursor=${JSON.stringify(cursorOf(env.db))} failState=${JSON.stringify(readFailState(env.db))}`)
  return { snap, delta }
}

/** 驱动真实重试计数到 2/3（毒丸隔离前的合法状态），返回第二次后的失败状态。 */
async function driveToTwoFailures(env) {
  const r1 = await runCycle(env, badJsonLlm())
  assert.equal(r1.ok, false)
  assert.equal(r1.parseFailure, true)
  assert.equal(r1.retryCount, 1)
  const r2 = await runCycle(env, badJsonLlm())
  assert.equal(r2.ok, false)
  assert.equal(r2.parseFailure, true)
  assert.equal(r2.retryCount, 2)
  const state = readFailState(env.db)
  assert.ok(state, '第 2 次失败后应存在失败状态')
  assert.equal(state.count, 2)
  assert.equal(cursorOf(env.db), null, '失败重试期间游标不前移')
  assert.equal(counts(env).anomaly_log, 0, '重试期间不应写毒丸异常')
  return state
}

test('A1 anomaly_log 写入失败：毒丸隔离整事务回滚，异常必须 reject 而非被吞', async () => {
  const env = createTestEnv()
  const base = counts(env)
  try {
    insertEpisode(env.db, { id: 'ep_a1_1', seq: 10, text: '老爹要求反思流水线必须原子回滚，不能留半条尾巴' })
    const stateBefore = await driveToTwoFailures(env)
    assert.equal(stateBefore.maxSeq, 10)

    env.db.exec(`
      CREATE TRIGGER sim_a1_fail_anomaly_insert
      BEFORE INSERT ON anomaly_log
      BEGIN SELECT RAISE(FAIL, 'SIMULATED_ANOMALY_WRITE_FAILURE'); END;
    `)

    await assert.rejects(
      () => runCycle(env, badJsonLlm()),
      /SIMULATED|REFLECTION_|DB|anomaly/i,
      '毒丸隔离时 anomaly_log 写失败必须抛出异常（严禁吞掉后返回假 poisonPillIsolated）'
    )

    const { delta } = logState('A1', env, base)
    assert.equal(delta.anomaly_log, 0, 'anomaly_log 必须无残留记录')
    assert.equal(cursorOf(env.db), null, '游标不得推进')
    const stateAfter = readFailState(env.db)
    assert.ok(stateAfter, '失败状态必须回滚保留（不得被半程删除）')
    assert.equal(stateAfter.count, 2, '失败状态保持第 2 次失败时的内容')
    assert.equal(stateAfter.maxSeq, 10)
    assert.equal(delta.proposals, 0)
    assert.equal(delta.sync_events, 0, 'sync_events 不得残留')
  } finally {
    env.cleanup()
  }
})

test('A2 毒丸隔离游标更新失败：anomaly_log 回滚为 0，游标不变，失败状态保留', async () => {
  const env = createTestEnv()
  const base = counts(env)
  try {
    insertEpisode(env.db, { id: 'ep_a2_1', seq: 11, text: '老爹说游标和异常日志必须在同一个事务里原子提交' })
    await driveToTwoFailures(env)

    env.db.exec(`
      CREATE TRIGGER sim_a2_fail_cursor_write
      BEFORE INSERT ON meta
      WHEN NEW.key = 'last_reflection_episode_seq'
      BEGIN SELECT RAISE(FAIL, 'SIMULATED_CURSOR_WRITE_FAILURE'); END;
    `)

    await assert.rejects(
      () => runCycle(env, badJsonLlm()),
      /SIMULATED|REFLECTION_|DB|cursor/i,
      '毒丸隔离时游标写失败必须抛出异常'
    )

    const { delta } = logState('A2', env, base)
    assert.equal(delta.anomaly_log, 0, '毒丸异常日志必须随事务一起回滚为 0（不得成为孤儿记录）')
    assert.equal(cursorOf(env.db), null, '游标不得推进')
    const stateAfter = readFailState(env.db)
    assert.ok(stateAfter, '失败状态必须保留')
    assert.equal(stateAfter.count, 2)
    assert.equal(delta.proposals, 0)
    assert.equal(delta.sync_events, 0)
  } finally {
    env.cleanup()
  }
})

test('A3a 正常路径失败状态清理失败：DELETE meta 被拒绝必须 reject，游标不推进', async () => {
  const env = createTestEnv()
  const base = counts(env)
  try {
    insertEpisode(env.db, { id: 'ep_a3a_1', seq: 70, text: '老爹在检查成功路径清理失败状态时的事务边界' })
    env.db.prepare('INSERT INTO meta(key, value) VALUES(?, ?)').run(
      'reflection_parse_fail_state',
      JSON.stringify({ cursor: 0, firstSeq: 70, maxSeq: 70, count: 1, lastFailedAt: Date.now() })
    )

    env.db.exec(`
      CREATE TRIGGER sim_a3a_fail_failstate_delete
      BEFORE DELETE ON meta
      WHEN OLD.key = 'reflection_parse_fail_state'
      BEGIN SELECT RAISE(FAIL, 'SIMULATED_FAILSTATE_DELETE_FAILURE'); END;
    `)

    // 合法 JSON 数组 [] → 走“无候选、正常推进并清理失败状态”路径
    await assert.rejects(
      () => runCycle(env, makeLlm(candidatesJson([]))),
      /SIMULATED|REFLECTION_|DB|failstate/i,
      '正常路径清理失败状态失败必须抛出异常'
    )

    const { delta } = logState('A3a', env, base)
    assert.equal(cursorOf(env.db), null, '失败状态清理失败时事务回滚，游标不得推进')
    const stateAfter = readFailState(env.db)
    assert.ok(stateAfter, '失败状态必须保留')
    assert.equal(stateAfter.count, 1)
    assert.equal(delta.proposals, 0)
    assert.equal(delta.anomaly_log, 0)
    assert.equal(delta.sync_events, 0)
  } finally {
    env.cleanup()
  }
})

test('A3b 毒丸路径失败状态清理失败：DELETE meta 被拒绝必须 reject，anomaly_log 回滚为 0', async () => {
  const env = createTestEnv()
  const base = counts(env)
  try {
    insertEpisode(env.db, { id: 'ep_a3b_1', seq: 12, text: '老爹要求毒丸隔离的清理动作也必须纳入同一事务' })
    await driveToTwoFailures(env)

    env.db.exec(`
      CREATE TRIGGER sim_a3b_fail_failstate_delete
      BEFORE DELETE ON meta
      WHEN OLD.key = 'reflection_parse_fail_state'
      BEGIN SELECT RAISE(FAIL, 'SIMULATED_FAILSTATE_DELETE_FAILURE'); END;
    `)

    await assert.rejects(
      () => runCycle(env, badJsonLlm()),
      /SIMULATED|REFLECTION_|DB|failstate/i,
      '毒丸路径清理失败状态失败必须抛出异常'
    )

    const { delta } = logState('A3b', env, base)
    assert.equal(cursorOf(env.db), null, '游标不得推进')
    assert.equal(delta.anomaly_log, 0, '毒丸异常日志必须回滚为 0')
    const stateAfter = readFailState(env.db)
    assert.ok(stateAfter, '失败状态必须保留')
    assert.equal(stateAfter.count, 2)
    assert.equal(delta.proposals, 0)
    assert.equal(delta.sync_events, 0)
  } finally {
    env.cleanup()
  }
})

test('A4 proposals 写入失败：整体回滚，proposals/sync_events 为 0，失败状态保留', async () => {
  const env = createTestEnv()
  const base = counts(env)
  try {
    insertEpisode(env.db, { id: 'ep_a4_1', seq: 80, text: '老爹在测试提案写入失败时的事务回滚与同步账本一致' })
    env.db.prepare('INSERT INTO meta(key, value) VALUES(?, ?)').run(
      'reflection_parse_fail_state',
      JSON.stringify({ cursor: 0, firstSeq: 80, maxSeq: 80, count: 1, lastFailedAt: Date.now() })
    )

    const llm = makeLlm(candidatesJson([
      makeCandidate({
        text: '跟老爹一起加固记忆核心让我更重视事务的一致性',
        kind: 'reflection',
        layer: 'L2',
        dimension: 'relationship',
        about: OWNER_QQ,
        evidenceEpisodes: ['ep_a4_1'],
      }),
    ]))

    env.db.exec(`
      CREATE TRIGGER sim_a4_fail_proposal_insert
      BEFORE INSERT ON proposals
      BEGIN SELECT RAISE(FAIL, 'SIMULATED_PROPOSAL_WRITE_FAILURE'); END;
    `)

    await assert.rejects(
      () => runCycle(env, llm),
      /SIMULATED|REFLECTION_|DB|proposal/i,
      'proposals 写入失败必须抛出异常'
    )

    const { delta } = logState('A4', env, base)
    assert.equal(delta.proposals, 0, '提案必须整体回滚为 0')
    assert.equal(delta.sync_events, 0, 'sync_events 不得残留孤儿事件')
    assert.equal(cursorOf(env.db), null, '游标不得推进')
    const stateAfter = readFailState(env.db)
    assert.ok(stateAfter, '既有失败状态必须保留（事务回滚）')
    assert.equal(stateAfter.count, 1)
    assert.equal(delta.anomaly_log, 0)
  } finally {
    env.cleanup()
  }
})

test('A5 proposals 成功但后续 meta 游标写入失败：proposals 与 sync_events 全部回滚', async () => {
  const env = createTestEnv()
  const base = counts(env)
  try {
    insertEpisode(env.db, { id: 'ep_a5_1', seq: 90, text: '老爹要求提案落库与游标推进必须同生共死' })
    const llm = makeLlm(candidatesJson([
      makeCandidate({
        text: '陪老爹整理记忆核心让我明白原子提交是对记忆的尊重',
        kind: 'reflection',
        layer: 'L2',
        dimension: 'relationship',
        about: OWNER_QQ,
        evidenceEpisodes: ['ep_a5_1'],
      }),
    ]))

    env.db.exec(`
      CREATE TRIGGER sim_a5_fail_cursor_write
      BEFORE INSERT ON meta
      WHEN NEW.key = 'last_reflection_episode_seq'
      BEGIN SELECT RAISE(FAIL, 'SIMULATED_CURSOR_WRITE_FAILURE'); END;
    `)

    await assert.rejects(
      () => runCycle(env, llm),
      /SIMULATED|REFLECTION_|DB|cursor/i,
      '后置元数据写入失败必须抛出异常'
    )

    const { delta } = logState('A5', env, base)
    assert.equal(delta.proposals, 0, '已成功插入的 proposals 必须随事务回滚为 0')
    assert.equal(delta.sync_events, 0, '已写入的 sync_events 必须随事务回滚')
    assert.equal(cursorOf(env.db), null, '游标不得推进')
    assert.equal(delta.anomaly_log, 0)
    assert.equal(readFailState(env.db), null)
  } finally {
    env.cleanup()
  }
})
