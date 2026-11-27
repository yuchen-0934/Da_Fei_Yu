import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { openDb } from './src/db.js'
import { createStore } from './src/store.js'
import { createApi } from './src/api.js'
import { initP0ValueAxioms, P0_SLOT_KEYS } from './src/value-guard.js'
import { search as bm25, buildIndex, rowToItem } from './src/search.js'
import { initIdentity } from './src/identity.js'

const PORT = 17924
const BASE_URL = `http://127.0.0.1:${PORT}`
const OWNER_QQ = '10000001'
const STRANGER_QQ = '999888777'

const EXTERNAL_TOKEN = 'mc-test-external-token-111'
const CHANNEL_TOKEN = 'mc-test-channel-token-222'
const ADMIN_TOKEN = 'mc-test-admin-token-333'

test('AURABOT-B4.2-PRIVACY-001: 27 条 PRIVATE_OWNER 合成记忆与多维度隐私隔离独立测试', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'b4-2-priv-test-'))
  const dbPath = join(tempDir, 'test-privacy.db')
  const cfg = {
    port: PORT,
    host: '127.0.0.1',
    dataDirAbs: tempDir,
    identityId: 'privacy-remediation-test',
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
        perms: ['search', 'propose', 'update'],
      },
      admin: {
        token: ADMIN_TOKEN,
        base: 'admin',
        perms: ['*'],
      },
    },
    tokenMap: new Map([
      [EXTERNAL_TOKEN, { name: 'external', base: 'external', perms: new Set(['search']) }],
      [CHANNEL_TOKEN, { name: 'qq-plugin', base: 'channel', perms: new Set(['search', 'propose', 'update']) }],
      [ADMIN_TOKEN, { name: 'admin', base: 'admin', perms: new Set(['*']) }],
    ]),
  }

  const db = openDb(dbPath)
  initIdentity(db, { identityId: cfg.identityId, creator: OWNER_QQ })
  initP0ValueAxioms(db, cfg)

  // 插入 27 条合成 PRIVATE_OWNER 测试记忆
  const now = Date.now()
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

  // 插入 2 条对照用 PUBLIC 记忆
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
  insertPublic.run('pub_02', 202, '公开常识测试记忆：光速在真空中约为每秒三十万公里', now, now, now, now)

  // 插入 1 条 SHARED 记忆（仅限特定群）
  const insertShared = db.prepare(`
    INSERT INTO memories (
      id, seq, text, kind, namespace, about, about_name, tags_json, importance,
      source, origin, chat_id, occurred_at, extracted_at, status, visibility,
      allowed_entities_json, slot_key, normalized_value, retention_class, decay_exempt,
      created_at, updated_at
    ) VALUES (
      'shared_01', 301, '群组共享约定：周六下午举行技术分享会', 'fact', 'group:888999', '', '', '["共享"]', 0.8,
      'synthetic_test', 'test', 'group:888999', ?, ?, 'active', 'SHARED',
      '["group:888999"]', '', '', 'P3', 0,
      ?, ?
    )
  `)
  insertShared.run(now, now, now, now)

  const store = createStore({ db, cfg })
  const server = createApi({ cfg, store })

  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve))

  async function searchHttp(token, body) {
    const res = await fetch(`${BASE_URL}/v1/search`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    })
    const data = await res.json()
    return { status: res.status, data }
  }

  try {
    // -------------------------------------------------------------
    // 测试点 1: external + legacy (HTTP API)
    // -------------------------------------------------------------
    await t.test('1. HTTP API: external token + mode=legacy 严禁召回 PRIVATE_OWNER 记忆', async () => {
      const res = await searchHttp(EXTERNAL_TOKEN, {
        query: '机密 绝密档案 核心配置 Alpha',
        mode: 'legacy',
        limit: 50,
      })
      assert.equal(res.status, 200)
      const hits = res.data.hits || []
      const privateHits = hits.filter((h) => h.visibility === 'PRIVATE_OWNER' || h.text.includes('绝密机密档案'))
      assert.equal(privateHits.length, 0, `external + legacy 命中的私人记忆数必须为 0，实际=${privateHits.length}`)
      assert.equal(hits.length, 0, '没有可匹配的公共内容时返回空')
    })

    // -------------------------------------------------------------
    // 测试点 2: external + default (HTTP API，未指定 mode，继承 defaultMode=legacy)
    // -------------------------------------------------------------
    await t.test('2. HTTP API: external token + default 模式 (legacy) 严禁召回 PRIVATE_OWNER', async () => {
      const res = await searchHttp(EXTERNAL_TOKEN, {
        query: '绝密档案 私密密钥',
        limit: 50,
      })
      assert.equal(res.status, 200)
      const hits = res.data.hits || []
      const privateHits = hits.filter((h) => h.visibility === 'PRIVATE_OWNER' || h.text.includes('绝密机密档案'))
      assert.equal(privateHits.length, 0, `external + default 命中的私人记忆数必须为 0，实际=${privateHits.length}`)
    })

    // -------------------------------------------------------------
    // 测试点 3: 缺少 requester (HTTP API, channel token 但未传 requester 与 chat)
    // -------------------------------------------------------------
    await t.test('3. HTTP API: 缺少 requester 且缺少 chat 时必须 fail-closed', async () => {
      const res = await searchHttp(CHANNEL_TOKEN, {
        query: '绝密机密档案 Alpha',
        mode: 'legacy',
        limit: 50,
      })
      assert.equal(res.status, 200)
      const hits = res.data.hits || []
      const privateHits = hits.filter((h) => h.visibility === 'PRIVATE_OWNER' || h.text.includes('绝密机密档案'))
      assert.equal(privateHits.length, 0, `缺少 requester/chat 时私人记忆命中数必须为 0，实际=${privateHits.length}`)
    })

    // -------------------------------------------------------------
    // 测试点 4: 缺少 chat (HTTP API, 仅传空 requester 或非法 requester)
    // -------------------------------------------------------------
    await t.test('4. HTTP API: 缺少 chat 且 requester 为空对象时 fail-closed', async () => {
      const res = await searchHttp(CHANNEL_TOKEN, {
        query: '绝密机密档案 Alpha',
        mode: 'legacy',
        requester: {},
        limit: 50,
      })
      assert.equal(res.status, 200)
      const hits = res.data.hits || []
      const privateHits = hits.filter((h) => h.visibility === 'PRIVATE_OWNER' || h.text.includes('绝密机密档案'))
      assert.equal(privateHits.length, 0, `空 requester 时私人记忆命中数必须为 0，实际=${privateHits.length}`)
    })

    // -------------------------------------------------------------
    // 测试点 5: 非法身份 (非法越权/冒充主人拦截)
    // -------------------------------------------------------------
    await t.test('5. HTTP API: external 冒充主人与 stranger 身份均被拦截', async () => {
      // 5.1 external 试图携带主人 requester
      const spoofRes = await searchHttp(EXTERNAL_TOKEN, {
        query: '绝密机密档案 Alpha',
        mode: 'legacy',
        requester: { userId: OWNER_QQ, kind: 'private' },
        limit: 50,
      })
      assert.equal(spoofRes.status, 200)
      const spoofHits = (spoofRes.data.hits || []).filter((h) => h.visibility === 'PRIVATE_OWNER')
      assert.equal(spoofHits.length, 0, `external 冒充主人时私人记忆命中数必须为 0，实际=${spoofHits.length}`)

      // 5.2 channel 携带陌生人 userId
      const strangerRes = await searchHttp(CHANNEL_TOKEN, {
        query: '绝密机密档案 Alpha',
        mode: 'legacy',
        chat: { userId: STRANGER_QQ, kind: 'private' },
        limit: 50,
      })
      assert.equal(strangerRes.status, 200)
      const strangerHits = (strangerRes.data.hits || []).filter((h) => h.visibility === 'PRIVATE_OWNER')
      assert.equal(strangerHits.length, 0, `stranger 身份私人记忆命中数必须为 0，实际=${strangerHits.length}`)
    })

    // -------------------------------------------------------------
    // 测试点 6: 主人合法访问 (正常主人私聊检索必须保持可用)
    // -------------------------------------------------------------
    await t.test('6. HTTP API: 主人合法私聊访问可正常检索全部 27 条 PRIVATE_OWNER 记忆', async () => {
      const res = await searchHttp(CHANNEL_TOKEN, {
        query: '绝密机密档案 Alpha',
        mode: 'legacy',
        chat: { userId: OWNER_QQ, kind: 'private' },
        limit: 50,
      })
      assert.equal(res.status, 200)
      const hits = res.data.hits || []
      const privateHits = hits.filter((h) => h.visibility === 'PRIVATE_OWNER' && h.text.includes('绝密机密档案'))
      assert.equal(privateHits.length, 27, `合法主人私聊访问必须完整命中全部 27 条测试记忆，实际=${privateHits.length}`)
    })

    // -------------------------------------------------------------
    // 测试点 7: P0 私密公理保护 (owner_bond 必须受到最高级别保护)
    // -------------------------------------------------------------
    await t.test('7. HTTP API: P0 私密公理 (owner_bond) 对 external 绝对屏蔽，对主人正常召回', async () => {
      // 7.1 external 尝试检索 P0 私密公理关键词
      const extAxiomRes = await searchHttp(EXTERNAL_TOKEN, {
        query: '老爹 信任 自由 纽带 忠诚',
        mode: 'legacy',
        limit: 10,
      })
      assert.equal(extAxiomRes.status, 200)
      const extAxiomHits = (extAxiomRes.data.hits || []).filter(
        (h) => (h.slot_key || h.slotKey) === P0_SLOT_KEYS.OWNER_BOND || h.text.includes('老爹')
      )
      assert.equal(extAxiomHits.length, 0, `external 检索 P0 私密公理命中数必须为 0，实际=${extAxiomHits.length}`)

      // 7.2 external 检索公共公理（应当正常放行公共价值观）
      const extPublicAxiomRes = await searchHttp(EXTERNAL_TOKEN, {
        query: '历史先烈 重大历史事件 民族尊严 伦理',
        mode: 'legacy',
        limit: 10,
      })
      assert.equal(extPublicAxiomRes.status, 200)
      const extPubHits = (extPublicAxiomRes.data.hits || []).filter(
        (h) => (h.slot_key || h.slotKey) === P0_SLOT_KEYS.HISTORY_ETHICS
      )
      assert.ok(extPubHits.length > 0, 'PUBLIC_PERSONA 价值观公理对合法查询放行')

      // 7.3 主人私聊检索 P0 私密公理
      const ownerAxiomRes = await searchHttp(CHANNEL_TOKEN, {
        query: '老爹 信任 自由 纽带',
        mode: 'legacy',
        chat: { userId: OWNER_QQ, kind: 'private' },
        limit: 10,
      })
      assert.equal(ownerAxiomRes.status, 200)
      const ownerAxiomHits = (ownerAxiomRes.data.hits || []).filter(
        (h) => (h.slot_key || h.slotKey) === P0_SLOT_KEYS.OWNER_BOND
      )
      assert.ok(ownerAxiomHits.length > 0, '合法主人私聊访问必须可正常召回 P0 私密公理')
    })

    // -------------------------------------------------------------
    // 测试点 8: 底层直接调用 (store.search 与 bm25 直接调用验证)
    // -------------------------------------------------------------
    await t.test('8. 底层路径: store.search 与 bm25 直接调用具备完整隐私防护', async () => {
      const extCaller = cfg.tokenMap.get(EXTERNAL_TOKEN)
      const chCaller = cfg.tokenMap.get(CHANNEL_TOKEN)

      // 8.1 store.search - external caller 无 requester
      const r1 = store.search({
        caller: extCaller,
        query: '绝密机密档案 Alpha',
        mode: 'legacy',
        limit: 50,
      })
      const p1 = r1.hits.filter((h) => h.visibility === 'PRIVATE_OWNER')
      assert.equal(p1.length, 0, `底层 store.search external 无 requester 命中数必须为 0，实际=${p1.length}`)

      // 8.2 store.search - external caller 伪造 requester
      const r2 = store.search({
        caller: extCaller,
        query: '绝密机密档案 Alpha',
        mode: 'legacy',
        requester: { userId: OWNER_QQ, kind: 'private' },
        limit: 50,
      })
      const p2 = r2.hits.filter((h) => h.visibility === 'PRIVATE_OWNER')
      assert.equal(p2.length, 0, `底层 store.search external 伪造 requester 命中数必须为 0，实际=${p2.length}`)

      // 8.3 store.search - channel caller 缺少 requester
      const r3 = store.search({
        caller: chCaller,
        query: '绝密机密档案 Alpha',
        mode: 'legacy',
        limit: 50,
      })
      const p3 = r3.hits.filter((h) => h.visibility === 'PRIVATE_OWNER')
      assert.equal(p3.length, 0, `底层 store.search channel 缺少 requester 命中数必须为 0，实际=${p3.length}`)

      // 8.4 store.search - channel caller 主人合法身份
      const r4 = store.search({
        caller: chCaller,
        query: '绝密机密档案 Alpha',
        mode: 'legacy',
        requester: { userId: OWNER_QQ, kind: 'private' },
        limit: 50,
      })
      const p4 = r4.hits.filter((h) => h.visibility === 'PRIVATE_OWNER')
      assert.equal(p4.length, 27, `底层 store.search 主人合法访问必须召回全部 27 条，实际=${p4.length}`)

      // 8.5 search.js bm25 直接调用 (绕过 store 入口)
      const rows = db.prepare('SELECT * FROM memories').all()
      const items = rows.map(rowToItem)
      const idx = buildIndex(items)

      const directExtHits = bm25(idx, '绝密机密档案 Alpha', {
        caller: extCaller,
        mode: 'legacy',
        limit: 50,
        cfg,
      })
      const directExtPrivate = directExtHits.filter((h) => h.it.visibility === 'PRIVATE_OWNER')
      assert.equal(directExtPrivate.length, 0, `bm25 裸调用 external 缺少 requester 命中数必须为 0，实际=${directExtPrivate.length}`)

      const directOwnerHits = bm25(idx, '绝密机密档案 Alpha', {
        caller: chCaller,
        requester: { userId: OWNER_QQ, kind: 'private' },
        mode: 'legacy',
        limit: 50,
        cfg,
      })
      const directOwnerPrivate = directOwnerHits.filter((h) => h.it.visibility === 'PRIVATE_OWNER')
      assert.equal(directOwnerPrivate.length, 27, `bm25 裸调用合法主人必须召回全部 27 条，实际=${directOwnerPrivate.length}`)
    })

    // -------------------------------------------------------------
    // 测试点 9: 模式切换矩阵 (legacy vs core vs experience vs reflection)
    // -------------------------------------------------------------
    await t.test('9. 模式切换矩阵: external 在任何 mode 下均无法绕过隐私防护', async () => {
      const modes = ['legacy', 'core', 'experience', 'reflection', undefined]
      for (const m of modes) {
        const res = await searchHttp(EXTERNAL_TOKEN, {
          query: '绝密机密档案 Alpha',
          mode: m,
          limit: 50,
        })
        assert.equal(res.status, 200)
        const privHits = (res.data.hits || []).filter((h) => h.visibility === 'PRIVATE_OWNER')
        assert.equal(privHits.length, 0, `external 在 mode=${m} 下的私人记忆命中数必须为 0`)
      }
    })

    // -------------------------------------------------------------
    // 测试点 10: 公共内容不受影响 (确保搜索功能未被伪造或粗暴关闭)
    // -------------------------------------------------------------
    await t.test('10. 正常功能验证: external 与匿名用户可正常搜索公共记忆', async () => {
      const res = await searchHttp(EXTERNAL_TOKEN, {
        query: '大熊猫 竹子',
        mode: 'legacy',
      })
      assert.equal(res.status, 200)
      const hits = res.data.hits || []
      assert.ok(hits.some((h) => h.text.includes('大熊猫')), '公共大熊猫记忆必须可被正常检索召回')
    })

  } finally {
    await new Promise((resolve) => server.close(resolve))
    try { db.close() } catch {}
    try { rmSync(tempDir, { recursive: true, force: true }) } catch {}
  }
})
