import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../src/config.js'
import { applyPolicyToConfig, createConfigPolicy, DEFAULT_POLICY, POLICY_DOMAINS } from '../src/config-policy.js'
import { createApi } from '../src/api.js'
import { DEFAULT_RELATIONSHIP_WHITELIST, isWhitelistedFriend } from '../src/policy.js'
import { openDb } from '../src/db.js'
import { createStore } from '../src/store.js'

const temporary = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-config-authority-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const syntheticConfig = (dir) => ({
  port: 17929,
  host: '127.0.0.1',
  identityId: 'synthetic-config-authority',
  dataDir: join(dir, 'data'),
  ownerQQ: '10000001',
  callers: { qq: { token: 'synthetic-config-token', base: 'channel', perms: ['context:read', 'update'] } },
  search: { ...DEFAULT_POLICY.memory.search },
  autoMem: structuredClone(DEFAULT_POLICY.memory.autoMem),
})

test('Core autoMem loader 与消费者统一为 enabled 对象，环境变量优先于 JSON', (t) => {
  const dir = temporary(t)
  const file = join(dir, 'core.json')
  writeFileSync(file, JSON.stringify({ ...syntheticConfig(dir), autoMem: { shadow: true, tier1: false, tier2: { enabled: false } } }))
  const saved = Object.fromEntries(['MC_AUTO_MEM_SHADOW', 'MC_AUTO_MEM_TIER1', 'MC_AUTO_MEM_TIER2'].map((key) => [key, process.env[key]]))
  try {
    delete process.env.MC_AUTO_MEM_SHADOW
    delete process.env.MC_AUTO_MEM_TIER1
    delete process.env.MC_AUTO_MEM_TIER2
    const cfg = loadConfig(file)
    assert.deepEqual(cfg.autoMem.shadow, { enabled: true })
    assert.deepEqual(cfg.autoMem.tier1, { enabled: false })
    assert.deepEqual(cfg.autoMem.tier2, { enabled: false })
    process.env.MC_AUTO_MEM_SHADOW = 'false'
    process.env.MC_AUTO_MEM_TIER1 = 'true'
    const overridden = loadConfig(file)
    assert.deepEqual(overridden.autoMem.shadow, { enabled: false })
    assert.deepEqual(overridden.autoMem.tier1, { enabled: true })
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('Core 策略持久化 JSON 值，环境变量在每次启动后仍优先于策略', (t) => {
  const dir = temporary(t)
  const file = join(dir, 'core.json')
  const policyFile = join(dir, 'policy.json')
  writeFileSync(file, JSON.stringify({ ...syntheticConfig(dir), autoMem: { shadow: false, tier1: true } }))
  const saved = Object.fromEntries(['MC_AUTO_MEM_SHADOW', 'MC_AUTO_MEM_TIER1'].map((key) => [key, process.env[key]]))
  try {
    process.env.MC_AUTO_MEM_SHADOW = 'true'
    process.env.MC_AUTO_MEM_TIER1 = 'false'
    const cfg = loadConfig(file, { applyEnvOverrides: false })
    assert.deepEqual(cfg.autoMem.shadow, { enabled: false })
    assert.deepEqual(cfg.autoMem.tier1, { enabled: true })
    const policy = createConfigPolicy({ cfg, file: policyFile })
    assert.deepEqual(cfg.autoMem.shadow, { enabled: true })
    assert.deepEqual(cfg.autoMem.tier1, { enabled: false })
    policy.update({ patch: { ownerName: '环境变量合成主人' }, expectedRevision: policy.snapshot().revision })
    const reopened = createConfigPolicy({ cfg, file: policyFile })
    assert.deepEqual(reopened.snapshot().policy.memory.autoMem.shadow, { enabled: false })
    assert.deepEqual(reopened.snapshot().policy.memory.autoMem.tier1, { enabled: true })
    assert.deepEqual(cfg.autoMem.shadow, { enabled: true })
    assert.deepEqual(cfg.autoMem.tier1, { enabled: false })
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('Core 策略 Schema 拒绝未知字段、错误类型和越界值', (t) => {
  const dir = temporary(t)
  const cfg = { dataDirAbs: dir, search: { ...DEFAULT_POLICY.memory.search }, autoMem: structuredClone(DEFAULT_POLICY.memory.autoMem) }
  const policy = createConfigPolicy({ cfg, file: join(dir, 'policy.json') })
  assert.throws(() => policy.update({ patch: { unknownDomain: true } }), /CONFIG_POLICY_INVALID/)
  assert.throws(() => policy.update({ patch: { speakUp: { maxPerDay: 5 } } }), /CONFIG_POLICY_INVALID/)
  assert.throws(() => policy.update({ patch: { diary: { windowStart: '99:99' } } }), /CONFIG_POLICY_INVALID/)
  assert.throws(() => policy.update({ patch: { memory: { recallCount: '6' } } }), /CONFIG_POLICY_INVALID/)
  assert.throws(() => policy.update({ patch: { allow: { private: ['abc123'] } } }), /CONFIG_POLICY_INVALID/)
  assert.throws(() => policy.update({ patch: { group: { overrides: { '123': {} } } } }), /CONFIG_POLICY_INVALID/)
  assert.deepEqual(Object.keys(policy.snapshot().policy), POLICY_DOMAINS)
})

test('Core 策略保存后真实读回，revision 冲突拒绝，迁移不覆盖已触碰字段', (t) => {
  const dir = temporary(t)
  const file = join(dir, 'policy.json')
  const cfg = { dataDirAbs: dir, search: { ...DEFAULT_POLICY.memory.search }, autoMem: structuredClone(DEFAULT_POLICY.memory.autoMem), memory: { coreUrl: 'http://127.0.0.1:1', coreToken: 'synthetic-secret' } }
  const policy = createConfigPolicy({ cfg, file })
  const first = policy.snapshot()
  const updated = policy.update({ patch: { ownerName: '合成主人', memory: { recallCount: 9 } }, expectedRevision: first.revision })
  assert.equal(updated.ok, true)
  assert.equal(updated.policy.ownerName, '合成主人')
  assert.equal(updated.policy.memory.recallCount, 9)
  assert.equal(cfg.memory.coreToken, 'synthetic-secret')
  assert.equal(cfg.memory.recallCount, 9)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).policy, updated.policy)
  const conflict = policy.update({ patch: { ownerName: '不应写入' }, expectedRevision: first.revision })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.http, 409)
  const migrated = policy.update({ mode: 'migrate', patch: { ownerName: '旧值不得覆盖', speakUp: { idleMinutes: 77 } } })
  assert.equal(migrated.ok, true)
  assert.equal(migrated.policy.ownerName, '合成主人')
  assert.equal(migrated.policy.speakUp.idleMinutes, 77)
  const reopened = createConfigPolicy({ cfg, file })
  assert.deepEqual(reopened.snapshot().policy, migrated.policy)
})

test('Core 策略文件损坏时 Fail-Closed，不静默重建默认值', (t) => {
  const dir = temporary(t)
  const file = join(dir, 'policy.json')
  writeFileSync(file, '{broken')
  const cfg = { dataDirAbs: dir, search: { ...DEFAULT_POLICY.memory.search }, autoMem: structuredClone(DEFAULT_POLICY.memory.autoMem) }
  assert.throws(() => createConfigPolicy({ cfg, file }), /CONFIG_POLICY_CORRUPT/)
})

test('Core 配置 API 要求认证与权限，保存后返回真实 revision 和 identity', async (t) => {
  const dir = temporary(t)
  const cfg = syntheticConfig(dir)
  cfg.tokenMap = new Map([[cfg.callers.qq.token, { name: 'qq', base: 'channel', perms: new Set(cfg.callers.qq.perms) }]])
  const configPolicy = createConfigPolicy({ cfg, file: join(dir, 'policy.json') })
  const store = { health: () => ({ status: 'ok', schemaVersion: 1, identity: { identity_id: cfg.identityId } }), audit: () => {} }
  const server = createApi({ cfg, store, configPolicy })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`
  const unauthorized = await fetch(`${base}/v1/config`)
  assert.equal(unauthorized.status, 401)
  const before = await fetch(`${base}/v1/config`, { headers: { authorization: `Bearer ${cfg.callers.qq.token}` } }).then((r) => r.json())
  assert.equal(before.ok, true)
  assert.equal(before.authority, 'memory-core')
  assert.equal(before.identity.ownerQQ, '10000001')
  const missingRevision = await fetch(`${base}/v1/config`, { method: 'POST', headers: { authorization: `Bearer ${cfg.callers.qq.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ patch: { ownerName: '不得写入' } }) }).then((r) => r.json())
  assert.equal(missingRevision.error, 'CONFIG_POLICY_REVISION_REQUIRED')
  const saved = await fetch(`${base}/v1/config`, { method: 'POST', headers: { authorization: `Bearer ${cfg.callers.qq.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ patch: { ownerName: 'API 合成主人' }, expectedRevision: before.revision }) }).then((r) => r.json())
  assert.equal(saved.ok, true)
  assert.notEqual(saved.revision, before.revision)
  const readBack = await fetch(`${base}/v1/config`, { headers: { authorization: `Bearer ${cfg.callers.qq.token}` } }).then((r) => r.json())
  assert.equal(readBack.policy.ownerName, 'API 合成主人')
  assert.equal(readBack.revision, saved.revision)
})

test('反思缺少 LLM Key 时明确 503，不进入 stub 空结果路径', async (t) => {
  const dir = temporary(t)
  const saved = process.env.MC_LLM_API_KEY
  delete process.env.MC_LLM_API_KEY
  try {
    const db = openDb(join(dir, 'memory-core.db'))
    try {
      const cfg = { ...syntheticConfig(dir), ownerQQ: '10000001', identityId: 'synthetic-reflection', dataDirAbs: dir, llm: { type: 'http', apiKeyEnv: 'MC_LLM_API_KEY' } }
      const store = createStore({ db, cfg })
      const result = await store.triggerReflection({ caller: { name: 'qq', base: 'channel', perms: new Set(['propose']) }, body: {} })
      assert.equal(result.ok, false)
      assert.equal(result.http, 503)
      assert.equal(result.error, 'LLM_NOT_CONFIGURED')
    } finally {
      db.close()
    }
  } finally {
    if (saved === undefined) delete process.env.MC_LLM_API_KEY
    else process.env.MC_LLM_API_KEY = saved
  }
})

test('关系白名单默认只含主人，不携带源码个人账号', () => {
  assert.deepEqual(DEFAULT_RELATIONSHIP_WHITELIST, [])
  assert.equal(isWhitelistedFriend({ ownerQQ: '10000001' }, '10000001'), true)
  assert.equal(isWhitelistedFriend({ ownerQQ: '10000001' }, '20000002'), false)
  assert.equal(isWhitelistedFriend({ ownerQQ: '10000001', relationshipWhitelist: ['20000002'] }, '20000002'), true)
})

test('Core 策略应用保留 Plugin 技术连接字段，不把 Secret 当业务策略', () => {
  const cfg = { memory: { coreUrl: 'http://127.0.0.1:7921', coreToken: 'synthetic', credentialDir: 'synthetic-dir', timeoutMs: 800, useCore: true } }
  applyPolicyToConfig(cfg, DEFAULT_POLICY)
  assert.equal(cfg.memory.coreUrl, 'http://127.0.0.1:7921')
  assert.equal(cfg.memory.coreToken, 'synthetic')
  assert.equal(cfg.memory.credentialDir, 'synthetic-dir')
  assert.equal(cfg.memory.recallCount, 6)
  assert.equal(Object.hasOwn(cfg.policy.memory, 'coreToken'), false)
})

test('C02: 映射字段支持单项删除、空对象清空、重启持久与防迁移复活，普通对象保持部分合并', (t) => {
  const dir = temporary(t)
  const file = join(dir, 'policy.json')
  const cfg = { dataDirAbs: dir, search: { ...DEFAULT_POLICY.memory.search }, autoMem: structuredClone(DEFAULT_POLICY.memory.autoMem) }
  const policy = createConfigPolicy({ cfg, file })
  const r1 = policy.update({
    expectedRevision: policy.snapshot().revision,
    patch: {
      chatModels: {
        privates: {
          '10000001': { provider: 'p1', model: 'm1', reasoningEffort: 'low' },
          '10000002': { provider: 'p2', model: 'm2', reasoningEffort: 'high' },
        },
        groups: { '20000001': { provider: 'pg', model: 'mg', reasoningEffort: '' } },
      },
      speakUp: { idleMinutes: 55 },
    },
  })
  assert.equal(r1.ok, true)
  assert.equal(r1.policy.speakUp.minIntervalMinutes, DEFAULT_POLICY.speakUp.minIntervalMinutes)

  // 单项删除：只保留 10000001
  const r2 = policy.update({
    expectedRevision: r1.revision,
    patch: { chatModels: { privates: { '10000001': { provider: 'p1', model: 'm1', reasoningEffort: 'low' } } } },
  })
  assert.equal(r2.ok, true)
  assert.deepEqual(Object.keys(r2.policy.chatModels.privates), ['10000001'])
  assert.deepEqual(Object.keys(r2.policy.chatModels.groups), ['20000001'])

  // 并发冲突拒绝
  const conflict = policy.update({ expectedRevision: r1.revision, patch: { chatModels: { privates: {} } } })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.http, 409)

  // 空映射清空 + 重启持久
  const r3 = policy.update({ expectedRevision: r2.revision, patch: { chatModels: { privates: {} } } })
  assert.equal(r3.ok, true)
  assert.notEqual(r3.revision, r2.revision)
  assert.deepEqual(r3.policy.chatModels.privates, {})

  const reopened = createConfigPolicy({ cfg, file })
  assert.deepEqual(reopened.snapshot().policy.chatModels.privates, {})
  assert.equal(reopened.snapshot().revision, r3.revision)

  // 迁移不得复活已清空的映射项
  const r4 = reopened.update({
    mode: 'migrate',
    patch: { chatModels: { privates: { '10000002': { provider: 'old', model: 'old', reasoningEffort: '' } } } },
  })
  assert.equal(r4.ok, true)
  assert.deepEqual(r4.policy.chatModels.privates, {})
})

test('C05: 群级覆盖保持稀疏结构，不扩充系统默认值，删除后恢复空覆盖', (t) => {
  const dir = temporary(t)
  const file = join(dir, 'policy.json')
  const cfg = { dataDirAbs: dir, search: { ...DEFAULT_POLICY.memory.search }, autoMem: structuredClone(DEFAULT_POLICY.memory.autoMem) }
  const policy = createConfigPolicy({ cfg, file })
  const r1 = policy.update({
    expectedRevision: policy.snapshot().revision,
    patch: { group: { interjectChance: 0.4, overrides: { '30000001': { cooldownSec: 45 } } } },
  })
  assert.equal(r1.ok, true)
  assert.equal(r1.policy.group.interjectChance, 0.4)
  assert.deepEqual(r1.policy.group.overrides['30000001'], { cooldownSec: 45 })

  const reopened = createConfigPolicy({ cfg, file })
  assert.deepEqual(reopened.snapshot().policy.group.overrides['30000001'], { cooldownSec: 45 })

  const r2 = reopened.update({ expectedRevision: r1.revision, patch: { group: { overrides: {} } } })
  assert.equal(r2.ok, true)
  assert.deepEqual(r2.policy.group.overrides, {})
})

test('C07: touched 严格校验拒绝非法路径，revision 覆盖 touched，无变化迁移不改时间戳', (t) => {
  const dir = temporary(t)
  const badFile = join(dir, 'bad-policy.json')
  writeFileSync(badFile, JSON.stringify({ schemaVersion: 1, policy: DEFAULT_POLICY, touched: ['unknown.domain'] }))
  const cfg = { dataDirAbs: dir, search: { ...DEFAULT_POLICY.memory.search }, autoMem: structuredClone(DEFAULT_POLICY.memory.autoMem) }
  assert.throws(() => createConfigPolicy({ cfg, file: badFile }), /CONFIG_POLICY_INVALID/)

  const file = join(dir, 'policy.json')
  const policy = createConfigPolicy({ cfg, file })
  const s0 = policy.snapshot()
  // 仅改变 touched（清空原本为空的 chatModels.privates）也必须改变 revision
  const s1 = policy.update({ expectedRevision: s0.revision, patch: { chatModels: { privates: {} } } })
  assert.equal(s1.ok, true)
  assert.notEqual(s1.revision, s0.revision)
  assert.ok(s1.touched.includes('chatModels.privates'))

  // 重复无变化迁移不修改 updatedAt 或 revision
  const m1 = policy.update({ mode: 'migrate', patch: { ownerName: '旧主人' } })
  assert.equal(m1.ok, true)
  const m2 = policy.update({ mode: 'migrate', patch: { ownerName: '旧主人' } })
  assert.equal(m2.ok, true)
  assert.equal(m2.unchanged, true)
  assert.equal(m2.updatedAt, m1.updatedAt)
  assert.equal(m2.revision, m1.revision)
})

test('C08: Core snapshot 区分 persisted policy、effectivePolicy 与 envOverrides', (t) => {
  const dir = temporary(t)
  const file = join(dir, 'policy.json')
  const saved = process.env.MC_AUTO_MEM_SHADOW
  process.env.MC_AUTO_MEM_SHADOW = 'true'
  try {
    const cfg = { dataDirAbs: dir, search: { ...DEFAULT_POLICY.memory.search }, autoMem: structuredClone(DEFAULT_POLICY.memory.autoMem) }
    const policy = createConfigPolicy({ cfg, file })
    const snap = policy.snapshot()
    assert.equal(snap.policy.memory.autoMem.shadow.enabled, false)
    assert.equal(snap.effectivePolicy.memory.autoMem.shadow.enabled, true)
    assert.equal(snap.envOverrides['memory.autoMem.shadow.enabled'].env, 'MC_AUTO_MEM_SHADOW')
    assert.equal(snap.envOverrides['memory.autoMem.shadow.enabled'].persistedValue, false)
    assert.equal(snap.envOverrides['memory.autoMem.shadow.enabled'].effectiveValue, true)
  } finally {
    if (saved === undefined) delete process.env.MC_AUTO_MEM_SHADOW
    else process.env.MC_AUTO_MEM_SHADOW = saved
  }
})
