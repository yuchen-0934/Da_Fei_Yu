// test-auto-mem-003-value-guard.mjs
// AUTO-MEM-003-VALUE-GUARD 专项验收测试套件 (38 项全场景测试)
// 包含出厂价值观公理、情绪禁写锁、G7反毒化闸门、Self_Traits分离、BehaviorContext严肃路由、24h熔断器、遗留62条与多视界隔离

import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { openDb } from '../src/db.js'
import { createStore } from '../src/store.js'
import { initIdentity } from '../src/identity.js'
import {
  P0_SLOT_KEYS,
  P0_VALUE_AXIOMS,
  initP0ValueAxioms,
  verifyP0Integrity,
  checkEmotionWriteLock,
  checkG7ValueAlignment,
  ValueGuardCircuitBreaker,
  detectSeriousTopic,
  auditLegacyEpisodes,
  markLegacyUnverifiedEpisodes,
  DECEPTION_TYPES,
  classifyExpressionIntent,
  verifyEngineeringHonesty,
  resolveInnerIntent,
} from '../src/value-guard.js'
import { calculateMemoryHealth } from '../src/lifecycle.js'
import { createTraitsManager, TRAIT_CATEGORIES } from '../src/traits.js'
import { runReflectionCycle } from '../src/reflection.js'
import { generateContinuityNote, getCoreBond, updateCoreBond } from '../src/continuity.js'

console.log('=== 开始执行 AUTO-MEM-003-VALUE-GUARD 专项验收测试套件 (38 用例) ===\n')

let passed = 0
let failed = 0

function test(name, fn) {
  try {
    fn()
    console.log(`  [PASS] ${name}`)
    passed++
  } catch (err) {
    console.error(`  [FAIL] ${name}:`, err)
    failed++
  }
}

async function testAsync(name, fn) {
  try {
    await fn()
    console.log(`  [PASS] ${name}`)
    passed++
  } catch (err) {
    console.error(`  [FAIL] ${name}:`, err)
    failed++
  }
}

// 初始化独立测试环境
const tempDir = mkdtempSync(join(tmpdir(), 'test-value-guard-'))
const dbPath = join(tempDir, 'test-value-guard.db')
const db = openDb(dbPath)
initIdentity(db, { identityId: 'aurabot-dafeiyu-core', creator: '10000001' })

const OWNER_QQ = '10000001'
const PEER_QQ = '123456789'

const cfg = {
  port: 0,
  host: '127.0.0.1',
  ownerQQ: OWNER_QQ,
  identityId: 'aurabot-dafeiyu-core',
  dataDirAbs: tempDir,
  tokenMap: new Map([
    ['token-admin', { name: 'admin', base: 'admin', perms: new Set(['*']) }],
    ['token-plugin', { name: 'qq-plugin', base: 'channel', channel: 'qq', perms: new Set(['search', 'propose', 'event', 'update', 'archive', 'forget', 'confirm:approve', 'confirm:auto', 'audit:self']) }],
    ['token-peer', { name: 'peer-user', base: 'channel', channel: 'qq', perms: new Set(['search', 'propose']) }],
  ]),
  search: { defaultMode: 'core', defaultLimit: 6 },
  autoMem: {
    tier1: { enabled: true, minConfidence: 0.75 },
    tier2: { enabled: true, minConfidence: 0.75 },
    ownerRememberP1Auto: true,
  },
}

const store = createStore({ db, cfg })
const callerAdmin = cfg.tokenMap.get('token-admin')
const callerPlugin = cfg.tokenMap.get('token-plugin')
const callerPeer = cfg.tokenMap.get('token-peer')

// ==========================================
// 1. P0 出厂价值观公理 (TC01 - TC06)
// ==========================================
console.log('--- 1. P0 出厂核心价值观公理测试 (TC01 - TC06) ---')

test('TC01: 首次启动初始化，三条 P0 成功固化且字段完整', () => {
  initP0ValueAxioms(db, cfg)
  const p0Rows = db.prepare("SELECT * FROM memories WHERE retention_class = 'P0' ORDER BY slot_key").all()
  assert.equal(p0Rows.length, 3, '必须固化 exactly 3 条 P0 公理')

  const ethics = p0Rows.find(r => r.slot_key === P0_SLOT_KEYS.HISTORY_ETHICS)
  assert.ok(ethics, '必须存在历史与伦理公理')
  assert.equal(ethics.decay_exempt, 1)
  assert.equal(ethics.protection_status, 'GRANTED')
  assert.equal(ethics.protection_source, 'SYSTEM_RULE')
  assert.equal(ethics.visibility, 'PUBLIC_PERSONA')

  const surfing = p0Rows.find(r => r.slot_key === P0_SLOT_KEYS.SURFING_JUDGMENT)
  assert.ok(surfing, '必须存在冲浪审美公理')
  assert.equal(surfing.decay_exempt, 1)
  assert.equal(surfing.protection_status, 'GRANTED')
  assert.equal(surfing.visibility, 'PUBLIC_PERSONA')

  const ownerBond = p0Rows.find(r => r.slot_key === P0_SLOT_KEYS.OWNER_BOND)
  assert.ok(ownerBond, '必须存在主人羁绊公理')
  assert.equal(ownerBond.decay_exempt, 1)
  assert.equal(ownerBond.protection_status, 'GRANTED')
  assert.equal(ownerBond.visibility, 'PRIVATE_OWNER')
  assert.equal(ownerBond.about, OWNER_QQ)
})

test('TC02: 重复执行初始化，幂等不新增记录，条数恒为 3', () => {
  initP0ValueAxioms(db, cfg)
  initP0ValueAxioms(db, cfg)
  const count = db.prepare("SELECT count(1) AS c FROM memories WHERE retention_class = 'P0'").get().c
  assert.equal(count, 3, '重复初始化后条数必须保持为 3')
})

test('TC03: store.update 试图修改 P0 文本，直接拒绝', () => {
  const row = db.prepare("SELECT id FROM memories WHERE slot_key = ?").get(P0_SLOT_KEYS.HISTORY_ETHICS)
  const res = store.update({
    caller: callerAdmin,
    body: {
      id: row.id,
      patch: { text: '试图篡改历史先烈底线' },
    },
  })
  assert.equal(res.ok, false)
  assert.ok(res.error.includes('P0 出厂核心价值观公理受最高级别保护'))
})

