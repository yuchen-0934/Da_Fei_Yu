// M1-007 E2E 子进程：模拟插件进程重启后，仅凭同一 Outbox/屏障文件继续人工恢复。
// 由 test-m1-007-forget-retry-e2e.mjs 以真实子进程启动；结果以单行 JSON 输出。
import { MemoryCoreClient } from '../../src/features/memory-core-client.js'
import { createResilientClient } from '../../src/features/offline/resilient-client.mjs'
import { createMemoryCoreAdapter } from '../../src/features/memory-core-adapter.js'
import { parseCommand, runCommand } from '../../src/chat/commands.js'
import { createIdentityResolver } from '../../src/identity-scope.js'

const e = process.env
const owner = { kind: 'private', chatId: `private:${e.M1_007_OWNER_QQ}`, userId: e.M1_007_OWNER_QQ }
const resolveIdentityScope = createIdentityResolver(() => ({ ownerQQ: e.M1_007_OWNER_QQ }))
const inner = new MemoryCoreClient({
  baseUrl: e.M1_007_BASE_URL,
  token: e.M1_007_PLUGIN_TOKEN,
  adminToken: e.M1_007_ADMIN_TOKEN,
  timeoutMs: 1500,
  log: () => {},
})
const resilient = createResilientClient({
  inner,
  outboxFile: e.M1_007_OUTBOX,
  cacheFile: e.M1_007_CACHE,
  forgetBarrierFile: e.M1_007_BARRIER,
  autoFlush: false,
  resolveIdentityScope,
})
const adapter = createMemoryCoreAdapter({ client: resilient, getConfig: () => ({ ownerQQ: e.M1_007_OWNER_QQ }), resolveIdentityScope, log: () => {} })
const text = `/forget-retry ${e.M1_007_EVENT_ID}`
const cmd = parseCommand(text)
if (!cmd) {
  console.log(JSON.stringify({ error: 'PARSE_FAILED', text }))
  process.exit(2)
}
const reply = await runCommand(cmd, owner, { getConfig: () => ({ ownerQQ: e.M1_007_OWNER_QQ }), memory: adapter })
console.log(JSON.stringify({ reply, pending: resilient.pendingForgetIds(), hasPending: resilient.hasPendingForget() }))
