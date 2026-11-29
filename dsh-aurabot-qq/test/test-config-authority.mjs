import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { apply } from '../src/host.js'
import { loadConfig, normalize, publicConfig, registerAllSecretsFromConfig, registerModuleSecrets, registerSecretField } from '../src/core/config.js'
import { applyCoreSnapshot, configAuthorityMetadata, corePolicyFromConfig, failClosedCoreConfig, isCoreEnabled, persistablePluginConfig, splitConfigPatch } from '../src/core/config-authority.js'
import { redact } from '../src/core/redact.js'
import { parseCommand, runCommand } from '../src/chat/commands.js'
import { STAGING_PERSONA_SHA256 } from '../src/security/core-integrity.js'
import { MemoryCoreClient } from '../src/features/memory-core-client.js'
import { createResilientClient } from '../src/features/offline/resilient-client.mjs'

function mockContext(routes, logs) {
  return {
    on: () => () => {},
    interval: () => ({ unref() {} }),
    agents: { on: () => {} },
    sessions: { on: () => {} },
    webServer: { port: 0, register: (route) => { routes.push(route); return () => {} } },
    connection: { requestRejection: () => null },
    timer: { setInterval: () => ({ unref() {} }), setTimeout: () => ({ unref() {} }) },
    workspaceRegistry: { list: () => [], create: async (path, title) => ({ path, title }) },
    attachments: {},
    systemPrompt: { variable: () => {} },
    llm: { listProviders: () => [] },
    effect: (fn) => fn(),
    provide: () => {},
    get: () => null,
    logger: { info: (message) => logs.push(String(message)), warn: (message) => logs.push(String(message)), error: (message) => logs.push(String(message)), debug: () => {} },
  }
}

async function invokeRoute(route, { method = 'GET', body = null } = {}) {
  assert.ok(route, '面板路由不存在')
  let payload = ''
  const response = { statusCode: 0, setHeader() {}, end(value) { payload += Buffer.isBuffer(value) ? value.toString('utf8') : String(value) } }
  const req = Readable.from(body === null ? [] : [Buffer.from(JSON.stringify(body))])
  req.url = route.path
  req.method = method
  req.headers = {}
  await route.handler(req, response)
  return { status: response.statusCode, body: payload ? JSON.parse(payload) : null }
}

async function invoke(routes, suffix, options) {
  return invokeRoute(routes.find((item) => item.kind === 'exact' && item.path === `/aurabot/api${suffix}`), options)
}

const MAP_PATHS = new Set(['chatModels.privates', 'chatModels.groups', 'group.overrides'])
const merge = (base, patch, prefix = '') => {
  const out = structuredClone(base)
  for (const [key, value] of Object.entries(patch || {})) {
    const path = prefix ? `${prefix}.${key}` : key
    if (MAP_PATHS.has(path)) {
      out[key] = structuredClone(value)
    } else {
      out[key] = value && typeof value === 'object' && !Array.isArray(value) && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key]) ? merge(out[key], value, path) : structuredClone(value)
    }
  }
  return out
}

const revision = (policy, touched = []) => createHash('sha256').update(JSON.stringify({ policy, touched: [...touched].sort() })).digest('hex')

async function fakeCore(policy, { readbackTamper = null, onGet = null, onPost = null, touched = [] } = {}) {
  let snapshot = { ok: true, schemaVersion: 1, authority: 'memory-core', revision: revision(policy, touched), policy: structuredClone(policy), effectivePolicy: structuredClone(policy), envOverrides: {}, touched: structuredClone(touched), identity: { ownerQQ: '10000009', identityId: 'synthetic-core-identity' }, runtime: { status: 'ok' } }
  let getCount = 0
  let postCount = 0
  const posted = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') : {}
    let status = 200
    let data = { ok: true }
    if (req.url === '/v1/config' && req.method === 'GET') {
      getCount++
      if (onGet) {
        const custom = onGet(structuredClone(snapshot), getCount)
        if (custom) {
          res.writeHead(custom.status || 200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(custom.data))
          return
        }
      }
      data = readbackTamper ? readbackTamper(structuredClone(snapshot), getCount) : snapshot
    }
    if (req.url === '/v1/config' && req.method === 'POST') {
      postCount++
      posted.push(structuredClone(body))
      if (onPost) {
        const custom = onPost(structuredClone(snapshot), body, postCount)
        if (custom) {
          if (custom.mutate) snapshot = custom.mutate(snapshot)
          res.writeHead(custom.status || 200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(custom.data))
          return
        }
      }
      if (body.expectedRevision !== snapshot.revision) {
        status = 409
        data = { ok: false, error: 'CONFIG_POLICY_REVISION_CONFLICT', revision: snapshot.revision }
      } else if (body.mode === 'migrate') {
        for (const [k, v] of Object.entries(body.patch || {})) {
          if (!snapshot.touched.some((path) => path === k || path.startsWith(`${k}.`))) {
            snapshot.policy[k] = structuredClone(v)
            snapshot.touched.push(k)
          }
        }
        snapshot.effectivePolicy = structuredClone(snapshot.policy)
        snapshot.revision = revision(snapshot.policy, snapshot.touched)
        data = snapshot
      } else {
        snapshot.policy = merge(snapshot.policy, body.patch)
        snapshot.effectivePolicy = structuredClone(snapshot.policy)
        for (const k of Object.keys(body.patch || {})) if (!snapshot.touched.includes(k)) snapshot.touched.push(k)
        snapshot.revision = revision(snapshot.policy, snapshot.touched)
        data = snapshot
      }
    }
    if (req.url === '/v1/agency/status') data = { ok: true, status: {} }
    if (req.url === '/v1/traits') data = { ok: true, traits: [] }
    if (req.url === '/health') data = { status: 'ok', identity: { identity_id: 'synthetic-core-identity' } }
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(data))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, url: `http://127.0.0.1:${server.address().port}`, snapshot: () => snapshot, getCount: () => getCount, postCount: () => postCount, posted: () => posted }
}

test('Plugin 配置归一化消除幽灵项、修复默认冲突并脱敏 Core Token', () => {
  const cfg = normalize({
    profilePerms: { douyinDm: 'off' },
    group: { ownerBrief: { enabled: true, lines: 20 } },
    tabs: { old: true },
    bili: { sessdata: 'synthetic-sessdata-tail', biliJct: 'synthetic-bili-jct-tail' },
    memory: { coreToken: 'synthetic-core-token', adminToken: 'synthetic-admin-token' },
    diary: { windowStart: '99:99' },
  })
  assert.equal(cfg.profilePerms.douyinDm, 'off')
  assert.equal(Object.hasOwn(cfg.group, 'ownerBrief'), false)
  assert.equal(Object.hasOwn(cfg, 'tabs'), false)
  assert.equal(cfg.diary.windowStart, '10:00')
  assert.equal(cfg.speakUp.minIntervalMinutes, 60)
  assert.equal(cfg.speakUp.maxIntervalMinutes, 180)
  assert.equal(cfg.speakUp.maxPerDay, 4)
  const pub = publicConfig(cfg)
  assert.equal(pub.memory.coreToken, '')
  assert.equal(pub.memory.adminToken, '')
  assert.equal(pub.memory.coreTokenSet, true)
  assert.equal(pub.memory.adminTokenSet, true)
  assert.equal(pub.bili.sessdata, '')
  assert.equal(pub.bili.biliJct, '')
  assert.equal(Object.hasOwn(pub.bili, 'sessdataHint'), false)
  assert.equal(Object.hasOwn(pub.bili, 'biliJctHint'), false)
})

