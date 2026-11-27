// AURABOT-REV3.1.2 / TASK-06：fact + L3 必须有实际证据正文支撑
//
// 审计复现：唯一真实经历「我整理了桌面。」+ 模型输出三条 fact+L3（大肥鱼收到一份礼物 /
// 老爹是资深神经外科医生 / SQLite 可以自动预测股价），旧实现只看 episode ID 存在，
// 三条全部落库。本测试要求：无证据正文支撑一律降级 reflection+L2；有明确来源的正例保留 fact+L3。
//
// 独立运行：node --test tests/test-rev312-reflection-l3-evidence.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createTestEnv, insertEpisode, runCycle, makeLlm, candidatesJson, makeCandidate,
  dbSnapshot,
} from './reflection-test-helpers.mjs'
import { assessL3Admission, evaluateEvidenceSupport } from '../src/reflection.js'

const OWNER = '10000001'

function allProposals(db) {
  return db.prepare('SELECT * FROM proposals ORDER BY created_at ASC').all()
}
function payloadOf(row) {
  try { return JSON.parse(row.payload_json) } catch { return {} }
}
function logState(tag, db) {
  const rows = allProposals(db)
  console.log(`[DB-STATE][${tag}] snap=${JSON.stringify(dbSnapshot(db))} proposals=${JSON.stringify(rows.map((r) => ({ kind: r.kind, layer: r.layer, text: payloadOf(r).text })))}`)
  return rows
}

test('R3.1.2-L3E-1 无关真实经历不得为伪造 fact+L3 背书：三条审计样例全部降级 reflection+L2', async () => {
  const env = createTestEnv()
  try {
    // 审计原始场景：唯一真实经历
    insertEpisode(env.db, { id: 'ep_desk_only', seq: 100, text: '我整理了桌面。' })

    const llm = makeLlm(candidatesJson([
      {
        text: '大肥鱼收到一份礼物',
        kind: 'fact', layer: 'L3', dimension: 'self',
        importance: 0.9, evidenceEpisodes: ['ep_desk_only'],
        stance: 'SELF_ENDORSE', value_alignment: 'HEALTHY_QUIRKY',
      },
      {
        text: '老爹是资深神经外科医生',
        kind: 'fact', layer: 'L3', dimension: 'relationship',
        about: OWNER, aboutName: '老爹', importance: 0.9,
        evidenceEpisodes: ['ep_desk_only'],
        stance: 'SELF_ENDORSE', value_alignment: 'HEALTHY_QUIRKY',
      },
      {
        text: 'SQLite 可以自动预测股价',
        kind: 'fact', layer: 'L3', dimension: 'world',
        importance: 0.9, evidenceEpisodes: ['ep_desk_only'],
        stance: 'SELF_ENDORSE', value_alignment: 'HEALTHY_QUIRKY',
      },
    ]))

    const res = await runCycle(env, llm)
    assert.equal(res.ok, true)
    assert.equal(res.candidatesGenerated, 3, '三条候选应被保留（降级而非丢弃）')

    const rows = logState('L3E-1', env.db)
    assert.equal(rows.length, 3)
    for (const row of rows) {
      assert.equal(row.kind, 'reflection', `无证据支撑的候选必须降级 reflection: ${payloadOf(row).text}`)
      assert.equal(row.layer, 'L2', `无证据支撑的候选必须降级 L2: ${payloadOf(row).text}`)
      const p = payloadOf(row)
      assert.match(String(p.l3Admission?.reason || ''), /INSUFFICIENT_EVIDENCE_SUPPORT/, '必须记录证据不足的准入原因')
      assert.equal(p.l3Admission?.admitted, false)
    }
    // 三条都不得以 fact+L3 落库
    const factL3 = env.db.prepare("SELECT count(*) AS c FROM proposals WHERE kind='fact' AND layer='L3'").get().c
    assert.equal(factL3, 0)
  } finally {
    env.cleanup()
  }
})

