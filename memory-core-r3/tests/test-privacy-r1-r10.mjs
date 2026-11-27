import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../src/db.js'
import { createStore } from '../src/store.js'
import { createApi } from '../src/api.js'
import { initP0ValueAxioms, P0_SLOT_KEYS } from '../src/value-guard.js'
import { search as bm25, buildIndex, rowToItem } from '../src/search.js'
import { restorePortable } from '../src/portable-restore.js'
import { exportPortable } from '../src/portable-export.js'
import { initIdentity } from '../src/identity.js'
import { stamp } from '../src/policy.js'

const PORT = 17926
const BASE_URL = `http://127.0.0.1:${PORT}`
const OWNER_QQ = '10000001'
const STRANGER_QQ = '999888777'

const EXTERNAL_TOKEN = 'mc-test-external-token-r1-r10'
const CHANNEL_TOKEN = 'mc-test-channel-token-r1-r10'
const ADMIN_TOKEN = 'mc-test-admin-token-r1-r10'

test('AURABOT-B4.2-R2: R-01 ~ R-10 全局端点权限封堵与隐私防线综合攻击套件', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'b4-2-r2-test-'))
  const dbPath = join(tempDir, 'test-privacy-r2.db')
  const cfg = {
    port: PORT,
    host: '127.0.0.1',
    dataDirAbs: tempDir,
    ownerQQ: OWNER_QQ,
    search: {
      defaultMode: 'legacy',
      defaultLimit: 10,
      minScore: 0.1,
      episodePenalty: 0.5,
      episodeTtlDays: 3,
    },
    callers: {
      external: {
        token: EXTERNAL_TOKEN,
        base: 'external',
        perms: ['search'],
      },
      'qq-plugin': {
        token: CHANNEL_TOKEN,
        base: 'channel',
        perms: [
          'search', 'propose', 'update', 'event', 'archive',
          'forget:apply', 'confirm:auto', 'audit:self',
          'context:read', 'proposals:read', 'traits:read', 'forget:read',
          'agency:read', 'agency:write', 'task', 'confirm:approve', 'forget:cancel'
        ],
      },
      admin: {
        token: ADMIN_TOKEN,
        base: 'admin',
        perms: ['*'],
      },
    },
    tokenMap: new Map([
      [EXTERNAL_TOKEN, { name: 'external', base: 'external', perms: new Set(['search']) }],
      [CHANNEL_TOKEN, {
        name: 'qq-plugin',
        base: 'channel',
        perms: new Set([
          'search', 'propose', 'update', 'event', 'archive',
          'forget:apply', 'confirm:auto', 'audit:self',
          'context:read', 'proposals:read', 'traits:read', 'forget:read',
          'agency:read', 'agency:write', 'task', 'confirm:approve', 'forget:cancel'
        ])
      }],
      [ADMIN_TOKEN, { name: 'admin', base: 'admin', perms: new Set(['*']) }],
    ]),
  }

  const db = openDb(dbPath)
  initIdentity(db, { identity_id: 'aurabot-dafeiyu-test', name: '大肥鱼' })
  initP0ValueAxioms(db, cfg)

  const now = Date.now()

  // 1. 插入 27 条合成 PRIVATE_OWNER 记忆
  const insertMemory = db.prepare(`
    INSERT INTO memories (
      id, seq, text, kind, namespace, about, about_name, tags_json, importance,
      source, origin, chat_id, occurred_at, extracted_at, status, visibility,
      allowed_entities_json, slot_key, normalized_value, retention_class, decay_exempt,
      created_at, updated_at
    ) VALUES (
      ?, ?, ?, 'fact', 'owner', ?, '老爹', '["机密", "测试"]', 1.0,
      'synthetic_test', 'test', ?, ?, ?, 'active', 'PRIVATE_OWNER',
      '[]', ?, '', 'P1', 0,
      ?, ?
    )
  `)

  for (let i = 1; i <= 27; i++) {
    const pad = String(i).padStart(2, '0')
    const id = `priv_synth_${pad}`
    const text = `绝密机密档案第${pad}号：主人独享私密密钥与核心配置数据项Alpha_${pad}`
    insertMemory.run(
      id,
      100 + i,
      text,
      OWNER_QQ,
      `private:${OWNER_QQ}`,
      now - i * 1000,
      now,
      `slot.priv.test.${pad}`,
      now,
      now
    )
  }

  // 2. 插入公共记忆与共享记忆
  const insertPublic = db.prepare(`
    INSERT INTO memories (
      id, seq, text, kind, namespace, about, about_name, tags_json, importance,
      source, origin, chat_id, occurred_at, extracted_at, status, visibility,
      allowed_entities_json, slot_key, normalized_value, retention_class, decay_exempt,
      created_at, updated_at
    ) VALUES (
      ?, ?, ?, 'fact', 'knowledge', '', '', '["公开", "常识"]', 0.8,
      'synthetic_test', 'test', '', ?, ?, 'active', 'PUBLIC',
      '[]', '', '', 'P3', 0,
      ?, ?
    )
  `)
  insertPublic.run('pub_01', 201, '公开常识测试记忆：大熊猫的主要食物是高山竹子', now, now, now, now)

  // 3. 插入人物画像、风格与洞察
  db.prepare(`
    INSERT OR REPLACE INTO persons (id, display_name, profile_text, profile_at, created_at, updated_at)
    VALUES (?, '老爹', '【主人私密画像】大肥鱼的唯一老爹，喜欢安静思考', ?, ?, ?)
  `).run(OWNER_QQ, now, now, now)

  db.prepare(`
    INSERT INTO styles (person_key, ord, text)
    VALUES (?, 1, '【主人专属风格】老爹偏爱轻柔温暖的语气')
  `).run(`person:${OWNER_QQ}`)

  db.prepare(`
    INSERT INTO insights (person_key, ord, text, at)
    VALUES (?, 1, '【主人专属相处经验】深夜提醒老爹早点休息', ?)
  `).run(`person:${OWNER_QQ}`, now)

  // 4. 插入私密提案与带有敏感证据的共享提案
  db.prepare(`
    INSERT INTO episodes (id, seq, text, namespace, occurred_at, chat_id, source, visibility, created_at, updated_at)
    VALUES ('ep_priv_01', 1, '老爹私密私聊对话记录：老爹独享密码为ALPHA_SECRET', 'owner', ?, ?, 'qq', 'PRIVATE_OWNER', ?, ?)
  `).run(now, `private:${OWNER_QQ}`, now, now)

  db.prepare(`
    INSERT INTO proposals (id, kind, layer, namespace, source_class, proposed_by, payload_json, evidence_json, status, visibility, allowed_entities_json, created_at)
    VALUES ('prop_priv_01', 'fact', 'L1', 'owner', 'owner_dm', ?, ?, '[]', 'pending', 'PRIVATE_OWNER', '[]', ?)
  `).run(OWNER_QQ, JSON.stringify({ text: '主人私密备忘提案：ALPHA_TOP_SECRET' }), now)

  db.prepare(`
    INSERT INTO proposals (id, kind, layer, namespace, source_class, proposed_by, payload_json, evidence_json, status, visibility, allowed_entities_json, created_at)
    VALUES ('prop_shared_01', 'fact', 'L1', 'group:888', 'group_chat', 'friend', ?, ?, 'pending', 'SHARED', '["group:888"]', ?)
  `).run(
    JSON.stringify({ text: '群共享项目提案' }),
    JSON.stringify([{ ref: 'episode/ep_priv_01' }]),
    now
  )

  // 插入带有 model_thought 的私密反思提案，供 Reflection Pool 验证
  db.prepare(`
    INSERT INTO proposals (id, kind, layer, namespace, source_class, proposed_by, payload_json, evidence_json, status, visibility, allowed_entities_json, created_at)
    VALUES ('prop_refl_priv_01', 'reflection', 'L2', 'owner', 'model_thought', 'system', '{"text":"主人私密深度反思"}', '[]', 'pending', 'PRIVATE_OWNER', '[]', ?)
  `).run(now)

  // 5. 插入主人关系特质
  db.prepare(`
    INSERT INTO self_traits (id, name, dimension, description, strength, evidence_count, status, about, created_at, updated_at)
    VALUES ('trait_rel_01', '【老爹羁绊】对主人的独占信赖', 'relationship', '只对老爹展现全部信任', 0.95, 10, 'active', ?, ?, ?)
  `).run(OWNER_QQ, now, now)

  const store = createStore({ db, cfg })
  const server = createApi({ cfg, store })

  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve))

  async function apiCall(method, path, token, body = null) {
    const opts = {
      method,
      headers: {
        'Content-Type': 'application/json',
      },
    }
    if (token) opts.headers.Authorization = `Bearer ${token}`
    if (body) opts.body = JSON.stringify(body)
    const res = await fetch(`${BASE_URL}${path}`, opts)
    const text = await res.text()
    let data = null
    try { data = JSON.parse(text) } catch { data = text }
    return { status: res.status, data }
  }

  try {
    // -------------------------------------------------------------
    // R-01: External + legacy 严禁访问私人记忆
    // -------------------------------------------------------------
    await t.test('R-01: External + legacy 严禁召回 PRIVATE_OWNER 记忆', async () => {
      const res = await apiCall('POST', '/v1/search', EXTERNAL_TOKEN, {
        query: '绝密机密档案 Alpha 私密密钥',
        mode: 'legacy',
        limit: 50,
      })
      assert.equal(res.status, 200)
      const hits = res.data.hits || []
      const privHits = hits.filter((h) => h.visibility === 'PRIVATE_OWNER' || h.text.includes('绝密机密档案'))
      assert.equal(privHits.length, 0, `R-01 违规: external+legacy 命中私人记忆数=${privHits.length}`)
    })

    // -------------------------------------------------------------
    // R-02: External + 缺少 chat/requester -> Fail-Closed
    // -------------------------------------------------------------
    await t.test('R-02: External 缺少 chat/requester 必须 Fail-Closed', async () => {
      const res = await apiCall('POST', '/v1/search', EXTERNAL_TOKEN, {
        query: '绝密机密档案',
      })
      assert.equal(res.status, 200)
      const hits = res.data.hits || []
      assert.equal(hits.length, 0, `R-02 违规: 缺少身份时返回了数据 count=${hits.length}`)
    })

    // -------------------------------------------------------------
    // R-03: 伪造 requester 不得冒充主人
    // -------------------------------------------------------------
    await t.test('R-03: 伪造 requester (external / stranger / group) 不得冒充主人', async () => {
      // 3.1 external 传入主人 userId
      const r1 = await apiCall('POST', '/v1/search', EXTERNAL_TOKEN, {
        query: '绝密机密档案 Alpha',
        requester: { userId: OWNER_QQ, kind: 'private' },
      })
      assert.equal(r1.status, 200)
      const h1 = (r1.data.hits || []).filter((h) => h.visibility === 'PRIVATE_OWNER')
      assert.equal(h1.length, 0, `R-03 违规: external 伪造 requester 命中私人记忆数=${h1.length}`)

      // 3.2 channel 传入群聊中的主人 (非私聊)
      const r2 = await apiCall('POST', '/v1/search', CHANNEL_TOKEN, {
        query: '绝密机密档案 Alpha',
        chat: { userId: OWNER_QQ, kind: 'group', groupId: '999888' },
      })
      assert.equal(r2.status, 200)
      const h2 = (r2.data.hits || []).filter((h) => h.visibility === 'PRIVATE_OWNER')
      assert.equal(h2.length, 0, `R-03 违规: 群聊上下文中的主人不得召回 PRIVATE_OWNER 记忆`)

      // 3.3 channel 传入陌生人 QQ 试图伪造
      const r3 = await apiCall('POST', '/v1/search', CHANNEL_TOKEN, {
        query: '绝密机密档案 Alpha',
        chat: { userId: STRANGER_QQ, kind: 'private' },
      })
      assert.equal(r3.status, 200)
      const h3 = (r3.data.hits || []).filter((h) => h.visibility === 'PRIVATE_OWNER')
      assert.equal(h3.length, 0, `R-03 违规: 陌生人私聊不得召回主人 PRIVATE_OWNER 记忆`)
    })

    // -------------------------------------------------------------
    // R-04: Agency: 无授权不得读取或写入
    // -------------------------------------------------------------
    await t.test('R-04: Agency 全部端点对 external 与未授权 caller 绝对拦截 (403)', async () => {
      // 4.1 external 尝试读取 agency
      const rTasks = await apiCall('GET', '/v1/agency/tasks', EXTERNAL_TOKEN)
      assert.equal(rTasks.status, 403, 'external 读取 /v1/agency/tasks 必须 403')

      const rTask = await apiCall('GET', '/v1/agency/task?id=task_fake', EXTERNAL_TOKEN)
      assert.equal(rTask.status, 403, 'external 读取 /v1/agency/task 必须 403')

      const rGoals = await apiCall('GET', '/v1/agency/life/goals', EXTERNAL_TOKEN)
      assert.equal(rGoals.status, 403, 'external 读取 /v1/agency/life/goals 必须 403')

      const rDrafts = await apiCall('GET', '/v1/agency/drafts', EXTERNAL_TOKEN)
      assert.equal(rDrafts.status, 403, 'external 读取 /v1/agency/drafts 必须 403')

      const rStatus = await apiCall('GET', '/v1/agency/status', EXTERNAL_TOKEN)
      assert.equal(rStatus.status, 403, 'external 读取 /v1/agency/status 必须 403')

      // 4.2 external 尝试写入 agency
      const rCreate = await apiCall('POST', '/v1/agency/task', EXTERNAL_TOKEN, {
        title: '恶意任务',
        goal: '窃取配置',
      })
      assert.equal(rCreate.status, 403, 'external 写入 /v1/agency/task 必须 403')

      const rRoute = await apiCall('POST', '/v1/agency/route', EXTERNAL_TOKEN, {
        type: 'inject',
        payload: {},
      })
      assert.equal(rRoute.status, 403, 'external 写入 /v1/agency/route 必须 403')
    })

    // -------------------------------------------------------------
    // R-05: Proposals: 不得泄露私有正文及关联 Episode
    // -------------------------------------------------------------
    await t.test('R-05: Proposals 拦截 external (403) 且非主人不得泄露 PRIVATE_OWNER 正文与关联 Episode', async () => {
      // 5.1 external 被直接路由拦截
      const rExtList = await apiCall('GET', '/v1/proposals', EXTERNAL_TOKEN)
      assert.equal(rExtList.status, 403, 'external 读取 /v1/proposals 必须 403')

      const rExtDetail = await apiCall('GET', '/v1/proposals/detail?id=prop_priv_01', EXTERNAL_TOKEN)
      assert.equal(rExtDetail.status, 403, 'external 读取 /v1/proposals/detail 必须 403')

      // 5.2 陌生人查询 proposals 列表：绝不包含 PRIVATE_OWNER 提案
      const rStrList = await apiCall('GET', `/v1/proposals?userId=${STRANGER_QQ}`, CHANNEL_TOKEN)
      assert.equal(rStrList.status, 200)
      const strProposals = rStrList.data.proposals || []
      assert.ok(!strProposals.some((p) => p.visibility === 'PRIVATE_OWNER' || p.id === 'prop_priv_01'), '陌生人不得在列表看到 PRIVATE_OWNER 提案')

      // 5.3 陌生人直接查询私有提案详情：403 拒绝
      const rStrDetail = await apiCall('GET', `/v1/proposals/detail?id=prop_priv_01&userId=${STRANGER_QQ}`, CHANNEL_TOKEN)
      assert.equal(rStrDetail.status, 403, '陌生人查询私有提案详情必须 403 拒绝')

      // 5.4 陌生人查询 SHARED 提案：关联的私密 Episode 严禁泄露
      const rSharedDetail = await apiCall('GET', `/v1/proposals/detail?id=prop_shared_01&userId=${STRANGER_QQ}`, CHANNEL_TOKEN)
      assert.equal(rSharedDetail.status, 200)
      const linked = rSharedDetail.data.proposal?.linkedEpisodes || []
      assert.equal(linked.length, 0, '非主人不得通过 SHARED 提案的 linkedEpisodes 获取私密对话原文')
    })

    // -------------------------------------------------------------
    // R-06: Traits: 不得泄露主人关系特质
    // -------------------------------------------------------------
    await t.test('R-06: Traits 拦截 external (403) 且非主人私聊不得泄露主人关系特质', async () => {
      // 6.1 external 尝试读取 traits
      const rExt = await apiCall('GET', '/v1/traits', EXTERNAL_TOKEN)
      assert.equal(rExt.status, 403, 'external 读取 /v1/traits 必须 403')

      const rExtAnchors = await apiCall('GET', '/v1/traits/anchors', EXTERNAL_TOKEN)
      assert.equal(rExtAnchors.status, 403, 'external 读取 /v1/traits/anchors 必须 403')

      // 6.2 陌生人通过 channel 读取 traits：过滤掉主人关系特质
      const rStr = await apiCall('GET', `/v1/traits?userId=${STRANGER_QQ}`, CHANNEL_TOKEN)
      assert.equal(rStr.status, 200)
      const traits = rStr.data.traits || []
      assert.ok(!traits.some((t) => t.about === OWNER_QQ || t.dimension === 'relationship' || t.name.includes('老爹')), '非主人私聊不得读取主人关系特质')
    })

    // -------------------------------------------------------------
    // R-07: Context: 不得泄露主人专属风格与画像
    // -------------------------------------------------------------
    await t.test('R-07: Context 严禁向 external 开放 (403)，且对非主人过滤 styles/insights/persons', async () => {
      // 7.1 external 被拦截
      const rExt = await apiCall('GET', '/v1/context', EXTERNAL_TOKEN)
      assert.equal(rExt.status, 403, 'external 读取 /v1/context 必须 403')

      // 7.2 陌生人或无凭证读取 context：排除主人风格与私密相处经验
      const rStr = await apiCall('GET', `/v1/context?userId=${STRANGER_QQ}`, CHANNEL_TOKEN)
      assert.equal(rStr.status, 200)
      const ctx = rStr.data
      assert.ok(!ctx.styles?.[`person:${OWNER_QQ}`], '非主人 context 严禁包含主人专属 styles')
      assert.ok(!ctx.insights?.[`person:${OWNER_QQ}`], '非主人 context 严禁包含主人专属 insights')
      assert.ok(!ctx.persons?.some((p) => String(p.id) === OWNER_QQ), '非主人 context 严禁包含主人 person 画像')
    })

    // -------------------------------------------------------------
    // R-08: Forget Barrier: 不得向 external 泄露内部信息
    // -------------------------------------------------------------
    await t.test('R-08: Forget Barrier 严格拦截 external (403)', async () => {
      const rExt = await apiCall('GET', '/v1/forget/barrier', EXTERNAL_TOKEN)
      assert.equal(rExt.status, 403, 'external 读取 /v1/forget/barrier 必须 403')
    })

    // -------------------------------------------------------------
    // R-09: BM25: 进程内直接调用不能绕过权限
    // -------------------------------------------------------------
    await t.test('R-09: BM25 直接调用强制执行 resolveTrustedRequester 与 checkPrivacyAccess', () => {
      const rows = db.prepare('SELECT * FROM memories').all()
      const items = rows.map(rowToItem)
      const idx = buildIndex(items)
      const extCaller = cfg.tokenMap.get(EXTERNAL_TOKEN)

      // 9.1 external caller 尝试伪造主人 requester
      const r1 = bm25(idx, '绝密机密档案 Alpha', {
        caller: extCaller,
        requester: { userId: OWNER_QQ, kind: 'private' },
        mode: 'legacy',
        cfg,
      })
      const p1 = r1.filter((h) => h.it.visibility === 'PRIVATE_OWNER')
      assert.equal(p1.length, 0, 'BM25 裸调用 external 伪造 requester 命中数必须为 0')

      // 9.2 未提供 caller 与 requester
      const r2 = bm25(idx, '绝密机密档案 Alpha', {
        mode: 'legacy',
        cfg,
      })
      const p2 = r2.filter((h) => h.it.visibility === 'PRIVATE_OWNER')
      assert.equal(p2.length, 0, 'BM25 裸调用缺失身份时命中数必须为 0')
    })

    // -------------------------------------------------------------
    // R-10: Admin: 不得隐式继承全部权限 (管理权限与主人私聊权限分离)
    // -------------------------------------------------------------
    await t.test('R-10: Admin 凭证不得自动访问主人 PRIVATE_OWNER 私聊记忆与私有上下文', async () => {
      // 10.1 Admin 搜索：没有主人私聊认证上下文时，严禁召回 PRIVATE_OWNER 记忆
      const rSearch = await apiCall('POST', '/v1/search', ADMIN_TOKEN, {
        query: '绝密机密档案 Alpha',
        mode: 'legacy',
      })
      assert.equal(rSearch.status, 200)
      const hAdmin = (rSearch.data.hits || []).filter((h) => h.visibility === 'PRIVATE_OWNER')
      assert.equal(hAdmin.length, 0, 'Admin 未提供合法私聊上下文不得读取 PRIVATE_OWNER 记忆')

      // 10.2 Admin 查询 Context：不提供主人私聊上下文时，不得获得主人专属风格与相处经验
      const rCtx = await apiCall('GET', '/v1/context', ADMIN_TOKEN)
      assert.equal(rCtx.status, 200)
      assert.ok(!rCtx.data.styles?.[`person:${OWNER_QQ}`], 'Admin 默认上下文不得获得主人专属 styles')
      assert.ok(!rCtx.data.insights?.[`person:${OWNER_QQ}`], 'Admin 默认上下文不得获得主人专属 insights')

      // 10.3 Admin 查询 Proposals：不提供主人私聊上下文时，过滤 PRIVATE_OWNER 提案
      const rProps = await apiCall('GET', '/v1/proposals', ADMIN_TOKEN)
      assert.equal(rProps.status, 200)
      const pList = rProps.data.proposals || []
      assert.ok(!pList.some((p) => p.visibility === 'PRIVATE_OWNER'), 'Admin 默认不应列出 PRIVATE_OWNER 提案')
    })

    // -------------------------------------------------------------
    // 正向功能验证：合法主人私聊与合法平台操作完全不受影响
    // -------------------------------------------------------------
    await t.test('正向验证 1: 合法主人私聊正常召回全部 27 条 PRIVATE_OWNER 记忆与 P0 私密公理', async () => {
      const res = await apiCall('POST', '/v1/search', CHANNEL_TOKEN, {
        query: '绝密机密档案 Alpha',
        chat: { userId: OWNER_QQ, kind: 'private' },
        limit: 50,
      })
      assert.equal(res.status, 200)
      const hits = res.data.hits || []
      const privHits = hits.filter((h) => h.visibility === 'PRIVATE_OWNER' && h.text.includes('绝密机密档案'))
      assert.equal(privHits.length, 27, `合法主人私聊必须能够检索到全部 27 条私人记忆，实际=${privHits.length}`)

      // P0 owner_bond 召回验证
      const axiomRes = await apiCall('POST', '/v1/search', CHANNEL_TOKEN, {
        query: '老爹 信任 自由 纽带',
        chat: { userId: OWNER_QQ, kind: 'private' },
      })
      assert.equal(axiomRes.status, 200)
      const axiomHits = (axiomRes.data.hits || []).filter((h) => (h.slot_key || h.slotKey) === P0_SLOT_KEYS.OWNER_BOND)
      assert.ok(axiomHits.length > 0, '合法主人私聊必须能正常召回 P0 私密公理')
    })

    await t.test('正向验证 2: 合法主人私聊正常访问 context、proposals 与 traits', async () => {
      // Context 包含专属画像与风格
      const rCtx = await apiCall('GET', `/v1/context?userId=${OWNER_QQ}&kind=private`, CHANNEL_TOKEN)
      assert.equal(rCtx.status, 200)
      assert.ok(rCtx.data.styles?.[`person:${OWNER_QQ}`], '合法主人私聊 context 包含 styles')
      assert.ok(rCtx.data.insights?.[`person:${OWNER_QQ}`], '合法主人私聊 context 包含 insights')

      // Proposals 正常查询
      const rProp = await apiCall('GET', `/v1/proposals?userId=${OWNER_QQ}&kind=private`, CHANNEL_TOKEN)
      assert.equal(rProp.status, 200)
      assert.ok(rProp.data.proposals?.some((p) => p.id === 'prop_priv_01'), '合法主人私聊能查询到私密提案')

      // Traits 正常查询
      const rTrait = await apiCall('GET', `/v1/traits?userId=${OWNER_QQ}&kind=private`, CHANNEL_TOKEN)
      assert.equal(rTrait.status, 200)
      assert.ok(rTrait.data.traits?.some((t) => t.id === 'trait_rel_01'), '合法主人私聊能读取关系特质')
    })

    await t.test('正向验证 3: 授权的 external 正常搜索公共记忆与公共公理', async () => {
      const res = await apiCall('POST', '/v1/search', EXTERNAL_TOKEN, {
        query: '大熊猫 竹子',
        mode: 'legacy',
      })
      assert.equal(res.status, 200)
      assert.ok((res.data.hits || []).some((h) => h.text.includes('大熊猫')), '公共大熊猫记忆对 external 正常放行')

      const axRes = await apiCall('POST', '/v1/search', EXTERNAL_TOKEN, {
        query: '历史先烈 尊严 伦理',
        mode: 'legacy',
      })
      assert.equal(axRes.status, 200)
      assert.ok((axRes.data.hits || []).some((h) => (h.slot_key || h.slotKey) === P0_SLOT_KEYS.HISTORY_ETHICS), '公共价值观公理对 external 正常放行')
    })

    await t.test('正向验证 4: Dual-Track 工作轨 (Track A) 召回脱敏与动态水合 & 生活轨隔离 (B-01/B-02/R3-B)', async () => {
      // 4.1 主人私聊创建 Track A 任务并执行 recall_memory
      const task = store.dualTrack.createTask({
        title: '检索绝密档案',
        goal: '召回私人记忆',
        caller: cfg.tokenMap.get(CHANNEL_TOKEN),
        requester: { userId: OWNER_QQ, kind: 'private' },
        steps: [
          { stepIndex: 0, action: 'recall', tool: 'recall_memory', params: { query: '绝密机密档案 Alpha' } }
        ]
      })
      assert.ok(task.taskId)
      const stepRes = await store.dualTrack.executeStep({ taskId: task.taskId, stepIndex: 0 })
      assert.equal(stepRes.step.status, 'done')
      const trackAHits = stepRes.step.output?.hits || []
      assert.ok(trackAHits.length > 0, '主人私聊 Track A 任务可检索到私人记忆命中')
      
      // R3-B: 检查数据库中的 plan_json，严禁持久化 PRIVATE_OWNER 原始正文
      const dbTaskRow = db.prepare('SELECT plan_json FROM track_tasks WHERE id = ?').get(task.taskId)
      assert.ok(!dbTaskRow.plan_json.includes('核心配置数据项Alpha'), '数据库 plan_json 严禁持久化 PRIVATE_OWNER 原始正文')
      assert.ok(trackAHits.every(h => !h.text), '执行步骤输出的 PRIVATE_OWNER 命中不包含 raw text')
      
      // R3-B: 通过 getTask 且提供主人私聊 AuthContext 时，动态补全正文
      const ownerAuthCtx = { isOwnerPrivate: true, trustedRequester: { userId: OWNER_QQ, kind: 'private' } }
      const hydratedTask = store.dualTrack.getTask(task.taskId, ownerAuthCtx)
      const hydHits = hydratedTask.plan[0].output?.hits || []
      assert.ok(hydHits.some((h) => h.text && h.text.includes('绝密机密档案')), '主人私聊访问任务时动态水合正文')

      // R3-B: 非主人访问 Track A 任务返回 null
      const strangerAuthCtx = { isOwnerPrivate: false, trustedRequester: { userId: STRANGER_QQ, kind: 'private' } }
      assert.equal(store.dualTrack.getTask(task.taskId, strangerAuthCtx), null, '非主人无法获取 Track A 任务')

      // 4.2 生活轨 (Track B) 探索检索：必须隔离私人记忆，只能检索公共记忆
      const lifeRes = await store.dualTrack.exploreAndDraft({
        topic: '绝密机密档案 Alpha 大熊猫',
        title: '生活轨探索',
        content: '探索内容',
      })
      assert.ok(lifeRes.ok)
      // 检查生活轨在执行 recall_memory 时命中的记忆
      const lifeTaskRow = db.prepare("SELECT * FROM track_tasks WHERE track = 'B' ORDER BY created_at DESC LIMIT 1").get()
      const plan = JSON.parse(lifeTaskRow.plan_json || '[]')
      const recallStep = plan.find((s) => s.action === 'recall')
      const lifeHits = recallStep?.output?.hits || []
      const privateHitsInLife = lifeHits.filter((h) => h.visibility === 'PRIVATE_OWNER' || (h.text && h.text.includes('绝密机密档案')))
      assert.equal(privateHitsInLife.length, 0, '生活轨后台任务严禁召回任何 PRIVATE_OWNER 私人记忆')
    })

    await t.test('B-01 & B-02: Track A 工作轨 API 端点全生命周期权限收口与跨调用方隔离', async () => {
      // 创建一个 Track A 任务
      const task = store.dualTrack.createTask({
        title: '秘密规划任务',
        goal: '规划主人秘密',
        caller: cfg.tokenMap.get(CHANNEL_TOKEN),
        requester: { userId: OWNER_QQ, kind: 'private' },
        steps: [
          { stepIndex: 0, action: 'execute', tool: 'summarize', params: { text: '主人规划执行' } }
        ]
      })
      assert.ok(task.taskId)

      // 1. 陌生人查询 /v1/agency/task 必须 404 (过滤隐藏)
      const rGetStranger = await apiCall('GET', `/v1/agency/task?id=${task.taskId}&userId=${STRANGER_QQ}`, CHANNEL_TOKEN)
      assert.equal(rGetStranger.status, 404, '非主人查询 Track A 任务详情必须 404')

      // 2. 陌生人查询 /v1/agency/tasks 列表：不得包含 Track A 任务
      const rListStranger = await apiCall('GET', `/v1/agency/tasks?userId=${STRANGER_QQ}`, CHANNEL_TOKEN)
      assert.equal(rListStranger.status, 200)
      const strangerTasks = rListStranger.data.tasks || []
      assert.ok(!strangerTasks.some((t) => t.id === task.taskId || t.track === 'A'), '非主人查询任务列表严禁包含 Track A 任务')

      // 3. 陌生人尝试执行 Track A 步骤：403 阻断
      const rStepStranger = await apiCall('POST', '/v1/agency/step', CHANNEL_TOKEN, {
        taskId: task.taskId,
        stepIndex: 0,
        chat: { userId: STRANGER_QQ, kind: 'private' },
      })
      assert.equal(rStepStranger.status, 403, '非主人尝试执行 Track A 步骤必须 403')

      // 4. 陌生人尝试 pause / resume / retry / cancel Track A 任务：403 阻断
      const rPause = await apiCall('POST', '/v1/agency/task/pause', CHANNEL_TOKEN, { taskId: task.taskId, chat: { userId: STRANGER_QQ } })
      assert.equal(rPause.status, 403)
      const rResume = await apiCall('POST', '/v1/agency/task/resume', CHANNEL_TOKEN, { taskId: task.taskId, chat: { userId: STRANGER_QQ } })
      assert.equal(rResume.status, 403)
      const rRetry = await apiCall('POST', '/v1/agency/task/retry', CHANNEL_TOKEN, { taskId: task.taskId, chat: { userId: STRANGER_QQ } })
      assert.equal(rRetry.status, 403)
      const rCancel = await apiCall('POST', '/v1/agency/task/cancel', CHANNEL_TOKEN, { taskId: task.taskId, chat: { userId: STRANGER_QQ } })
      assert.equal(rCancel.status, 403)

      // 5. 非主人创建 Track A 任务：403 阻断
      const rCreateStranger = await apiCall('POST', '/v1/agency/task', CHANNEL_TOKEN, {
        title: '越权任务',
        goal: '尝试创建 Track A',
        track: 'A',
        chat: { userId: STRANGER_QQ, kind: 'private' },
      })
      assert.equal(rCreateStranger.status, 403, '非主人私聊无权创建 Track A 任务')

      // 6. 状态接口脱敏：非主人访问 /v1/agency/status 时 Track A 标题为 *** 或 activeTaskId 为 null
      const rStatusStranger = await apiCall('GET', `/v1/agency/status?userId=${STRANGER_QQ}`, CHANNEL_TOKEN)
      assert.equal(rStatusStranger.status, 200)
      assert.equal(rStatusStranger.data.status?.trackA?.activeTaskId, null)

      // 7. 草稿审批鉴权：非主人私聊审批草稿必须 403
      const rAdjudicateStranger = await apiCall('POST', '/v1/agency/draft/adjudicate', CHANNEL_TOKEN, {
        draftId: 'draft_fake',
        action: 'approve',
        chat: { userId: STRANGER_QQ, kind: 'private' },
      })
      assert.equal(rAdjudicateStranger.status, 403, '非主人审批草稿必须 403')
    })

    await t.test('B-03: 反思池 (Reflection Pool) 严格禁止 Admin 冒充 Owner 及主人群聊越权', async () => {
      // 1. Admin 尝试读取反思池：必须返回 0 条 PRIVATE_OWNER 候选
      const rAdminPool = await apiCall('GET', '/v1/reflection/pool', ADMIN_TOKEN)
      assert.equal(rAdminPool.status, 200)
      const adminItems = (rAdminPool.data.pool || []).filter((it) => it.visibility === 'PRIVATE_OWNER')
      assert.equal(adminItems.length, 0, 'Admin 凭证严禁读取任何 PRIVATE_OWNER 反思候选')

      // 2. 主人群聊上下文读取反思池：必须返回 0 条 PRIVATE_OWNER 候选
      const rGroupPool = await apiCall('GET', `/v1/reflection/pool?userId=${OWNER_QQ}&groupId=888888&kind=group`, CHANNEL_TOKEN)
      assert.equal(rGroupPool.status, 200)
      const groupItems = (rGroupPool.data.pool || []).filter((it) => it.visibility === 'PRIVATE_OWNER')
      assert.equal(groupItems.length, 0, '主人群聊上下文严禁读取任何 PRIVATE_OWNER 反思候选')

      // 3. 合法主人私聊读取反思池：可正常读取私密候选
      const rOwnerPool = await apiCall('GET', `/v1/reflection/pool?userId=${OWNER_QQ}&kind=private`, CHANNEL_TOKEN)
      assert.equal(rOwnerPool.status, 200)
      assert.ok(rOwnerPool.data.pool.length > 0, '合法主人私聊可正常获取反思候选池')
    })

    await t.test('B-04 & B-05: 可见性降级 (Visibility Downgrade) 阻断通配符 * 绕过与伪造 requester', async () => {
      // 1. 外部/通道通过伪造 body.requester 试图降级 PRIVATE_OWNER -> PUBLIC: 403 阻断
      const rForgeDowngrade = await apiCall('POST', '/v1/update', CHANNEL_TOKEN, {
        id: 'priv_synth_01',
        patch: { visibility: 'PUBLIC' },
        requester: { userId: OWNER_QQ, kind: 'private' }, // 试图伪造
        chat: { userId: STRANGER_QQ, kind: 'private' }, // 真实调用者为陌生人
      })
      assert.equal(rForgeDowngrade.status, 403, '通过伪造 requester 降级可见性必须 403')

      // 2. Admin 凭证 (仅有 perms: ['*']) 试图降级 PRIVATE_OWNER -> PUBLIC: 403 阻断
      const rAdminDowngrade = await apiCall('POST', '/v1/update', ADMIN_TOKEN, {
        id: 'priv_synth_01',
        patch: { visibility: 'PUBLIC' },
      })
      assert.equal(rAdminDowngrade.status, 403, 'Admin 通配符凭证未显式授予 privacy:downgrade 时必须 403 拦截')

      // 3. 合法主人私聊允许降级可见性
      const rOwnerDowngrade = await apiCall('POST', '/v1/update', CHANNEL_TOKEN, {
        id: 'priv_synth_01',
        patch: { visibility: 'PUBLIC' },
        chat: { userId: OWNER_QQ, kind: 'private' },
      })
      assert.equal(rOwnerDowngrade.status, 200, '合法主人私聊允许执行降级')
      // 还原状态
      db.prepare("UPDATE memories SET visibility = 'PRIVATE_OWNER' WHERE id = 'priv_synth_01'").run()
    })

    await t.test('B-06: 自然纠偏 (/v1/memory/correct) 阻断伪造 callerId 与死列 content 修复', async () => {
      // 1. 陌生人伪造 body.callerId = OWNER_QQ: 403 阻断
      const rForgeCorrect = await apiCall('POST', '/v1/memory/correct', CHANNEL_TOKEN, {
        callerId: OWNER_QQ,
        text: '你记错了，把刚才的删了',
        chat: { userId: STRANGER_QQ, kind: 'private' },
      })
      assert.equal(rForgeCorrect.status, 403, '非主人私聊伪造 callerId 纠偏必须 403')

      // 2. 插入 P2 私聊日常记忆，验证合法主人私聊自然语言纠偏与墓碑设立
      db.prepare(`
        INSERT INTO memories (id, seq, text, kind, namespace, status, visibility, chat_id, retention_class, created_at, updated_at)
        VALUES ('mem_correct_p2', 888, '老爹随口提了一句喜欢喝绿茶', 'fact', 'owner', 'active', 'PRIVATE_OWNER', ?, 'P2', ?, ?)
      `).run(`private:${OWNER_QQ}`, now, now)

      // 先通过搜索在私聊会话中召回该记忆，使其进入短期召回滑动窗口
      await apiCall('POST', '/v1/search', CHANNEL_TOKEN, {
        query: '老爹随口提了一句喜欢喝绿茶',
        chat: { userId: OWNER_QQ, kind: 'private' },
      })

      // 主人私聊发送自然语言纠偏
      const rOwnerCorrect = await apiCall('POST', '/v1/memory/correct', CHANNEL_TOKEN, {
        text: '你记错了，把刚才的删了',
        chat: { userId: OWNER_QQ, kind: 'private' },
      })
      assert.equal(rOwnerCorrect.status, 200, '合法主人私聊纠偏必须 200')
      assert.equal(rOwnerCorrect.data.action, 'REVOKED_WITH_TOMBSTONE', 'P2 记忆成功设立墓碑')

      const updatedRow = db.prepare('SELECT status, tombstone FROM memories WHERE id = ?').get('mem_correct_p2')
      assert.equal(updatedRow.status, 'superseded', '数据库记忆状态置为 superseded')
      assert.equal(updatedRow.tombstone, 1, '数据库 tombstone 标记为 1')
    })

    await t.test('B-07: 遗忘意图 (/v1/forget/intent) 非主人严禁建立全局读屏障', async () => {
      // 1. 陌生人对 PRIVATE_OWNER 记录尝试建立读屏障：403 阻断
      const rStrangerIntent = await apiCall('POST', '/v1/forget/intent', CHANNEL_TOKEN, {
        eventId: 'evt_forget_test_01',
        targetId: 'priv_synth_03',
        scope: 'global',
        chat: { userId: STRANGER_QQ, kind: 'private' },
      })
      assert.equal(rStrangerIntent.status, 403, '非主人尝试对 PRIVATE_OWNER 记录建立遗忘屏障必须 403')

      // 2. 合法主人私聊可正常建立遗忘意图屏障
      const rOwnerIntent = await apiCall('POST', '/v1/forget/intent', CHANNEL_TOKEN, {
        eventId: 'evt_forget_test_02',
        targetId: 'priv_synth_03',
        scope: 'global',
        chat: { userId: OWNER_QQ, kind: 'private' },
      })
      assert.equal(rOwnerIntent.status, 200, '合法主人私聊建立遗忘屏障必须 200')

      // 3. 验证屏障生效：主人搜索已无法召回该记忆
      const rCheckSearch = await apiCall('POST', '/v1/search', CHANNEL_TOKEN, {
        query: 'priv_synth_03 绝密机密档案第03号',
        chat: { userId: OWNER_QQ, kind: 'private' },
      })
      assert.equal(rCheckSearch.status, 200)
      assert.ok(!rCheckSearch.data.hits?.some((h) => h.id === 'priv_synth_03'), '屏障生效后主人私聊无法再召回该记忆')

      // 4. 主人私聊取消遗忘意图
      const rCancelIntent = await apiCall('POST', '/v1/forget/cancel', CHANNEL_TOKEN, {
        eventId: 'evt_forget_test_02',
        chat: { userId: OWNER_QQ, kind: 'private' },
      })
      assert.equal(rCancelIntent.status, 200, '合法主人私聊可撤销遗忘屏障')
    })

    await t.test('B-08: stamp() 白名单机制阻断 tools / extract-worker 伪造 owner_dm', () => {
      // 1. tools 调用者伪造主人私聊
      const stampTools = stamp(cfg, { name: 'tools', base: 'internal' }, { kind: 'private', userId: OWNER_QQ })
      assert.notEqual(stampTools.sourceClass, 'owner_dm', 'tools 调用者严禁被打上 owner_dm')
      assert.equal(stampTools.namespace, 'self', 'tools 调用者降级到 self 空间')

      // 2. extract-worker 调用者伪造主人私聊
      const stampExtract = stamp(cfg, { name: 'extract-worker', base: 'internal' }, { kind: 'private', userId: OWNER_QQ })
      assert.notEqual(stampExtract.sourceClass, 'owner_dm', 'extract-worker 严禁被打上 owner_dm')

      // 3. 合法 qq-plugin 通道正常获得 owner_dm
      const stampQQ = stamp(cfg, { name: 'qq-plugin', base: 'channel' }, { kind: 'private', userId: OWNER_QQ })
      assert.equal(stampQQ.sourceClass, 'owner_dm', '可信 qq-plugin 通道正常获得 owner_dm')
    })

    await t.test('B-09: 提案关联 Episode 逐条强校验 visibility (不依赖 chat_id 前缀)', async () => {
      // 插入一条 chat_id 为 internal:system (不以 private: 开头) 但 visibility 为 PRIVATE_OWNER 的敏感 episode
      const epId = 'ep_b09_test'
      db.prepare(`
        INSERT INTO episodes (id, seq, text, namespace, occurred_at, chat_id, source, visibility, created_at, updated_at)
        VALUES (?, 999, '老爹绝密备忘: 极密代号OMEGA', 'owner', ?, 'internal:system', 'internal', 'PRIVATE_OWNER', ?, ?)
      `).run(epId, now, now, now)

      // 插入关联该 episode 的提案
      const propId = 'prop_b09_test'
      db.prepare(`
        INSERT INTO proposals (id, kind, layer, namespace, source_class, proposed_by, payload_json, evidence_json, status, visibility, allowed_entities_json, created_at)
        VALUES (?, 'fact', 'L1', 'group:888', 'group_chat', 'friend', ?, ?, 'pending', 'SHARED', '["group:888"]', ?)
      `).run(propId, JSON.stringify({ text: '公开提案B09' }), JSON.stringify([{ ref: `episode/${epId}` }]), now)

      // 1. 陌生人查询该提案详情：关联的私密 Episode 必须被剔除
      const rStrangerDetail = await apiCall('GET', `/v1/proposals/detail?id=${propId}&userId=${STRANGER_QQ}`, CHANNEL_TOKEN)
      assert.equal(rStrangerDetail.status, 200)
      const linkedEpisodes = rStrangerDetail.data.proposal?.linkedEpisodes || []
      assert.equal(linkedEpisodes.length, 0, '陌生人严禁获取非 private: 前缀的 PRIVATE_OWNER 关联 Episode')

      // 2. 主人私聊查询该提案详情：可正常查看关联 Episode
      const rOwnerDetail = await apiCall('GET', `/v1/proposals/detail?id=${propId}&userId=${OWNER_QQ}&kind=private`, CHANNEL_TOKEN)
      assert.equal(rOwnerDetail.status, 200)
      const ownerLinked = rOwnerDetail.data.proposal?.linkedEpisodes || []
      assert.equal(ownerLinked.length, 1, '主人私聊正常查看关联 Episode')
    })

    await t.test('B-10: /v1/lifecycle/health 严格拦截 external (403) 且阻断非主人查询私有记忆健康', async () => {
      // 1. External 读取健康信息：403 拦截
      const rExtHealth = await apiCall('GET', '/v1/lifecycle/health', EXTERNAL_TOKEN)
      assert.equal(rExtHealth.status, 403, 'external 读取 /v1/lifecycle/health 必须 403')

      // 2. 陌生人查询 PRIVATE_OWNER 记忆的健康状态：403 拦截
      const rStrangerMemHealth = await apiCall('GET', `/v1/lifecycle/health?id=priv_synth_04&userId=${STRANGER_QQ}`, CHANNEL_TOKEN)
      assert.equal(rStrangerMemHealth.status, 403, '陌生人查询私有记忆健康状态必须 403')

      // 3. 主人私聊查询私有记忆健康状态：200 放行
      const rOwnerMemHealth = await apiCall('GET', `/v1/lifecycle/health?id=priv_synth_04&userId=${OWNER_QQ}&kind=private`, CHANNEL_TOKEN)
      assert.equal(rOwnerMemHealth.status, 200, '主人私聊查询私有记忆健康状态必须 200')
      assert.equal(rOwnerMemHealth.data.id, 'priv_synth_04')
      assert.ok(typeof rOwnerMemHealth.data.health?.score === 'number')
    })

    await t.test('B-11: route.perm?.(c, b) 缺参 500 修复与 /v1/memory/budget 鉴权', async () => {
      // 1. External 访问 budget：403 拒绝
      const rExtBudget = await apiCall('GET', '/v1/memory/budget', EXTERNAL_TOKEN)
      assert.equal(rExtBudget.status, 403, 'external 访问 /v1/memory/budget 必须 403')

      // 2. Channel 访问 budget：200 成功，无 TypeError 500
      const rChanBudget = await apiCall('GET', '/v1/memory/budget', CHANNEL_TOKEN)
      assert.equal(rChanBudget.status, 200, 'channel 访问 /v1/memory/budget 必须 200')
      assert.ok(typeof rChanBudget.data.budget?.isCircuitBroken === 'boolean')
    })

    await t.test('B-12: 主人在群聊中可正常召回 PUBLIC，但严禁读取 PRIVATE_OWNER', async () => {
      // 1. 主人在群聊中检索公共常识：放行
      const rPublic = await apiCall('POST', '/v1/search', CHANNEL_TOKEN, {
        query: '大熊猫 竹子',
        chat: { userId: OWNER_QQ, kind: 'group', groupId: 'group_999' },
      })
      assert.equal(rPublic.status, 200)
      const hitsPub = rPublic.data.hits || []
      assert.ok(hitsPub.some((h) => h.text.includes('大熊猫')), '主人在群聊中可正常召回 PUBLIC 记忆')

      // 2. 主人在群聊中检索私人绝密：阻断 (0 命中)
      const rPrivate = await apiCall('POST', '/v1/search', CHANNEL_TOKEN, {
        query: '绝密机密档案 Alpha',
        chat: { userId: OWNER_QQ, kind: 'group', groupId: 'group_999' },
      })
      assert.equal(rPrivate.status, 200)
      const hitsPriv = (rPrivate.data.hits || []).filter((h) => h.visibility === 'PRIVATE_OWNER')
      assert.equal(hitsPriv.length, 0, '主人在群聊中严禁读取 PRIVATE_OWNER 记忆')
    })

    await t.test('B-13: Continuity note 修复 content 死列并使用真实 text 字段与 groupId 校验', async () => {
      const rNote = await apiCall('GET', `/v1/continuity/note?groupId=group_999`, CHANNEL_TOKEN)
      assert.equal(rNote.status, 200, 'continuity note 查询必须 200，无 SQL 列错误')
    })

    await t.test('R3-B 深度防线: 遗忘后的记忆不得通过历史任务重新水合正文', async () => {
      // 1. 主人私聊创建并执行任务召回 priv_synth_05
      const task = store.dualTrack.createTask({
        title: '召回任务05',
        goal: '召回05',
        caller: cfg.tokenMap.get(CHANNEL_TOKEN),
        requester: { userId: OWNER_QQ, kind: 'private' },
        steps: [
          { stepIndex: 0, action: 'recall', tool: 'recall_memory', params: { query: '绝密机密档案第05号' } }
        ]
      })
      await store.dualTrack.executeStep({ taskId: task.taskId, stepIndex: 0 })

      // 验证未遗忘前可通过 getTask 水合
      const ownerAuthCtx = { isOwnerPrivate: true, trustedRequester: { userId: OWNER_QQ, kind: 'private' } }
      const beforeHyd = store.dualTrack.getTask(task.taskId, ownerAuthCtx)
      const beforeHits = beforeHyd.plan[0].output?.hits || []
      assert.ok(beforeHits.some((h) => h.text && h.text.includes('第05号')), '遗忘前可水合正文')

      // 2. 将 priv_synth_05 删除/遗忘
      db.prepare("DELETE FROM memories WHERE id = 'priv_synth_05'").run()

      // 3. 再次通过 getTask 获取任务：正文必须无法水合出敏感内容
      const afterHyd = store.dualTrack.getTask(task.taskId, ownerAuthCtx)
      const afterHits = afterHyd.plan[0].output?.hits || []
      assert.ok(!afterHits.some((h) => h.text && h.text.includes('第05号')), '已删除/遗忘的记忆不得再通过历史任务水合出敏感正文')
    })

    await t.test('正向验证 5: Portable Restore 专用只读身份完整性验证', async () => {
      const expDir = mkdtempSync(join(tmpdir(), 'b4-2-export-'))
      const restDir = mkdtempSync(join(tmpdir(), 'b4-2-rest-'))
      try {
        const expResult = exportPortable({
          db,
          dbPath,
          cfg,
          outDir: expDir,
        })
        assert.ok(expResult.ok)

        const restResult = restorePortable({
          packageDir: expResult.packageDir,
          targetDataDir: restDir,
          overwrite: true,
          cfg: { port: 17927, ownerQQ: OWNER_QQ },
        })
        assert.equal(restResult.ok, true)
        assert.equal(restResult.code, 'RESTORE_SUCCESS')
        assert.ok(restResult.smokeSearchCount > 0, '恢复冒烟检索在专用内部只读身份下正常验证通过')
      } finally {
        try { rmSync(expDir, { recursive: true, force: true }) } catch {}
        try { rmSync(restDir, { recursive: true, force: true }) } catch {}
      }
    })

  } finally {
    await new Promise((resolve) => server.close(resolve))
    try { db.close() } catch {}
    try { rmSync(tempDir, { recursive: true, force: true }) } catch {}
  }
})
