import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { gzipSync } from 'node:zlib'
import { apply, managementRequestRejection } from '../src/host.js'
import { createMemoryCoreAdapter } from '../src/features/memory-core-adapter.js'
import { createMood } from '../src/features/companion.js'

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return `http://127.0.0.1:${server.address().port}`
}

async function close(server) {
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve))
}

function authFile(t, origin, token = 'synthetic-launch-token') {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-ui-auth-'))
  const file = join(dir, 'launch-url.txt')
  writeFileSync(file, `${origin}/?token=${token}\n`)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return file
}

function mockContext(routes, authenticated = true) {
  return {
    effect: (fn) => fn(),
    connection: { requestRejection: () => authenticated ? undefined : 401 },
    webServer: { register: (route) => { routes.push(route); return () => {} } },
  }
}

test('UI-only 在人格、配置和任何后端服务初始化前完成隔离', (t) => {
  const routes = []
  const previousRoot = process.env.DAFEIYU_ROOT
  const previousHome = process.env.DSH_HOME
  delete process.env.DAFEIYU_ROOT
  delete process.env.DSH_HOME
  try {
    assert.doesNotThrow(() => apply(mockContext(routes), { uiOnly: true, upstream: 'http://127.0.0.1:43121', authFile: authFile(t, 'http://127.0.0.1:43121') }))
    assert.equal(routes.length, 1)
    assert.equal(routes[0].kind, 'prefix')
    assert.equal(routes[0].path, '/aurabot/api')
  } finally {
    if (previousRoot === undefined) delete process.env.DAFEIYU_ROOT
    else process.env.DAFEIYU_ROOT = previousRoot
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})

test('UI-only 拒绝非 loopback、带路径或凭据的上游', () => {
  for (const upstream of ['http://example.com', 'http://127.0.0.1:43121/api', 'http://user:pass@127.0.0.1:43121', 'https://127.0.0.1:43121', '']) {
    assert.throws(() => apply(mockContext([]), { uiOnly: true, upstream }), /AURABOT_UI_ONLY_UPSTREAM_INVALID/)
  }
})

test('UI-only 代理要求 DSH 认证并转发真实 API 查询与二进制响应', async (t) => {
  const requests = []
  const upstream = createServer(async (req, res) => {
    if (req.url.startsWith('/connect?token=')) {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.alloc(0) })
      res.writeHead(303, { location: '/', 'set-cookie': 'dsh-auth-synthetic=accepted; Path=/; HttpOnly; SameSite=Strict' })
      res.end()
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) })
    res.writeHead(201, { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip', 'x-upstream': 'aurabot', 'set-cookie': 'must-not-leak=1' })
    res.end(gzipSync(Buffer.from([0, 255, 1, 128])))
  })
  const origin = await listen(upstream)
  const credentialFile = authFile(t, origin)
  t.after(() => close(upstream))

  const routes = []
  apply(mockContext(routes, false), { uiOnly: true, upstream: origin, authFile: credentialFile })
  const deniedServer = createServer((req, res) => routes[0].handler(req, res))
  const deniedOrigin = await listen(deniedServer)
  t.after(() => close(deniedServer))
  const denied = await fetch(deniedOrigin + '/aurabot/api/state')
  assert.equal(denied.status, 401)
  assert.equal(requests.length, 0)

  apply(mockContext(routes, true), { uiOnly: true, upstream: origin, authFile: credentialFile })
  const proxy = createServer((req, res) => routes[1].handler(req, res))
  const proxyOrigin = await listen(proxy)
  t.after(() => close(proxy))
  const payload = Buffer.from([10, 20, 0, 255])
  const response = await fetch(proxyOrigin + '/aurabot/api/upload?name=synthetic', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', cookie: 'dsh-auth-secret=1', authorization: 'Bearer secret', origin: proxyOrigin },
    body: payload,
  })
  assert.equal(response.status, 201)
  assert.equal(response.headers.get('x-upstream'), 'aurabot')
  assert.equal(response.headers.get('set-cookie'), null)
  assert.equal(response.headers.get('content-encoding'), null)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from([0, 255, 1, 128]))
  assert.equal(requests.length, 2)
  assert.equal(requests[0].url, `/connect?token=synthetic-launch-token`)
  assert.equal(requests[1].method, 'POST')
  assert.equal(requests[1].url, '/aurabot/api/upload?name=synthetic')
  assert.deepEqual(requests[1].body, payload)
  assert.equal(requests[1].headers.cookie, 'dsh-auth-synthetic=accepted')
  assert.equal(requests[1].headers.authorization, undefined)
  assert.equal(requests[1].headers.origin, undefined)
})

test('UI-only 上游不可用时返回 502，不创建本地后端', async (t) => {
  const unused = createServer()
  const origin = await listen(unused)
  await close(unused)
  const routes = []
  apply(mockContext(routes), { uiOnly: true, upstream: origin, authFile: authFile(t, origin) })
  const proxy = createServer((req, res) => routes[0].handler(req, res))
  const proxyOrigin = await listen(proxy)
  t.after(() => close(proxy))
  const response = await fetch(proxyOrigin + '/aurabot/api/state')
  assert.equal(response.status, 502)
  assert.deepEqual(await response.json(), { ok: false, message: 'Aurabot 后端暂不可用' })
})

