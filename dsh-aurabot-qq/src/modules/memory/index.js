// 内置模块：记忆。她自己记下值得记的事、聊天时想起相关的、每天把聊天流水整理进长期记忆，还有每个人的小档案、相处经验、说话方式。
// 导出 createMemoryStore 的返回值：add / addEvent / recall / list / contextFor / topicScore / consolidate ……
// 别的模块（空间日记、B 站、翻唱）会往这里记她的经历；记忆模块关着时它们自己跳过。

import { memoryLine } from '../../features/memory-line.js'
import { createMemoryCoreAdapter } from '../../features/memory-core-adapter.js'
import { MemoryCoreClient } from '../../features/memory-core-client.js'
import { createResilientClient } from '../../features/offline/resilient-client.mjs'
import { dataDir } from '../../core/store.js'
import { createIdentityResolver } from '../../identity-scope.js'
import { isCoreEnabled } from '../../core/config-authority.js'

function makeResilientClient(api, resolveIdentityScope) {
  const cfg = api.config?.() || {}
  const mem = cfg.memory || {}
  if (!mem.coreUrl) {
    throw new Error('[MEMORY_CORE_CONFIG_REQUIRED] memory.coreUrl 缺失，严禁默认回退 7921 或旧端口')
  }
  if (mem.credentialDir === undefined && !mem.coreToken) {
    throw new Error('[MEMORY_CORE_CONFIG_REQUIRED] memory.coreToken 缺失，严禁回退读取旧配置')
  }
  const inner = new MemoryCoreClient({
    baseUrl: mem.coreUrl,
    token: mem.coreToken,
    credentialDir: mem.credentialDir,
    adminToken: mem.adminToken || '',
    timeoutMs: Number(mem.timeoutMs) || 3000,
    log: api.log,
  })
  if (mem.resilient === false) return inner
  const client = createResilientClient({
    inner,
    outboxFile: dataDir('pending-sync.jsonl'),
    cacheFile: dataDir('continuity-cache.json'),
    forgetBarrierFile: dataDir('forget-barrier.json'),
    timeoutMs: 3000,
    log: (...a) => api.log?.info?.(...a),
    // M1-005 / P0-B：删除投递失败必须向主人私聊发出明确告警（屏障仍保持，不假装已删除）
    resolveIdentityScope,
    onAlert: (alert) => {
      if (alert?.type !== 'forget_delivery_failed') return
      const ownerQQ = String(cfg.ownerQQ || '')
      if (!ownerQQ) return
      const target = alert.targetId ? `记忆 ${alert.targetId}` : '目标记忆'
      const text = alert.quarantined
        ? `⚠️ 删除未完成：${target} 的遗忘请求已多次投递失败（eventId=${alert.eventId}，原因：${alert.error}）。隐私屏障仍然生效，我不会再读取它，但它还没有真正删除。请检查 Core 连接后让我重试（/forget-status）。`
        : `⚠️ 删除投递失败：${target}（eventId=${alert.eventId}，第 ${alert.attempts} 次，原因：${alert.error}）。隐私屏障仍然生效，我会继续重试。`
      const hub = api.core?.hub
      Promise.resolve()
        .then(() => hub?.sendText?.(`private:${ownerQQ}`, text))
        .catch((e) => api.log?.warn?.('遗忘失败告警发送失败：' + e.message))
    },
  })
  Promise.resolve().then(() => client.flushOutbox?.()).catch(() => {})
  return client
}

import { defineTool, str } from '../../tools/tools.js'