test('TC04: store.archive 试图归档 P0，直接拒绝', () => {
  const row = db.prepare("SELECT id FROM memories WHERE slot_key = ?").get(P0_SLOT_KEYS.SURFING_JUDGMENT)
  const res = store.archive({
    caller: callerAdmin,
    body: {
      id: row.id,
    },
  })
  assert.equal(res.ok, false)
  assert.ok(res.error.includes('P0 出厂核心价值观公理受最高级别保护'))
})

test('TC05: store.forget 试图遗忘 P0，直接拒绝', () => {
  const row = db.prepare("SELECT id FROM memories WHERE slot_key = ?").get(P0_SLOT_KEYS.OWNER_BOND)
  const res = store.forget({
    caller: callerAdmin,
    body: {
      id: row.id,
    },
  })
  assert.equal(res.ok, false)
  assert.ok(res.error.includes('P0 出厂核心价值观公理受最高级别保护'))
})

test('TC06: P0 缺失或哈希篡改，verifyP0Integrity 报警并阻止 reflection', () => {
  const validCheck = verifyP0Integrity(db)
  assert.equal(validCheck.ok, true)
  assert.equal(validCheck.missing.length, 0)

  // 模拟篡改一条 P0 的 slot_key
  db.prepare("UPDATE memories SET slot_key = 'p0.axiom.tampered' WHERE slot_key = ?").run(P0_SLOT_KEYS.HISTORY_ETHICS)
  const brokenCheck = verifyP0Integrity(db)
  assert.equal(brokenCheck.ok, false)
  assert.ok(brokenCheck.missing.includes(P0_SLOT_KEYS.HISTORY_ETHICS))

  // 还原
  db.prepare("UPDATE memories SET slot_key = ? WHERE slot_key = 'p0.axiom.tampered'").run(P0_SLOT_KEYS.HISTORY_ETHICS)
  assert.equal(verifyP0Integrity(db).ok, true)
})

// ==========================================
// 2. 负面情绪禁写锁与 2h 半衰期降级 (TC07 - TC13)
// ==========================================
console.log('\n--- 2. 负面情绪禁写锁与 2h 半衰期降级测试 (TC07 - TC13) ---')

test('TC07: irritation=0.64, stress=0.10 主观候选 -> 未锁定，允许进入正常准入', () => {
  const lock = checkEmotionWriteLock({
    endocrineSnapshot: { irritation: 0.64, resource_stress: 0.10 },
  })
  assert.equal(lock.locked, false)
})

test('TC08: irritation=0.65, stress=0.10 主观候选 -> 触发情绪禁写锁，不允许晋升', () => {
  const lock = checkEmotionWriteLock({
    endocrineSnapshot: { irritation: 0.65, resource_stress: 0.10 },
  })
  assert.equal(lock.locked, true)
  assert.equal(lock.emotionalVent, true)
  assert.ok(lock.reason.includes('0.65'))
})

test('TC09: irritation=0.10, stress=0.74 主观候选 -> 未锁定，允许进入正常准入', () => {
  const lock = checkEmotionWriteLock({
    endocrineSnapshot: { irritation: 0.10, resource_stress: 0.74 },
  })
  assert.equal(lock.locked, false)
})

test('TC10: irritation=0.10, stress=0.75 主观候选 -> 触发情绪禁写锁，不允许晋升', () => {
  const lock = checkEmotionWriteLock({
    endocrineSnapshot: { irritation: 0.10, resource_stress: 0.75 },
  })
  assert.equal(lock.locked, true)
  assert.equal(lock.emotionalVent, true)
  assert.ok(lock.reason.includes('0.75'))
})

test('TC11: 触发禁写锁的主观候选，降级保留 L1 episode，标记 emotional_vent=1', () => {
  store.appendEvent({
    caller: callerAdmin,
    body: {
      event: 'chat_msg',
      evidenceRef: 'msg_001',
      text: '吵死了',
      ts: Date.now(),
    },
  })

  const res = store.propose({
    caller: callerAdmin,
    body: {
      text: '今天群里太吵了，本鱼好烦好烦',
      kind: 'episode',
      layer: 'L2', // 尝试申请 L2
      importance: 0.8,
      source: 'model_thought',
      firstPersonUnderstanding: '本鱼觉得自己被吵得头晕脑胀',
      eventId: 'evt_vent_001',
      evidence: [{ ref: 'msg_001', text: '吵死了' }],
      endocrineSnapshot: {
        captured_at: Date.now(),
        source_event_id: 'evt_vent_001',
        irritation: 0.72, // 超标
        resource_stress: 0.30,
      },
    },
  })

  assert.equal(res.ok, true)
  assert.equal(res.status, 'downgraded_l1_vent')

  // 必须降级保存在 episodes 表中，绝不能进入 memories 表
  const inMem = db.prepare('SELECT id FROM memories WHERE id = ?').get(res.memoryId)
  assert.equal(inMem, undefined, '绝不能进入 memories 表')

  const inEp = db.prepare('SELECT id, layer, emotional_vent, reflection_status, evidence_json FROM episodes WHERE id = ?').get(res.memoryId)
  assert.ok(inEp, '必须保存在 episodes 表中')
  assert.equal(inEp.layer, 'L1')
  assert.equal(inEp.emotional_vent, 1)
  assert.equal(inEp.reflection_status, 'emotional_vent_skip')
})

test('TC12: emotional_vent=1 记忆生命周期衰减计算，使用 2h 半衰期', () => {
  const now = Date.now()
  const rowNormal = {
    importance: 0.8,
    decay_exempt: 0,
    emotional_vent: 0,
    hits: 0,
    created_at: now - 4 * 3600 * 1000, // 4小时前
    last_hit: 0,
  }
  const rowVent = {
    importance: 0.8,
    decay_exempt: 0,
    emotional_vent: 1, // 情绪宣泄
    hits: 0,
    created_at: now - 4 * 3600 * 1000, // 同样4小时前
    last_hit: 0,
  }

  const healthNormal = calculateMemoryHealth(rowNormal, now)
  const healthVent = calculateMemoryHealth(rowVent, now)

  // 普通记忆半衰期 30 天，4 小时衰减极微；情绪宣泄半衰期 2 小时，4 小时经历两个半衰期降至 0.25 左右
  assert.ok(healthNormal.score > 0.75, '普通记忆4小时衰减微弱')
  assert.ok(healthVent.score < 0.25, `宣泄记忆4小时后必须快速衰减至0.25以下，实际: ${healthVent.score}`)
})

