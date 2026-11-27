// AURABOT-REV3.1.1-MINIMAL-REPAIR-001 独立验证测试共享夹具。
// 全部使用真实 openDb 临时库 + 真实 runReflectionCycle；仅 LLM 为 mock（ask 返回字符串）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb, getMeta } from '../src/db.js'
import { createStore } from '../src/store.js'
import { initIdentity } from '../src/identity.js'
import { initP0ValueAxioms } from '../src/value-guard.js'
import { runReflectionCycle } from '../src/reflection.js'

export const OWNER_QQ = '10000001'
export const CURSOR_KEY = 'last_reflection_episode_seq'
export const FAIL_STATE_KEY = 'reflection_parse_fail_state'

/** 创建隔离的真实 SQLite 临时库环境。每个测试必须 finally 中 cleanup。 */
export function createTestEnv() {
  const dataDir = mkdtempSync(join(tmpdir(), 'aurabot-reflection-verify-'))
  const db = openDb(join(dataDir, 'test.db'))
  initIdentity(db, { identityId: 'test-core', creator: OWNER_QQ })
  const cfg = {
    ownerQQ: OWNER_QQ,
    identityId: 'test-core',
    autoMem: {
      tokenBudget: {
        // 宽松预算，避免验证过程中触发小时/天调用次数熔断干扰故障注入
        max_calls_per_hour: 100,
        max_calls_per_day: 1000,
        max_tokens_per_hour: 1000000,
        max_tokens_per_day: 1000000,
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

/** 插入一条真实 L1 经历（默认纯私聊、核心来源、active/pending）。 */
export function insertEpisode(db, { id, seq, text, chat_id = `private:${OWNER_QQ}`, source = 'chat', namespace = 'owner', origin }) {
  const now = Date.now()
  if (origin) {
    db.prepare(`
      INSERT INTO episodes(id, seq, text, occurred_at, chat_id, namespace, source, origin, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
    `).run(id, seq, text, now, chat_id, namespace, source, origin, now, now)
    return
  }
  db.prepare(`
    INSERT INTO episodes(id, seq, text, occurred_at, chat_id, namespace, source, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
  `).run(id, seq, text, now, chat_id, namespace, source, now, now)
}

/** 运行一轮真实反思。 */
export function runCycle(env, llm, options = {}) {
  return runReflectionCycle({
    db: env.db,
    store: env.store,
    cfg: env.cfg,
    llm,
    options,
  })
}

/** 按顺序返回预置响应的 mock LLM（字符串）。 */
export function makeLlm(...responses) {
  let i = 0
  return {
    ask: async () => {
      const r = responses[Math.min(i, responses.length - 1)]
      i++
      return typeof r === 'function' ? await r() : r
    },
  }
}

/** 始终返回非合法 JSON 数组的 mock LLM（毒丸触发源）。 */
export function badJsonLlm() {
  return {
    ask: async () => '抱歉，我作为 AI 助手无法以 JSON 格式输出，下面是一段普通文本回答。',
  }
}

/** 构造合法反思候选 JSON 字符串。 */
export function candidatesJson(list) {
  return JSON.stringify(list)
}

/** 构造一个默认合法的候选对象（可覆盖任意字段）。 */
export function makeCandidate(overrides = {}) {
  return {
    text: '跟老爹一起整理记忆核心时我意识到细节很重要',
    kind: 'reflection',
    layer: 'L2',
    dimension: 'relationship',
    about: OWNER_QQ,
    aboutName: '老爹',
    importance: 0.8,
    evidenceEpisodes: [],
    stance: 'SELF_ENDORSE',
    value_alignment: 'HEALTHY_QUIRKY',
    ...overrides,
  }
}

/** 读取解析失败状态（meta JSON），不存在返回 null。 */
export function readFailState(db) {
  const raw = getMeta(db, FAIL_STATE_KEY)
  return raw ? JSON.parse(raw) : null
}

/** 各表真实行数快照（用于报告最终 DB 状态与一致性断言）。 */
export function dbSnapshot(db) {
  const count = (table) => db.prepare(`SELECT count(*) AS c FROM ${table}`).get().c
  return {
    episodes: count('episodes'),
    proposals: count('proposals'),
    anomaly_log: count('anomaly_log'),
    sync_events: count('sync_events'),
    meta: count('meta'),
  }
}

/** 统一打印数据库最终状态，便于验收报告引用。 */
export function logDbState(tag, db) {
  const snap = dbSnapshot(db)
  console.log(`[DB-STATE][${tag}] ${JSON.stringify(snap)}`)
  return snap
}

/** 安装 SQLite 故障注入触发器。 */
export function installTrigger(db, name, definition) {
  db.exec(`CREATE TRIGGER ${name} ${definition}`)
}

export function dropTrigger(db, name) {
  try { db.exec(`DROP TRIGGER IF EXISTS ${name}`) } catch {}
}
