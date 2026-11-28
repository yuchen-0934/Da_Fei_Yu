import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { apply } from '../src/host.js'
import { normalize, publicConfig } from '../src/core/config.js'
import { RETIRED_MODULE_IDS } from '../src/core/modules.js'
import { STAGING_PERSONA_SHA256 } from '../src/security/core-integrity.js'

function mockContext(routes, logs) {
  return {
    on: () => () => {},
    interval: () => ({ unref() {} }),
    agents: { on: () => {} },
    sessions: { on: () => {} },
    webServer: { port: 0, register: (route) => { routes.push(route); return () => {} } },
    connection: { requestRejection: () => null },
    timer: {
      setInterval: () => ({ unref() {} }),
      setTimeout: () => ({ unref() {} }),
    },
    workspaceRegistry: {
      list: () => [],
      create: async (path, title) => ({ path, title }),
    },
    attachments: {},
    systemPrompt: { variable: () => {} },
    llm: { listProviders: () => [] },
    effect: (fn) => fn(),
    provide: () => {},
    get: () => null,
    logger: {
      info: (message) => logs.push(String(message)),
      warn: (message) => logs.push(String(message)),
      error: (message) => logs.push(String(message)),
      debug: () => {},
    },
  }
}

async function invokeRoute(route, url = route.path) {
  assert.ok(route, '面板路由不存在')
  let payload = ''
  const response = {
    statusCode: 0,
    setHeader() {},
    end(value) { payload += Buffer.isBuffer(value) ? value.toString('utf8') : String(value) },
  }
  await route.handler({ url, method: 'GET', headers: {} }, response)
  return { status: response.statusCode, body: payload ? JSON.parse(payload) : null }
}

async function invoke(routes, suffix) {
  const route = routes.find((item) => item.kind === 'exact' && item.path === `/aurabot/api${suffix}`)
  return invokeRoute(route)
}

test('旧配置中的退役字段被剥离且通用扩展设置保留', () => {
  const cfg = normalize({
    heybox: { cookie: 'synthetic-heybox-cookie' },
    qzoneSocial: { enabled: true },
    profilePerms: { heyboxBrowse: 'all', qqNickname: 'owner' },
    modules: { purpose: { enabled: false }, weather: { enabled: true } },
    ext: {
      purpose: { enabled: true },
      pet: { whisperEnabled: true },
      'tieba-reader': { cookie: 'synthetic-tieba-cookie' },
      weather: { enabled: true, city: '合成城市' },
    },
  })
  for (const key of ['heybox', 'qzoneSocial']) assert.equal(Object.hasOwn(cfg, key), false)
  assert.deepEqual(cfg.ext, { weather: { enabled: true, city: '合成城市' } })
  assert.deepEqual(cfg.modules, { weather: { enabled: true, useBuiltin: false } })
  assert.equal(Object.hasOwn(cfg.profilePerms, 'heyboxBrowse'), false)
  assert.equal(cfg.profilePerms.qqNickname, 'owner')
  const pub = publicConfig(cfg)
  assert.equal(Object.hasOwn(pub, 'heybox'), false)
  assert.equal(Object.hasOwn(pub, 'qzoneSocial'), false)
  assert.deepEqual(pub.ext, { weather: { enabled: true, city: '合成城市' } })
})