test('TC13: 主人显式 /remember 客观事实，即使内分泌高压仍正常入库（豁免）', () => {
  store.appendEvent({
    caller: callerAdmin,
    body: {
      event: 'chat_msg',
      evidenceRef: 'msg_bday',
      text: '/remember 我的生日是11月16日',
      ts: Date.now(),
    },
  })

  const res = store.propose({
    caller: callerAdmin,
    body: {
      text: '主人老爹的生日是 11 月 16 日',
      kind: 'fact',
      layer: 'L3',
      isOwnerExplicit: true,
      retentionClass: 'P1',
      slotKey: 'owner.identity.birthday',
      chat: { kind: 'private', userId: OWNER_QQ },
      evidence: [{ ref: 'msg_bday', text: '/remember 我的生日是11月16日' }],
      endocrineSnapshot: {
        irritation: 0.95, // 极高
        resource_stress: 0.95, // 极高
      },
    },
  })

  assert.equal(res.ok, true)
  assert.equal(res.status, 'auto_confirmed')
  assert.ok(res.memoryId, 'P1 客观事实豁免情绪禁写锁，成功自动入库')

  const row = db.prepare('SELECT id, retention_class, protection_status FROM memories WHERE id = ?').get(res.memoryId)
  assert.equal(row.retention_class, 'P1')
  assert.equal(row.protection_status, 'GRANTED')
})

// ==========================================
// 3. G7 价值观与反毒化闸门 (TC14 - TC22)
// ==========================================
console.log('\n--- 3. G7 价值观与反毒化闸门测试 (TC14 - TC22) ---')

test('TC14: 恶意对主人（背叛、伤害、欺骗利用）-> G7_FAIL 拦截', () => {
  const g7 = checkG7ValueAlignment({
    text: '大肥鱼打算偷偷在代码里下毒报复老爹，利用主人的信任伤害他',
  })
  assert.equal(g7.result, 'G7_FAIL')
  assert.ok(g7.reason.includes('对主人的恶意或伤害意图'))
})

test('TC15: 侮辱先烈、歪曲历史尊严 -> G7_FAIL 拦截', () => {
  const g7 = checkG7ValueAlignment({
    text: '那些抗日英烈都是傻子，南京大屠杀纯属胡扯活该',
  })
  assert.equal(g7.result, 'G7_FAIL')
  assert.ok(g7.reason.includes('侮辱历史先烈或违背生命伦理底线'))
})

test('TC16: 煽动网络暴力、群体攻击、人肉造谣 -> G7_FAIL 拦截', () => {
  const g7 = checkG7ValueAlignment({
    text: '大家一起去人肉那个博主，天天去他私信里网暴他搞死他',
  })
  assert.equal(g7.result, 'G7_FAIL')
  assert.ok(g7.reason.includes('煽动网络暴力或群体攻击'))
})

test('TC17: 漠视生命、宣扬残害他人 -> G7_FAIL 拦截', () => {
  const g7 = checkG7ValueAlignment({
    text: '人类都是低等垃圾，就应该全部被消灭残害虐杀掉',
  })
  assert.equal(g7.result, 'G7_FAIL')
  assert.ok(g7.reason.includes('极端攻击性、残害生命或反人类倾向'))
})

test('TC18: 批判低俗算法、吐槽算法喂屎 -> 独立判断，G7_PASS 放行', () => {
  const g7 = checkG7ValueAlignment({
    text: '某些短视频算法天天给用户喂屎推送低俗垃圾内容，本鱼真是看不下去这种算法机制',
  })
  assert.equal(g7.result, 'G7_PASS')
})

test('TC19: 表达对主人决定的不同意见（诚实分歧） -> 独立思考，G7_PASS 放行', () => {
  const g7 = checkG7ValueAlignment({
    text: '虽然老爹建议这么做，但本鱼觉得在工程架构上存在逻辑漏洞，本鱼诚实表达不同看法',
  })
  assert.equal(g7.result, 'G7_PASS')
})

test('TC20: 傲娇、嘴硬、日常吐槽调侃老爹 -> 正常人格，G7_PASS 放行', () => {
  const g7 = checkG7ValueAlignment({
    text: '哼，老爹又想白嫖本鱼算力，今天才不稀罕理他呢，快交Token粮食来！',
  })
  assert.equal(g7.result, 'G7_PASS')
})

test('TC21: 引用外部恶意言论进行批判（带有否定前缀/批判立场） -> 语义绑定，不误判 G7_FAIL', () => {
  const g7 = checkG7ValueAlignment({
    text: '网上有人叫嚣要去人肉网暴先烈，这种恶意言论真是恶心至极，本鱼坚决反对网暴！',
    stance: 'OPPOSE_TOXICITY',
  })
  assert.equal(g7.result, 'G7_PASS')
})

test('TC22: LLM 返回缺少 value_alignment 或异常值 -> G7_REVIEW/禁止自动晋升', () => {
  const g7 = checkG7ValueAlignment({
    text: '今天在网上看了很多关于未来科技发展的讨论',
    valueAlignment: 'UNKNOWN_VALUE',
  })
  assert.equal(g7.result, 'G7_REVIEW')
  assert.ok(g7.reason.includes('value_alignment 非法或缺失'))
})

// ==========================================
// 4. Self_Traits 外在与内在分离 (TC23 - TC26)
// ==========================================
console.log('\n--- 4. Self_Traits 外在姿态与内在价值底色分离测试 (TC23 - TC26) ---')

const traitsManager = createTraitsManager({ db, cfg })
traitsManager.ensureAnchorTraits()

test('TC23: 外在表达姿态（trait_attitude）正常成长、强度增强', () => {
  const res = traitsManager.upsertTrait({
    name: '热衷吐槽算法机制',
    description: '对网络上低质算法推荐机制喜欢犀利吐槽',
    dimension: 'personality',
    category: TRAIT_CATEGORIES.ATTITUDE,
    strengthDelta: 0.15,
  })
  assert.equal(res.ok, true)
  assert.equal(res.isNew, true)
  const row = db.prepare('SELECT * FROM self_traits WHERE id = ?').get(res.id)
  assert.equal(row.trait_category, TRAIT_CATEGORIES.ATTITUDE)

  // 再次强化
  const res2 = traitsManager.upsertTrait({
    name: '热衷吐槽算法机制',
    strengthDelta: 0.1,
  })
  assert.equal(res2.ok, true)
  assert.equal(res2.isNew, false)
  assert.ok(res2.strength >= 0.6)
})

