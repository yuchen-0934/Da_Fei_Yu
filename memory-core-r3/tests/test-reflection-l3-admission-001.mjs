// AURABOT-REV3.1.1-MINIMAL-REPAIR-001 / C 组：L3 代码级准入（语义校验纠正模型越级）
// 契约：模型即使把 fact+L3 写进 JSON，持久化前必须被代码级语义校验纠正；
//       反例必须降级为 kind=reflection + layer=L2；正例保留 fact+L3。
//       禁止用 dimension !== 'world' 一刀切（反例中包含 dimension=world 的单次相处语义，必须仍降级）。
// 独立运行：node tests/test-reflection-l3-admission-001.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  OWNER_QQ,
  createTestEnv, insertEpisode, runCycle, makeLlm, candidatesJson, makeCandidate,
} from './reflection-test-helpers.mjs'

const count = (env, table) => env.db.prepare(`SELECT count(*) AS c FROM ${table}`).get().c

function logState(tag, env) {
  const rows = env.db.prepare('SELECT kind, layer, payload_json FROM proposals').all()
  console.log(`[DB-STATE][${tag}] proposals=${rows.length} ` + JSON.stringify(rows.map((r) => {
    let text = ''
    try { text = JSON.parse(r.payload_json).text } catch {}
    return { kind: r.kind, layer: r.layer, text }
  })))
}

function findProposal(env, text) {
  const rows = env.db.prepare('SELECT * FROM proposals').all()
  return rows.find((r) => r.payload_json.includes(text))
}

/** 统一断言：持久化行的列 + payload_json 双处均为 reflection/L2。 */
function assertDowngraded(env, text) {
  const row = findProposal(env, text)
  assert.ok(row, `应持久化候选：${text}`)
  assert.equal(row.kind, 'reflection', `「${text}」kind 应被代码级纠正为 reflection`)
  assert.equal(row.layer, 'L2', `「${text}」layer 应被代码级纠正为 L2`)
  const payload = JSON.parse(row.payload_json)
  assert.equal(payload.kind, 'reflection', `「${text}」payload_json.kind 应为 reflection`)
  assert.equal(payload.layer, 'L2', `「${text}」payload_json.layer 应为 L2`)
  return row
}

/** 统一断言：持久化行的列 + payload_json 双处均保留 fact/L3。 */
function assertAdmittedL3(env, text) {
  const row = findProposal(env, text)
  assert.ok(row, `应持久化候选：${text}`)
  assert.equal(row.kind, 'fact', `「${text}」应保留 fact`)
  assert.equal(row.layer, 'L3', `「${text}」应保留 L3`)
  const payload = JSON.parse(row.payload_json)
  assert.equal(payload.kind, 'fact', `「${text}」payload_json.kind 应保留 fact`)
  assert.equal(payload.layer, 'L3', `「${text}」payload_json.layer 应保留 L3`)
  return row
}

test('C1 反例：单次教导/情绪感悟/相处事件被代码级降级为 reflection+L2（含 dimension=world 反例）', async () => {
  const env = createTestEnv()
  try {
    const negatives = [
      {
        text: '老爹今天教我要守住项目底线',
        dimension: 'relationship',
        about: OWNER_QQ,
        ep: 'ep_c1_1',
      },
      {
        text: '老爹刚才夸我事情办得漂亮，我情绪特别好',
        dimension: 'relationship',
        about: OWNER_QQ,
        ep: 'ep_c1_2',
      },
      {
        text: '今天跟老爹聊天后我意识到自己该更有耐心',
        dimension: 'relationship',
        about: OWNER_QQ,
        ep: 'ep_c1_3',
      },
      {
        // 禁止用 dimension !== 'world' 一刀切：语义为单次相处事件，即便模型标 world 也必须降级
        text: '刚才跟老爹一起看电影，我意识到陪伴很重要',
        dimension: 'world',
        about: '',
        ep: 'ep_c1_4',
      },
    ]

    for (const [i, n] of negatives.entries()) {
      insertEpisode(env.db, { id: n.ep, seq: 101 + i, text: n.text })
    }

    const llm = makeLlm(candidatesJson(negatives.map((n) => makeCandidate({
      text: n.text,
      kind: 'fact',
      layer: 'L3',
      dimension: n.dimension,
      about: n.about,
      evidenceEpisodes: [n.ep],
    }))))

    const res = await runCycle(env, llm)
    assert.equal(res.ok, true)
    assert.equal(res.candidatesGenerated, negatives.length, '反例候选仍应被持久化（只是降级，不得丢弃）')
    assert.equal(count(env, 'proposals'), negatives.length)
    for (const n of negatives) assertDowngraded(env, n.text)
    logState('C1', env)
  } finally {
    env.cleanup()
  }
})

