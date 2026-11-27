// 独立离线单元测试：反思游标推进、有限重试与毒丸隔离、认知边界校准
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb, getMeta } from '../src/db.js'
import { createStore } from '../src/store.js'
import { initIdentity } from '../src/identity.js'
import { initP0ValueAxioms } from '../src/value-guard.js'
import { runReflectionCycle, parseReflectionOutput } from '../src/reflection.js'

const OWNER_QQ = '10000001'

function createTestEnv() {
  const dataDir = mkdtempSync(join(tmpdir(), 'aurabot-reflection-test-'))
  const db = openDb(join(dataDir, 'test.db'))
  initIdentity(db, { identityId: 'test-core', creator: OWNER_QQ })
  const cfg = {
    ownerQQ: OWNER_QQ,
    identityId: 'test-core',
    autoMem: {
      tokenBudget: {
        dailyBudget: 100000,
        reflectionLimit: 10000,
      },
    },
    llm: { model: 'mock-llm' },
  }
  const store = createStore({ db, cfg })
  initP0ValueAxioms(db, cfg)

  const cleanup = () => {
    try { db.close() } catch {}
    try { rmSync(dataDir, { recursive: true, force: true }) } catch {}
  }

  return { db, store, cfg, dataDir, cleanup }
}

function insertEpisode(db, { id, seq, text, chat_id = `private:${OWNER_QQ}`, source = 'chat' }) {
  const now = Date.now()
  db.prepare(`
    INSERT INTO episodes(id, seq, text, occurred_at, chat_id, namespace, source, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
  `).run(id, seq, text, now, chat_id, 'owner', source, now, now)
}

test('Path 1: Mock 500 API 报错严禁推进游标，保留原批次经历', async () => {
  const env = createTestEnv()
  try {
    insertEpisode(env.db, { id: 'ep_500_1', seq: 10, text: '老爹说今天吃火锅' })
    const mockLlm = {
      ask: async () => {
        throw new Error('HTTP 500 Internal Server Error')
      },
    }

    await assert.rejects(
      async () => {
        await runReflectionCycle({
          db: env.db,
          store: env.store,
          cfg: env.cfg,
          llm: mockLlm,
        })
      },
      /HTTP 500/
    )

    const cursor = getMeta(env.db, 'last_reflection_episode_seq')
    assert.equal(cursor, null, '发生 500 报错时游标严禁推进，应保持为 null')
  } finally {
    env.cleanup()
  }
})

test('Path 2: Mock 网络超时严禁推进游标，保留原批次经历', async () => {
  const env = createTestEnv()
  try {
    insertEpisode(env.db, { id: 'ep_timeout_1', seq: 20, text: '老爹在写单元测试' })
    const mockLlm = {
      ask: async () => {
        const err = new Error('ETIMEDOUT: Connection timed out')
        err.code = 'ETIMEDOUT'
        throw err
      },
    }

    await assert.rejects(
      async () => {
        await runReflectionCycle({
          db: env.db,
          store: env.store,
          cfg: env.cfg,
          llm: mockLlm,
        })
      },
      /ETIMEDOUT/
    )

    const cursor = getMeta(env.db, 'last_reflection_episode_seq')
    assert.equal(cursor, null, '网络超时报错时游标严禁推进，应保持为 null')
  } finally {
    env.cleanup()
  }
})