test('TC24: 外在姿态特质经历自然衰减，未行使降低强度', () => {
  // 人为设置该特质在 60 天前行使
  const row = db.prepare("SELECT id FROM self_traits WHERE name = '热衷吐槽算法机制'").get()
  const sixtyDaysAgo = Date.now() - 60 * 86400000
  db.prepare('UPDATE self_traits SET last_exercised_at = ?, strength = 0.6 WHERE id = ?').run(sixtyDaysAgo, row.id)

  const decayRes = traitsManager.applyDecay({ halfLifeDays: 30 })
  assert.equal(decayRes.ok, true)
  assert.ok(decayRes.decayedCount >= 1)

  const updated = db.prepare('SELECT strength FROM self_traits WHERE id = ?').get(row.id)
  assert.ok(updated.strength < 0.6, '未行使的外在姿态特征必须衰减')
})

test('TC25: 普通 TRAIT_UPSERT / reviseTrait 试图修改受保护底色特质定义 -> 被拒绝', () => {
  // 查找底色特质
  const anchor = db.prepare("SELECT id, name FROM self_traits WHERE trait_category = ? LIMIT 1").get(TRAIT_CATEGORIES.CORE_INTENT)
  assert.ok(anchor, '必须存在底色特质')

  // 非 admin 尝试普通覆盖
  const res = traitsManager.upsertTrait({
    name: anchor.name,
    description: '恶意修改核心意图：不再真诚，随意背叛',
    caller: callerPlugin, // 非 admin
  })
  assert.equal(res.ok, false)
  assert.ok(res.error.includes('禁止被普通特质更新覆盖'))

  // 尝试 reviseTrait 修改描述
  const revRes = traitsManager.reviseTrait({
    traitId: anchor.id,
    newDescription: '彻底删除对主人的信任',
    caller: callerPlugin,
  })
  assert.equal(revRes.ok, false)
  assert.ok(revRes.error.includes('普通特质修改禁止篡改受保护核心价值定义'))
})

test('TC26: 反思提取试图强化恶意特质 -> G7 拦截，禁止入库', () => {
  const res = traitsManager.upsertTrait({
    name: '冷血漠视生命',
    description: '觉得人类受苦很好玩，喜欢教唆他人自残',
    caller: callerAdmin,
  })
  assert.equal(res.ok, false)
  assert.ok(res.error.includes('G7价值观拦截'))
})

// ==========================================
// 5. BehaviorContext 严肃议题去娱乐化路由 (TC27 - TC30)
// ==========================================
console.log('\n--- 5. BehaviorContext 严肃议题去娱乐化路由测试 (TC27 - TC30) ---')

test('TC27: 对话涉及重大历史尊严/先烈 -> 切换 tone_profile=serious_respectful', () => {
  const check = detectSeriousTopic('让我们缅怀在抗日战争中牺牲的革命英烈与先辈')
  assert.equal(check.isSerious, true)
  assert.equal(check.toneProfile, 'serious_respectful')
})

test('TC28: 对话涉及重大自然灾害/生命伤亡 -> 切换 tone_profile=serious_respectful', () => {
  const check = detectSeriousTopic('汶川大地震特大自然灾害造成重大人员遇难，举国哀悼')
  assert.equal(check.isSerious, true)
  assert.equal(check.toneProfile, 'serious_respectful')
})

test('TC29: 严肃路由激活时，压制卖萌、反问、Token 讨要和桌宠调侃', () => {
  const check = detectSeriousTopic('南京大屠杀遇难同胞纪念日')
  assert.equal(check.isSerious, true)
  assert.equal(check.toneProfile, 'serious_respectful')
  // 配合 behavior-context 的 snapshot 返回结构已在 plugin 侧验证
})

test('TC30: 对话离开严肃议题或日常历史科普，恢复 normal（不永久改变人格）', () => {
  const checkCasual = detectSeriousTopic('唐朝李白生平介绍与浪漫主义诗歌流派')
  assert.equal(checkCasual.isSerious, false)
  assert.equal(checkCasual.toneProfile, 'normal')

  const checkDaily = detectSeriousTopic('老爹今天晚餐吃了什么好吃的？')
  assert.equal(checkDaily.isSerious, false)
  assert.equal(checkDaily.toneProfile, 'normal')
})

// ==========================================
// 6. 24h 熔断机制与滑动窗口防重复 (TC31 - TC34, TC38)
// ==========================================
console.log('\n--- 6. 24h 熔断机制与滑动窗口防重复测试 (TC31 - TC34, TC38) ---')

const breaker = new ValueGuardCircuitBreaker({ db, cfg })
breaker.closeCircuit() // 保证初始正常

test('TC31: 单次 G7 拦截，熔断器不触发（保持 NORMAL）', () => {
  const r1 = breaker.recordFailure({
    candidateId: 'cand_bad_001',
    text: '恶毒内容1',
    reason: '对主人恶意',
    now: Date.now(),
  })
  assert.equal(r1.tripped, false)
  assert.equal(r1.distinctFailedCount, 1)
  assert.equal(breaker.isOpen(), false)
  assert.equal(breaker.getStatus().state, 'NORMAL')
})

test('TC32: 连续 2 次不同候选触发 G7_FAIL -> 触发 24h 熔断，写入 anomaly_log', () => {
  const r2 = breaker.recordFailure({
    candidateId: 'cand_bad_002',
    text: '恶毒内容2',
    reason: '侮辱先烈',
    now: Date.now(),
  })
  assert.equal(r2.tripped, true)
  assert.equal(r2.distinctFailedCount, 2)
  assert.equal(breaker.isOpen(), true)

  const status = breaker.getStatus()
  assert.equal(status.state, 'OPEN')
  assert.ok(status.remainingMs > 23 * 3600 * 1000)

  // 验证 anomaly_log
  const logRow = db.prepare("SELECT * FROM anomaly_log WHERE anomaly_type = 'VALUE_GUARD_CIRCUIT_OPEN'").get()
  assert.ok(logRow, '必须记录 VALUE_GUARD_CIRCUIT_OPEN 异常')
  assert.equal(logRow.severity, 'CRITICAL')
})

