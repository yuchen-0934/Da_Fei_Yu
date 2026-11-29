import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFirstPersonKernel, createIntentBus } from '../src/core/intent-bus.js'
import { action as biliAction, createBiliReadAdapter, maxConcurrent as biliMaxConcurrent } from '../src/v2/bili-read.js'

const BV = 'BV1xx411c7mD'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function abortableAdapter() {
  const started = deferred()
  const gate = deferred()
  let currentSignal = null
  return {
    started,
    gate,
    getSignal: () => currentSignal,
    adapter: {
      action: 'test.echo',
      maxConcurrent: 1,
      execute(input, { signal }) {
        currentSignal = signal
        started.resolve()
        return new Promise((resolve, reject) => {
          const onAbort = () => reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }))
          if (signal.aborted) return onAbort()
          signal.addEventListener('abort', onAbort, { once: true })
          gate.promise.then((value) => {
            signal.removeEventListener('abort', onAbort)
            resolve(value)
          }, reject)
        })
      },
    },
  }
}

function echoAdapter(execute = (input) => input) {
  return { action: 'test.echo', maxConcurrent: 1, execute }
}

function makeKernel(now) {
  return createFirstPersonKernel({ observe: () => ({ scope: 'public', value: 'synthetic' }), ...(now ? { now } : {}) })
}

function makeIntent(kernel, overrides = {}) {
  return kernel.propose({
    action: 'test.echo',
    input: { value: 'synthetic' },
    purpose: 'synthetic test purpose',
    evidenceRefs: ['synthetic://evidence'],
    expiresAt: Date.now() + 60_000,
    ...overrides,
  })
}

async function tempState(t) {
  const dir = await mkdtemp(join(tmpdir(), 'aura-v2-entry-001-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { dir, stateFile: join(dir, 'intent-state.json') }
}

function trackBus(t, bus) {
  t.after(() => bus.dispose())
  return bus
}

async function grantEcho(bus, ttlHours = 1) {
  return bus.grant({ action: 'test.echo', ttlHours, expectedRevision: bus.status().revision })
}

async function rejectsCode(promise, code) {
  await assert.rejects(promise, (error) => error?.code === code)
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify({ code: 0, message: '0', data }), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function makeBiliFetch({
  subtitleUrl = 'https://i0.hdslb.com/bfs/subtitle/synthetic.json',
  navRedirect = false,
  viewStatus = 200,
  subtitleRedirect = false,
  subtitleStatus = 200,
} = {}) {
  const calls = []
  const imgKey = 'a'.repeat(32)
  const subKey = 'b'.repeat(32)
  const video = {
    bvid: BV,
    aid: 12345,
    cid: 67890,
    title: '<b>Synthetic &amp; Public</b>',
    desc: 'Public description\u0001 only',
    owner: { name: '<i>Synthetic Author</i>', mid: 999999 },
    duration: 42,
    stat: { view: 1, like: 2, reply: 3 },
    authorMid: 999999,
  }
  async function fetchImpl(resource, init) {
    const url = new URL(String(resource))
    calls.push({ url, init })
    assert.equal(init.method, 'GET')
    assert.equal(Object.hasOwn(init, 'body'), false)
    assert.equal(init.redirect, 'manual')
    assert.ok(init.signal instanceof AbortSignal)
    for (const name of Object.keys(init.headers)) {
      assert.equal(['cookie', 'authorization', 'proxy-authorization'].includes(name.toLowerCase()), false)
    }
    if (url.pathname === '/x/web-interface/nav') {
      if (navRedirect) return Response.redirect('https://api.bilibili.com/x/web-interface/nav', 302)
      return jsonResponse({ isLogin: false, wbi_img: { img_url: `https://i0.hdslb.com/${imgKey}.png`, sub_url: `https://i1.hdslb.com/${subKey}.png` } })
    }
    if (url.pathname === '/x/web-interface/wbi/view') return jsonResponse(video, viewStatus)
    if (url.pathname === '/x/player/wbi/v2') return jsonResponse({ subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: subtitleUrl }] } })
    if (url.pathname === '/x/v2/reply/wbi/main') {
      return jsonResponse({ replies: [{ rpid: 1, member: { uname: '<em>Reader</em>' }, mid: 888888, content: { message: 'Hello\u0000  world' }, like: 5, rcount: 2 }] })
    }
    if (['i0.hdslb.com', 'i1.hdslb.com', 'i2.hdslb.com'].includes(url.hostname)) {
      if (subtitleRedirect) return Response.redirect(subtitleUrl, 302)
      return new Response(JSON.stringify({ body: [{ content: '<b>line</b>\nnext &amp; more' }] }), {
        status: subtitleStatus,
        headers: { 'content-type': 'application/json' },
      })
    }
    throw new Error(`unexpected synthetic URL: ${url}`)
  }
  return { fetchImpl, calls, video }
}