test('Pre-V2 退役后 Host 与前端只保留活跃模块和共享链路', async () => {
  const root = mkdtempSync(join(tmpdir(), 'retirement-host-panel-'))
  const dataDir = join(root, 'plugins-data', 'aurabot')
  const personaDir = join(dataDir, 'personas')
  const workspace = join(root, 'Runtime', 'qq-chats')
  mkdirSync(personaDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const fixture = join(import.meta.dirname, 'fixtures', 'rev312-staging-persona.md')
  assert.equal(createHash('sha256').update(readFileSync(fixture)).digest('hex'), STAGING_PERSONA_SHA256)
  copyFileSync(fixture, join(personaDir, 'dafeiyu.md'))

  const saved = Object.fromEntries(['DAFEIYU_ROOT', 'AURABOT_WORKSPACE', 'AURABOT_DATA_DIR', 'DSH_HOME', 'AURABOT_PERSONA_TARGET'].map((key) => [key, process.env[key]]))
  process.env.DAFEIYU_ROOT = root
  process.env.AURABOT_WORKSPACE = workspace
  process.env.AURABOT_DATA_DIR = dataDir
  process.env.DSH_HOME = root
  process.env.AURABOT_PERSONA_TARGET = 'staging'

  let api
  try {
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
      enabled: false,
      dryRun: true,
      setupDone: true,
      botQQ: '10000002',
      ownerQQ: '10000001',
      gateway: 'onebot',
      snowluma: { dir: join(root, 'SnowLuma'), autoStart: false, autoAttach: false },
    }))
    for (const id of RETIRED_MODULE_IDS) {
      const dir = join(dataDir, 'modules', id)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'index.mjs'), `export default { id: '${id}', name: '旧模块副本', version: '1.0.0', api: 1, setup() {} }\n`)
    }
    const routes = []
    const logs = []
    api = apply(mockContext(routes, logs))
    await api.ready

    const retiredRoutes = [
      '/panel/purpose/status', '/panel/purpose/preview', '/panel/purpose/run', '/panel/purpose/config',
      '/panel/pet/status', '/panel/pet/config', '/panel/pet/whisper', '/panel/pet/download',
      '/panel/pet/focus', '/panel/pet/electron-install', '/panel/pet/launch', '/panel/pet/stop',
    ]
    for (const path of retiredRoutes) {
      assert.equal(routes.some((item) => item.kind === 'exact' && item.path === `/aurabot/api${path}`), false, `退役路由不得残留：${path}`)
    }

    const state = await invoke(routes, '/state')
    assert.equal(state.body.ok, true)
    for (const key of ['purpose', 'pet', 'qzoneSocial']) assert.equal(Object.hasOwn(state.body, key), false, `退役状态不得残留：${key}`)
    for (const key of ['mood', 'stickers', 'diary', 'speakUp', 'memory', 'voice', 'song', 'behaviorGate']) {
      assert.equal(Object.hasOwn(state.body, key), true, `活跃状态必须保留：${key}`)
    }
    assert.equal(Object.hasOwn(state.body.config, 'heybox'), false)
    assert.equal(Object.hasOwn(state.body.config, 'qzoneSocial'), false)

    const modules = api.modules.status()
    const ids = modules.map((item) => item.id)
    for (const id of RETIRED_MODULE_IDS) assert.equal(ids.includes(id), false, `退役模块不得加载或列出：${id}`)
    for (const id of ['diary', 'speakup', 'mood', 'memory', 'bili', 'douyin']) assert.equal(ids.includes(id), true, `活跃内置模块必须保留：${id}`)
    for (const id of RETIRED_MODULE_IDS) {
      const created = api.modules.create(id, '退役模块')
      assert.equal(created.ok, false, `退役模块不得创建：${id}`)
      assert.match(created.message, /退役/, `创建入口必须明确拒绝退役 ID：${id}`)
    }

    const client = readFileSync(join(import.meta.dirname, '..', 'client', 'client.js'), 'utf8')
    for (const name of ['Heybox', 'PetPanel', 'GroupRoles', 'PurposeStatus', 'QzoneSocial']) {
      assert.doesNotMatch(client, new RegExp(`function\\s+${name}\\b`), `退役面板组件不得残留：${name}`)
    }
    assert.match(client, /draftSettings/, '通用扩展面板草稿能力必须保留')
    assert.match(client, /setSettings/, '通用扩展面板草稿保存能力必须保留')
  } finally {
    try { api?.hub?.disposeRecentMedia?.() } catch {}
    try { api?.modules?.dispose?.() } catch {}
    try { api?.onebot?.stop?.() } catch {}
    try { api?.snowluma?.dispose?.() } catch {}
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
})