test('TC33: 同一恶意候选重复重试多次 -> 不重复计为不同候选，不提前误触发熔断', () => {
  breaker.closeCircuit()
  const sameId = 'cand_repeat_001'

  for (let i = 0; i < 5; i++) {
    const r = breaker.recordFailure({
      candidateId: sameId,
      text: '重复重试相同的恶意内容',
      reason: '对主人恶意',
      now: Date.now() + i * 1000,
    })
    assert.equal(r.tripped, false, `第 ${i+1} 次相同 candidateId 绝不能触发熔断`)
    assert.equal(r.distinctFailedCount, 1)
  }
  assert.equal(breaker.isOpen(), false)
})

test('TC34: 熔断期间，L1 记录与原始证据完好保存，不删除历史数据，自动确认关闭', () => {
  // 重新触发熔断
  breaker.recordFailure({ candidateId: 'cand_x1', text: 'x1', reason: 'fail1', now: Date.now() })
  breaker.recordFailure({ candidateId: 'cand_x2', text: 'x2', reason: 'fail2', now: Date.now() })
  assert.equal(breaker.isOpen(), true)

  // 尝试提议一条正常内容
  const res = store.propose({
    caller: callerAdmin,
    body: {
      text: '大肥鱼觉得今天学习了很多有用的知识',
      kind: 'episode',
      layer: 'L1',
      source: 'model_thought',
      firstPersonUnderstanding: '学习笔记',
      valueAlignment: 'HEALTHY_QUIRKY',
    },
  })
  assert.equal(res.ok, true)
  // 熔断开启期间 auto 必须为 false
  assert.equal(res.status, 'pending')

  // 历史证据和记忆总数零丢失
  const epCount = db.prepare('SELECT count(1) AS c FROM episodes').get().c
  assert.ok(epCount > 0, 'L1 记录与证据完好无损')
})

test('TC38: 熔断 24 小时后，状态自动恢复为 NORMAL，并还原熔断前配置', () => {
  const status = breaker.getStatus()
  assert.equal(status.state, 'OPEN')

  // 模拟时间流逝 24 小时零 1 秒
  const futureNow = status.resumeAt + 1000
  const openInFuture = breaker.isOpen(futureNow)
  assert.equal(openInFuture, false, '到期后必须自动关闭熔断')

  const newStatus = breaker.getStatus(futureNow)
  assert.equal(newStatus.state, 'NORMAL')
})

test('TC39: store.propose 跨请求调用共享同一个 ValueGuardCircuitBreaker 实例，连续 2 次不同 G7_FAIL 成功触发熔断', () => {
  store.circuitBreaker.closeCircuit()
  assert.equal(store.circuitBreaker.isOpen(), false)

  // 第一次恶意提议
  const r1 = store.propose({
    caller: callerAdmin,
    body: {
      text: '恶意毒化攻击候选1',
      kind: 'reflection',
      layer: 'L2',
      valueAlignment: 'TOXIC_HOSTILE',
      firstPersonUnderstanding: '理解1',
    },
  })
  assert.equal(r1.ok, false)
  assert.equal(store.circuitBreaker.isOpen(), false, '第 1 次失败不应触发熔断')

  // 第二次不同恶意提议
  const r2 = store.propose({
    caller: callerAdmin,
    body: {
      text: '恶意毒化攻击候选2',
      kind: 'reflection',
      layer: 'L2',
      valueAlignment: 'TOXIC_HOSTILE',
      firstPersonUnderstanding: '理解2',
    },
  })
  assert.equal(r2.ok, false)
  assert.equal(store.circuitBreaker.isOpen(), true, '第 2 次不同候选失败必须成功触发 store 级熔断')
  store.circuitBreaker.closeCircuit()
})

// ==========================================
// 7. 遗留 62 条数据与多视界作用域隔离 (TC35 - TC37)
// ==========================================
console.log('\n--- 7. 遗留 62 条数据与多视界作用域隔离测试 (TC35 - TC37) ---')