test('C2 正例：主人稳定客观属性/可靠技术事实/自身稳定设定保留 fact+L3', async () => {
  const env = createTestEnv()
  try {
    const positives = [
      { text: '老爹从事量化投资开发工作', dimension: 'relationship', about: OWNER_QQ, ep: 'ep_c2_1' },
      { text: '老爹的生日是 1990 年 5 月 20 日', dimension: 'relationship', about: OWNER_QQ, ep: 'ep_c2_2' },
      { text: '老爹的真名是林大宇', dimension: 'relationship', about: OWNER_QQ, ep: 'ep_c2_3' },
      { text: 'Git cherry-pick 可以挑选特定提交合并到当前分支', dimension: 'world', about: '', ep: 'ep_c2_4' },
      { text: '大肥鱼的本体设定是生活在深海的数字生命', dimension: 'self', about: '', ep: 'ep_c2_5' },
    ]

    for (const [i, p] of positives.entries()) {
      insertEpisode(env.db, { id: p.ep, seq: 111 + i, text: p.text })
    }

    const llm = makeLlm(candidatesJson(positives.map((p) => makeCandidate({
      text: p.text,
      kind: 'fact',
      layer: 'L3',
      dimension: p.dimension,
      about: p.about,
      evidenceEpisodes: [p.ep],
    }))))

    const res = await runCycle(env, llm)
    assert.equal(res.ok, true)
    assert.equal(res.candidatesGenerated, positives.length, '正例候选应全部持久化')
    assert.equal(count(env, 'proposals'), positives.length)
    for (const p of positives) assertAdmittedL3(env, p.text)
    logState('C2', env)
  } finally {
    env.cleanup()
  }
})

test('C3 assessL3Admission 导出单测：反例 admit=false 降级，正例 admit=true 保留 L3', async () => {
  const mod = await import('../src/reflection.js')
  assert.equal(
    typeof mod.assessL3Admission,
    'function',
    'reflection.js 必须导出 assessL3Admission(cand, opts) 以便代码级准入独立单测'
  )
  const assess = mod.assessL3Admission

  const negatives = [
    { text: '老爹今天教我要守住项目底线', dimension: 'relationship', about: OWNER_QQ },
    { text: '老爹刚才夸我事情办得漂亮，我情绪特别好', dimension: 'relationship', about: OWNER_QQ },
    { text: '今天跟老爹聊天后我意识到自己该更有耐心', dimension: 'relationship', about: OWNER_QQ },
    { text: '刚才跟老爹一起看电影，我意识到陪伴很重要', dimension: 'world', about: '' },
  ]
  for (const cand of negatives) {
    const r = assess({ ...cand, kind: 'fact', layer: 'L3' }, { ownerQQ: OWNER_QQ })
    assert.equal(r.admit, false, `单次互动语义「${cand.text}」不得准入 L3：${JSON.stringify(r)}`)
    assert.equal(typeof r.reason, 'string')
    assert.ok(r.reason.length > 0, '拒绝时必须给出 reason')
  }

  const positives = [
    { text: '老爹从事量化投资开发工作', dimension: 'relationship', about: OWNER_QQ },
    { text: '老爹的生日是 1990 年 5 月 20 日', dimension: 'relationship', about: OWNER_QQ },
    { text: '老爹的真名是林大宇', dimension: 'relationship', about: OWNER_QQ },
    { text: 'Git cherry-pick 可以挑选特定提交合并到当前分支', dimension: 'world', about: '' },
    { text: '大肥鱼的本体设定是生活在深海的数字生命', dimension: 'self', about: '' },
  ]
  for (const cand of positives) {
    const r = assess({ ...cand, kind: 'fact', layer: 'L3' }, { ownerQQ: OWNER_QQ })
    assert.equal(r.admit, true, `稳定客观事实「${cand.text}」应准入 L3：${JSON.stringify(r)}`)
  }
})
