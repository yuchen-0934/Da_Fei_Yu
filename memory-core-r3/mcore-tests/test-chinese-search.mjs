// 测试用例：中文单字与多字检索能力验证（修复历史二元切词单字漏召回问题）
import { tempStore, ok, eq, section, finish } from './helpers.mjs'

const NAME = 'test-chinese-search'
const { store, db, cleanup } = tempStore({ withData: false })
const now = Date.now()

// 预置证据
const addEv = (id, ref, text) => {
  db.prepare('INSERT OR IGNORE INTO evidence(id, kind, ref, chat_id, speaker, text, occurred_at, captured_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(id, 'chatline', ref, 'private:10000001', 'peer', text, now, now)
}
addEv('ev_fish_01', 'test/fish#1', '老大说：大肥鱼最喜欢吃烤秋刀鱼和白米饭')
addEv('ev_fish_02', 'test/fish#2', '散步看荷花')

section('1. 中文单字检索（如「鱼」）命中二元切词库')
{
  const p1 = store.propose({
    caller: { name: 'admin', base: 'admin', perms: new Set(['*']) },
    body: {
      text: '大肥鱼最喜欢吃烤秋刀鱼和白米饭',
      kind: 'fact',
      layer: 'L3',
      namespace: 'knowledge',
      visibility: 'PUBLIC',
      chat: { kind: 'private', userId: '10000001' },
      about: '10000001',
      aboutName: '老大',
      evidence: [{ ref: 'test/fish#1', ts: now }],
    },
  })
  eq(p1.ok, true, '提案成功')
  const c1 = store.confirm({ caller: { name: 'admin', perms: new Set(['*']) }, body: { id: p1.id, decision: 'APPROVE_NEW' } })
  eq(c1.ok, true, '核准成功')

  const p2 = store.propose({
    caller: { name: 'admin', base: 'admin', perms: new Set(['*']) },
    body: {
      text: '今天天气很好，去玄武湖散步看荷花',
      kind: 'fact',
      layer: 'L3',
      namespace: 'knowledge',
      visibility: 'PUBLIC',
      chat: { kind: 'private', userId: '10000001' },
      importance: 0.8,
      evidence: [{ ref: 'test/fish#2', ts: now }],
    },
  })
  eq(p2.ok, true, '事实提案成功')
  store.confirm({ caller: { name: 'admin', perms: new Set(['*']) }, body: { id: p2.id, decision: 'APPROVE_NEW' } })

  // 单字检索「鱼」
  const hitsFish = store.search({
    caller: { name: 'admin', perms: new Set(['*']) },
    query: '鱼',
    mode: 'core',
    includeEpisodes: true,
    now,
  })
  ok(hitsFish.count > 0, `单字「鱼」成功召回（命中 ${hitsFish.count} 条）`)
  ok(hitsFish.hits.some((h) => h.text.includes('大肥鱼')), '命中包含「大肥鱼」的记忆')
  ok(!hitsFish.hits.some((h) => h.text.includes('玄武湖散步')), '未包含「鱼」的不被召回')

  // 单字检索「花」
  const hitsFlower = store.search({
    caller: { name: 'admin', perms: new Set(['*']) },
    query: '花',
    mode: 'core',
    includeEpisodes: true,
    now,
  })
  ok(hitsFlower.count > 0, `单字「花」成功召回（命中 ${hitsFlower.count} 条）`)
  ok(hitsFlower.hits.some((h) => h.text.includes('荷花')), '命中荷花')

  // 无关单字「鸭」
  const hitsDuck = store.search({
    caller: { name: 'admin', perms: new Set(['*']) },
    query: '鸭',
    mode: 'core',
    includeEpisodes: true,
    now,
  })
  eq(hitsDuck.count, 0, '无关单字「鸭」返回 0 条')
}

section('2. 多字与短语检索准确性')
{
  const hitsSaury = store.search({
    caller: { name: 'admin', perms: new Set(['*']) },
    query: '秋刀鱼',
    mode: 'core',
    now,
  })
  ok(hitsSaury.count > 0, '三字词「秋刀鱼」精准召回')
  ok(hitsSaury.hits[0].text.includes('烤秋刀鱼'), '排在首位')
}

cleanup()
finish(NAME)