test('管理请求复用 DSH Connection 认证且缺失时拒绝', () => {
  const req = { headers: {} }
  assert.equal(managementRequestRejection({}, req), 401)
  assert.equal(managementRequestRejection({ connection: { requestRejection: () => 403 } }, req), 403)
  assert.equal(managementRequestRejection({ connection: { requestRejection: () => undefined } }, req), undefined)
  assert.throws(() => apply(mockContext([]), { uiOnly: true, upstream: 'http://127.0.0.1:43121' }), /AURABOT_UI_ONLY_AUTH_FILE_REQUIRED/)
})

test('Desktop 代理在 Web Token 轮换后重新换取上游 Cookie', async (t) => {
  const seen = []
  const upstream = createServer((req, res) => {
    if (req.url.startsWith('/connect?token=')) {
      const token = new URL(req.url, 'http://x').searchParams.get('token')
      seen.push(token)
      res.writeHead(302, { location: '/', 'set-cookie': `dsh-auth-synthetic=${token}; Path=/; HttpOnly; SameSite=Strict` })
      res.end()
      return
    }
    if (req.headers.cookie === `dsh-auth-synthetic=${seen.at(-1)}`) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
      return
    }
    res.writeHead(401)
    res.end()
  })
  const origin = await listen(upstream)
  t.after(() => close(upstream))
  const file = authFile(t, origin, 'synthetic-token-one')
  const routes = []
  apply(mockContext(routes), { uiOnly: true, upstream: origin, authFile: file })
  const proxy = createServer((req, res) => routes[0].handler(req, res))
  const proxyOrigin = await listen(proxy)
  t.after(() => close(proxy))
  assert.equal((await fetch(proxyOrigin + '/aurabot/api/state')).status, 200)
  writeFileSync(file, `${origin}/?token=synthetic-token-two\n`)
  assert.equal((await fetch(proxyOrigin + '/aurabot/api/state')).status, 200)
  assert.deepEqual(seen, ['synthetic-token-one', 'synthetic-token-two'])
})

test('无身份面板不读取主人私聊缓存', async () => {
  const client = {
    requiresFreshMemory: false,
    getAgencyStatus: async () => ({ ok: false }),
    fetchWithTimeout: async () => ({ ok: false }),
    contextPack: async () => ({
      ok: true,
      data: {
        profiles: [{ qq: '10001', text: 'synthetic-private-profile' }],
        insights: { 'person:10001': [{ text: 'synthetic-private-insight' }] },
        styles: { owner: ['synthetic-private-style'] },
      },
    }),
    flushOutbox: async () => {},
  }
  const owner = { kind: 'private', userId: '10001', chatId: 'private:10001' }
  const memory = createMemoryCoreAdapter({
    client,
    getConfig: () => ({ ownerQQ: '10001' }),
    resolveIdentityScope: (chat) => chat === owner
      ? { valid: true, scope: 'private-owner', requester: { isOwnerPrivate: true } }
      : { valid: false },
  })
  await memory.contextFor(owner, 'synthetic-session')
  assert.deepEqual(memory.profiles(), [])
  assert.deepEqual(memory.insights(), [])
  assert.deepEqual(memory.styles(), {})
})

test('插件 Mood 与 Core 四维投影分离且不写回', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-mood-r3-'))
  const previous = process.env.AURABOT_DATA_DIR
  process.env.AURABOT_DATA_DIR = dir
  t.after(() => {
    if (previous === undefined) delete process.env.AURABOT_DATA_DIR
    else process.env.AURABOT_DATA_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  })
  writeFileSync(join(dir, 'mood.json'), JSON.stringify({ value: 60, at: Date.now(), reason: '', history: [] }))
  const mental = { curiosity: 0.8, attachment: 0.7, irritation: 0.9, resource_stress: 0.95 }
  const mood = createMood({
    getConfig: () => ({ mood: { enabled: true, halfLifeHours: 3 } }),
    behaviorContext: { peek: () => ({ mental }) },
  })
  const state = mood.state()
  assert.equal(state.value, 60)
  assert.ok(state.effectiveValue < state.value)
  assert.deepEqual(state.mental, mental)
  assert.equal(JSON.parse(readFileSync(join(dir, 'mood.json'), 'utf8')).value, 60)
})

test('管理面板读取 Core 权威记忆计数并支持回车检索', () => {
  const client = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
  assert.match(client, /stats\.count \?\? stats\.counts\?\.memories/)
  assert.match(client, /stats\.auto \?\? stats\.counts\?\.episodes/)
  assert.match(client, /if \(e\.key === 'Enter'\) load\(q\)/)
  assert.match(client, /插件心情/)
  assert.match(client, /Core 四维/)
  assert.match(client, /表达投影/)
})