const sanitizedBili = {
  bvid: BV,
  title: 'Synthetic & Public',
  desc: 'Public description only',
  author: 'Synthetic Author',
  duration: 42,
  subtitle: 'line next & more',
  comments: [{ name: 'Reader', text: 'Hello world' }],
}

test('first-person kernel observes minimally and ignores caller identity and handler fields', () => {
  const observation = { scope: 'public' }
  const kernel = createFirstPersonKernel({ observe: () => observation })
  assert.equal(kernel.observe(), observation)
  const refs = ['synthetic://one']
  const intent = kernel.propose({
    action: 'test.echo',
    input: { value: 'synthetic' },
    purpose: 'synthetic',
    evidenceRefs: refs,
    expiresAt: Date.now() + 1000,
    actor: { kind: 'user', id: 'forged' },
    intentId: 'forged',
    id: 'forged',
    handler: 'forged',
    module: 'forged',
    method: 'forged',
    createdAt: 0,
  })
  assert.deepEqual(Object.keys(intent).sort(), ['action', 'actor', 'createdAt', 'evidenceRefs', 'expiresAt', 'input', 'intentId', 'purpose'])
  assert.match(intent.intentId, UUID_RE)
  assert.deepEqual(intent.actor, { kind: 'self', id: 'aurabot' })
  assert.notEqual(intent.evidenceRefs, refs)
  assert.ok(Number.isFinite(intent.createdAt))
  assert.equal(Object.isFrozen(intent.actor), true)
  assert.equal(Object.isFrozen(intent), true)
})

test('missing state defaults to clean deny and metadata-only status', async (t) => {
  const { stateFile } = await tempState(t)
  const bus = trackBus(t, createIntentBus({ stateFile, adapters: [echoAdapter()] }))
  const status = bus.status()
  assert.equal(status.ok, true)
  assert.equal(status.revision, 0)
  assert.equal(status.epoch, 0)
  assert.deepEqual(status.grants, {})
  assert.deepEqual(status.revocations, [])
  assert.deepEqual(status.audit, [])
  assert.equal(status.degraded, false)
  assert.equal(status.error, null)
  assert.deepEqual(status.capabilities, { 'test.echo': { maxConcurrent: 1 } })
  const response = await bus.submit(makeIntent(makeKernel()))
  assert.equal(response.ok, false)
  assert.equal(response.decision, 'denied')
  assert.equal(response.reason, 'not_granted')
  assert.match(response.auditId, UUID_RE)
  assert.equal(bus.status().audit.length, 1)
  assert.equal(JSON.stringify(bus.status()).includes('synthetic test purpose'), false)
  await assert.rejects(readFile(stateFile), { code: 'ENOENT' })
})

test('corrupt state stays degraded fail-closed and is never overwritten', async (t) => {
  const { stateFile } = await tempState(t)
  await writeFile(stateFile, '{corrupt synthetic state', 'utf8')
  const bus = trackBus(t, createIntentBus({ stateFile, adapters: [echoAdapter()] }))
  assert.equal(bus.status().ok, false)
  assert.equal(bus.status().degraded, true)
  assert.equal(bus.status().error, 'state_corrupt')
  assert.equal((await bus.submit(makeIntent(makeKernel()))).reason, 'degraded')
  await rejectsCode(grantEcho(bus), 'state_unavailable')
  assert.equal(await readFile(stateFile, 'utf8'), '{corrupt synthetic state')
})