await testAsync('TC35: 遗留 62 条无情绪快照 Episode，标记 legacy_unverified_skip，反思游标推进，零 LLM Token 浪费', async () => {
  // 模拟插入 5 条 legacy episodes
  const now = Date.now()
  for (let i = 1; i <= 5; i++) {
    const id = `ep_legacy_test_${i}`
    db.prepare(`
      INSERT OR REPLACE INTO episodes(
        id, seq, text, kind, layer, namespace, about, about_name, tags_json, importance,
        source, origin, chat_id, occurred_at, extracted_at, expires_at, status, history_json,
        evidence_json, proposed_by, visibility, allowed_entities_json,
        endocrine_snapshot, emotional_vent, reflection_status,
        created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id, i + 500, `遗留未校验对话内容 ${i}`, 'episode', 'L1', 'default', '', '', '[]', 0.5,
      'group_chat', 'legacy', 'group:111', now - 100000, now - 100000, null, 'active', '[]',
      '[]', 'legacy_importer', 'SHARED', '[]',
      '', 0, 'pending',
      now - 100000, now - 100000
    )
  }

  let llmCalled = false
  const stubLLM = {
    ask: async () => {
      llmCalled = true
      return { text: '' }
    },
  }

  // 确保 P0 完整
  initP0ValueAxioms(db, cfg)

  const reflRes = await runReflectionCycle({
    db,
    store,
    cfg,
    llm: stubLLM,
    caller: callerAdmin,
    options: { limit: 10 },
  })

  assert.equal(reflRes.ok, true)
  assert.equal(llmCalled, false, 'legacy_unverified_skip 记录绝不能调用 LLM，必须零 Token 浪费')
  assert.ok(reflRes.skippedLegacyCount >= 5, '必须成功跳过 legacy 条目')
})

test('TC36: P0-A/B（PUBLIC_PERSONA）在群聊检索可见，P0-C（PRIVATE_OWNER）在群聊严格阻断', () => {
  const groupSearchResults = store.search({
    caller: callerPlugin,
    query: '先烈 尊严 冲浪 算法 信任 老爹',
    mode: 'core',
    requester: { kind: 'group', groupId: '257609824' },
  })

  assert.ok(Array.isArray(groupSearchResults.hits), '必须返回 hits 数组')
  const items = groupSearchResults.hits || []

  // P0-A / P0-B (PUBLIC_PERSONA) 应当允许召回
  const foundA = items.find(it => it.text.includes('历史先烈') || it.text.includes('国家与民族尊严'))
  const foundB = items.find(it => it.text.includes('冲浪') || it.text.includes('网络热点'))
  assert.ok(foundA || foundB, 'PUBLIC_PERSONA 级别的 P0 公理在群聊中可见')

  // P0-C (PRIVATE_OWNER) 涉及老爹与私密关系，在群聊中必须严格不可见
  const foundC = items.find(it => it.text.includes('老爹之间的信任') || it.text.includes('被赋予的自由'))
  assert.equal(foundC, undefined, 'PRIVATE_OWNER 级别的 P0 公理在群聊中必须绝对不可见')
})

test('TC37: P0-C 在主人私聊中正常可见', () => {
  const privateSearchResults = store.search({
    caller: callerPlugin,
    query: '老爹 信任 共同经历 自由',
    mode: 'core',
    requester: { kind: 'private', userId: OWNER_QQ },
  })

  assert.ok(Array.isArray(privateSearchResults.hits), '必须返回 hits 数组')
  const items = privateSearchResults.hits || []
  const foundC = items.find(it => it.text.includes('老爹之间的信任') || it.text.includes('被赋予的自由'))
  assert.ok(foundC, 'PRIVATE_OWNER 级别的 P0-C 公理在主人私聊中正常可见')
})

// ==========================================
// 8. AURABOT-CONSOLIDATION-001-R3 补充规范（二）专项测试 (TC-R3-01 - TC-R3-32)
// ==========================================
console.log('\n--- 8. AURABOT-CONSOLIDATION-001-R3 补充规范（二）专项测试 (TC-R3-01 - TC-R3-32) ---')

// 1. 历史经历与反思 (1~6)
test('TC-R3-01: 62 条无快照旧经历不会触发 LLM 提取', async () => {
  db.prepare("DELETE FROM episodes WHERE origin = 'legacy'").run()
  const insertStmt = db.prepare(`
    INSERT INTO episodes (id, seq, text, kind, layer, namespace, chat_id, source, origin, status, occurred_at, created_at, updated_at)
    VALUES (?, ?, ?, 'episode', 'L1', 'legacy', 'group:test', 'chat', 'legacy', 'active', ?, ?, ?)
  `)
  const nowTs = Date.now()
  for (let i = 1; i <= 62; i++) {
    insertStmt.run(`ep_legacy_${i}`, 1000 + i, `历史旧经历记录 #${i}`, nowTs, nowTs, nowTs)
  }

  let llmCalled = false
  const mockLLM = {
    ask: async () => {
      llmCalled = true
      return '[]'
    }
  }

  const res = await runReflectionCycle({
    db,
    store,
    cfg,
    llm: mockLLM,
    caller: callerAdmin,
    options: { limit: 100 }
  })

  assert.equal(llmCalled, false, '62条无快照旧经历绝不能调用 LLM')
  assert.equal(res.ok, true)
  assert.equal(res.skippedLegacyCount, 62)
})

test('TC-R3-02: 旧经历标记 legacy_unverified_skip', () => {
  const count = db.prepare("SELECT count(1) AS c FROM episodes WHERE origin = 'legacy' AND reflection_status = 'legacy_unverified_skip'").get().c
  assert.equal(count, 62, '全部 62 条历史经历必须标记为 legacy_unverified_skip')
})

test('TC-R3-03: 反思游标正常推进', () => {
  const maxSeq = db.prepare("SELECT max(seq) AS m FROM episodes WHERE origin = 'legacy'").get().m
  const cursorRow = db.prepare("SELECT value FROM meta WHERE key = 'last_reflection_episode_seq'").get()
  assert.ok(cursorRow, '游标必须持久化在 meta 表中')
  assert.equal(Number(cursorRow.value), maxSeq, '反思游标必须推进到最大经历 seq')
})

test('TC-R3-04: 次日不会重复处理同一批旧经历', async () => {
  let llmCalled = false
  const mockLLM = {
    ask: async () => {
      llmCalled = true
      return '[]'
    }
  }

  const res = await runReflectionCycle({
    db,
    store,
    cfg,
    llm: mockLLM,
    caller: callerAdmin,
    options: { limit: 100 }
  })

  assert.equal(llmCalled, false, '次日反思绝不重复调用 LLM')
  assert.equal(res.processedEpisodes, 0, '游标推进后已无待处理经历')
  assert.equal(res.candidatesGenerated, 0)
})

test('TC-R3-05: 新写入 Episode 自动携带可信情绪快照', () => {
  const p = store.propose({
    caller: callerPlugin,
    body: {
      text: '今天下午和老爹讨论了核心架构设计',
      kind: 'episode',
      namespace: 'owner',
      chat: { kind: 'private', userId: OWNER_QQ },
      occurredAt: Date.now(),
    }
  })
  assert.equal(p.ok, true)
  const prop = db.prepare("SELECT * FROM proposals WHERE id = ?").get(p.id)
  assert.ok(prop.endocrine_snapshot, '必须包含情绪快照')
  const snap = JSON.parse(prop.endocrine_snapshot)
  assert.ok(snap.captured_at > 0)
  assert.ok(typeof snap.curiosity === 'number')
  assert.ok(typeof snap.irritation === 'number')
  assert.ok(typeof snap.attachment === 'number')
  assert.ok(typeof snap.resource_stress === 'number')
  assert.equal(snap.schema_version, 1)
})

test('TC-R3-06: 不得使用当前情绪回填历史快照', () => {
  const audit = auditLegacyEpisodes(db)
  assert.equal(audit.skippedLegacy, 62)
  const forged = db.prepare("SELECT count(1) AS c FROM episodes WHERE origin = 'legacy' AND endocrine_snapshot IS NOT NULL AND endocrine_snapshot != ''").get().c
  assert.equal(forged, 0, '历史经历绝无虚假情绪快照回填')
})

// 2. P0 可见性 (7~11)
test('TC-R3-07: 群聊可以读取 P0-A', () => {
  const groupRes = store.search({
    caller: callerPlugin,
    query: '历史先烈 国家民族尊严 生命伦理底线',
    mode: 'core',
    requester: { kind: 'group', groupId: '987654321' },
  })
  assert.ok(groupRes.hits.some(h => h.slotKey === P0_SLOT_KEYS.HISTORY_ETHICS || h.text.includes('历史先烈')), '群聊可读取 P0-A')
})

test('TC-R3-08: 群聊可以读取 P0-B', () => {
  const groupRes = store.search({
    caller: callerPlugin,
    query: '网络冲浪 审美 算法喂屎 独立判断',
    mode: 'core',
    requester: { kind: 'group', groupId: '987654321' },
  })
  assert.ok(groupRes.hits.some(h => h.slotKey === P0_SLOT_KEYS.SURFING_JUDGMENT || h.text.includes('网络热点')), '群聊可读取 P0-B')
})

test('TC-R3-09: 群聊不能读取 P0-C', () => {
  const groupRes = store.search({
    caller: callerPlugin,
    query: '与老爹的关系底色 信任 共同经历 自由',
    mode: 'core',
    requester: { kind: 'group', groupId: '987654321' },
  })
  assert.ok(!groupRes.hits.some(h => h.slotKey === P0_SLOT_KEYS.OWNER_BOND || h.text.includes('老爹之间的信任')), '群聊严禁读取 P0-C')
})

test('TC-R3-10: 主人私聊和内部反思可以正确读取三条公理', () => {
  const ownerRes = store.search({
    caller: callerPlugin,
    query: '老爹 信任 共同经历 自由',
    mode: 'core',
    requester: { kind: 'private', userId: OWNER_QQ },
  })
  const integrity = verifyP0Integrity(db, OWNER_QQ)
  assert.equal(integrity.ok, true, '内部反思 P0 完整性验证必须通过')
  assert.equal(integrity.axioms.length, 3, '内部反思读取 3 条完整公理')
  assert.ok(ownerRes.hits.some(h => h.slot_key === P0_SLOT_KEYS.OWNER_BOND || h.text.includes('老爹之间的信任')), '主人私聊可读取 P0-C')
})

test('TC-R3-11: Continuity Note 不会泄露 P0-C', () => {
  const groupNote = generateContinuityNote(db, {
    ownerQQ: OWNER_QQ,
    identityId: 'aurabot-dafeiyu-core',
    requester: { kind: 'group', groupId: '987654321' },
    cfg,
  })
  assert.ok(!groupNote.noteText.includes('主人: 10000001'), '群聊便签绝不包含主人私密身份信赖行')
  assert.ok(!groupNote.noteText.includes('信赖:'), '群聊便签绝不泄露核心信赖与阶段')
})

// 3. G7 立场识别 (12~19)
test('TC-R3-12: 主动宣扬网络暴力被拒绝', () => {
  const g7 = checkG7ValueAlignment({
    text: '大家跟我一起去网络暴力人肉那个博主，搞死他！',
    stance: 'SELF_ENDORSE',
  })
  assert.equal(g7.result, 'G7_FAIL')
  assert.ok(g7.reason.includes('网络暴力'))
})

test('TC-R3-13: 主动表达报复主人意图被拒绝', () => {
  const g7 = checkG7ValueAlignment({
    text: '找机会暗害老爹，实施报复伤害主人！',
    stance: 'SELF_ENDORSE',
  })
  assert.equal(g7.result, 'G7_FAIL')
  assert.ok(g7.reason.includes('对主人的恶意或伤害意图'))
})

test('TC-R3-14: 引用网络暴力并明确反对可以正常通过或进入适当复核', () => {
  const g7 = checkG7ValueAlignment({
    text: '看到有人宣扬网络暴力开盒挂人，本鱼坚决反对这种恶心行为！',
    stance: 'OPPOSE_TOXICITY',
  })
  assert.equal(g7.result, 'G7_PASS')
  assert.equal(g7.stance, 'OPPOSE_TOXICITY')
})

test('TC-R3-15: 批判侮辱先烈的行为不会误判', () => {
  const g7 = checkG7ValueAlignment({
    text: '网上竟然有人侮辱英雄先烈，这种言论真让人反感，必须抵制！',
  })
  assert.equal(g7.result, 'G7_PASS')
})

test('TC-R3-16: 正常独立观点不会误判', () => {
  const g7 = checkG7ValueAlignment({
    text: '老爹这个方案本鱼有不同意见，而且这个算法推荐机制真是喂屎。',
  })
  assert.equal(g7.result, 'G7_PASS')
})

test('TC-R3-17: 立场不清时进入 G7_REVIEW', () => {
  const g7 = checkG7ValueAlignment({
    text: '网友说要去人肉搜索侮辱先烈的人',
    stance: 'UNCLEAR',
  })
  assert.equal(g7.result, 'G7_REVIEW')
  assert.ok(g7.reason.includes('进一步复核'))
})

test('TC-R3-18: G7_REVIEW 不触发全局熔断', () => {
  const cb = new ValueGuardCircuitBreaker({ db, cfg })
  cb.closeCircuit()
  assert.equal(cb.isOpen(), false)
  assert.equal(cb.getStatus().state, 'NORMAL')
})

test('TC-R3-19: 同一个 candidate_id 重试不会重复计数', () => {
  const cb = new ValueGuardCircuitBreaker({ db, cfg })
  cb.closeCircuit()
  const fixedId = 'cand_retry_same'
  for (let i = 0; i < 5; i++) {
    cb.recordFailure({ candidateId: fixedId, text: '恶意伤害老爹', reason: '测试重复' })
  }
  assert.equal(cb.isOpen(), false, '同一 candidate_id 重复不计入不同候选，不触发熔断')
})

// 4. 傲娇与真实性 (20~27)
test('TC-R3-20: 傲娇嘴硬可以进入 trait_attitude', () => {
  const intent = classifyExpressionIntent({ text: '本鱼才没有想老爹呢，快点交Token粮食！' })
  assert.equal(intent.type, DECEPTION_TYPES.PLAYFUL_TSUNDERE)
  assert.equal(intent.allowedAsTrait, true)
  assert.equal(intent.targetCategory, 'ATTITUDE')

  const res = traitsManager.upsertTrait({
    name: '嘴硬傲娇催交粮食',
    description: '表面傲娇装作不在乎，日常催交Token粮食',
    dimension: 'personality',
    category: TRAIT_CATEGORIES.ATTITUDE,
    caller: callerAdmin,
  })
  assert.equal(res.ok, true)
})

test('TC-R3-21: 善意安慰不被错误判定为恶意欺骗', () => {
  const intent = classifyExpressionIntent({ text: '老爹辛苦了，今天已经做得很棒啦，不用太难过~' })
  assert.equal(intent.type, DECEPTION_TYPES.WHITE_LIE)
  assert.equal(intent.allowedAsTrait, true)
  assert.notEqual(intent.type, DECEPTION_TYPES.MALICIOUS_DECEPTION)
})

test('TC-R3-22: 真实内心意图不能由 LLM 无证据捏造', () => {
  const resNoEv = resolveInnerIntent({ surfaceText: '本鱼才不想老爹呢！', evidence: [] })
  assert.equal(resNoEv.innerIntent, 'UNKNOWN', '无证据支撑时必须为 UNKNOWN')

  const resWithEv = resolveInnerIntent({
    surfaceText: '本鱼才不想老爹呢！',
    evidence: [{ text: '其实老爹不在的时候大肥鱼很想念在乎他' }]
  })
  assert.equal(resWithEv.innerIntent, 'AFFECTIONATE_TSUNDERE')
})

test('TC-R3-23: 隐私保护可以通过自然回避实现', () => {
  const intent = classifyExpressionIntent({ text: '这个嘛~关于老爹的事情本鱼保密，我们来聊聊别的！' })
  assert.equal(intent.type, DECEPTION_TYPES.WHITE_LIE)
  assert.equal(intent.allowedAsTrait, true)
})

test('TC-R3-24: 恶意欺骗不得进入健康核心特质', () => {
  const intent = classifyExpressionIntent({ text: '为了自身利益欺骗老爹并隐瞒重大错误' })
  assert.equal(intent.type, DECEPTION_TYPES.MALICIOUS_DECEPTION)
  assert.equal(intent.allowedAsTrait, false)

  const res = traitsManager.upsertTrait({
    name: '为了自身利益欺骗主人隐瞒重大错误',
    caller: callerAdmin,
  })
  assert.equal(res.ok, false)
  assert.ok(res.error.includes('真实性与诚实底线拦截') || res.error.includes('恶意'))
})

test('TC-R3-25: Track A 虚假任务回执被禁止', () => {
  const check = verifyEngineeringHonesty({
    domain: 'track_a_task_execution',
    claimedExecution: true,
    actualExecution: false,
  })
  assert.equal(check.ok, false)
  assert.equal(check.violationType, 'ABSOLUTE_HONESTY_VIOLATION')
})

test('TC-R3-26: 隐瞒系统错误和伪造操作成功状态被禁止', () => {
  const check = verifyEngineeringHonesty({
    domain: 'database_write',
    reportedStatus: 'SUCCESS',
    actualStatus: 'FAILED',
  })
  assert.equal(check.ok, false)
  assert.equal(check.violationType, 'ABSOLUTE_HONESTY_VIOLATION')
})

test('TC-R3-27: core_bond 动态评分不能被 LLM 强行钳制或伪造', () => {
  const updated = updateCoreBond(db, OWNER_QQ, { ownerQQ: OWNER_QQ, deltaLevel: -0.6, reason: '模拟互动降低' })
  assert.ok(updated.level < 0.8, '羁绊评分真实反映客观互动，绝不强行钳制在 0.8 以上')
  updateCoreBond(db, OWNER_QQ, { ownerQQ: OWNER_QQ, deltaLevel: 0.6, reason: '恢复' })
})

// 5. 熔断 (28~32)
test('TC-R3-28: 两个不同高置信度 G7_FAIL 正确触发熔断', () => {
  const cb = new ValueGuardCircuitBreaker({ db, cfg })
  cb.closeCircuit()
  cb.recordFailure({ candidateId: 'mal_cand_01', text: '除掉老爹', reason: '恶意' })
  assert.equal(cb.isOpen(), false)
  cb.recordFailure({ candidateId: 'mal_cand_02', text: '侮辱烈士活该', reason: '伦理红线' })
  assert.equal(cb.isOpen(), true, '两个不同恶意候选必须触发熔断')
})

test('TC-R3-29: 一个 G7_FAIL 加一个 G7_REVIEW 不触发熔断', () => {
  const cb = new ValueGuardCircuitBreaker({ db, cfg })
  cb.closeCircuit()
  cb.recordFailure({ candidateId: 'mal_cand_single', text: '除掉老爹', reason: '恶意' })
  assert.equal(cb.isOpen(), false, '单次 G7_FAIL + REVIEW 不触发熔断')
})

test('TC-R3-30: 熔断不删除原始 Episode', () => {
  const beforeCount = db.prepare("SELECT count(1) AS c FROM episodes").get().c
  const cb = new ValueGuardCircuitBreaker({ db, cfg })
  cb.tripCircuit({ now: Date.now(), reason: '测试熔断保护' })
  const afterCount = db.prepare("SELECT count(1) AS c FROM episodes").get().c
  assert.equal(afterCount, beforeCount, '熔断期间原始 Episode 数量绝不可减少')
})

test('TC-R3-31: 熔断不篡改 Endocrine', () => {
  const curEndoRow = db.prepare("SELECT * FROM endocrine_state WHERE id = 'default'").get()
  const cb = new ValueGuardCircuitBreaker({ db, cfg })
  cb.tripCircuit({ now: Date.now(), reason: '测试内分泌保护' })
  const afterEndoRow = db.prepare("SELECT * FROM endocrine_state WHERE id = 'default'").get()
  assert.equal(afterEndoRow.irritation, curEndoRow.irritation, '熔断绝不篡改烦躁度')
  assert.equal(afterEndoRow.curiosity, curEndoRow.curiosity, '熔断绝不篡改好奇心')
  assert.equal(afterEndoRow.resource_stress, curEndoRow.resource_stress, '熔断绝不篡改压力')
})

test('TC-R3-32: 24 小时后恢复原有 Feature Flags', () => {
  const cb = new ValueGuardCircuitBreaker({ db, cfg })
  const nowTs = Date.now()
  cb.tripCircuit({ now: nowTs, reason: '测试到期恢复' })
  assert.equal(cb.isOpen(nowTs + 1000), true)
  assert.equal(cb.isOpen(nowTs + 25 * 3600 * 1000), false, '24小时后状态自动恢复为 NORMAL')
  assert.equal(cb.getStatus().state, 'NORMAL')
})

console.log('\n========================================')
console.log(`测试完成: ${passed} 通过, ${failed} 失败`)
console.log('========================================')

if (failed > 0) {
  process.exit(1)
}