test('Plugin 配置损坏明确停机并保留现场', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aurabot-config-corrupt-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const saved = Object.fromEntries(['AURABOT_DATA_DIR', 'DSH_HOME'].map((key) => [key, process.env[key]]))
  try {
    process.env.AURABOT_DATA_DIR = root
    process.env.DSH_HOME = root
    writeFileSync(join(root, 'config.json'), '{broken')
    assert.throws(() => loadConfig(), /AURABOT_CONFIG_CORRUPT/)
    assert.equal(existsSync(join(root, 'config.json')), false)
    const quarantined = readdirSync(root).find((name) => name.startsWith('config.json.corrupt-'))
    assert.ok(quarantined)
    assert.equal(readFileSync(join(root, quarantined), 'utf8'), '{broken')
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('Core/Plugin 字段拆分、持久化收敛与快照应用保持技术 Secret', () => {
  const cfg = normalize({ ownerQQ: '10000001', ownerName: '旧主人', botQQ: '10000002', memory: { coreUrl: 'http://127.0.0.1:1', coreToken: 'synthetic', adminToken: 'synthetic-admin', useCore: true } })
  const patch = splitConfigPatch({ ownerName: '新主人', botQQ: '10000003', ownerQQ: '20000000' })
  assert.deepEqual(Object.keys(patch.core), ['ownerName'])
  assert.equal(patch.plugin.botQQ, '10000003')
  assert.equal(Object.hasOwn(patch.plugin, 'ownerQQ'), false)
  assert.throws(() => splitConfigPatch({ memory: { unknownField: true } }), /memory\.unknownField/)
  assert.throws(() => splitConfigPatch({ memory: null }), /memory 必须是对象/)
  assert.deepEqual(splitConfigPatch({ memory: { coreTokenSet: true, adminTokenSet: false, recallCount: 7 } }), { core: { memory: { recallCount: 7 } }, plugin: {} })
  const persisted = persistablePluginConfig(cfg)
  assert.equal(Object.hasOwn(persisted, 'ownerQQ'), false)
  assert.equal(Object.hasOwn(persisted, 'persona'), false)
  assert.equal(persisted.memory.coreToken, 'synthetic')
  assert.equal(Object.hasOwn(persisted.memory, 'recallCount'), false)
  const snapshot = { ok: true, schemaVersion: 1, authority: 'memory-core', revision: 'synthetic', policy: corePolicyFromConfig(normalize({ ownerName: 'Core 主人' })), identity: { ownerQQ: '10000009' } }
  const effective = applyCoreSnapshot(cfg, snapshot)
  assert.equal(effective.ownerQQ, '10000009')
  assert.equal(effective.ownerName, 'Core 主人')
  assert.equal(effective.memory.coreToken, 'synthetic')
  assert.throws(() => applyCoreSnapshot(cfg, { ...snapshot, identity: { ownerQQ: 'abc10000009' } }), /CORE_OWNER_IDENTITY_REQUIRED/)
  const closed = failClosedCoreConfig(cfg)
  assert.equal(closed.ownerQQ, '')
  assert.equal(closed.speakUp.enabled, false)
  assert.equal(closed.diary.enabled, false)
  assert.equal(closed.memory.enabled, false)
  const meta = configAuthorityMetadata({ cfg: closed, coreState: { status: 'unavailable', source: 'unavailable', error: 'offline' } })
  assert.equal(meta.groups.ownerName.editable, false)
  assert.equal(meta.groups.ownerQQ.editable, false)
  const authority = configAuthorityMetadata({
    cfg: effective,
    coreState: { status: 'core', source: 'core' },
    persistedCore: snapshot,
    publicEffective: publicConfig(effective),
    publicPersisted: publicConfig(persisted),
  })
  assert.equal(authority.groups.memory.authority, 'core+plugin')
  assert.equal(authority.groups.memory.persistedValue.coreUrl, 'http://127.0.0.1:1')
  assert.equal(authority.groups.memory.persistedValue.recallCount, 6)
  assert.equal(authority.groups.snowluma.authority, 'plugin+secret')
  registerSecretField(['ext', 'demo', 'password'])
  const dynamic = normalize({ ext: { demo: { password: 'synthetic-dynamic-secret', mode: 'safe' } } })
  const dynamicPublic = publicConfig(dynamic)
  const dynamicAuthority = configAuthorityMetadata({ cfg: dynamic, publicEffective: dynamicPublic, publicPersisted: dynamicPublic, secretPaths: ['ext.demo.password'] })
  assert.equal(dynamicAuthority.groups.ext.authority, 'plugin+secret')
  assert.equal(dynamicPublic.ext.demo.password, '')
  assert.doesNotMatch(JSON.stringify(dynamicAuthority), /synthetic-dynamic-secret/)
})

test('Desktop/Web 共用客户端移除明文密码与无效群摘要，提供配置权威页', () => {
  const client = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(client, /PasswordPeek|function OwnerBrief|group\.ownerBrief/)
  assert.match(client, /function ConfigAuthority/)
  assert.match(client, /function AuthorityNote/)
  assert.match(client, /const effectLabel/)
  assert.match(client, /h\(AuthorityNote, \{ st, path: 'ownerName' \}\)/)
  assert.match(client, /配置组 ' \+ path/)
  assert.match(client, /config: ConfigAuthority/)
  assert.match(client, /不显示、不复制明文/)
  assert.doesNotMatch(client, /sessdataHint|biliJctHint|只显示结尾几位/)
  assert.match(client, /Core 记忆管理/)
})

test('Host 从 Core 读取策略、保存时先写 Core 再读回，Plugin 只持久化技术字段', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aurabot-host-config-authority-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'plugins-data', 'aurabot')
  const personaDir = join(dataDir, 'personas')
  const workspace = join(root, 'Runtime', 'qq-chats')
  mkdirSync(personaDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const fixture = join(import.meta.dirname, 'fixtures', 'rev312-staging-persona.md')
  assert.equal(createHash('sha256').update(readFileSync(fixture)).digest('hex'), STAGING_PERSONA_SHA256)
  copyFileSync(fixture, join(personaDir, 'dafeiyu.md'))
  const initial = normalize({
    enabled: false,
    dryRun: true,
    setupDone: true,
    botQQ: '10000002',
    ownerQQ: '10000001',
    ownerName: 'Plugin 旧主人',
    gateway: 'onebot',
    snowluma: { dir: join(root, 'SnowLuma'), autoStart: false, autoAttach: false },
    memory: { useCore: true, resilient: false, timeoutMs: 1000 },
  })
  const core = await fakeCore(corePolicyFromConfig(initial))
  t.after(() => new Promise((resolve) => core.server.close(resolve)))
  initial.memory.coreUrl = core.url
  initial.memory.coreToken = 'synthetic-core-token'
  initial.memory.adminToken = 'synthetic-admin-token'
  const saved = Object.fromEntries(['DAFEIYU_ROOT', 'AURABOT_WORKSPACE', 'AURABOT_DATA_DIR', 'DSH_HOME', 'AURABOT_PERSONA_TARGET'].map((key) => [key, process.env[key]]))
  process.env.DAFEIYU_ROOT = root
  process.env.AURABOT_WORKSPACE = workspace
  process.env.AURABOT_DATA_DIR = dataDir
  process.env.DSH_HOME = root
  process.env.AURABOT_PERSONA_TARGET = 'staging'
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify(initial))
  const routes = []
  const logs = []
  let api
  try {
    api = apply(mockContext(routes, logs))
    await api.ready
    const state = await invoke(routes, '/state')
    assert.equal(state.body.ok, true)
    assert.equal(state.body.configAuthority.core.status, 'core')
    assert.equal(state.body.config.ownerQQ, '10000009')
    assert.equal(state.body.config.ownerName, 'Plugin 旧主人')
    assert.equal(state.body.config.memory.coreToken, '')
    assert.equal(state.body.config.memory.adminToken, '')
    assert.equal(state.body.configAuthority.groups.ownerQQ.editable, false)

    const savedState = await invoke(routes, '/save', { method: 'POST', body: { patch: { ownerName: 'Core 新主人', botQQ: '10000003' }, expectedRevision: state.body.configAuthority.core.revision } })
    assert.equal(savedState.body.ok, true)
    assert.equal(savedState.body.config.ownerName, 'Core 新主人')
    assert.equal(savedState.body.config.botQQ, '10000003')
    assert.equal(savedState.body.saveVerification.ok, true)
    assert.equal(savedState.body.saveVerification.core.readBack, true)
    assert.equal(core.snapshot().policy.ownerName, 'Core 新主人')

    const disk = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'))
    assert.equal(Object.hasOwn(disk, 'ownerQQ'), false)
    assert.equal(Object.hasOwn(disk, 'ownerName'), false)
    assert.equal(Object.hasOwn(disk, 'persona'), false)
    assert.equal(disk.botQQ, '10000003')
    assert.equal(disk.memory.coreToken, 'synthetic-core-token')
    assert.equal(Object.hasOwn(disk.memory, 'recallCount'), false)

    const password = await invoke(routes, '/snowluma/password')
    assert.equal(Object.hasOwn(password.body, 'password'), false)
    assert.equal(typeof password.body.passwordSet, 'boolean')

    await new Promise((resolve) => core.server.close(resolve))
    const offlineBody = { patch: { ownerName: '离线不得保存', botQQ: '10000004' }, expectedRevision: savedState.body.configAuthority.core.revision }
    const rejected = await invoke(routes, '/save', { method: 'POST', body: offlineBody })
    assert.equal(rejected.body.ok, false)
    assert.match(rejected.body.message, /Core 配置当前离线或服务异常/)
    assert.equal(rejected.body.config.botQQ, '10000003')
    assert.equal(rejected.body.saveVerification.readBack, false)
    assert.notEqual(rejected.body.configAuthority.core.status, 'core')
  } finally {
    try { api?.hub?.disposeRecentMedia?.() } catch {}
    try { api?.modules?.dispose?.() } catch {}
    try { api?.onebot?.stop?.() } catch {}
    try { api?.snowluma?.dispose?.() } catch {}
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('C11: 配置损坏后连续重启保持 Fail-Closed，人工恢复后正常启动', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aurabot-config-corrupt-lock-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const saved = Object.fromEntries(['AURABOT_DATA_DIR', 'DSH_HOME'].map((key) => [key, process.env[key]]))
  try {
    process.env.AURABOT_DATA_DIR = root
    process.env.DSH_HOME = root
    writeFileSync(join(root, 'config.json'), '{corrupt')
    assert.throws(() => loadConfig(), /AURABOT_CONFIG_CORRUPT/)
    assert.throws(() => loadConfig(), /AURABOT_CONFIG_CORRUPT_LOCKED/)
    assert.throws(() => loadConfig(), /AURABOT_CONFIG_CORRUPT_LOCKED/)
    assert.equal(existsSync(join(root, 'config.json')), false)
    // 人工恢复有效配置后正常启动
    writeFileSync(join(root, 'config.json'), JSON.stringify({ botQQ: '10000002' }))
    const recovered = loadConfig()
    assert.equal(recovered.botQQ, '10000002')
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('C06 & C10: 拒绝缺域快照、环境变量启用判定一致、停用扩展 Secret 仍受保护', () => {
  const cfg = normalize({ ownerQQ: '10000001', ext: { disabledMod: { apiSecret: 'synthetic-disabled-secret-val' } } })
  const partial = { ok: true, schemaVersion: 1, authority: 'memory-core', revision: 'rev-1', policy: { ownerName: '只有部分域' }, identity: { ownerQQ: '10000009' } }
  assert.throws(() => applyCoreSnapshot(cfg, partial), /CORE_CONFIG_SNAPSHOT_INCOMPLETE/)

  const savedEnv = process.env.AURABOT_USE_MEMORY_CORE
  try {
    process.env.AURABOT_USE_MEMORY_CORE = '1'
    assert.equal(isCoreEnabled({ memory: { useCore: false } }), true)
  } finally {
    if (savedEnv === undefined) delete process.env.AURABOT_USE_MEMORY_CORE
    else process.env.AURABOT_USE_MEMORY_CORE = savedEnv
  }

  // C10: 未启动扩展模块也通过 registerModuleSecrets 登记 Secret 并纳入脱敏与公开投影
  registerModuleSecrets({ id: 'disabledMod', settings: [{ key: 'apiSecret', type: 'password' }] })
  registerAllSecretsFromConfig(cfg)
  const pub = publicConfig(cfg)
  assert.equal(pub.ext.disabledMod.apiSecret, '')
  assert.equal(pub.ext.disabledMod.apiSecretSet, true)
  assert.doesNotMatch(redact('leak: synthetic-disabled-secret-val'), /synthetic-disabled-secret-val/)
})

test('C01, C03, C04, C09: 迁移持久化与重启恢复、并发 Revision 冲突、本地 setter 拒绝 Core 字段、强制重读', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aurabot-host-c01-c04-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'plugins-data', 'aurabot')
  const personaDir = join(dataDir, 'personas')
  const workspace = join(root, 'Runtime', 'qq-chats')
  mkdirSync(personaDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  copyFileSync(join(import.meta.dirname, 'fixtures', 'rev312-staging-persona.md'), join(personaDir, 'dafeiyu.md'))
  const initial = normalize({
    enabled: false, dryRun: true, setupDone: true, botQQ: '10000002', ownerQQ: '10000001',
    ownerName: '旧待迁移主人', gateway: 'onebot', allow: { groups: ['40000001', '50000001'], private: [] },
    speakUp: { idleMinutes: 88 },
    snowluma: { dir: join(root, 'SnowLuma'), autoStart: false, autoAttach: false },
    memory: { useCore: true, resilient: false, timeoutMs: 1000 },
  })
  const corePolicy = corePolicyFromConfig(normalize({ ownerQQ: '10000009', allow: { groups: ['40000001', '50000001'], private: [] } }))
  const core = await fakeCore(corePolicy)
  t.after(() => new Promise((resolve) => core.server.close(resolve)))
  initial.memory.coreUrl = core.url
  initial.memory.coreToken = 'synthetic-core-token'
  const saved = Object.fromEntries(['DAFEIYU_ROOT', 'AURABOT_WORKSPACE', 'AURABOT_DATA_DIR', 'DSH_HOME', 'AURABOT_PERSONA_TARGET'].map((key) => [key, process.env[key]]))
  process.env.DAFEIYU_ROOT = root
  process.env.AURABOT_WORKSPACE = workspace
  process.env.AURABOT_DATA_DIR = dataDir
  process.env.DSH_HOME = root
  process.env.AURABOT_PERSONA_TARGET = 'staging'
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify(initial))

  const routes = []
  const logs = []
  let api = apply(mockContext(routes, logs))
  try {
    await api.ready
    // C01: 保存普通技术字段会剥离 config.json 中的 Core 字段，但迁移快照仍保留在磁盘
    const s0 = await invoke(routes, '/state')
    const rev0 = s0.body.configAuthority.core.revision
    const techSave = await invoke(routes, '/save', { method: 'POST', body: { patch: { botQQ: '10000010' }, expectedRevision: rev0 } })
    assert.equal(techSave.body.ok, true)
    assert.equal(existsSync(join(dataDir, 'config-migration-snapshot.json')), true)

    // 模拟重启：重新加载 Host，验证旧待迁移字段未丢失且可成功迁移
    api.hub?.disposeRecentMedia?.()
    api.modules?.dispose?.()
    api.onebot?.stop?.()
    api.snowluma?.dispose?.()
    routes.length = 0
    api = apply(mockContext(routes, logs))
    await api.ready

    const migRes = await invoke(routes, '/config/migrate', { method: 'POST' })
    assert.equal(migRes.body.ok, true)
    assert.equal(core.snapshot().policy.speakUp.idleMinutes, 88)
    assert.equal(existsSync(join(dataDir, 'config-migration-snapshot.json')), false)

    // C03: 本地 setConfig 拒绝直接修改 Core 字段
    assert.throws(() => api.setConfig({ ...api.getConfig(), ownerName: '绕过Core' }), /CORE_POLICY_WRITE_FORBIDDEN/)

    // C03: 命令走统一 Core 写入入口
    const cmdReply = await runCommand({ name: 'quiet', arg: '' }, { kind: 'group', groupId: '40000001', chatId: 'group:40000001', userId: '10000009' }, {
      getConfig: api.getConfig, setConfig: api.setConfig, updateCoreConfig: (p) => api.modules ? api.getConfig() && null : null,
    })
    assert.match(cmdReply, /Core 不可用|Core 配置保存失败/)

    // C04: 并发 Revision 冲突与缺少 Revision 拒绝
    const sA = await invoke(routes, '/state')
    const revA = sA.body.configAuthority.core.revision
    const missingRev = await invoke(routes, '/save', { method: 'POST', body: { patch: { ownerName: '无版本' } } })
    assert.equal(missingRev.body.ok, false)
    assert.equal(missingRev.body.saveVerification.stage, 'revision_required')

    const saveA = await invoke(routes, '/save', { method: 'POST', body: { patch: { ownerName: '会话A主人' }, expectedRevision: revA } })
    assert.equal(saveA.body.ok, true)

    const saveBConflict = await invoke(routes, '/save', { method: 'POST', body: { patch: { longTasks: true }, expectedRevision: revA } })
    assert.equal(saveBConflict.body.ok, false)
    assert.equal(saveBConflict.body.status, 409)
    assert.equal(saveBConflict.body.saveVerification.stage, 'conflict')

    // C09: 强制重新读取权威状态
    const beforeGets = core.getCount()
    const refreshed = await invoke(routes, '/config/refresh', { method: 'POST', body: {} })
    assert.equal(refreshed.body.ok, true)
    assert.ok(core.getCount() > beforeGets)
    assert.equal(refreshed.body.config.ownerName, '会话A主人')
  } finally {
    try { api?.hub?.disposeRecentMedia?.() } catch {}
    try { api?.modules?.dispose?.() } catch {}
    try { api?.onebot?.stop?.() } catch {}
    try { api?.snowluma?.dispose?.() } catch {}
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('FIX-002 C01: 迁移关联 POST/GET revision/policy/touched、并发变更与故障保留来源、损坏快照 Fail-Closed', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aurabot-fix002-c01-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'plugins-data', 'aurabot')
  const personaDir = join(dataDir, 'personas')
  const workspace = join(root, 'Runtime', 'qq-chats')
  mkdirSync(personaDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  copyFileSync(join(import.meta.dirname, 'fixtures', 'rev312-staging-persona.md'), join(personaDir, 'dafeiyu.md'))

  const saved = Object.fromEntries(['DAFEIYU_ROOT', 'AURABOT_WORKSPACE', 'AURABOT_DATA_DIR', 'DSH_HOME', 'AURABOT_PERSONA_TARGET'].map((key) => [key, process.env[key]]))
  process.env.DAFEIYU_ROOT = root
  process.env.AURABOT_WORKSPACE = workspace
  process.env.AURABOT_DATA_DIR = dataDir
  process.env.DSH_HOME = root
  process.env.AURABOT_PERSONA_TARGET = 'staging'

  // 1) 损坏迁移快照 Fail-Closed
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify(normalize({ enabled: false, setupDone: true, gateway: 'onebot' })))
  writeFileSync(join(dataDir, 'config-migration-snapshot.json'), '{broken-snapshot')
  assert.throws(() => apply(mockContext([], [])), /AURABOT_MIGRATION_SOURCE_CORRUPT/)
  rmSync(join(dataDir, 'config-migration-snapshot.json'))

  // 2) POST 成功但 GET 返回并发新 revision：保留来源，不自动二次 POST
  const corePolicy = corePolicyFromConfig(normalize({ ownerQQ: '10000009', allow: { groups: ['40000001', '50000001'], private: [] } }))
  let tamperMode = 'revision-changed'
  let postReadback = false
  const core = await fakeCore(corePolicy, {
    onPost: () => { postReadback = true; return null },
    onGet: (snap) => {
      if (!postReadback) return null
      postReadback = false
      if (tamperMode === 'revision-changed') {
        return { status: 200, data: { ...snap, revision: 'concurrent-newer-revision' } }
      }
      if (tamperMode === 'touched-mismatch') {
        return { status: 200, data: { ...snap, touched: [] } }
      }
      if (tamperMode === 'get-fail') {
        return { status: 503, data: { ok: false, error: 'TEMP_UNAVAILABLE' } }
      }
      return null
    },
  })
  t.after(() => new Promise((resolve) => core.server.close(resolve)))
  const initial = normalize({
    enabled: false, dryRun: true, setupDone: true, botQQ: '10000002', ownerQQ: '10000001',
    speakUp: { idleMinutes: 66 }, gateway: 'onebot',
    snowluma: { dir: join(root, 'SnowLuma'), autoStart: false, autoAttach: false },
    memory: { useCore: true, resilient: false, timeoutMs: 1000, coreUrl: core.url, coreToken: 'synthetic-core-token' },
  })
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify(initial))

  const routes = []
  const api = apply(mockContext(routes, []))
  try {
    await api.ready
    const snapFile = join(dataDir, 'config-migration-snapshot.json')
    assert.equal(existsSync(snapFile), true)

    const r1 = await invoke(routes, '/config/migrate', { method: 'POST' })
    assert.equal(r1.body.ok, false)
    assert.equal(r1.body.error, 'CORE_MIGRATE_REVISION_CHANGED')
    assert.equal(existsSync(snapFile), true)
    assert.equal(core.postCount(), 1)

    // 3) touched 不一致：保留来源
    tamperMode = 'touched-mismatch'
    const r2 = await invoke(routes, '/config/migrate', { method: 'POST' })
    assert.equal(r2.body.ok, false)
    assert.equal(r2.body.error, 'CORE_MIGRATE_READBACK_MISMATCH')
    assert.equal(existsSync(snapFile), true)

    // 4) GET 失败：保留来源
    tamperMode = 'get-fail'
    const r3 = await invoke(routes, '/config/migrate', { method: 'POST' })
    assert.equal(r3.body.ok, false)
    assert.equal(r3.body.error, 'CORE_MIGRATE_READBACK_FAILED')
    assert.equal(existsSync(snapFile), true)

    // 5) 正常完成：POST/GET 一致后清除来源，再执行提示无可迁移字段
    tamperMode = 'none'
    const r4 = await invoke(routes, '/config/migrate', { method: 'POST' })
    assert.equal(r4.body.ok, true)
    assert.equal(existsSync(snapFile), false)
    assert.equal(core.snapshot().policy.speakUp.idleMinutes, 66)

    const r5 = await invoke(routes, '/config/migrate', { method: 'POST' })
    assert.equal(r5.body.ok, false)
    assert.match(r5.body.message, /没有可迁移/)
  } finally {
    try { api?.hub?.disposeRecentMedia?.() } catch {}
    try { api?.modules?.dispose?.() } catch {}
    try { api?.onebot?.stop?.() } catch {}
    try { api?.snowluma?.dispose?.() } catch {}
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('FIX-002 C03: 内部业务写入口全部携带 expectedRevision、真实读回、冲突保护与非主人拒绝', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aurabot-fix002-c03-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'plugins-data', 'aurabot')
  const personaDir = join(dataDir, 'personas')
  const workspace = join(root, 'Runtime', 'qq-chats')
  mkdirSync(personaDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  copyFileSync(join(import.meta.dirname, 'fixtures', 'rev312-staging-persona.md'), join(personaDir, 'dafeiyu.md'))
  writeFileSync(join(personaDir, 'alt.md'), '---\nname: 备用人格\n---\n合成备用人格。')

  let injectConflict = false
  const core = await fakeCore(corePolicyFromConfig(normalize({ ownerQQ: '10000009', profilePerms: { whitelist: 'all' }, allow: { groups: ['50000001'], private: [] } })), {
    onPost: (snap, body) => {
      if (injectConflict) {
        injectConflict = false
        return { status: 409, data: { ok: false, error: 'CONFIG_POLICY_REVISION_CONFLICT', revision: 'other-session-rev' } }
      }
      return null
    },
  })
  t.after(() => new Promise((resolve) => core.server.close(resolve)))

  const saved = Object.fromEntries(['DAFEIYU_ROOT', 'AURABOT_WORKSPACE', 'AURABOT_DATA_DIR', 'DSH_HOME', 'AURABOT_PERSONA_TARGET'].map((key) => [key, process.env[key]]))
  process.env.DAFEIYU_ROOT = root
  process.env.AURABOT_WORKSPACE = workspace
  process.env.AURABOT_DATA_DIR = dataDir
  process.env.DSH_HOME = root
  process.env.AURABOT_PERSONA_TARGET = 'staging'

  const initial = normalize({
    enabled: false, dryRun: false, setupDone: true, botQQ: '10000002', ownerQQ: '10000009', allow: { groups: ['50000001'], private: [] },
    gateway: 'onebot',
    snowluma: { dir: join(root, 'SnowLuma'), autoStart: false, autoAttach: false },
    memory: { useCore: true, resilient: false, timeoutMs: 1000, coreUrl: core.url, coreToken: 'synthetic-core-token' },
  })
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify(initial))

  const routes = []
  const api = apply(mockContext(routes, []))
  try {
    await api.ready
    const ownerMsg = { kind: 'group', groupId: '50000001', chatId: 'group:50000001', userId: '10000009' }
    const execCmd = (text, userId = '10000009') => runCommand(parseCommand(text), { ...ownerMsg, userId }, {
      getConfig: api.getConfig,
      setConfig: api.setConfig,
      updateCoreConfig: api.updateCoreConfig,
      mutes: { set() {}, clear() {}, until() {} },
      hub: api.hub,
    })

    // 非主人不得通过命令修改配置
    const nonOwner = await execCmd('/quiet', '20000002')
    assert.match(nonOwner, /只有主人/)

    // /quiet, /chatty, /normal 在线成功并携带 expectedRevision
    const q1 = await execCmd('/quiet')
    assert.match(q1, /不插话/)
    assert.equal(core.snapshot().policy.group.overrides['50000001'].interjectChance, 0)
    const c1 = await execCmd('/chatty')
    assert.match(c1, /多说两句/)
    assert.equal(core.snapshot().policy.group.overrides['50000001'].interjectChance, 0.4)
    const n1 = await execCmd('/normal')
    assert.match(n1, /平常/)
    assert.equal(core.snapshot().policy.group.overrides['50000001'], undefined)

    // /model 在线修改成功
    const m1 = await execCmd('/model 默认')
    assert.match(m1, /默认模型/)

    // qq_whitelist 工具通过 updateCoreConfig 写入 Core allow
    const tools = api.modules.buildTools({ chat: { kind: 'private', userId: '10000009', chatId: 'private:10000009' }, sessionId: 's1' })
    const wlTool = tools.find((item) => item.name === 'qq_whitelist')
    assert.ok(wlTool)
    const wlRes = await wlTool.execute({ action: 'add', kind: 'private', id: '30000001' })
    assert.equal(wlRes.ok, true)
    assert.ok(core.snapshot().policy.allow.private.includes('30000001'))

    // 人格切换 /persona/use 写入 Core persona.current
    const pRes = await invoke(routes, '/persona/use', { method: 'POST', body: { id: 'alt' } })
    assert.equal(pRes.body.config.persona.current, 'alt')
    assert.equal(core.snapshot().policy.persona.current, 'alt')

    // 验证每次内部 POST 都携带了 expectedRevision
    assert.ok(core.posted().length >= 6)
    for (const p of core.posted()) {
      assert.equal(typeof p.expectedRevision, 'string')
      assert.ok(p.expectedRevision.length > 0)
    }

    // Revision 冲突不覆盖，返回明确错误
    injectConflict = true
    const conflictReply = await execCmd('/quiet')
    assert.match(conflictReply, /其他会话修改|失败/)

    // Core 离线时明确失败，不改本地内存
    await new Promise((resolve) => core.server.close(resolve))
    const offlinePersona = await invoke(routes, '/persona/use', { method: 'POST', body: { id: 'dafeiyu' } })
    assert.equal(offlinePersona.body.ok, false)
    assert.equal(api.getConfig().persona.current, 'alt')
  } finally {
    try { api?.hub?.disposeRecentMedia?.() } catch {}
    try { api?.modules?.dispose?.() } catch {}
    try { api?.onebot?.stop?.() } catch {}
    try { api?.snowluma?.dispose?.() } catch {}
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('FIX-002 C10: 安全模式与停用扩展零代码执行、静态 Manifest Secret 登记、未声明扩展不公开', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aurabot-fix002-c10-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'plugins-data', 'aurabot')
  const personaDir = join(dataDir, 'personas')
  const workspace = join(root, 'Runtime', 'qq-chats')
  const staticModDir = join(dataDir, 'modules', 'static-ext')
  const undeclaredModDir = join(dataDir, 'modules', 'undeclared-ext')
  mkdirSync(personaDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(staticModDir, { recursive: true })
  mkdirSync(undeclaredModDir, { recursive: true })
  copyFileSync(join(import.meta.dirname, 'fixtures', 'rev312-staging-persona.md'), join(personaDir, 'dafeiyu.md'))

  const markerFile = join(root, 'executed-marker.txt')
  const sideEffectCode = `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(markerFile)}, 'EXECUTED')\nexport default { id: 'static-ext', setup() {} }\n`
  writeFileSync(join(staticModDir, 'index.mjs'), sideEffectCode)
  writeFileSync(join(staticModDir, 'manifest.json'), JSON.stringify({ settings: [{ key: 'apiSecret', type: 'password' }, { key: 'mode', type: 'text' }] }))
  writeFileSync(join(undeclaredModDir, 'index.mjs'), sideEffectCode.replace('static-ext', 'undeclared-ext'))

  const core = await fakeCore(corePolicyFromConfig(normalize({ ownerQQ: '10000009' })))
  t.after(() => new Promise((resolve) => core.server.close(resolve)))

  const saved = Object.fromEntries(['DAFEIYU_ROOT', 'AURABOT_WORKSPACE', 'AURABOT_DATA_DIR', 'DSH_HOME', 'AURABOT_PERSONA_TARGET'].map((key) => [key, process.env[key]]))
  process.env.DAFEIYU_ROOT = root
  process.env.AURABOT_WORKSPACE = workspace
  process.env.AURABOT_DATA_DIR = dataDir
  process.env.DSH_HOME = root
  process.env.AURABOT_PERSONA_TARGET = 'staging'

  const initial = normalize({
    enabled: false, dryRun: true, setupDone: true, safeMode: true,
    botQQ: '10000002', ownerQQ: '10000009', gateway: 'onebot',
    modules: { 'static-ext': { enabled: false }, 'undeclared-ext': { enabled: false } },
    ext: {
      'static-ext': { apiSecret: 'synthetic-static-ext-secret-value', mode: 'safe' },
      'undeclared-ext': { rawToken: 'synthetic-undeclared-token' },
    },
    snowluma: { dir: join(root, 'SnowLuma'), autoStart: false, autoAttach: false },
    memory: { useCore: true, resilient: false, timeoutMs: 1000, coreUrl: core.url, coreToken: 'synthetic-core-token' },
  })
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify(initial))

  const routes = []
  const api = apply(mockContext(routes, []))
  try {
    await api.ready
    // 1. 安全模式 + 停用扩展：用户入口代码零执行，未写入 .aurabot-cache
    assert.equal(existsSync(markerFile), false)
    assert.equal(existsSync(join(staticModDir, '.aurabot-cache')), false)
    assert.equal(existsSync(join(undeclaredModDir, '.aurabot-cache')), false)

    // 2. 安全模式下扩展未激活，公开投影撤销展示授权，但静态 Manifest Secret 仍纳入日志脱敏
    const state = await invoke(routes, '/state')
    assert.equal(Object.hasOwn(state.body.config.ext, 'static-ext'), false)
    assert.doesNotMatch(redact('leak: synthetic-static-ext-secret-value'), /synthetic-static-ext-secret-value/)

    // 3. 无安全声明的扩展配置不被公开
    assert.equal(Object.hasOwn(state.body.config.ext, 'undeclared-ext'), false)
    assert.doesNotMatch(JSON.stringify(state.body), /synthetic-static-ext-secret-value|synthetic-undeclared-token/)
  } finally {
    try { api?.hub?.disposeRecentMedia?.() } catch {}
    try { api?.modules?.dispose?.() } catch {}
    try { api?.onebot?.stop?.() } catch {}
    try { api?.snowluma?.dispose?.() } catch {}
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('FIX-003 C01-A: 兼容上一版原始 JSON.stringify 摘要的迁移快照并原子升级，损坏快照仍 Fail-Closed', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aurabot-fix003-c01a-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'plugins-data', 'aurabot')
  const personaDir = join(dataDir, 'personas')
  const workspace = join(root, 'Runtime', 'qq-chats')
  mkdirSync(personaDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  copyFileSync(join(import.meta.dirname, 'fixtures', 'rev312-staging-persona.md'), join(personaDir, 'dafeiyu.md'))

  const saved = Object.fromEntries(['DAFEIYU_ROOT', 'AURABOT_WORKSPACE', 'AURABOT_DATA_DIR', 'DSH_HOME', 'AURABOT_PERSONA_TARGET'].map((key) => [key, process.env[key]]))
  process.env.DAFEIYU_ROOT = root
  process.env.AURABOT_WORKSPACE = workspace
  process.env.AURABOT_DATA_DIR = dataDir
  process.env.DSH_HOME = root
  process.env.AURABOT_PERSONA_TARGET = 'staging'

  // 构造上一版（FIX-001）真实格式的合成快照：非字母序键 + 原始 JSON.stringify sha256
  const legacyPolicy = { speakUp: { idleMinutes: 73, enabled: true }, ownerName: '旧版摘要主人' }
  const legacySha = createHash('sha256').update(JSON.stringify(legacyPolicy)).digest('hex')
  const canonicalJson = (v) => Array.isArray(v) ? `[${v.map(canonicalJson).join(',')}]` : (v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}` : JSON.stringify(v))
  const canonicalSha = createHash('sha256').update(canonicalJson(legacyPolicy)).digest('hex')
  assert.notEqual(legacySha, canonicalSha)

  const snapFile = join(dataDir, 'config-migration-snapshot.json')
  writeFileSync(snapFile, JSON.stringify({
    schemaVersion: 1,
    sourceVersion: '1.1.28-pre-v2-authority.1',
    status: 'pending',
    sha256: legacySha,
    policy: legacyPolicy,
    createdAt: '2026-11-28T10:00:00.000Z',
    updatedAt: '2026-11-28T10:00:00.000Z',
  }))

  const core = await fakeCore(corePolicyFromConfig(normalize({ ownerQQ: '10000009' })))
  t.after(() => new Promise((resolve) => core.server.close(resolve)))
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify(normalize({
    enabled: false, dryRun: true, setupDone: true, botQQ: '10000002', ownerQQ: '10000009', gateway: 'onebot',
    snowluma: { dir: join(root, 'SnowLuma'), autoStart: false, autoAttach: false },
    memory: { useCore: true, resilient: false, timeoutMs: 1000, coreUrl: core.url, coreToken: 'synthetic-core-token' },
  })))

  const routes = []
  const api = apply(mockContext(routes, []))
  try {
    await api.ready
    // 验证旧快照被原子升级为 Canonical SHA256 且保留待迁移数据
    const upgraded = JSON.parse(readFileSync(snapFile, 'utf8'))
    assert.equal(upgraded.sha256, canonicalSha)
    assert.equal(upgraded.createdAt, '2026-11-28T10:00:00.000Z')
    assert.deepEqual(upgraded.policy, legacyPolicy)

    // 验证迁移可正常完成
    const mig = await invoke(routes, '/config/migrate', { method: 'POST' })
    assert.equal(mig.body.ok, true)
    assert.equal(core.snapshot().policy.speakUp.idleMinutes, 73)
    assert.equal(existsSync(snapFile), false)

    // 验证真正损坏的摘要仍然 Fail-Closed
    api.hub?.disposeRecentMedia?.()
    api.modules?.dispose?.()
    api.onebot?.stop?.()
    api.snowluma?.dispose?.()
    writeFileSync(snapFile, JSON.stringify({
      schemaVersion: 1,
      sourceVersion: '1.1.28-pre-v2-authority.1',
      status: 'pending',
      sha256: 'deadbeef'.repeat(8),
      policy: legacyPolicy,
    }))
    assert.throws(() => apply(mockContext([], [])), /AURABOT_MIGRATION_SOURCE_CORRUPT/)
  } finally {
    try { api?.hub?.disposeRecentMedia?.() } catch {}
    try { api?.modules?.dispose?.() } catch {}
    try { api?.onebot?.stop?.() } catch {}
    try { api?.snowluma?.dispose?.() } catch {}
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('FIX-003/004 C10-A: 两层扩展授权与生命周期撤销（静态白名单、运行时防越权、停止/卸载/删除撤销、安全模式零执行）', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aurabot-fix004-c10a-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'plugins-data', 'aurabot')
  const personaDir = join(dataDir, 'personas')
  const workspace = join(root, 'Runtime', 'qq-chats')
  mkdirSync(personaDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  copyFileSync(join(import.meta.dirname, 'fixtures', 'rev312-staging-persona.md'), join(personaDir, 'dafeiyu.md'))

  // 构造各类扩展：有效声明、空 Manifest、通配符/不完整 Manifest、ID不匹配 Manifest、损坏 Manifest
  const validDir = join(dataDir, 'modules', 'valid-ext')
  const emptyDir = join(dataDir, 'modules', 'empty-manifest-ext')
  const incompleteDir = join(dataDir, 'modules', 'incomplete-manifest-ext')
  const mismatchIdDir = join(dataDir, 'modules', 'mismatch-id-ext')
  const corruptDir = join(dataDir, 'modules', 'corrupt-manifest-ext')
  for (const d of [validDir, emptyDir, incompleteDir, mismatchIdDir, corruptDir]) mkdirSync(d, { recursive: true })

  // valid-ext 运行时试图通过 def.settings 和 def.defaults 越权新增未静态声明字段、降低密码类型或泄漏 Secret 默认值
  writeFileSync(join(validDir, 'index.mjs'), `export default {
    id: 'valid-ext',
    settings: [
      { key: 'apiKey', type: 'text', placeholder: 'secret-placeholder-leak', extraMeta: 'runtime-extra' },
      { key: 'mode', type: 'text' },
      { key: 'runtimeInjected', type: 'text' },
    ],
    defaults: {
      apiKey: 'synthetic-default-secret-leak',
      mode: 'default',
      objDefault: { nested: 'synthetic-obj-default-leak' },
      runtimeDefaultLeak: 'secret-default',
    },
    setup() {},
  }\n`)
  writeFileSync(join(validDir, 'manifest.json'), JSON.stringify({
    id: 'valid-ext',
    settings: [{ key: 'apiKey', type: 'password' }, { key: 'mode', type: 'text' }],
  }))
  writeFileSync(join(emptyDir, 'index.mjs'), 'export default { id: "empty-manifest-ext", setup() {} }\n')
  writeFileSync(join(emptyDir, 'manifest.json'), JSON.stringify({ settings: [] }))
  // defaults-only 或未知未分类 type 的 Manifest 不得授予公开权限（C10-A5）
  writeFileSync(join(incompleteDir, 'index.mjs'), 'export default { id: "incomplete-manifest-ext", setup() {} }\n')
  writeFileSync(join(incompleteDir, 'manifest.json'), JSON.stringify({ defaults: { hiddenDefault: 'synthetic-unclassified-default' } }))
  writeFileSync(join(mismatchIdDir, 'index.mjs'), 'export default { id: "mismatch-id-ext", setup() {} }\n')
  writeFileSync(join(mismatchIdDir, 'manifest.json'), JSON.stringify({ id: 'other-id', settings: [{ key: 'mode', type: 'text' }] }))
  writeFileSync(join(corruptDir, 'index.mjs'), 'export default { id: "corrupt-manifest-ext", setup() {} }\n')
  writeFileSync(join(corruptDir, 'manifest.json'), '{broken-json')

  const core = await fakeCore(corePolicyFromConfig(normalize({ ownerQQ: '10000009' })))
  t.after(() => new Promise((resolve) => core.server.close(resolve)))

  const saved = Object.fromEntries(['DAFEIYU_ROOT', 'AURABOT_WORKSPACE', 'AURABOT_DATA_DIR', 'DSH_HOME', 'AURABOT_PERSONA_TARGET'].map((key) => [key, process.env[key]]))
  process.env.DAFEIYU_ROOT = root
  process.env.AURABOT_WORKSPACE = workspace
  process.env.AURABOT_DATA_DIR = dataDir
  process.env.DSH_HOME = root
  process.env.AURABOT_PERSONA_TARGET = 'staging'

  writeFileSync(join(dataDir, 'config.json'), JSON.stringify(normalize({
    enabled: false, dryRun: true, setupDone: true, safeMode: false,
    botQQ: '10000002', ownerQQ: '10000009', gateway: 'onebot',
    modules: {
      'valid-ext': { enabled: true },
      'empty-manifest-ext': { enabled: true },
      'incomplete-manifest-ext': { enabled: true },
      'mismatch-id-ext': { enabled: true },
      'corrupt-manifest-ext': { enabled: true },
    },
    ext: {
      'valid-ext': { apiKey: 'synthetic-valid-ext-secret', mode: 'strict', undeclaredExtra: 'synthetic-extra-leak' },
      'empty-manifest-ext': { token: 'synthetic-empty-manifest-leak' },
      'incomplete-manifest-ext': { hiddenDefault: 'synthetic-incomplete-manifest-leak' },
      'mismatch-id-ext': { mode: 'leak' },
      'corrupt-manifest-ext': { token: 'synthetic-corrupt-manifest-leak' },
      'orphan-ext': { token: 'synthetic-orphan-leak' },
    },
    snowluma: { dir: join(root, 'SnowLuma'), autoStart: false, autoAttach: false },
    memory: { useCore: true, resilient: false, timeoutMs: 1000, coreUrl: core.url, coreToken: 'synthetic-core-token' },
  })))

  const routes = []
  let api = apply(mockContext(routes, []))
  try {
    await api.ready
    // 运行时企图通过 registerSecretField 绕过静态白名单新增未声明字段：必须拒绝公开
    registerSecretField(['ext', 'valid-ext', 'runtimeBypassSecret'])

    const s1 = await invoke(routes, '/state')
    const a1 = await invoke(routes, '/config/authority')
    const m1 = await invoke(routes, '/modules')

    // 1. 仅 valid-ext 静态声明字段公开，Secret 仅显示 Set 状态，运行时新增与未声明字段拒绝公开
    assert.deepEqual(s1.body.config.ext, { 'valid-ext': { apiKey: '', apiKeySet: true, mode: 'strict' } })
    assert.deepEqual(a1.body.configAuthority.groups.ext.effectiveValue, s1.body.config.ext)
    assert.deepEqual(a1.body.configAuthority.groups.ext.persistedValue, s1.body.config.ext)
    assert.equal(Object.hasOwn(s1.body.config.ext['valid-ext'], 'undeclaredExtra'), false)
    assert.equal(Object.hasOwn(s1.body.config.ext['valid-ext'], 'runtimeInjected'), false)
    assert.equal(Object.hasOwn(s1.body.config.ext['valid-ext'], 'runtimeDefaultLeak'), false)
    assert.equal(Object.hasOwn(s1.body.config.ext['valid-ext'], 'runtimeBypassSecret'), false)

    // 1b. C10-A4: /modules 与 /state 模块元数据同样遮蔽 Secret 默认值、强制 password 类型并剥离未分类/复合默认值
    const modState = s1.body.modules.find((m) => m.id === 'valid-ext')
    const modList = m1.body.list.find((m) => m.id === 'valid-ext')
    for (const modMeta of [modState, modList]) {
      assert.deepEqual(modMeta.defaults, { mode: 'default' })
      assert.equal(Object.hasOwn(modMeta.defaults, 'apiKey'), false)
      assert.equal(Object.hasOwn(modMeta.defaults, 'objDefault'), false)
      assert.deepEqual(modMeta.settings, [{ key: 'apiKey', type: 'password' }, { key: 'mode', type: 'text' }])
    }
    assert.doesNotMatch(JSON.stringify(m1.body), /synthetic-default-secret-leak|secret-placeholder-leak|runtime-extra|synthetic-obj-default-leak/)

    // 1c. C10-A5: 若标量授权字段在配置中被存成复合对象，publicConfig(..., { declaredExtOnly: true }) 必须拒绝序列化该对象
    const compoundCfg = normalize({ ext: { 'valid-ext': { apiKey: 'synthetic-valid-ext-secret', mode: { nestedSecret: 'synthetic-nested-leak' } } } })
    const compoundPub = publicConfig(compoundCfg, { declaredExtOnly: true })
    assert.deepEqual(compoundPub.ext, { 'valid-ext': { apiKey: '', apiKeySet: true } })

    // 2. 空 Manifest、defaults-only/未分类 Manifest、ID 不匹配 Manifest、损坏 Manifest、孤儿配置全部隐藏
    for (const hiddenId of ['empty-manifest-ext', 'incomplete-manifest-ext', 'mismatch-id-ext', 'corrupt-manifest-ext', 'orphan-ext']) {
      assert.equal(Object.hasOwn(s1.body.config.ext, hiddenId), false)
    }
    const authText = JSON.stringify(a1.body)
    assert.doesNotMatch(authText, /synthetic-valid-ext-secret|synthetic-extra-leak|synthetic-empty-manifest-leak|synthetic-incomplete-manifest-leak|synthetic-corrupt-manifest-leak|synthetic-orphan-leak|secret-default/)
    assert.doesNotMatch(redact('log leak: synthetic-valid-ext-secret'), /synthetic-valid-ext-secret/)

    // 2b. C10-A6: 静态声明发生分类变更（如 mode 改为 password）在模块重载前立即撤销旧激活授权，重载后按新分类生效
    writeFileSync(join(validDir, 'manifest.json'), JSON.stringify({
      id: 'valid-ext',
      settings: [{ key: 'apiKey', type: 'password' }, { key: 'mode', type: 'password' }],
    }))
    api.modules.registerAllSecrets()
    const transitionState = await invoke(routes, '/state')
    assert.equal(Object.hasOwn(transitionState.body.config.ext, 'valid-ext'), false)
    await api.modules.reload('valid-ext')
    const reclassifiedState = await invoke(routes, '/state')
    assert.deepEqual(reclassifiedState.body.config.ext, { 'valid-ext': { apiKey: '', apiKeySet: true, mode: '', modeSet: true } })
    writeFileSync(join(validDir, 'manifest.json'), JSON.stringify({
      id: 'valid-ext',
      settings: [{ key: 'apiKey', type: 'password' }, { key: 'mode', type: 'text' }],
    }))
    await api.modules.reload('valid-ext')

    // 3. 扩展停止：立即撤销运行时授权与 Secret 展示授权
    assert.equal(api.modules.stop('valid-ext'), true)
    const stoppedState = await invoke(routes, '/state')
    const stoppedAuth = await invoke(routes, '/config/authority')
    assert.equal(Object.hasOwn(stoppedState.body.config.ext, 'valid-ext'), false)
    assert.equal(Object.hasOwn(stoppedAuth.body.configAuthority.groups.ext.effectiveValue, 'valid-ext'), false)

    // 4. 多次启停重载不产生未声明授权残留，再停止/卸载彻底撤销
    await api.modules.reload('valid-ext')
    const reloadedState = await invoke(routes, '/state')
    assert.deepEqual(reloadedState.body.config.ext, { 'valid-ext': { apiKey: '', apiKeySet: true, mode: 'strict' } })

    // 5. 扩展删除 + 重新扫描：立即隐藏且不恢复旧授权
    rmSync(validDir, { recursive: true, force: true })
    await api.modules.sync()
    api.modules.registerAllSecrets()
    const deletedState = await invoke(routes, '/state')
    const deletedAuth = await invoke(routes, '/config/authority')
    assert.deepEqual(deletedState.body.config.ext, {})
    assert.deepEqual(deletedAuth.body.configAuthority.groups.ext.effectiveValue, {})

    // 6. 卸载（dispose）后全部撤销
    api.modules.dispose()
    const disposedState = await invoke(routes, '/state')
    assert.deepEqual(disposedState.body.config.ext, {})

    // 7. 安全模式冷启动：用户扩展零执行且不生成 .aurabot-cache
    api.hub?.disposeRecentMedia?.()
    api.onebot?.stop?.()
    api.snowluma?.dispose?.()
    routes.length = 0
    const safeExtDir = join(dataDir, 'modules', 'safe-check-ext')
    mkdirSync(safeExtDir, { recursive: true })
    const safeMarker = join(root, 'safe-mode-marker.txt')
    writeFileSync(join(safeExtDir, 'index.mjs'), `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(safeMarker)}, 'RAN')\nexport default { id: 'safe-check-ext', setup() {} }\n`)
    writeFileSync(join(safeExtDir, 'manifest.json'), JSON.stringify({ settings: [{ key: 'token', type: 'password' }] }))
    const curDisk = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'))
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ ...curDisk, safeMode: true, modules: { 'safe-check-ext': { enabled: true } }, ext: { 'safe-check-ext': { token: 'synthetic-safe-secret' } } }))
    api = apply(mockContext(routes, []))
    await api.ready
    assert.equal(existsSync(safeMarker), false)
    assert.equal(existsSync(join(safeExtDir, '.aurabot-cache')), false)
    const safeState = await invoke(routes, '/state')
    assert.deepEqual(safeState.body.config.ext, {})
    assert.doesNotMatch(redact('safe leak: synthetic-safe-secret'), /synthetic-safe-secret/)
  } finally {
    try { api?.hub?.disposeRecentMedia?.() } catch {}
    try { api?.modules?.dispose?.() } catch {}
    try { api?.onebot?.stop?.() } catch {}
    try { api?.snowluma?.dispose?.() } catch {}
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('V1-RUNTIME-FIX-001: 真实 Resilient Client 转发 Core 配置读写，离线失败不入 Outbox', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aurabot-resilient-config-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const core = await fakeCore({ ownerName: 'Core 初始主人', speakUp: { idleMinutes: 30 } })
  t.after(() => new Promise((resolve) => core.server.close(resolve)))
  const inner = new MemoryCoreClient({ baseUrl: core.url, token: 'synthetic-core-token', timeoutMs: 1000, log: () => {} })
  const client = createResilientClient({
    inner,
    outboxFile: join(root, 'pending-sync.jsonl'),
    cacheFile: join(root, 'continuity-cache.json'),
    forgetBarrierFile: join(root, 'forget-barrier.json'),
    log: () => {},
  })
  assert.equal(client._inner, inner)
  assert.equal(typeof client.getConfig, 'function')
  assert.equal(typeof client.updateConfig, 'function')

  const before = await client.getConfig()
  assert.equal(before.ok, true)
  assert.deepEqual(before.data, core.snapshot())
  const expectedRevision = before.data.revision
  const updated = await client.updateConfig({ patch: { ownerName: 'Resilient 新主人' }, expectedRevision })
  assert.equal(updated.ok, true)
  assert.equal(updated.data.ok, true)
  assert.notEqual(updated.data.revision, expectedRevision)
  assert.deepEqual(core.posted()[0], { patch: { ownerName: 'Resilient 新主人' }, mode: 'merge', expectedRevision })
  assert.equal((await client.getConfig()).data.policy.ownerName, 'Resilient 新主人')

  const conflict = await client.updateConfig({ patch: { ownerName: '过期版本写入' }, expectedRevision })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.status, 409)
  assert.equal(conflict.data.error, 'CONFIG_POLICY_REVISION_CONFLICT')

  await new Promise((resolve) => core.server.close(resolve))
  const offlineGet = await client.getConfig()
  const offlinePost = await client.updateConfig({ patch: { ownerName: '离线不得写入' }, expectedRevision })
  assert.equal(offlineGet.ok, false)
  assert.equal(offlineGet.data, undefined)
  assert.equal(offlinePost.ok, false)
  assert.equal(offlinePost.data, undefined)
  assert.equal(client.offlineSnapshot().outbox.pending, 0)
  await client.flushOutbox()
  assert.equal(client.offlineSnapshot().outbox.pending, 0)
})

test('V1-RUNTIME-FIX-001: passthrough 保持 inner 绑定、参数、Promise 与异常', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aurabot-resilient-binding-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sentinel = new Error('synthetic config failure')
  const args = { patch: { ownerName: '参数透传' }, mode: 'merge', expectedRevision: 'rev-synthetic' }
  let received
  const inner = {
    fetchWithTimeout: async () => ({ ok: true }),
    getConfig() {
      assert.equal(this, inner)
      return Promise.reject(sentinel)
    },
    updateConfig(value) {
      assert.equal(this, inner)
      received = value
      return Promise.resolve({ ok: true, value })
    },
  }
  const client = createResilientClient({
    inner,
    outboxFile: join(root, 'pending-sync.jsonl'),
    cacheFile: join(root, 'continuity-cache.json'),
    forgetBarrierFile: join(root, 'forget-barrier.json'),
    log: () => {},
  })
  await assert.rejects(() => client.getConfig(), (error) => error === sentinel)
  assert.deepEqual(await client.updateConfig(args), { ok: true, value: args })
  assert.equal(received, args)
})

async function defaultResilientHostFixture(t, core, { resilient } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aurabot-v1-resilient-host-'))
  const dataDir = join(root, 'plugins-data', 'aurabot')
  const personaDir = join(dataDir, 'personas')
  const workspace = join(root, 'Runtime', 'qq-chats')
  mkdirSync(personaDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  copyFileSync(join(import.meta.dirname, 'fixtures', 'rev312-staging-persona.md'), join(personaDir, 'dafeiyu.md'))
  const initial = normalize({
    enabled: false, dryRun: true, setupDone: true,
    botQQ: '10000002', ownerQQ: '10000001', ownerName: 'Plugin 待迁移主人',
    allow: { groups: ['40000001', '50000001'], private: [] },
    speakUp: { enabled: true, idleMinutes: 77 },
    diary: { enabled: true },
    gateway: 'onebot',
    snowluma: { dir: join(root, 'SnowLuma'), autoStart: false, autoAttach: false },
    memory: { useCore: true, timeoutMs: 1000, coreUrl: core.url, coreToken: 'synthetic-core-token', ...(resilient === undefined ? {} : { resilient }) },
  })
  const envKeys = ['DAFEIYU_ROOT', 'AURABOT_WORKSPACE', 'AURABOT_DATA_DIR', 'DSH_HOME', 'AURABOT_PERSONA_TARGET']
  const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))
  process.env.DAFEIYU_ROOT = root
  process.env.AURABOT_WORKSPACE = workspace
  process.env.AURABOT_DATA_DIR = dataDir
  process.env.DSH_HOME = root
  process.env.AURABOT_PERSONA_TARGET = 'staging'
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify(initial))
  let api = null
  const stop = () => {
    try { api?.hub?.disposeRecentMedia?.() } catch {}
    try { api?.modules?.dispose?.() } catch {}
    try { api?.onebot?.stop?.() } catch {}
    try { api?.snowluma?.dispose?.() } catch {}
  }
  const start = async () => {
    const routes = []
    const logs = []
    api = apply(mockContext(routes, logs))
    await api.ready
    return { api, routes, logs }
  }
  t.after(() => {
    stop()
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  })
  return { root, dataDir, initial, start, stop }
}

test('V1-RUNTIME-FIX-001: 默认 Resilient Host 读取 Core 投影、隔离迁移、重启与后续保存', async (t) => {
  const corePolicy = corePolicyFromConfig(normalize({
    ownerQQ: '10000009', ownerName: 'Core 权威主人',
    speakUp: { enabled: true, idleMinutes: 31 },
    diary: { enabled: true },
    behaviorGate: { ownerProactiveEnabled: true, diaryPublishEnabled: true },
  }))
  const core = await fakeCore(corePolicy, { touched: ['behaviorGate.ownerProactiveEnabled', 'behaviorGate.diaryPublishEnabled'] })
  t.after(() => new Promise((resolve) => core.server.close(resolve)))
  const fixture = await defaultResilientHostFixture(t, core)
  let host = await fixture.start()
  assert.equal(host.api.memory.client._inner instanceof MemoryCoreClient, true)
  assert.equal(host.api.getConfig().memory.resilient === false, false)
  assert.equal(typeof host.api.memory.client.getConfig, 'function')
  assert.equal(typeof host.api.memory.client.updateConfig, 'function')

  const state = await invoke(host.routes, '/state')
  assert.equal(state.body.ok, true)
  assert.equal(state.body.configAuthority.core.status, 'core')
  assert.equal(state.body.config.ownerQQ, '10000009')
  assert.equal(state.body.config.ownerName, 'Core 权威主人')
  assert.equal(state.body.config.behaviorGate.ownerProactiveEnabled, true)
  assert.equal(state.body.config.behaviorGate.diaryPublishEnabled, true)
  assert.equal(host.api.memory.client.offlineSnapshot().outbox.pending, 0)

  const migrationFile = join(fixture.dataDir, 'config-migration-snapshot.json')
  assert.equal(existsSync(migrationFile), true)
  const migrated = await invoke(host.routes, '/config/migrate', { method: 'POST' })
  assert.equal(migrated.body.ok, true, migrated.body.error || migrated.body.message)
  assert.equal(migrated.body.revision, core.snapshot().revision)
  assert.equal(existsSync(migrationFile), false)
  assert.equal(core.snapshot().policy.ownerName, 'Plugin 待迁移主人')
  assert.equal(core.snapshot().policy.speakUp.idleMinutes, 77)
  assert.equal(core.snapshot().policy.behaviorGate.ownerProactiveEnabled, true)
  assert.equal(core.snapshot().policy.behaviorGate.diaryPublishEnabled, true)
  const disk = JSON.parse(readFileSync(join(fixture.dataDir, 'config.json'), 'utf8'))
  assert.equal(Object.hasOwn(disk, 'ownerQQ'), false)
  assert.equal(Object.hasOwn(disk, 'ownerName'), false)
  assert.equal(Object.hasOwn(disk.memory, 'resilient'), false)
  assert.equal(host.api.memory.client.offlineSnapshot().outbox.pending, 0)

  fixture.stop()
  host = await fixture.start()
  assert.equal(host.api.memory.client._inner instanceof MemoryCoreClient, true)
  const restarted = await invoke(host.routes, '/state')
  assert.equal(restarted.body.configAuthority.core.status, 'core')
  assert.equal(restarted.body.config.ownerQQ, '10000009')
  assert.equal(restarted.body.config.ownerName, 'Plugin 待迁移主人')
  const repeated = await invoke(host.routes, '/config/migrate', { method: 'POST' })
  assert.equal(repeated.body.ok, false)
  assert.match(repeated.body.message, /没有可迁移/)

  const saved = await invoke(host.routes, '/save', {
    method: 'POST',
    body: { patch: { ownerName: 'Resilient 保存后主人', botQQ: '10000003' }, expectedRevision: restarted.body.configAuthority.core.revision },
  })
  assert.equal(saved.body.ok, true)
  assert.equal(saved.body.config.ownerName, 'Resilient 保存后主人')
  assert.equal(saved.body.config.botQQ, '10000003')
  assert.equal(saved.body.saveVerification.ok, true)
  assert.equal(saved.body.saveVerification.core.readBack, true)
  const posted = core.posted().at(-1)
  assert.equal(posted.expectedRevision, restarted.body.configAuthority.core.revision)
  assert.equal(core.snapshot().policy.ownerName, 'Resilient 保存后主人')
  assert.equal(host.api.memory.client.offlineSnapshot().outbox.pending, 0)
})

test('V1-RUNTIME-FIX-001: 显式 resilient:true 使用同一默认包装与迁移链路', async (t) => {
  const corePolicy = corePolicyFromConfig(normalize({
    ownerQQ: '10000009', ownerName: 'Core 显式 Resilient 主人',
    behaviorGate: { ownerProactiveEnabled: true, diaryPublishEnabled: true },
  }))
  const core = await fakeCore(corePolicy)
  t.after(() => new Promise((resolve) => core.server.close(resolve)))
  const fixture = await defaultResilientHostFixture(t, core, { resilient: true })
  const host = await fixture.start()
  assert.equal(host.api.getConfig().memory.resilient, true)
  assert.equal(host.api.memory.client._inner instanceof MemoryCoreClient, true)
  assert.equal(typeof host.api.memory.client.getConfig, 'function')
  assert.equal(typeof host.api.memory.client.updateConfig, 'function')
  const state = await invoke(host.routes, '/state')
  assert.equal(state.body.configAuthority.core.status, 'core')
  assert.equal(state.body.config.ownerQQ, '10000009')
  assert.equal(state.body.config.behaviorGate.ownerProactiveEnabled, true)
  assert.equal(state.body.config.behaviorGate.diaryPublishEnabled, true)
  const migrated = await invoke(host.routes, '/config/migrate', { method: 'POST' })
  assert.equal(migrated.body.ok, true, migrated.body.error || migrated.body.message)
  assert.equal(existsSync(join(fixture.dataDir, 'config-migration-snapshot.json')), false)
  assert.equal(host.api.memory.client.offlineSnapshot().outbox.pending, 0)
})

test('V1-RUNTIME-FIX-001: 默认 Resilient 迁移故障全部保留来源且不排队重放配置写', async (t) => {
  const scenarios = [
    { name: '初始 GET 失败', key: 'initial-get', error: 'CORE_CONFIG_UNAVAILABLE', posts: 0 },
    { name: 'Revision 冲突', key: 'conflict', error: 'CONFIG_POLICY_REVISION_CONFLICT', posts: 1 },
    { name: 'POST 失败', key: 'post-fail', error: 'TEMP_POST_UNAVAILABLE', posts: 1 },
    { name: 'POST 后 GET 失败', key: 'readback-fail', error: 'CORE_MIGRATE_READBACK_FAILED', posts: 1 },
    { name: 'Core 离线', key: 'offline', error: 'CORE_CONFIG_UNAVAILABLE', posts: 0 },
  ]
  for (const scenario of scenarios) {
    await t.test(scenario.name, async (st) => {
      let afterPost = false
      const corePolicy = corePolicyFromConfig(normalize({
        ownerQQ: '10000009', ownerName: 'Core 权威主人',
        behaviorGate: { ownerProactiveEnabled: true, diaryPublishEnabled: true },
      }))
      const core = await fakeCore(corePolicy, {
        onGet: () => {
          if (scenario.key === 'initial-get') return { status: 503, data: { ok: false, error: 'TEMP_GET_UNAVAILABLE' } }
          if (scenario.key === 'readback-fail' && afterPost) {
            afterPost = false
            return { status: 503, data: { ok: false, error: 'TEMP_GET_UNAVAILABLE' } }
          }
          return null
        },
        onPost: () => {
          if (scenario.key === 'conflict') return { status: 409, data: { ok: false, error: 'CONFIG_POLICY_REVISION_CONFLICT' } }
          if (scenario.key === 'post-fail') return { status: 503, data: { ok: false, error: 'TEMP_POST_UNAVAILABLE' } }
          if (scenario.key === 'readback-fail') afterPost = true
          return null
        },
      })
      st.after(() => new Promise((resolve) => core.server.close(resolve)))
      const fixture = await defaultResilientHostFixture(st, core)
      const host = await fixture.start()
      const migrationFile = join(fixture.dataDir, 'config-migration-snapshot.json')
      assert.equal(existsSync(migrationFile), true)
      if (scenario.key === 'initial-get') {
        const state = await invoke(host.routes, '/state')
        assert.notEqual(state.body.configAuthority.core.status, 'core')
        assert.equal(state.body.config.ownerQQ, '')
        assert.equal(state.body.config.behaviorGate.ownerProactiveEnabled, false)
        assert.equal(state.body.config.behaviorGate.diaryPublishEnabled, false)
      } else {
        const state = await invoke(host.routes, '/state')
        assert.equal(state.body.configAuthority.core.status, 'core')
      }
      if (scenario.key === 'offline') await new Promise((resolve) => core.server.close(resolve))
      const result = await invoke(host.routes, '/config/migrate', { method: 'POST' })
      assert.equal(result.body.ok, false)
      assert.equal(result.body.error, scenario.error)
      assert.equal(existsSync(migrationFile), true)
      assert.equal(core.postCount(), scenario.posts)
      assert.equal(host.api.memory.client.offlineSnapshot().outbox.pending, 0)
      await host.api.memory.client.flushOutbox()
      assert.equal(host.api.memory.client.offlineSnapshot().outbox.pending, 0)
      assert.equal(core.postCount(), scenario.posts)
    })
  }
})

test('V1-RUNTIME-FIX-001: Core 已迁移但 Plugin 落盘失败时保留来源，人工恢复后可幂等对账', async (t) => {
  let afterPost = false
  let failPluginWrite = false
  const corePolicy = corePolicyFromConfig(normalize({
    ownerQQ: '10000009', ownerName: 'Core 权威主人',
    behaviorGate: { ownerProactiveEnabled: true, diaryPublishEnabled: true },
  }))
  let configPath = ''
  const core = await fakeCore(corePolicy, {
    onPost: () => { afterPost = true; return null },
    onGet: () => {
      if (failPluginWrite && afterPost) {
        failPluginWrite = false
        afterPost = false
        rmSync(configPath, { recursive: true, force: true })
        mkdirSync(configPath)
      }
      return null
    },
  })
  t.after(() => new Promise((resolve) => core.server.close(resolve)))
  const fixture = await defaultResilientHostFixture(t, core)
  configPath = join(fixture.dataDir, 'config.json')
  const originalDisk = readFileSync(configPath, 'utf8')
  const host = await fixture.start()
  const migrationFile = join(fixture.dataDir, 'config-migration-snapshot.json')
  failPluginWrite = true
  const failed = await invoke(host.routes, '/config/migrate', { method: 'POST' })
  assert.equal(failed.body.ok, false)
  assert.equal(failed.body.error, 'PLUGIN_CONFIG_PERSIST_FAILED')
  assert.equal(existsSync(migrationFile), true)
  assert.equal(core.postCount(), 1)
  assert.equal(host.api.memory.client.offlineSnapshot().outbox.pending, 0)

  rmSync(configPath, { recursive: true, force: true })
  writeFileSync(configPath, originalDisk)
  const reconciled = await invoke(host.routes, '/config/migrate', { method: 'POST' })
  assert.equal(reconciled.body.ok, true)
  assert.equal(existsSync(migrationFile), false)
  assert.equal(core.postCount(), 2)
  assert.equal(host.api.memory.client.offlineSnapshot().outbox.pending, 0)
  const disk = JSON.parse(readFileSync(configPath, 'utf8'))
  assert.equal(Object.hasOwn(disk, 'ownerQQ'), false)
  assert.equal(Object.hasOwn(disk, 'ownerName'), false)
})
