import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, writeFileSync } from 'node:fs'
import fs from 'node:fs'
import { createHash } from 'node:crypto'

import { createMemoryCoreAdapter } from '../src/features/memory-core-adapter.js'
import { rulesText } from '../src/persona/personas.js'
import { createHub } from '../src/chat/hub.js'
import {
  inspectPersonaFile,
  PERSONA_INTEGRITY_CODES,
  STAGING_PERSONA_SHA256,
} from '../src/security/core-integrity.js'
import { normalize } from '../src/core/config.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

function makeMockConfig(dir, overrides = {}) {
  return normalize({
    enabled: true,
    dryRun: false,
    ownerQQ: 10000001,
    botQQ: 10000003,
    workspaceDir: dir,
    voice: {
      enabled: false,
      autoChance: 0,
      autoMaxChars: 80,
      engine: 'windows',
    },
    stickers: { enabled: false },
    ...overrides,
  })
}

// 1. Test Last-Known-Good offline cache in memory-core-adapter
test('TASK 1 & 2: memory-core-adapter Last-Known-Good cache protects offline prefix', async () => {
  const mockIdentityData = {
    identityBlock: '【处事底线】\n- 保护系统安全',
    personalityPrecedence: '',
    personalityBlock: '【性格根骨】\n- 活泼：灵动有趣',
  }

  let clientCallCount = 0
  const mockClient = {
    contextPack: async () => {
      clientCallCount++
      return { ok: true, data: mockIdentityData }
    },
    getDynamicContext: async () => ({ ok: true, data: { hints: [], recall: [] } }),
    routeEvent: async () => ({ ok: true, data: {} }),
    recordMessage: async () => ({ ok: true }),
    getAgencyStatus: async () => ({ ok: true, data: { status: 'idle' } }),
    fetchWithTimeout: async () => ({ ok: true, data: [] }),
  }

  const adapter = createMemoryCoreAdapter({
    client: mockClient,
    // AURABOT-REV3.1.1-MINIMAL-REPAIR-001 / P0：私有离线兜底必须能验证主人身份，故显式提供 ownerQQ。
    getConfig: () => ({ ownerQQ: '10000001' }),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })

  const chat = { kind: 'private', userId: '10000001', chatId: 'private:10000001' }

  // 1.1 Initial sync via contextFor populates cache
  await adapter.contextFor(chat)
  assert.equal(clientCallCount, 1)

  const expectedText = '【处事底线】\n- 保护系统安全\n\n【性格根骨】\n- 活泼：灵动有趣'
  const initialText = adapter.currentIdentityText(chat)
  assert.equal(initialText, expectedText)

  // 1.2 Second call retrieves cached text synchronously with 0 extra calls
  const cachedText = adapter.currentIdentityText(chat)
  assert.equal(cachedText, expectedText)
  assert.equal(clientCallCount, 1)

  // 1.3 Simulate Core going offline: cached pack is preserved as Last-Known-Good
  mockClient.contextPack = async () => {
    clientCallCount++
    throw new Error('Connection refused (offline)')
  }

  // Next call to currentIdentityText still returns the stable identity without throwing
  const fallbackText = adapter.currentIdentityText(chat)
  assert.equal(fallbackText, expectedText)

  // 1.4 Cold boot chat without any prior cache returns DEFAULT_OFFLINE_IDENTITY_FALLBACK
  // P0（REV3.1.1）：仅“主人私聊 + chatId 一致”才允许私有兜底；非主人私聊一律公开兜底。
  // 冷启动必须用全新 adapter（无任何身份缓存），否则会命中上面已建立的主会话 LKG 缓存。
  const coldAdapter = createMemoryCoreAdapter({
    client: mockClient,
    getConfig: () => ({ ownerQQ: '10000001' }),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const coldPrivateChat = { kind: 'private', userId: '10000001', chatId: 'private:10000001' }
  const coldPrivateText = coldAdapter.currentIdentityText(coldPrivateChat)
  assert.ok(coldPrivateText.includes('【处事底线】'), '冷启动离线兜底必须包含处事底线')
  assert.ok(coldPrivateText.includes('【表达分寸：闲聊与真实】'), '冷启动离线兜底必须包含表达分寸')
  assert.ok(coldPrivateText.includes('【性格根骨】'), '冷启动离线兜底必须包含性格根骨')
  assert.ok(coldPrivateText.includes('珍惜与老爹的信任与羁绊'), '私聊离线兜底包含公理3')

  // 1.5 Group offline fallback strictly isolates private axioms
  const coldGroupChat = { kind: 'group', groupId: '888888', chatId: 'group:888888' }
  const coldGroupText = coldAdapter.currentIdentityText(coldGroupChat)
  assert.ok(coldGroupText.includes('【处事底线】'), '群聊冷启动离线兜底包含处事底线')
  assert.ok(coldGroupText.includes('网络冲浪看热闹吐槽'), '群聊冷启动包含公理1')
  assert.ok(coldGroupText.includes('尊重生命伦理与国家历史尊严'), '群聊冷启动包含公理2')
  assert.ok(!coldGroupText.includes('珍惜与老爹的信任与羁绊'), '群聊冷启动严禁包含主人专属公理3')
  assert.ok(!coldGroupText.includes('老爹'), '群聊冷启动严禁泄漏老爹称呼')
})

// 2. Test [NO_REPLY] + steer in Hub
test('TASK 4: Hub filters [NO_REPLY] / 【NO_REPLY】 when subsequent text or steer arrives', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hub-noreply-test-'))
  process.env.AURABOT_DATA_DIR = tmp
  const cfg = makeMockConfig(tmp)
  const sentMessages = []
  const sid = 'sess-noreply-test-001'
  const ownerQQ = '10000001'
  const chatId = `private:${ownerQQ}`

  const sessionsFile = join(tmp, 'sessions.json')
  writeFileSync(
    sessionsFile,
    JSON.stringify({
      chats: {
        [chatId]: {
          sessionId: sid,
          preset: 'aurabot-private',
          level: 'full',
          createdAt: Date.now(),
          title: 'QQ · 主人私聊',
        },
      },
    }),
    'utf8'
  )

  const mockOneBot = {
    call: async (action, params) => {
      sentMessages.push({ action, params })
      return { ok: true, message_id: 999000 + sentMessages.length }
    },
    setCallGuard: () => {},
  }

  const mockAgent = {
    id: 'agent-continuity',
    session: { id: sid },
    ctx: {
      tools: { register: () => () => {}, restrict: () => () => {} },
      systemPrompt: { context: () => () => {} },
    },
    followup: async () => {},
    steer: async () => {},
    cancel: () => {},
  }

  const mockDsh = {
    get: (svc) => {
      if (svc === 'workspaceRegistry') {
        return {
          list: () => [{ path: tmp, id: 'ws-1' }],
          get: () => ({ dir: tmp }),
          create: async () => ({ path: tmp, id: 'ws-1' }),
        }
      }
      if (svc === 'sessionController') {
        return {
          create: async () => ({ sessionId: sid }),
          rename: async () => {},
          resolveAgent: async () => ({ agent: mockAgent }),
          agents: { selectForNextRequest: () => {} },
        }
      }
      return null
    },
    workspaceRegistry: {
      list: () => [{ path: tmp, id: 'ws-1' }],
      create: async () => ({ path: tmp, id: 'ws-1' }),
    },
    agents: {
      get: (id) => (id === sid || id === 'session-' + sid ? mockAgent : null),
    },
  }

  const hub = createHub({
    dsh: mockDsh,
    getConfig: () => cfg,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    onebot: mockOneBot,
    stickers: { enabled: false, match: () => null, segmentFor: () => null },
    tts: { speak: async () => ({ file: '', engine: 'none' }) },
    identityProvider: () => 'MOCK_CORE_IDENTITY',
  })

  await hub.pushToSession(
    { kind: 'private', id: '10000001', userId: 10000001, chatId },
    [{ type: 'text', text: '老爹在吗' }],
    '10000001'
  )
  sentMessages.length = 0
  hub.startOwnerPrivateReply(chatId, '1001')

  // 1. turn/start
  hub.onSessionEvent({ id: sid }, { type: 'turn/start', data: { turn: 1 } })

  // 2. Step 1: LLM initially outputs [NO_REPLY]
  hub.onSessionEvent(
    { id: sid },
    {
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '[NO_REPLY]' }],
        },
      },
    }
  )

  // 3. Step 2: Steer or followup arrives with actual reply
  hub.onSessionEvent(
    { id: sid },
    {
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 2,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '在呢老爹，刚才网络卡了一下' }],
        },
      },
    }
  )

  // 4. turn/end
  hub.onSessionEvent({ id: sid }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })

  // Wait for delivery
  const start = Date.now()
  while (Date.now() - start < 4000) {
    const sentCount = sentMessages.filter(
      (m) => m.action === 'send_private_msg' || m.action === 'send_msg'
    ).length
    if (sentCount >= 1) break
    await new Promise((r) => setTimeout(r, 50))
  }

  const deliveredMessages = sentMessages.filter(
    (m) => m.action === 'send_private_msg' || m.action === 'send_msg'
  )
  assert.ok(deliveredMessages.length >= 1, 'At least one message should be delivered')
  const msgParam = deliveredMessages[0].params.message
  const deliveredText = Array.isArray(msgParam)
    ? msgParam.filter((s) => s.type === 'text').map((s) => s.data.text).join('')
    : String(msgParam)
  assert.equal(deliveredText, '在呢老爹，刚才网络卡了一下')
  assert.ok(!deliveredText.includes('[NO_REPLY]'), '[NO_REPLY] must be filtered out')
})