test('Path 3: 非 JSON 格式损坏/截断乱码进行有限重试(≤2次)，超限(第3次)记录毒丸并推进游标', async () => {
  const env = createTestEnv()
  try {
    insertEpisode(env.db, { id: 'ep_badjson_1', seq: 30, text: '老爹测试乱码解析容错' })
    const mockLlm = {
      ask: async () => '抱歉，我作为 AI 助手无法以 JSON 格式输出，这是一段普通文本回答。',
    }

    // 第 1 次调用：失败重试，游标不前移，计数为 1
    const res1 = await runReflectionCycle({
      db: env.db,
      store: env.store,
      cfg: env.cfg,
      llm: mockLlm,
    })
    assert.equal(res1.ok, false)
    assert.equal(res1.parseFailure, true)
    assert.equal(res1.retryCount, 1)
    assert.equal(getMeta(env.db, 'last_reflection_episode_seq'), null, '第 1 次解析失败游标不前移')
    const state1 = JSON.parse(getMeta(env.db, 'reflection_parse_fail_state'))
    assert.equal(state1.count, 1)
    assert.equal(state1.cursor, 0)
    assert.equal(state1.maxSeq, 30)

    // 此时即使有新经历插入（seq: 31），重试计数仍基于同一 cursor 累计
    insertEpisode(env.db, { id: 'ep_badjson_2', seq: 31, text: '新插入的一条经历' })

    // 第 2 次调用：失败重试，游标不前移，计数为 2
    const res2 = await runReflectionCycle({
      db: env.db,
      store: env.store,
      cfg: env.cfg,
      llm: mockLlm,
    })
    assert.equal(res2.ok, false)
    assert.equal(res2.parseFailure, true)
    assert.equal(res2.retryCount, 2)
    assert.equal(getMeta(env.db, 'last_reflection_episode_seq'), null, '第 2 次解析失败游标不前移')
    const state2 = JSON.parse(getMeta(env.db, 'reflection_parse_fail_state'))
    assert.equal(state2.count, 2)

    // 第 3 次调用：超过上限，记录毒丸异常并推进游标解除阻塞
    // REV3.1.1：毒丸批次上界固定为首次失败时的 maxSeq（30），重试期间插入的 seq=31 不得被提前跳过
    const res3 = await runReflectionCycle({
      db: env.db,
      store: env.store,
      cfg: env.cfg,
      llm: mockLlm,
    })
    assert.equal(res3.ok, false)
    assert.equal(res3.poisonPillIsolated, true)
    assert.equal(res3.failCount, 3)
    assert.equal(getMeta(env.db, 'last_reflection_episode_seq'), '30', '第 3 次超限后仅推进到首次失败批次上界 maxSeq=30')
    assert.equal(getMeta(env.db, 'reflection_parse_fail_state'), null, '失败状态已原子清理')
    const pendingNew = env.db.prepare("SELECT reflection_status FROM episodes WHERE id = 'ep_badjson_2'").get()
    assert.equal(pendingNew.reflection_status, 'pending', '重试期间新增的 seq=31 必须保留给下一轮反思，不得被提前跳过')

    // 验证 anomaly_log 中写入了 REFLECTION_PARSE_POISON_PILL
    const anomaly = env.db.prepare("SELECT * FROM anomaly_log WHERE anomaly_type = 'REFLECTION_PARSE_POISON_PILL'").get()
    assert.ok(anomaly, '应当在 anomaly_log 中记录毒丸异常')
    assert.equal(anomaly.severity, 'HIGH')
    assert.match(anomaly.detail_json, /REFLECTION_PARSE_POISON_PILL|"failCount":3/)
  } finally {
    env.cleanup()
  }
})

test('Path 4: 持久化事务原子性：写入提案中途异常自动回滚，游标绝不推进', async () => {
  const env = createTestEnv()
  try {
    insertEpisode(env.db, { id: 'ep_tx_1', seq: 40, text: '老爹在测试事务原子性回滚' })
    const mockLlm = {
      ask: async () => JSON.stringify([
        {
          text: '老爹对事务原子性要求极高',
          kind: 'reflection',
          layer: 'L2',
          dimension: 'relationship',
          about: OWNER_QQ,
          importance: 0.8,
          evidenceEpisodes: ['ep_tx_1'],
          stance: 'SELF_ENDORSE',
          value_alignment: 'HEALTHY_QUIRKY',
        },
      ]),
    }

    // 创建一个冲突触发器，模拟在写入 proposals 时抛出 SQL 异常
    env.db.exec(`
      CREATE TRIGGER fail_proposal_insert
      BEFORE INSERT ON proposals
      BEGIN
        SELECT RAISE(FAIL, 'SIMULATED_DB_WRITE_FAILURE');
      END;
    `)

    await assert.rejects(
      async () => {
        await runReflectionCycle({
          db: env.db,
          store: env.store,
          cfg: env.cfg,
          llm: mockLlm,
        })
      },
      /SIMULATED_DB_WRITE_FAILURE/
    )

    // 检查游标没有前移，提案表无残留
    const cursor = getMeta(env.db, 'last_reflection_episode_seq')
    assert.equal(cursor, null, '提案持久化失败时事务回滚，游标绝不前移')
    const propCount = env.db.prepare('SELECT count(*) as c FROM proposals').get().c
    assert.equal(propCount, 0, '提案数据完全回滚')
  } finally {
    env.cleanup()
  }
})

