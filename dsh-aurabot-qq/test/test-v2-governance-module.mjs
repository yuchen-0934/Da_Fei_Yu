import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import governance from '../src/modules/governance/index.js'

function harness(corrupt = false) {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-v2-governance-'))
  const stateFile = join(dir, 'v2-state.json')
  if (corrupt) writeFileSync(stateFile, '{invalid', 'utf8')
  const routes = new Map()
  const disposers = []
  const api = {
    dataDir: (...parts) => join(dir, ...parts),
    config: () => ({
      enabled: true,
      dryRun: false,
      ownerQQ: '10000001',
      ownerLevel: 'full',
      profilePerms: { qqNickname: 'owner', biliSign: 'owner' },
      behaviorGate: { ownerProactiveEnabled: true, diaryPublishEnabled: false },
      memory: { coreToken: 'synthetic-secret' },
    }),
    behaviorGate: { getStatus: () => ({ totalCount: 3, activeReservationsCount: 0, inFlight: false }) },
    core: {
      modules: { status: () => [{ id: 'memory', name: '记忆', running: true, builtin: true }] },
      http: {
        body: async (req) => req.body || {},
        query: (req) => Object.fromEntries(new URL(req.url, 'http://x').searchParams),
      },
    },
    route: (path, handler) => routes.set(path, handler),
    onDispose: (fn) => disposers.push(fn),
  }
  const exported = governance.setup(api)
  return { dir, stateFile, routes, disposers, exported }
}

function cleanup(harness) {
  for (const dispose of harness.disposers) dispose()
  rmSync(harness.dir, { recursive: true, force: true })
}

test('governance status defaults to deny and excludes private data', async () => {
  const h = harness()
  try {
    const status = await h.routes.get('/v2/governance/status')({ method: 'GET', url: '/' })
    assert.equal(status.ok, true)
    assert.equal(status.kernel, 'first-person-v1')
    assert.equal(status.revision, 0)
    assert.equal(status.epoch, 0)
    assert.equal(status.degraded, false)
    assert.equal(status.capabilities['bili.read'].maxConcurrent, 1)
    assert.equal(Object.hasOwn(status.grants, 'bili.read'), false)
    assert.equal(status.observation.ownerLevel, 'full')
    assert.equal(status.observation.permissions.qqNickname, 'owner')
    assert.equal(status.observation.behavior.totalCount, 3)
    const encoded = JSON.stringify(status)
    assert.equal(encoded.includes('10000001'), false)
    assert.equal(encoded.includes('synthetic-secret'), false)
  } finally { cleanup(h) }
})

test('governance mutation routes reject non-POST methods', async () => {
  const h = harness()
  try {
    for (const path of ['/v2/governance/authority', '/v2/governance/revoke', '/v2/intents']) {
      const result = await h.routes.get(path)({ method: 'GET', url: '/' })
      assert.equal(result.ok, false)
      assert.equal(result.status, 405)
      assert.equal(result.error, 'METHOD_NOT_ALLOWED')
    }
  } finally { cleanup(h) }
})

test('governance grants and revokes bili.read with revision checks', async () => {
  const h = harness()
  try {
    const granted = await h.routes.get('/v2/governance/authority')({
      method: 'POST', url: '/', body: { action: 'bili.read', enabled: true, ttlHours: 4, expectedRevision: 0, reason: 'synthetic' },
    })
    assert.equal(granted.ok, true)
    const afterGrant = await h.routes.get('/v2/governance/status')({ method: 'GET', url: '/' })
    assert.equal(afterGrant.grants['bili.read'].enabled, true)
    assert.equal(afterGrant.audit.some((item) => item.action === 'bili.read' && item.decision === 'granted'), true)
    const conflict = await h.routes.get('/v2/governance/authority')({
      method: 'POST', url: '/', body: { action: 'bili.read', enabled: true, ttlHours: 4, expectedRevision: 0, reason: 'stale' },
    })
    assert.equal(conflict.ok, false)
    assert.equal(conflict.status, 409)
    assert.equal(conflict.error, 'revision_conflict')
    const revoked = await h.routes.get('/v2/governance/revoke')({
      method: 'POST', url: '/', body: { target: 'bili.read', expectedRevision: afterGrant.revision, reason: 'synthetic revoke' },
    })
    assert.equal(revoked.ok, true)
    assert.equal(revoked.epoch, 1)
    assert.equal(revoked.revision, 2)
    const denied = await h.routes.get('/v2/intents')({
      method: 'POST', url: '/', body: { action: 'bili.read', input: { link: 'BV1xx411c7mD' }, purpose: 'synthetic', evidenceRefs: [], expiresAt: Date.now() + 60_000 },
    })
    assert.equal(denied.ok, false)
    assert.equal(denied.decision, 'denied')
    const afterDenied = await h.routes.get('/v2/governance/status')({ method: 'GET', url: '/' })
    assert.equal(afterDenied.audit.some((item) => item.action === 'bili.read' && item.decision === 'denied'), true)
    assert.equal(afterDenied.audit.some((item) => item.action === 'bili.read' && item.decision === 'revoked'), true)
    const persisted = JSON.parse(readFileSync(h.stateFile, 'utf8'))
    assert.equal(JSON.stringify(persisted).includes('synthetic-secret'), false)
  } finally { cleanup(h) }
})

test('governance corrupt state fails closed', async () => {
  const h = harness(true)
  try {
    const status = await h.routes.get('/v2/governance/status')({ method: 'GET', url: '/' })
    assert.equal(status.ok, true)
    assert.equal(status.degraded, true)
    assert.equal(status.capabilities['bili.read'].maxConcurrent, 1)
    assert.equal(Object.hasOwn(status.grants, 'bili.read'), false)
    const denied = await h.routes.get('/v2/intents')({
      method: 'POST', url: '/', body: { action: 'bili.read', input: { link: 'BV1xx411c7mD' }, purpose: 'synthetic', evidenceRefs: [], expiresAt: Date.now() + 60_000 },
    })
    assert.equal(denied.ok, false)
    assert.equal(denied.decision, 'denied')
  } finally { cleanup(h) }
})

test('governance disposal rejects new intents', async () => {
  const h = harness()
  try {
    for (const dispose of h.disposers) dispose()
    const result = await h.routes.get('/v2/intents')({
      method: 'POST', url: '/', body: { action: 'bili.read', input: { link: 'BV1xx411c7mD' }, purpose: 'synthetic', evidenceRefs: [], expiresAt: Date.now() + 60_000 },
    })
    assert.equal(result.ok, false)
    assert.equal(result.decision, 'denied')
  } finally { cleanup(h) }
})