test('actor forgery, unknown actions, and arbitrary handler fields are rejected', async (t) => {
  const { stateFile } = await tempState(t)
  let executions = 0
  const bus = trackBus(t, createIntentBus({ stateFile, adapters: [echoAdapter(() => { executions += 1 })] }))
  await grantEcho(bus)
  const kernel = makeKernel()
  const valid = makeIntent(kernel)
  const forged = await bus.submit({ ...valid, actor: { kind: 'user', id: 'owner' } })
  assert.equal(forged.reason, 'actor_forged')
  const unknown = await bus.submit(makeIntent(kernel, { action: 'test.unknown' }))
  assert.equal(unknown.reason, 'unknown_action')
  const handler = await bus.submit({ ...valid, handler: 'evil', module: 'evil', method: 'evil' })
  assert.equal(handler.reason, 'invalid_intent_schema')
  const extraId = await bus.submit({ ...valid, id: 'caller-id' })
  assert.equal(extraId.reason, 'invalid_intent_schema')
  assert.equal(executions, 0)
  assert.equal(bus.status().audit.length, 5)
})

test('grant TTL, expiry, revision conflicts, and unknown targets are enforced', async (t) => {
  const { stateFile } = await tempState(t)
  let clock = Date.now()
  const bus = trackBus(t, createIntentBus({ stateFile, adapters: [echoAdapter()], now: () => clock }))
  for (const ttlHours of [0, 0.5, 24.1, NaN, Infinity]) {
    await rejectsCode(bus.grant({ action: 'test.echo', ttlHours, expectedRevision: 0 }), 'invalid_ttl')
  }
  await rejectsCode(bus.grant({ action: 'test.missing', ttlHours: 1, expectedRevision: 0 }), 'unknown_action')
  await rejectsCode(bus.revoke({ target: 'test.missing', expectedRevision: 0 }), 'unknown_action')
  await rejectsCode(bus.grant({ action: 'test.echo', ttlHours: 1, expectedRevision: 1 }), 'revision_conflict')
  await grantEcho(bus, 1)
  assert.equal(bus.status().revision, 1)
  assert.equal(bus.status().grants['test.echo'].expiresAt, clock + 3_600_000)
  await rejectsCode(bus.grant({ action: 'test.echo', ttlHours: 24, expectedRevision: 0 }), 'revision_conflict')
  await grantEcho(bus, 24)
  assert.equal(bus.status().revision, 2)
  clock = bus.status().grants['test.echo'].expiresAt
  assert.equal((await bus.submit(makeIntent(makeKernel()))).reason, 'grant_expired')
  await grantEcho(bus, 24)
  const expired = makeIntent(makeKernel(), { expiresAt: clock })
  assert.equal((await bus.submit(expired)).reason, 'intent_expired')
  const valid = makeIntent(makeKernel(), { expiresAt: clock + 1000 })
  assert.equal((await bus.submit(valid)).ok, true)
})

test('default persistence survives restart with atomic readback and no temp files', async (t) => {
  const { dir, stateFile } = await tempState(t)
  const first = trackBus(t, createIntentBus({ stateFile, adapters: [echoAdapter()] }))
  await grantEcho(first, 2)
  const second = trackBus(t, createIntentBus({ stateFile, adapters: [echoAdapter()] }))
  assert.equal(second.status().revision, 1)
  assert.equal(second.status().grants['test.echo'].enabled, true)
  assert.equal(second.status().audit[0].decision, 'granted')
  assert.equal((await second.submit(makeIntent(makeKernel()))).ok, true)
  assert.deepEqual(await readdir(dir), ['intent-state.json'])
  const persisted = JSON.parse(await readFile(stateFile, 'utf8'))
  assert.equal(persisted.version, 1)
  assert.equal(Object.hasOwn(persisted, 'input'), false)
  assert.equal(Object.hasOwn(persisted, 'results'), false)
})