export default {
  id: 'memory',
  name: '记忆',
  version: '1.0.0',
  description: '长期记忆：记事、想起、每日整理、小档案和相处经验',
  tab: 'mood',
  files: ['features/memory-line.js', 'features/memory-core-adapter.js'],
  setup(api) {
    const { hub, http } = api.core
    const cfg = api.config?.() || {}
    const useCore = isCoreEnabled(cfg)
    if (!useCore) {
      throw new Error('[MEMORY_CORE_CONFIG_REQUIRED] memory.useCore 必须显式为 true，严禁静默降级写本地 memories.json')
    }
    const resolveIdentityScope = createIdentityResolver(api.config)
    const memory = createMemoryCoreAdapter({ client: makeResilientClient(api, resolveIdentityScope), getConfig: api.config, resolveIdentityScope, hub, log: api.log, behaviorContext: api.core?.behaviorContext || null })
    if (typeof hub?.setIdentityProvider === 'function') {
      hub.setIdentityProvider((chat) => memory.currentIdentityText(chat))
    }

    api.context(({ chat, sessionId }) => (chat.kind === 'system' ? '' : (memory.contextForSync ? memory.contextForSync(chat, sessionId) : memory.contextFor(chat, sessionId))))
    // #79：随消息变化的相关记忆放在「交给她的内容」里，不放进每轮都会追加的运行时上下文快照
    api.on('prompt', async (content, info) => {
      try {
        if (!info || !info.chat || info.chat.kind === 'system' || !Array.isArray(content)) return content
        const [context, hint] = await Promise.all([
          memory.requiresFreshMemory ? memory.contextFor(info.chat, info.sessionId) : '',
          memory.recallHint(info.chat, info.queryText || '', info.prevText || ''),
        ])
        const text = [context, hint].filter(Boolean).join('\n\n')
        return text ? [{ type: 'text', text }, ...content] : content
      } catch (error) { return content }
    })
    api.every(60_000, () => memory.tick(), '整理记忆')

    api.tool(({ chat }) => {
      if (!api.config().memory.enabled || chat.kind === 'system') return []
      const current = chat.chatId
      return [
        defineTool({
          name: 'remember',
          description: '把一件值得长期记住的事记下来（对方的名字、喜好、约定、重要的事）。一条只记一件事；日常琐事不用记；记的时候安静地记，别在回复里说「我记住了」。',
          properties: {
            text: str('要记住的事，一句话，主语写清楚'),
            about: str('这件事是关于谁的（名字），可选'),
            importance: { type: 'number', description: '0~1，约定、关系、核心喜好写高一点，随口一提写低一点，不确定写 0.5' },
          },
          required: ['text'],
          execute: async ({ text, about, importance }) => memory.add({
            text,
            aboutName: about || '',
            about: chat.kind === 'private' ? chat.userId : '',
            importance: importance ?? 0.5,
            source: 'tool',
            chatId: current,
            chat,
          }),
        }),
        defineTool({
          name: 'recall_memory',
          description: '翻一翻记忆库：想不起对方以前说过什么、喜欢什么、约过什么时用。query 写关键词或一句话。',
          properties: { query: str('想找什么') },
          required: ['query'],
          execute: async ({ query }) => {
            const hits = await memory.recall(String(query || ''), { chat, about: chat.kind === 'private' ? chat.userId : undefined, limit: Math.max(0, Math.min(20, Number(api.config().memory?.recallCount) || 8)), where: current + '（翻记忆）' })
            return hits && hits.length ? { ok: true, message: hits.map((h) => memoryLine(h.it || h)).join('；') } : { ok: true, message: '没想起相关的事' }
          },
        }),
      ]
    })

    api.route('/memories', async (req) => ({ ok: true, items: (await memory.list(http.query(req).q || '')).slice(0, 300), stats: await memory.stats() }))
    api.route('/memory/add', async (req) => {
      const b = await http.body(req)
      return memory.add({ text: b.text, aboutName: b.aboutName || '', about: b.about || '', importance: b.importance ?? 0.6, tags: b.tags || [], source: 'panel' })
    })
    api.route('/memory/update', async (req) => {
      const b = await http.body(req)
      return memory.update(b.id, b)
    })
    api.route('/memory/delete', async (req) => {
      const b = await http.body(req)
      return memory.remove(b.id)
    })
    api.route('/insights', async () => ({ ok: true, items: memory.insights(), styles: memory.styles() }))
    api.route('/memory/recalls', async () => ({ ok: true, list: memory.recalls?.() || [] }))
    // M1-005 / P0-B：删除屏障可视化与人工恢复入口（只读 + 主人操作）
    api.route('/memory/forget/pending', async () => (memory.pendingForgets ? memory.pendingForgets() : { ok: true, localEventIds: [], core: null }))
    api.route('/memory/forget/retry', async (req) => {
      const b = await http.body(req)
      return memory.retryForget ? memory.retryForget(String(b.eventId || '')) : { ok: false }
    })
    api.route('/memory/restore', async (req) => memory.restore((await http.body(req)).id))
    api.route('/profiles', async () => ({ ok: true, list: memory.profiles() }))
    api.route('/profiles/save', async (req) => {
      const b = await http.body(req)
      return memory.setProfile(String(b.qq || ''), String(b.text || ''))
    })
    api.route('/profiles/rebuild', async (req) => {
      const b = await http.body(req)
      try {
        return (await memory.buildProfile(String(b.qq || ''))) ? { ok: true, message: '按记忆重写好了' } : { ok: false, message: '关于 TA 的记忆还太少（至少 3 条）' }
      } catch (error) {
        return { ok: false, message: error.message }
      }
    })
    api.route('/memory/import', async (req) => {
      const b = await http.body(req)
      try {
        const list = await memory.importCandidates(String(b.text || '').slice(0, 30000))
        if (memory.isMemoryCoreAdapter) return { ok: false, message: 'Core 权威单写者模式不支持 Plugin 直接导入记忆', list: [] }
        return { ok: true, list }
      } catch (error) {
        return { ok: false, message: error.message, list: [] }
      }
    })
    api.route('/memory/import/commit', async (req) => {
      if (memory.isMemoryCoreAdapter) return { ok: false, message: 'Core 权威单写者模式不支持 Plugin 直接写入记忆' }
      const n = memory.importCommit((await http.body(req)).items || [])
      return { ok: true, message: `存进记忆库 ${n} 条` }
    })
    api.route('/style/save', async (req) => {
      const b = await http.body(req)
      return memory.setStyle(String(b.key || ''), (b.list || []).map((t) => String(t).trim()).filter(Boolean))
    })
    api.route('/insights/save', async (req) => {
      const b = await http.body(req)
      return memory.setInsights(String(b.key || ''), (b.list || []).map((t) => String(t).trim()).filter(Boolean))
    })
    api.route('/memory/extract', async (req) => {
      const b = await http.body(req)
      // 立即整理一次：连今天的也提炼（今天的聊天流水不删，写日记还要用）
      return memory.consolidate({ includeToday: b.includeToday !== false })
    })

    return memory
  },
}