// 3. Test core-integrity supports staging/r2 persona validation
test('TASK 5: core-integrity inspectPersonaFile accepts synthetic r2/staging persona', async () => {
  const stagingPersonaPath = join(__dirname, 'fixtures', 'rev312-staging-persona.md')

  assert.ok(fs.existsSync(stagingPersonaPath), 'synthetic staging persona fixture must exist')
  const content = fs.readFileSync(stagingPersonaPath)
  assert.equal(createHash('sha256').update(content).digest('hex'), STAGING_PERSONA_SHA256,
    'Synthetic staging persona must match its authoritative SHA256')

  // Verify r2 inspection target
  const r2Inspection = inspectPersonaFile(stagingPersonaPath, { target: 'r2' })
  assert.equal(r2Inspection.ok, true)
  assert.equal(r2Inspection.code, 'PERSONA_OK')
  assert.equal(r2Inspection.sha256, STAGING_PERSONA_SHA256)

  // Verify production target correctly detects size mismatch against staging file
  const prodInspection = inspectPersonaFile(stagingPersonaPath, { target: 'prod' })
  assert.equal(prodInspection.ok, false)
  assert.equal(prodInspection.code, PERSONA_INTEGRITY_CODES.SIZE_MISMATCH)
})

// 4. Test Private / Group rules decoupling (TASK 5)
test('TASK 5: Private and Group rules decoupling and group admin governance', () => {
  const cfg = makeMockConfig('/test/workspace', {
    ownerQQ: 10000001,
    ownerName: '老爹',
    stickers: { enabled: true },
  })

  // 4.1 Private rules check
  const privateRules = rulesText('private', cfg)
  assert.ok(!privateRules.includes('<at:QQ号>'), '私聊规则严禁包含群聊专属 <at:QQ号>')
  assert.ok(!privateRules.includes('整段只输出 [沉默]'), '私聊规则严禁包含群聊专属 [沉默] 指示')
  assert.ok(privateRules.includes('这是和老爹的私聊'), '私聊规则必须明确私聊上下文')
  assert.ok(privateRules.includes('【私聊里主动一点】'), '私聊规则保留主动接话指引')
  assert.ok(privateRules.includes('<sticker:标签>'), '私聊规则正常提供表情包指示')

  // 4.2 Group (social) rules check
  const socialRules = rulesText('social', cfg)
  assert.ok(socialRules.includes('<at:QQ号>'), '群聊规则必须包含 <at:QQ号>')
  assert.ok(socialRules.includes('整段只输出 [沉默]'), '群聊规则必须包含 [沉默] 指示')
  assert.ok(socialRules.includes('你没有任何电脑操作能力'), '群聊规则必须保留电脑操作边界')
  assert.ok(socialRules.includes('不要透露老爹的隐私'), '群聊规则必须保留隐私边界')
  assert.doesNotMatch(socialRules, /群管理权限规则|禁言|踢人|改头衔|发公告/, '已退役群管能力不得继续出现在社交规则中')
  assert.ok(socialRules.includes('<sticker:标签>'), '群聊规则正常提供表情包指示')
})