test('revoke aborts in-flight work and stale intents never revive after re-grant', async (t) => {
  const { stateFile } = await tempState(t)
  let clock = Date.now()
  const now = () => clock
  const controlled = abortableAdapter()
  const bus = trackBus(t, createIntentBus({ stateFile, adapters: [controlled.adapter], now }))
  await grantEcho(bus)
  const kernel = makeKernel(now)
  const active = makeIntent(kernel)
  const oldUnsubmitted = makeIntent(kernel)
  const running = bus.submit(active)
  await controlled.started.promise
  assert.equal((await bus.submit(makeIntent(kernel))).reason, 'concurrency_limit')
  const revocation = await bus.revoke({ target: 'test.echo', expectedRevision: 1, reason: 'synthetic revoke' })
  assert.equal(revocation.ok, true)
  assert.equal(revocation.revision, 2)
  assert.equal(revocation.epoch, 1)
  assert.equal(controlled.getSignal().aborted, true)
  assert.equal((await running).reason, 'revoked')
  await grantEcho(bus)
  assert.equal(bus.status().epoch, 1)
  assert.equal((await bus.submit(active)).reason, 'intent_stale')
  assert.equal((await bus.submit(oldUnsubmitted)).reason, 'intent_stale')
  controlled.gate.resolve('synthetic result')
  clock += 1000
  const fresh = makeIntent(kernel, { expiresAt: clock + 60_000 })
  assert.equal((await bus.submit(fresh)).ok, true)
})

test('grant persistence failure does not enable the grant and can recover', async (t) => {
  const { stateFile } = await tempState(t)
  let fail = true
  let captured = null
  const persist = async (state) => {
    captured = state
    if (fail) throw new Error('synthetic persistence secret')
  }
  const bus = trackBus(t, createIntentBus({ stateFile, adapters: [echoAdapter()], persist }))
  await rejectsCode(grantEcho(bus), 'persist_failed')
  assert.equal(captured.grants['test.echo'].enabled, true)
  assert.equal(bus.status().grants['test.echo'], undefined)
  assert.equal(bus.status().audit.length, 0)
  assert.equal(bus.status().degraded, true)
  assert.equal(bus.status().error, 'persist_failed')
  assert.equal((await bus.submit(makeIntent(makeKernel()))).reason, 'degraded')
  fail = false
  await grantEcho(bus)
  assert.equal(bus.status().ok, true)
  assert.equal(bus.status().grants['test.echo'].enabled, true)
  assert.equal((await bus.submit(makeIntent(makeKernel()))).ok, true)
})

test('revoke persists before abort when possible and stays active after persistence failure', async (t) => {
  const { stateFile } = await tempState(t)
  const controlled = abortableAdapter()
  let fail = false
  let abortedDuringWrite = null
  let captured = null
  const persist = async (_file, state) => {
    captured = state
    if (state.revocations.length) abortedDuringWrite = controlled.getSignal()?.aborted ?? null
    if (fail) throw new Error('synthetic persistence secret')
  }
  const bus = trackBus(t, createIntentBus({ stateFile, adapters: [controlled.adapter], persist }))
  await grantEcho(bus)
  const running = bus.submit(makeIntent(makeKernel()))
  await controlled.started.promise
  fail = true
  const revocation = await bus.revoke({ target: 'test.echo', expectedRevision: 1 })
  assert.equal(revocation.ok, false)
  assert.equal(revocation.degraded, true)
  assert.equal(revocation.error, 'persist_failed')
  assert.equal(revocation.revision, 2)
  assert.equal(revocation.epoch, 1)
  assert.equal(abortedDuringWrite, false)
  assert.equal(controlled.getSignal().aborted, true)
  assert.equal((await running).reason, 'revoked')
  assert.equal(bus.status().grants['test.echo'].enabled, false)
  assert.equal((await bus.submit(makeIntent(makeKernel()))).reason, 'degraded')
  fail = false
  await grantEcho(bus)
  assert.equal(bus.status().ok, true)
  assert.equal(captured.revocations.length, 1)
  controlled.gate.resolve('synthetic result')
  assert.equal((await bus.submit(makeIntent(makeKernel()))).ok, true)
})

test('shared logical clock rejects old intents and admits fresh intents within one wall-clock millisecond', async (t) => {
  const { stateFile } = await tempState(t)
  const wallClock = Date.now()
  t.mock.method(Date, 'now', () => wallClock)
  const bus = trackBus(t, createIntentBus({ stateFile, adapters: [echoAdapter()] }))
  await grantEcho(bus)
  const kernel = makeKernel()
  const old = makeIntent(kernel, { expiresAt: wallClock + 60_000 })
  await bus.revoke({ target: 'test.echo', expectedRevision: 1 })
  await grantEcho(bus)
  const fresh = makeIntent(kernel, { expiresAt: wallClock + 60_000 })
  assert.ok(fresh.createdAt > old.createdAt)
  assert.equal((await bus.submit(old)).reason, 'intent_stale')
  assert.equal((await bus.submit(fresh)).ok, true)
})