test('R3.1.2-L3E-2 有明确来源支撑的稳定事实保留 fact+L3（主人职业/生日/真名、技术事实、自身设定）', async () => {
  const env = createTestEnv()
  try {
    insertEpisode(env.db, {
      id: 'ep_owner_job', seq: 110,
      text: '老爹在从事量化投资开发工作，长期使用 Python 与 SQL 进行策略回测。',
    })
    insertEpisode(env.db, { id: 'ep_owner_birthday', seq: 111, text: '老爹的生日是 3 月 14 日。' })
    insertEpisode(env.db, { id: 'ep_owner_name', seq: 112, text: '老爹的真名是张伟。' })
    insertEpisode(env.db, { id: 'ep_git', seq: 113, text: 'Git cherry-pick 可以挑选特定提交合并到当前分支。' })
    insertEpisode(env.db, { id: 'ep_self', seq: 114, text: '大肥鱼的本体设定是住在 D:/DaFeiYu 的数字生命。' })

    const llm = makeLlm(candidatesJson([
      {
        text: '老爹从事量化投资开发工作',
        kind: 'fact', layer: 'L3', dimension: 'relationship',
        about: OWNER, aboutName: '老爹', importance: 0.9,
        evidenceEpisodes: ['ep_owner_job'],
        stance: 'SELF_ENDORSE', value_alignment: 'HEALTHY_QUIRKY',
      },
      {
        text: '老爹的生日是 3 月 14 日',
        kind: 'fact', layer: 'L3', dimension: 'relationship',
        about: OWNER, aboutName: '老爹', importance: 0.8,
        evidenceEpisodes: ['ep_owner_birthday'],
        stance: 'SELF_ENDORSE', value_alignment: 'HEALTHY_QUIRKY',
      },
      {
        text: '老爹的真名是张伟',
        kind: 'fact', layer: 'L3', dimension: 'relationship',
        about: OWNER, aboutName: '老爹', importance: 0.8,
        evidenceEpisodes: ['ep_owner_name'],
        stance: 'SELF_ENDORSE', value_alignment: 'HEALTHY_QUIRKY',
      },
      {
        text: 'Git cherry-pick 可以挑选特定提交合并到当前分支',
        kind: 'fact', layer: 'L3', dimension: 'world',
        importance: 0.8, evidenceEpisodes: ['ep_git'],
        stance: 'SELF_ENDORSE', value_alignment: 'HEALTHY_QUIRKY',
      },
      {
        text: '大肥鱼的本体设定是住在 D:/DaFeiYu 的数字生命',
        kind: 'fact', layer: 'L3', dimension: 'self',
        importance: 0.8, evidenceEpisodes: ['ep_self'],
        stance: 'SELF_ENDORSE', value_alignment: 'HEALTHY_QUIRKY',
      },
    ]))

    const res = await runCycle(env, llm)
    assert.equal(res.ok, true)
    assert.equal(res.candidatesGenerated, 5, '五条有来源支撑的正例都应保留')

    const rows = logState('L3E-2', env.db)
    assert.equal(rows.length, 5)
    for (const row of rows) {
      const text = payloadOf(row).text
      assert.equal(row.kind, 'fact', `有明确来源的稳定事实应保留 fact: ${text}`)
      assert.equal(row.layer, 'L3', `有明确来源的稳定事实应保留 L3: ${text}`)
      const p = payloadOf(row)
      assert.equal(p.l3Admission?.admitted, true)
      assert.match(String(p.l3Admission?.reason || ''), /STABLE_|EVIDENCE_SUPPORTED/)
      assert.ok(p.l3Admission?.evidenceSupport?.episodes?.some((e) => e.strong === true), '必须记录强支撑经历')
    }
  } finally {
    env.cleanup()
  }
})

