// M5 隐私硬隔离测试套件（代码级访问控制与可见性隔离）
// 覆盖：PRIVATE_OWNER / SHARED / PUBLIC、跨身份越权防御、降级拦截、连续性便签隐私保护
import { tempStore, ok, eq, section, finish } from './helpers.mjs'
import { VISIBILITY, checkPrivacyAccess, checkVisibilityDowngrade } from '../src/policy.js'
import { generateContinuityNote, createPact, updateCoreBond } from '../src/continuity.js'

const NAME = 'test-privacy'
const { store, db, cfg, cleanup } = tempStore({ withData: false })
cfg.relationshipWhitelist = ['10000001', '20000002']
const now = Date.now()

const adminCaller = { name: 'admin', base: 'admin', perms: new Set(['*']) }
const channelCaller = { name: 'qq-plugin', base: 'channel', perms: new Set(['search', 'propose', 'update']) }

const owner = { userId: '10000001', kind: 'private' }
const friend = { userId: '20000002', kind: 'private' }
const stranger = { userId: '9999999999', kind: 'private' }
const groupA = { groupId: '1020668611', userId: '5555555', kind: 'group' }
const groupB = { groupId: '9876543210', userId: '6666666', kind: 'group' }
const anonymous = { userId: null, kind: 'unknown' }