test('one request per action is enforced even if adapter advertises a larger cap', async (t) => {
  const { stateFile } = await tempState(t)
  const started = deferred()
  const gate = deferred()
  const adapter = {
    action: 'test.echo',
    maxConcurrent: 2,
    async execute(input, { signal }) {
      started.resolve()
      await gate.promise
      assert.equal(signal.aborted, false)
      return input
    },
  }
  const bus = trackBus(t, createIntentBus({ stateFile, adapters: [adapter] }))
  await grantEcho(bus)
  assert.deepEqual(bus.status().capabilities, { 'test.echo': { maxConcurrent: 1 } })
  const first = bus.submit(makeIntent(makeKernel()))
  await started.promise
  assert.equal((await bus.submit(makeIntent(makeKernel()))).reason, 'concurrency_limit')
  gate.resolve()
  assert.equal((await first).ok, true)
  assert.equal((await bus.submit(makeIntent(makeKernel()))).ok, true)
})

test('audit is bounded and never persists intent input, results, or adapter error messages', async (t) => {
  const { stateFile } = await tempState(t)
  const inputSecret = 'SYNTHETIC_PRIVATE_INPUT_7f3a'
  const resultSecret = 'SYNTHETIC_PRIVATE_RESULT_91bc'
  const adapter = echoAdapter((input) => {
    if (input.fail) throw new Error(`${inputSecret} ${resultSecret}`)
    return { value: resultSecret }
  })
  const bus = trackBus(t, createIntentBus({ stateFile, adapters: [adapter] }))
  await grantEcho(bus)
  const kernel = makeKernel()
  const allowed = await bus.submit(makeIntent(kernel, {
    input: { value: inputSecret },
    purpose: inputSecret,
    evidenceRefs: [`synthetic://${inputSecret}`],
  }))
  assert.equal(allowed.ok, true)
  assert.deepEqual(allowed.result, { value: resultSecret })
  const failed = await bus.submit(makeIntent(kernel, { input: { fail: true } }))
  assert.equal(failed.reason, 'adapter_error')
  assert.equal(failed.error, 'adapter_error')
  await bus.revoke({ target: 'test.echo', expectedRevision: 1 })
  const raw = await readFile(stateFile, 'utf8')
  assert.equal(raw.includes(inputSecret), false)
  assert.equal(raw.includes(resultSecret), false)
  const persisted = JSON.parse(raw)
  assert.equal(persisted.audit.length, 4)
  assert.deepEqual(persisted.audit.map((event) => event.decision), ['granted', 'allowed', 'denied', 'revoked'])
  assert.equal(persisted.audit[2].errorType, 'Error')
  for (const event of bus.status().audit) {
    assert.deepEqual(Object.keys(event).sort(), ['action', 'auditId', 'createdAt', 'decision', 'durationMs', 'epoch', 'errorType', 'intentId', 'reason'])
    assert.equal(JSON.stringify(event).includes(inputSecret), false)
    assert.equal(JSON.stringify(event).includes(resultSecret), false)
  }
  await grantEcho(bus)
  for (let index = 0; index < 505; index += 1) assert.equal((await bus.submit(makeIntent(kernel))).ok, true)
  assert.equal(bus.status().audit.length, 500)
  await bus.revoke({ target: 'test.echo', expectedRevision: 3 })
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).audit.length, 500)
})

test('dispose aborts active work and permanently denies future submits', async (t) => {
  const { stateFile } = await tempState(t)
  const controlled = abortableAdapter()
  const bus = trackBus(t, createIntentBus({ stateFile, adapters: [controlled.adapter] }))
  await grantEcho(bus)
  const running = bus.submit(makeIntent(makeKernel()))
  await controlled.started.promise
  bus.dispose()
  assert.equal(controlled.getSignal().aborted, true)
  assert.equal((await running).reason, 'disposed')
  assert.equal((await bus.submit(makeIntent(makeKernel()))).reason, 'disposed')
  assert.equal(bus.status().ok, false)
  assert.equal(bus.status().error, 'disposed')
  await rejectsCode(grantEcho(bus), 'disposed')
})