test('Path 5: 模型合法返回 [] 正常推进游标并清理失败计数', async () => {
  const env = createTestEnv()
  try {
    insertEpisode(env.db, { id: 'ep_empty_1', seq: 50, text: '今天天气不错，喝了杯水' })
    // 先塞一个遗留的失败状态
    env.db.prepare("INSERT INTO meta(key, value) VALUES('reflection_parse_fail_state', ?)").run(JSON.stringify({
      cursor: 0,
      firstSeq: 50,
      maxSeq: 50,
      count: 1,
      lastFailedAt: Date.now(),
    }))

    const mockLlm = {
      ask: async () => '[]',
    }

    const res = await runReflectionCycle({
      db: env.db,
      store: env.store,
      cfg: env.cfg,
      llm: mockLlm,
    })

    assert.equal(res.ok, true)
    assert.equal(res.candidatesGenerated, 0)
    assert.equal(getMeta(env.db, 'last_reflection_episode_seq'), '50', '返回合法 [] 游标正常推进')
    assert.equal(getMeta(env.db, 'reflection_parse_fail_state'), null, '失败状态已自动清理')
  } finally {
    env.cleanup()
  }
})

test('Path 6: 认知边界校准：主人的客观实体画像与世界技术事实均可进入 fact+L3，单次相处感悟降级', async () => {
  const env = createTestEnv()
  try {
    insertEpisode(env.db, { id: 'ep_cognition_1', seq: 60, text: '老爹在从事量化投资开发工作，使用 Python 进行策略回测。' })
    insertEpisode(env.db, { id: 'ep_cognition_2', seq: 61, text: '学习了 Git cherry-pick 命令，可以挑选特定提交合并到当前分支。' })
    insertEpisode(env.db, { id: 'ep_cognition_3', seq: 62, text: '今天老爹开玩笑说他会写 bug，是随口说的逗乐话。' })

    const mockLlm = {
      ask: async () => JSON.stringify([
        {
          text: '老爹从事量化投资开发，擅长使用 Python 进行策略回测',
          kind: 'fact',
          layer: 'L3',
          dimension: 'relationship',
          about: OWNER_QQ,
          aboutName: '老爹',
          importance: 0.9,
          evidenceEpisodes: ['ep_cognition_1'],
          stance: 'SELF_ENDORSE',
          value_alignment: 'HEALTHY_QUIRKY',
        },
        {
          text: 'Git cherry-pick 可以挑选特定提交合并到当前分支',
          kind: 'fact',
          layer: 'L3',
          dimension: 'world',
          importance: 0.8,
          evidenceEpisodes: ['ep_cognition_2'],
          stance: 'SELF_ENDORSE',
          value_alignment: 'HEALTHY_QUIRKY',
        },
        {
          text: '老爹开玩笑逗乐时喜欢嘴贫',
          kind: 'reflection',
          layer: 'L2',
          dimension: 'relationship',
          about: OWNER_QQ,
          aboutName: '老爹',
          importance: 0.7,
          evidenceEpisodes: ['ep_cognition_3'],
          stance: 'SELF_ENDORSE',
          value_alignment: 'HEALTHY_QUIRKY',
        },
      ]),
    }

    const res = await runReflectionCycle({
      db: env.db,
      store: env.store,
      cfg: env.cfg,
      llm: mockLlm,
    })

    assert.equal(res.ok, true)
    assert.equal(res.candidatesGenerated, 3)

    const proposals = env.db.prepare('SELECT * FROM proposals ORDER BY created_at ASC').all()
    assert.equal(proposals.length, 3)

    // 1. 主人的稳定客观实体事实保留 fact+L3
    const pOwnerFact = proposals.find(p => p.payload_json.includes('老爹从事量化投资开发'))
    assert.ok(pOwnerFact, '找到了主人稳定客观实体事实提案')
    assert.equal(pOwnerFact.kind, 'fact', '主人的确定性实体画像保持 fact')
    assert.equal(pOwnerFact.layer, 'L3', '主人的确定性实体画像允许进入 L3')

    // 2. 世界/技术客观事实保持 fact+L3
    const pWorld = proposals.find(p => p.payload_json.includes('Git cherry-pick'))
    assert.ok(pWorld, '找到了技术事实提案')
    assert.equal(pWorld.kind, 'fact', '世界/技术客观事实保持 fact')
    assert.equal(pWorld.layer, 'L3', '世界/技术客观事实保持 L3')

    // 3. 互动体会/默契感悟保持 reflection+L2
    const pJoke = proposals.find(p => p.payload_json.includes('老爹开玩笑逗乐'))
    assert.ok(pJoke, '找到了互动默契感悟提案')
    assert.equal(pJoke.kind, 'reflection', '互动感悟归入 reflection')
    assert.equal(pJoke.layer, 'L2', '互动感悟归入 L2')
  } finally {
    env.cleanup()
  }
})