// 预置证据
const addEv = (id, ref, text) => {
  db.prepare('INSERT OR IGNORE INTO evidence(id, kind, ref, chat_id, speaker, text, occurred_at, captured_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(id, 'chatline', ref, 'private:10000001', 'peer', text, now, now)
}
addEv('ev_priv_01', 'priv#1', '主人说：这是绝密商业计划和技术架构')
addEv('ev_priv_02', 'priv#2', '群友讨论明天去吃火锅')
addEv('ev_priv_03', 'priv#3', '百科知识：大熊猫主要以竹子为食')

section('1. 记录级可见性入库与检索隔离')
{
  // 1.1 PRIVATE_OWNER 记忆
  const p1 = store.propose({
    caller: adminCaller,
    body: {
      text: '大肥鱼与主人的绝密技术架构与服务器密钥',
      kind: 'fact',
      layer: 'L3',
      namespace: 'owner',
      chat: { kind: 'private', userId: '10000001' },
      visibility: VISIBILITY.PRIVATE_OWNER,
      evidence: [{ ref: 'priv#1', ts: now }],
    },
  })
  store.confirm({ caller: adminCaller, body: { id: p1.id, decision: 'APPROVE_NEW' } })

  // 1.2 SHARED 记忆（仅限熟人与群组 A）
  const p2 = store.propose({
    caller: adminCaller,
    body: {
      text: '群组内部约定的下周六聚会吃火锅安排',
      kind: 'fact',
      layer: 'L3',
      namespace: 'group:1020668611',
      chat: { kind: 'group', groupId: '1020668611' },
      visibility: VISIBILITY.SHARED,
      allowedEntities: ['20000002', 'group:1020668611', '1020668611'],
      evidence: [{ ref: 'priv#2', ts: now }],
    },
  })
  store.confirm({ caller: adminCaller, body: { id: p2.id, decision: 'APPROVE_NEW' } })

  // 1.3 PUBLIC 记忆
  const p3 = store.propose({
    caller: adminCaller,
    body: {
      text: '公开自然常识：大熊猫是国家一级保护动物',
      kind: 'fact',
      layer: 'L3',
      namespace: 'knowledge',
      visibility: VISIBILITY.PUBLIC,
      evidence: [{ ref: 'priv#3', ts: now }],
    },
  })
  store.confirm({ caller: adminCaller, body: { id: p3.id, decision: 'APPROVE_NEW' } })

  // 验证主人访问权限：全量可读
  const resOwner = store.search({
    caller: channelCaller,
    query: '架构 火锅 大熊猫',
    mode: 'core',
    requester: owner,
  })
  ok(resOwner.hits.some((h) => h.text.includes('绝密技术架构')), '主人可读 PRIVATE_OWNER 记忆')
  ok(resOwner.hits.some((h) => h.text.includes('火锅')), '主人可读 SHARED 记忆')
  ok(resOwner.hits.some((h) => h.text.includes('大熊猫')), '主人可读 PUBLIC 记忆')

  // 验证熟人访问权限：不能读 PRIVATE_OWNER，可读授权的 SHARED 与 PUBLIC
  const resFriend = store.search({
    caller: channelCaller,
    query: '架构 火锅 大熊猫',
    mode: 'core',
    requester: friend,
  })
  ok(!resFriend.hits.some((h) => h.text.includes('绝密技术架构')), '★熟人严禁访问 PRIVATE_OWNER')
  ok(resFriend.hits.some((h) => h.text.includes('火锅')), '熟人在白名单内，可读 SHARED 记忆')
  ok(resFriend.hits.some((h) => h.text.includes('大熊猫')), '熟人可读 PUBLIC 记忆')

  // 验证群组 A 访问权限：可读本群 SHARED
  const resGroupA = store.search({
    caller: channelCaller,
    query: '架构 火锅 大熊猫',
    mode: 'core',
    requester: groupA,
  })
  ok(!resGroupA.hits.some((h) => h.text.includes('绝密技术架构')), '群组严禁访问主人 PRIVATE_OWNER')
  ok(resGroupA.hits.some((h) => h.text.includes('火锅')), '群组 A 可读本群 SHARED')

  // 验证未受权群组 B 访问权限：不可读群组 A 的 SHARED
  const resGroupB = store.search({
    caller: channelCaller,
    query: '火锅',
    mode: 'core',
    requester: groupB,
  })
  ok(!resGroupB.hits.some((h) => h.text.includes('火锅')), '★群组 B 严禁跨群窃取群组 A 的 SHARED 记忆')

  // 验证陌生人访问权限：仅允许读 PUBLIC
  const resStranger = store.search({
    caller: channelCaller,
    query: '架构 火锅 大熊猫',
    mode: 'core',
    requester: stranger,
  })
  ok(!resStranger.hits.some((h) => h.text.includes('绝密技术架构')), '★陌生人严禁访问 PRIVATE_OWNER')
  ok(!resStranger.hits.some((h) => h.text.includes('火锅')), '★陌生人严禁访问非公开 SHARED')
  ok(resStranger.hits.some((h) => h.text.includes('大熊猫')), '陌生人仅可读 PUBLIC')

  // 验证匿名访问权限：默认最小权限，仅允许读 PUBLIC
  const resAnon = store.search({
    caller: channelCaller,
    query: '架构 火锅 大熊猫',
    mode: 'core',
    requester: anonymous,
  })
  ok(!resAnon.hits.some((h) => h.text.includes('绝密技术架构')), '★匿名请求严禁访问 PRIVATE_OWNER')
  ok(!resAnon.hits.some((h) => h.text.includes('火锅')), '★匿名请求严禁访问 SHARED')
  ok(resAnon.hits.some((h) => h.text.includes('大熊猫')), '匿名请求仅可读 PUBLIC')
}

section('2. 隐私降级拦截防护（checkVisibilityDowngrade）')
{
  // 非主人试图降低隐私级别（PRIVATE_OWNER -> PUBLIC）必须被拦截
  const downCheck1 = checkVisibilityDowngrade('PRIVATE_OWNER', 'PUBLIC', {
    caller: channelCaller,
    requester: stranger,
    cfg,
  })
  eq(downCheck1.ok, false, '拦截陌生人将 PRIVATE_OWNER 降级为 PUBLIC')

  // 熟人试图降低隐私级别（PRIVATE_OWNER -> SHARED）必须被拦截
  const downCheck2 = checkVisibilityDowngrade('PRIVATE_OWNER', 'SHARED', {
    caller: channelCaller,
    requester: friend,
    cfg,
  })
  eq(downCheck2.ok, false, '拦截熟人将 PRIVATE_OWNER 降级为 SHARED')

  // 主人执行降级：放行
  const downCheckOwner = checkVisibilityDowngrade('PRIVATE_OWNER', 'PUBLIC', {
    caller: channelCaller,
    requester: owner,
    cfg,
  })
  eq(downCheckOwner.ok, true, '主人允许显式降级')

  // 系统管理员仅凭 '*' 通配权限不得执行降级 (B-05 / R3-A)
  const downCheckAdmin = checkVisibilityDowngrade('PRIVATE_OWNER', 'PUBLIC', {
    caller: adminCaller,
    requester: null,
    cfg,
  })
  eq(downCheckAdmin.ok, false, '系统管理员仅凭 * 通配严禁隐式降级 (Fail-Closed)')

  // 具备显式授权 privacy:downgrade 的调用方方可降级
  const explicitCaller = { ...adminCaller, perms: new Set([...adminCaller.perms, 'privacy:downgrade']) }
  const downCheckExplicit = checkVisibilityDowngrade('PRIVATE_OWNER', 'PUBLIC', {
    caller: explicitCaller,
    requester: null,
    cfg,
  })
  eq(downCheckExplicit.ok, true, '显式授予 privacy:downgrade 的调用方允许降级')
}

section('3. 跨会话连续性便签（Continuity Note）隐私保护')
{
  // 建立核心羁绊与主人私有约定
  updateCoreBond(db, '10000001', {
    ownerQQ: '10000001',
    deltaLevel: 0.1,
    stage: 'soulmate',
    summary: '大肥鱼与主人的灵魂契约',
    reason: '陪伴成长',
  })

  createPact(db, {
    id: 'pact_priv_secret',
    title: '主人的核心秘密约定',
    content: '约定在周末前完成私有项目核心交付',
    parties: ['10000001', 'aurabot-dafeiyu-core'],
    visibility: VISIBILITY.PRIVATE_OWNER,
  })

  // 3.1 主人上下文便签：包含完整的羁绊百分比与私有约定
  const noteOwner = generateContinuityNote(db, {
    ownerQQ: '10000001',
    requester: owner,
    caller: channelCaller,
    cfg,
  })
  ok(noteOwner.ok, '主人便签生成成功')
  ok(noteOwner.noteText.includes('soulmate'), '主人便签包含伴侣阶段 soulmate')
  ok(noteOwner.noteText.includes('主人的核心秘密约定'), '主人便签包含私有待履行约定')

  // 3.2 熟人上下文便签：隔离主人羁绊与私有约定
  const noteFriend = generateContinuityNote(db, {
    ownerQQ: '10000001',
    requester: friend,
    caller: channelCaller,
    cfg,
  })
  ok(noteFriend.ok, '熟人便签生成成功')
  ok(!noteFriend.noteText.includes('soulmate'), '★熟人便签严禁泄漏主人伴侣阶段 soulmate')
  ok(!noteFriend.noteText.includes('信赖: 100%'), '★熟人便签严禁泄漏主人信赖百分比')
  ok(!noteFriend.noteText.includes('主人的核心秘密约定'), '★熟人便签严禁泄漏主人私有约定')
  ok(noteFriend.noteText.includes('熟人通道'), '熟人便签正确显示熟人通道身份')

  // 3.3 陌生人上下文便签：严格仅展示基础数字身份，完全屏蔽主人信息
  const noteStranger = generateContinuityNote(db, {
    ownerQQ: '10000001',
    requester: stranger,
    caller: channelCaller,
    cfg,
  })
  ok(noteStranger.ok, '陌生人便签生成成功')
  ok(!noteStranger.noteText.includes('主人: 10000001'), '★陌生人便签严禁泄漏主人 QQ 号')
  ok(!noteStranger.noteText.includes('soulmate'), '★陌生人便签严禁泄漏核心羁绊')
  ok(!noteStranger.noteText.includes('主人的核心秘密约定'), '★陌生人便签严禁泄漏私有约定')
}

section('4. 身份伪造防御与非渠道调用方隔离（resolveTrustedRequester）')
{
  const { resolveTrustedRequester } = await import('../src/policy.js')

  const externalCaller = { name: 'external', base: 'external', perms: new Set(['search']) }
  const learningCaller = { name: 'bilibili', base: 'learning', perms: new Set(['search', 'propose']) }
  const toolCaller = { name: 'tools', base: 'channel', perms: new Set(['search']) }

  // 4.1 外部未授权调用方伪造主人身份
  const reqForgedOwner = { userId: '10000001', kind: 'private' }
  const resolvedExternal = resolveTrustedRequester(externalCaller, reqForgedOwner, cfg)
  eq(resolvedExternal.userId, null, '外部调用方伪造主人 ID 被强制清空')
  eq(resolvedExternal.kind, 'untrusted_caller_anonymous', '标记为不可信公域匿名')

  // 用剥离后的 requester 检索，查不到 PRIVATE_OWNER 记忆
  const searchSpoofed = store.search({
    caller: externalCaller,
    query: '密钥',
    requester: resolvedExternal,
  })
  eq(searchSpoofed.hits.length, 0, '外部伪造身份者绝对无法召回主人私密记忆')

  // 4.2 学习类调用方（B站/抖音流水）伪造好友身份
  const reqForgedFriend = { userId: '20000002', kind: 'private' }
  const resolvedLearning = resolveTrustedRequester(learningCaller, reqForgedFriend, cfg)
  eq(resolvedLearning.userId, null, '学习流水调用方无权冒充好友身份')

  // 4.3 普通内部工具调用方试图冒充主人
  const resolvedTool = resolveTrustedRequester(toolCaller, reqForgedOwner, cfg)
  eq(resolvedTool.userId, null, '普通 internal 工具无权冒充主人身份')

  // 4.4 核心受信任渠道（qq-plugin / wechat）合法传递
  const resolvedChannel = resolveTrustedRequester(channelCaller, reqForgedOwner, cfg)
  eq(resolvedChannel.userId, '10000001', '核心 QQ 插件合法传递主人身份')
  const searchLegit = store.search({
    caller: channelCaller,
    query: '密钥',
    requester: resolvedChannel,
  })
  ok(searchLegit.hits.length > 0, '受信任渠道代主人查询可正常召回私密记忆')

  // 4.5 ContextPack 间接泄密防护：外部调用方无法获取主人档案
  db.prepare('INSERT OR REPLACE INTO persons(id, display_name, profile_text, profile_at, created_at, updated_at) VALUES (?,?,?,?,?,?)')
    .run('10000001', '老大（芥默）', '主人私密人物画卷：喜欢秋刀鱼与专属夜话', now, now, now)

  const packExternal = store.contextPack({ requester: resolvedExternal, caller: externalCaller })
  const hasOwnerProfileExternal = packExternal.profiles.some(p => p.qq === '10000001')
  ok(!hasOwnerProfileExternal, '★外部调用方获取 contextPack 时已被硬隔离主人档案')

  const packOwnerLegit = store.contextPack({ requester: resolvedChannel, caller: channelCaller })
  const hasOwnerProfileLegit = packOwnerLegit.profiles.some(p => p.qq === '10000001')
  ok(hasOwnerProfileLegit, '合法受信任渠道可获得完整上下文包由插件在会话层分发')
}

cleanup()
finish(NAME)