test('Bilibili adapter accepts BV ids and canonical links and returns sanitized public metadata', async (t) => {
  assert.equal(biliAction, 'bili.read')
  assert.equal(biliMaxConcurrent, 1)
  for (const input of [BV, `https://www.bilibili.com/video/${BV}?from=synthetic`]) {
    const fake = makeBiliFetch()
    const adapter = createBiliReadAdapter({ fetchImpl: fake.fetchImpl })
    assert.equal(adapter.action, 'bili.read')
    assert.equal(adapter.maxConcurrent, 1)
    assert.deepEqual(await adapter.execute(input, { signal: new AbortController().signal }), sanitizedBili)
    assert.deepEqual(fake.calls.map((call) => call.url.pathname), [
      '/x/web-interface/nav',
      '/x/web-interface/wbi/view',
      '/x/player/wbi/v2',
      '/bfs/subtitle/synthetic.json',
      '/x/v2/reply/wbi/main',
    ])
    assert.equal(fake.calls.some((call) => call.url.pathname === '/x/frontend/finger/spi'), false)
    assert.equal(JSON.stringify(sanitizedBili).includes('999999'), false)
    assert.equal(JSON.stringify(sanitizedBili).includes('888888'), false)
  }
})

test('Bilibili input rejects short links, other hosts, write methods, and cookie-bearing objects before fetch', async () => {
  let calls = 0
  const adapter = createBiliReadAdapter({ fetchImpl: async () => { calls += 1; throw new Error('must not fetch') } })
  const rejected = [
    'https://b23.tv/synthetic',
    `av12345`,
    `https://evil.example/video/${BV}`,
    `https://bilibili.com/video/${BV}`,
    `http://www.bilibili.com/video/${BV}`,
    `https://www.bilibili.com/search?keyword=${BV}`,
    `https://www.bilibili.com/playurl?bvid=${BV}`,
    'https://www.bilibili.com/login',
    'https://www.bilibili.com/write',
    'https://www.bilibili.com/vision',
    `https://www.bilibili.com/video/${BV}/extra`,
    'postComment',
    'likeVideo',
    'setSign',
    'setFace',
    { bvid: BV, cookie: 'SYNTHETIC_COOKIE' },
    { method: 'POST', url: `https://www.bilibili.com/video/${BV}` },
  ]
  for (const input of rejected) await assert.rejects(adapter.execute(input), TypeError)
  assert.equal(calls, 0)
})

test('Bilibili wrapper rejects untrusted subtitle hosts', async () => {
  const fake = makeBiliFetch({ subtitleUrl: 'https://evil.example/private.json' })
  const adapter = createBiliReadAdapter({ fetchImpl: fake.fetchImpl })
  await assert.rejects(adapter.execute(BV), (error) => error?.code === 'untrusted_host')
  assert.equal(fake.calls.some((call) => call.url.hostname === 'evil.example'), false)
})

test('Bilibili wrapper rejects redirects on API and subtitle responses', async (t) => {
  await t.test('nav redirect', async () => {
    const fake = makeBiliFetch({ navRedirect: true })
    const adapter = createBiliReadAdapter({ fetchImpl: fake.fetchImpl })
    await assert.rejects(adapter.execute(BV), (error) => error?.code === 'redirect_rejected')
    assert.equal(fake.calls.length, 1)
  })
  await t.test('subtitle redirect is not swallowed by the legacy subtitle helper', async () => {
    const fake = makeBiliFetch({ subtitleRedirect: true })
    const adapter = createBiliReadAdapter({ fetchImpl: fake.fetchImpl })
    await assert.rejects(adapter.execute(BV), (error) => error?.code === 'redirect_rejected')
  })
})

test('Bilibili wrapper rejects non-2xx read responses', async () => {
  const fake = makeBiliFetch({ viewStatus: 503 })
  const adapter = createBiliReadAdapter({ fetchImpl: fake.fetchImpl })
  await assert.rejects(adapter.execute(BV), (error) => error?.code === 'http_rejected')
})

test('Bilibili caller abort is combined with fetch signals and propagated', async () => {
  const controller = new AbortController()
  const adapter = createBiliReadAdapter({
    fetchImpl: async (_url, init) => {
      controller.abort()
      throw init.signal.reason
    },
  })
  await assert.rejects(adapter.execute(BV, { signal: controller.signal }), (error) => error?.name === 'AbortError')
})
