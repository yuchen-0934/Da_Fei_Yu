import { createFirstPersonKernel, createIntentBus } from '../../core/intent-bus.js'
import { createBiliReadAdapter } from '../../v2/bili-read.js'

function requirePost(req) {
  if (String(req?.method || 'GET').toUpperCase() !== 'POST') return { ok: false, status: 405, error: 'METHOD_NOT_ALLOWED' }
  return null
}

async function busCall(work) {
  try {
    return await work()
  } catch (error) {
    return { ok: false, status: error?.code === 'revision_conflict' ? 409 : 400, error: error?.code || 'INTENT_BUS_ERROR' }
  }
}

export default {
  id: 'governance',
  name: 'V2 治理',
  version: '0.1.0',
  description: '第一人称内核、Intent Bus、有限行动授权、审计与撤销边界',
  tab: 'governance',
  files: ['core/intent-bus.js', 'v2/bili-read.js', 'modules/governance/index.js'],
  setup(api) {
    const adapter = createBiliReadAdapter()
    const bus = createIntentBus({ stateFile: api.dataDir('v2-state.json'), adapters: [adapter] })
    const observe = () => {
      const cfg = api.config()
      const gate = api.behaviorGate?.getStatus?.() || {}
      const modules = api.core.modules?.status?.() || []
      return {
        enabled: cfg.enabled === true,
        dryRun: cfg.dryRun === true,
        ownerLevel: cfg.ownerLevel || 'unknown',
        permissions: Object.fromEntries(Object.entries(cfg.profilePerms || {}).map(([key, value]) => [key, value])),
        behavior: {
          ownerProactiveEnabled: cfg.behaviorGate?.ownerProactiveEnabled === true,
          diaryPublishEnabled: cfg.behaviorGate?.diaryPublishEnabled === true,
          totalCount: gate.totalCount ?? null,
          activeReservationsCount: gate.activeReservationsCount ?? null,
          inFlight: gate.inFlight ?? null,
        },
        modules: modules.map((item) => ({ id: item.id, name: item.name, running: item.running, builtin: item.builtin })),
      }
    }
    const kernel = createFirstPersonKernel({ observe })

    api.route('/v2/governance/status', async () => ({ ...bus.status(), ok: true, kernel: 'first-person-v1', observation: kernel.observe() }))
    api.route('/v2/governance/audit', async (req) => {
      const limit = Math.max(1, Math.min(500, Number(api.core.http.query(req).limit) || 100))
      const status = bus.status()
      return { ok: true, items: status.audit.slice(-limit), revision: status.revision, epoch: status.epoch, degraded: status.degraded }
    })
    api.route('/v2/governance/authority', async (req) => {
      const rejection = requirePost(req)
      if (rejection) return rejection
      const body = await api.core.http.body(req)
      if (body.enabled === false) return busCall(() => bus.revoke({ target: body.action, expectedRevision: body.expectedRevision, reason: body.reason }))
      return busCall(() => bus.grant({ action: body.action, ttlHours: body.ttlHours, expectedRevision: body.expectedRevision, reason: body.reason }))
    })
    api.route('/v2/governance/revoke', async (req) => {
      const rejection = requirePost(req)
      if (rejection) return rejection
      const body = await api.core.http.body(req)
      return busCall(() => bus.revoke({ target: body.target, expectedRevision: body.expectedRevision, reason: body.reason }))
    })
    api.route('/v2/intents', async (req) => {
      const rejection = requirePost(req)
      if (rejection) return rejection
      const body = await api.core.http.body(req)
      return busCall(async () => bus.submit(kernel.propose(body)))
    })
    api.onDispose(() => bus.dispose())
    return { kernel, bus, observe }
  },
}