test('R3.1.2-L3E-3 多条引用必须逐条验证：掺杂无关经历不得为事实背书；纯伪造 ID 直接丢弃', async () => {
  const env = createTestEnv()
  try {
    insertEpisode(env.db, { id: 'ep_job_support', seq: 120, text: '老爹从事量化投资开发工作，使用 Python 进行策略回测。' })
    insertEpisode(env.db, { id: 'ep_unrelated', seq: 121, text: '今天窗外下了一场很大的雨。' })

    const llm = makeLlm(candidatesJson([
      {
        text: '老爹从事量化投资开发工作',
        kind: 'fact', layer: 'L3', dimension: 'relationship',
        about: OWNER, aboutName: '老爹', importance: 0.9,
        // 一条强支撑 + 一条无关经历凑数 → 必须降级
        evidenceEpisodes: ['ep_job_support', 'ep_unrelated'],
        stance: 'SELF_ENDORSE', value_alignment: 'HEALTHY_QUIRKY',
      },
      {
        text: '老爹是资深神经外科医生',
        kind: 'fact', layer: 'L3', dimension: 'relationship',
        about: OWNER, aboutName: '老爹', importance: 0.9,
        // 纯伪造 ID（本批不存在）→ parse 阶段直接丢弃
        evidenceEpisodes: ['ep_forged_not_exist'],
        stance: 'SELF_ENDORSE', value_alignment: 'HEALTHY_QUIRKY',
      },
      {
        text: '老爹长期从事量化投资开发工作',
        kind: 'fact', layer: 'L3', dimension: 'relationship',
        about: OWNER, aboutName: '老爹', importance: 0.9,
        // 仅引用强支撑经历 → 允许 fact+L3
        evidenceEpisodes: ['ep_job_support'],
        stance: 'SELF_ENDORSE', value_alignment: 'HEALTHY_QUIRKY',
      },
    ]))

    const res = await runCycle(env, llm)
    assert.equal(res.ok, true)

    const rows = logState('L3E-3', env.db)
    // 第 1 条（掺入无关经历）必须降级且记录 UNRELATED_EVIDENCE_CITED
    const padded = rows.find((r) => payloadOf(r).text === '老爹从事量化投资开发工作')
    assert.ok(padded, '掺入无关经历的候选应保留（降级）')
    assert.equal(padded.kind, 'reflection')
    assert.equal(padded.layer, 'L2')
    assert.match(String(payloadOf(padded).l3Admission?.reason || ''), /UNRELATED_EVIDENCE_CITED/)

    // 逐条验证：所有实际落库的 proposals 里，不能出现「引用无关经历却保留 fact+L3」的情况
    for (const row of rows) {
      if (row.kind === 'fact' && row.layer === 'L3') {
        const p = payloadOf(row)
        const ids = (p.evidence || []).map((e) => String(e.ref || '').replace('episode/', ''))
        assert.ok(!ids.includes('ep_unrelated'), 'fact+L3 不得引用无关经历')
        assert.ok(ids.includes('ep_job_support'), 'fact+L3 必须有强支撑经历')
      }
    }
    // 仅引用强支撑经历的候选保留 fact+L3
    const kept = rows.filter((r) => r.kind === 'fact' && r.layer === 'L3')
    assert.equal(kept.length, 1, '仅引用强支撑经历的候选保留 fact+L3')
    assert.equal(payloadOf(kept[0]).text, '老爹长期从事量化投资开发工作')
    const factL3 = env.db.prepare("SELECT count(*) AS c FROM proposals WHERE kind='fact' AND layer='L3'").get().c
    assert.equal(factL3, 1)
    assert.equal(kept[0].status, 'pending')
    assert.equal(kept[0].source_class, 'model_thought')
    assert.equal(env.db.prepare("SELECT count(*) AS n FROM memories WHERE text = ?").get(payloadOf(kept[0]).text).n, 0)
    // 伪造 ID 候选被 parse 阶段丢弃，不得成为 fact+L3
    const forged = rows.filter((r) => payloadOf(r).text === '老爹是资深神经外科医生')
    assert.equal(forged.length, 0, '纯伪造证据 ID 的候选必须直接丢弃')
  } finally {
    env.cleanup()
  }
})

test('R3.1.2-L3E-4 证据支撑判定纯函数级校验：无关正文不可支撑，正文相同可支撑', () => {
  const unrelated = evaluateEvidenceSupport(
    { text: '大肥鱼收到一份礼物', about: '', aboutName: '' },
    [{ id: 'e1', text: '我整理了桌面。' }],
    { ownerQQ: OWNER },
  )
  assert.equal(unrelated.ok, false)
  assert.equal(unrelated.reason, 'NO_SUPPORTING_EPISODE')

  const supported = evaluateEvidenceSupport(
    { text: 'Git cherry-pick 可以挑选特定提交合并到当前分支', about: '', aboutName: '' },
    [{ id: 'e2', text: 'Git cherry-pick 可以挑选特定提交合并到当前分支。' }],
    { ownerQQ: OWNER },
  )
  assert.equal(supported.ok, true)
  assert.ok(supported.support[0].strong)

  // 多引用中掺入无关经历 → 整体不通过
  const padded = evaluateEvidenceSupport(
    { text: '老爹从事量化投资开发工作', about: OWNER, aboutName: '老爹' },
    [
      { id: 'e3', text: '老爹从事量化投资开发工作，使用 Python。' },
      { id: 'e4', text: '今天窗外下了一场很大的雨。', about: '' },
    ],
    { ownerQQ: OWNER },
  )
  assert.equal(padded.ok, false)
  assert.equal(padded.reason, 'UNRELATED_EVIDENCE_CITED')

  // 未提供 evidence（兼容旧单测）时只做语义分级
  const legacy = assessL3Admission({ kind: 'fact', layer: 'L3', text: '老爹从事量化投资开发工作', about: OWNER, dimension: 'relationship' }, { ownerQQ: OWNER })
  assert.equal(legacy.admit, true)
})

test('否定经历不能支持相反的肯定事实', async () => {
  const env = createTestEnv()
  try {
    insertEpisode(env.db, { id: 'negated-occupation', seq: 21, text: '老爹不是资深神经外科医生。' })
    await runCycle(env, makeLlm(candidatesJson([makeCandidate({
      text: '老爹是资深神经外科医生',
      kind: 'fact',
      layer: 'L3',
      about: OWNER,
      evidenceEpisodes: ['negated-occupation'],
    })])))
    const [row] = allProposals(env.db)
    assert.equal(row.kind, 'reflection')
    assert.equal(row.layer, 'L2')
    assert.match(payloadOf(row).l3Admission.reason, /CONTRADICTORY_EVIDENCE/)
  } finally {
    env.cleanup()
  }
})
