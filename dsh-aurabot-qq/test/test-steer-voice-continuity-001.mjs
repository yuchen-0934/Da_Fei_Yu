// AURABOT-CHAT-CONTINUITY-FIX-001 专项离线单测
// 覆盖场景：
// 场景 1（steer 多 Step 不丢回复）：同一 Turn 内 Step 1 产出回复 + Step 2 产出回复，turn/end 时两段均保留并以气泡分隔交付，Step 1 不被覆盖
// 场景 2（工具调用中间步不泄漏）：同一 Turn 内 Step 1 含工具调用伴随过渡文本、Step 2 为最终回复，最终仅交付 Step 2，不泄漏 Step 1 过渡句
// 场景 3（工具调用 + steer 混合回合）：工具调用步被过滤，有效自然对话步全部保留
// 场景 4（自动转语音关闭但显式 <voice> 可用）：autoChance = 0 时，短纯文本循环测试 100 次均保持纯文本；含 <voice> 标签仍正常解析为语音项
// 场景 5（personas.js 规则与路径校验）：私聊规则包含合成权威根目录及新增短词承接规则

import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createHub } from '../src/chat/hub.js'
import { rulesText } from '../src/persona/personas.js'
import { normalize } from '../src/core/config.js'

function makeMockConfig(dir, overrides = {}) {
  return normalize({
    enabled: true,
    dryRun: false,
    ownerQQ: 10000001,
    botQQ: 10000003,
    workspaceDir: dir,
    voice: {
      enabled: true,
      autoChance: 0,
      autoMaxChars: 80,
      engine: 'windows',
    },
    stickers: { enabled: false },
    ...overrides,
  })
}

async function waitForSentMessages(sentMessages, minCount = 1, timeoutMs = 6000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const sentCount = sentMessages.filter(
      (m) => m.action === 'send_private_msg' || m.action === 'send_msg'
    ).length
    if (sentCount >= minCount) return
    await new Promise((r) => setTimeout(r, 20))
  }
}

async function setupTestEnvironment() {
  const tmp = mkdtempSync(join(tmpdir(), 'aurabot-continuity-test-'))
  process.env.AURABOT_DATA_DIR = tmp
  const cfg = makeMockConfig(tmp)

  // 预写 sessions.json 避免文件写入异常
  const sessionsFile = join(tmp, 'sessions.json')
  const sid = 'sess-continuity-test-001'
  const ownerQQ = '10000001'
  const chatId = `private:${ownerQQ}`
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

  const sentMessages = []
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
      tools: {
        register: () => () => {},
        restrict: () => () => {},
      },
      systemPrompt: {
        context: () => () => {},
      },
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
    tts: {
      speak: async (text) => {
        const dummyFile = join(tmp, 'dummy.wav')
        writeFileSync(dummyFile, Buffer.alloc(100), 'utf8')
        return { file: dummyFile, engine: 'windows' }
      },
    },
  })

  // 通过 pushToSession 注册 sessionToChat 映射并初始化 turnState
  await hub.pushToSession(
    { kind: 'private', id: '10000001', userId: 10000001, chatId },
    [{ type: 'text', text: '初始化对话' }],
    '10000001'
  )
  sentMessages.length = 0

  // 激活主人回复上下文守卫
  hub.startOwnerPrivateReply(chatId, '1001')

  return { tmp, cfg, sid, chatId, hub, mockAgent, mockOneBot, sentMessages }
}

test('AURABOT-CHAT-CONTINUITY-FIX-001 场景 1: steer 多 Step 回合不丢失 Step 1 回复', async () => {
  const { sid, chatId, hub, sentMessages } = await setupTestEnvironment()

  // 模拟同一回合内的 steer 流程
  // 1. turn/start
  hub.onSessionEvent({ id: sid }, { type: 'turn/start', data: { turn: 1 } })

  // 2. Step 1: 针对「还没呢」生成自然回复，无工具调用
  hub.onSessionEvent(
    { id: sid },
    {
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: '老爹说还没呢' },
            { type: 'text', text: '那就慢慢弄\n我这边等你说<face:OK>' },
          ],
        },
      },
    }
  )

  // 3. Step 2: 针对 steer 插入的「好了给你说」生成自然回复，无工具调用
  hub.onSessionEvent(
    { id: sid },
    {
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 2,
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: '老爹说好了给你说' },
            { type: 'text', text: '嗯，你说<face:OK>' },
          ],
        },
      },
    }
  )

  // 4. turn/end
  hub.onSessionEvent(
    { id: sid },
    {
      type: 'turn/end',
      data: {
        turn: 1,
        reason: { kind: 'completed' },
      },
    }
  )

  // 等待出站异步 deliver（多气泡之间存在 bubbleDelay 间隔）
  await waitForSentMessages(sentMessages, 3)

  // 验证出站发送情况：两段回复都应交付，Step 1 不被覆盖丢弃
  const texts = sentMessages
    .filter((m) => m.action === 'send_private_msg' || m.action === 'send_msg')
    .flatMap((m) => (Array.isArray(m.params.message) ? m.params.message : []))
    .filter((seg) => seg.type === 'text')
    .map((seg) => seg.data.text)

  const fullOutput = texts.join('\n')
  assert.ok(
    fullOutput.includes('那就慢慢弄'),
    `Step 1 内容必须出现在出站消息中，实际出站: ${fullOutput}`
  )
  assert.ok(
    fullOutput.includes('我这边等你说'),
    `Step 1 完整句子必须保留，实际出站: ${fullOutput}`
  )
  assert.ok(
    fullOutput.includes('嗯，你说'),
    `Step 2 内容必须出现在出站消息中，实际出站: ${fullOutput}`
  )
})

test('AURABOT-CHAT-CONTINUITY-FIX-001 场景 2: 工具调用中间过渡步不泄漏出站', async () => {
  const { sid, hub, sentMessages } = await setupTestEnvironment()

  // 1. turn/start
  hub.onSessionEvent({ id: sid }, { type: 'turn/start', data: { turn: 2 } })

  // 2. Step 1: 伴随工具调用的过渡文本（严禁泄漏）
  hub.onSessionEvent(
    { id: sid },
    {
      type: 'assistant/message',
      data: {
        turn: 2,
        step: 1,
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: '我这就去翻一下日志...' },
            { type: 'tool-call', id: 'call_1', name: 'search_logs', arguments: {} },
          ],
        },
      },
    }
  )

  // 3. Step 2: 工具执行后的最终自然对话回复
  hub.onSessionEvent(
    { id: sid },
    {
      type: 'assistant/message',
      data: {
        turn: 2,
        step: 2,
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: '翻完啦，最近没有新的错误告警<face:开心>' },
          ],
        },
      },
    }
  )

  // 4. turn/end
  hub.onSessionEvent(
    { id: sid },
    {
      type: 'turn/end',
      data: {
        turn: 2,
        reason: { kind: 'completed' },
      },
    }
  )

  // 场景2: 仅等待 Step 2 的 1 条自然回复出站
  await waitForSentMessages(sentMessages, 1)

  const texts = sentMessages
    .filter((m) => m.action === 'send_private_msg' || m.action === 'send_msg')
    .flatMap((m) => (Array.isArray(m.params.message) ? m.params.message : []))
    .filter((seg) => seg.type === 'text')
    .map((seg) => seg.data.text)

  const fullOutput = texts.join('\n')
  assert.equal(
    fullOutput.includes('我这就去翻一下日志'),
    false,
    `含工具调用的过渡文本严禁泄漏到 QQ，实际出站: ${fullOutput}`
  )
  assert.ok(
    fullOutput.includes('翻完啦，最近没有新的错误告警'),
    `最终自然对话回复必须交付，实际出站: ${fullOutput}`
  )
})

test('AURABOT-CHAT-CONTINUITY-FIX-001 场景 3: 工具调用 + steer 混合回合', async () => {
  const { sid, hub, sentMessages } = await setupTestEnvironment()

  // 1. turn/start
  hub.onSessionEvent({ id: sid }, { type: 'turn/start', data: { turn: 3 } })

  // 2. Step 1: 工具调用步（带过渡文本）
  hub.onSessionEvent(
    { id: sid },
    {
      type: 'assistant/message',
      data: {
        turn: 3,
        step: 1,
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: '正在检查配置...' },
            { type: 'tool_call', id: 'call_check', name: 'check_config', args: {} },
          ],
        },
      },
    }
  )

  // 3. Step 2: 工具调用完成后的自然回复
  hub.onSessionEvent(
    { id: sid },
    {
      type: 'assistant/message',
      data: {
        turn: 3,
        step: 2,
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: '配置已检查完毕，格式正常' },
          ],
        },
      },
    }
  )

  // 4. Step 3 (steer 导致追加): 自然对话步
  hub.onSessionEvent(
    { id: sid },
    {
      type: 'assistant/message',
      data: {
        turn: 3,
        step: 3,
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: '收到，立即为你保持关注<face:OK>' },
          ],
        },
      },
    }
  )

  // 5. turn/end
  hub.onSessionEvent(
    { id: sid },
    {
      type: 'turn/end',
      data: {
        turn: 3,
        reason: { kind: 'completed' },
      },
    }
  )

  // 场景3: 等待 Step 2 与 Step 3 的 2 条自然回复出站
  await waitForSentMessages(sentMessages, 2)

  const texts = sentMessages
    .filter((m) => m.action === 'send_private_msg' || m.action === 'send_msg')
    .flatMap((m) => (Array.isArray(m.params.message) ? m.params.message : []))
    .filter((seg) => seg.type === 'text')
    .map((seg) => seg.data.text)

  const fullOutput = texts.join('\n')
  assert.equal(
    fullOutput.includes('正在检查配置'),
    false,
    'Step 1 工具过渡文本必须被过滤'
  )
  assert.ok(
    fullOutput.includes('配置已检查完毕，格式正常'),
    'Step 2 自然回复步必须保留'
  )
  assert.ok(
    fullOutput.includes('收到，立即为你保持关注'),
    'Step 3 steer 自然回复步必须保留'
  )
})

test('AURABOT-CHAT-CONTINUITY-FIX-001 场景 4: 自动转语音关闭 (autoChance=0) 但显式 <voice> 可用', async () => {
  const { chatId, hub, sentMessages } = await setupTestEnvironment()

  // 1. 验证短文本循环 100 次均不转语音（autoChance = 0）
  for (let i = 0; i < 100; i++) {
    sentMessages.length = 0
    await hub.deliver(chatId, '嗯，改完了吗', { own: true })
    const records = sentMessages
      .flatMap((m) => (Array.isArray(m.params.message) ? m.params.message : []))
      .filter((seg) => seg.type === 'record')
    assert.equal(records.length, 0, `第 ${i + 1} 次测试不应触发语音转换`)
  }

  // 2. 验证模型显式输出 <voice> 标签时，正常解析并发放语音项
  sentMessages.length = 0
  await hub.deliver(chatId, '<voice>困死了</voice>', { own: true })
  const records = sentMessages
    .flatMap((m) => (Array.isArray(m.params.message) ? m.params.message : []))
    .filter((seg) => seg.type === 'record')
  assert.equal(records.length, 1, '显式 <voice> 标签必须正常生成一条语音记录 (record)')
})

test('AURABOT-CHAT-CONTINUITY-FIX-001 场景 5: personas.js 路径主权纠偏与短词承接规则', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aurabot-persona-root-'))
  const previous = process.env.DAFEIYU_ROOT
  process.env.DAFEIYU_ROOT = root
  t.after(() => {
    if (previous === undefined) delete process.env.DAFEIYU_ROOT
    else process.env.DAFEIYU_ROOT = previous
    rmSync(root, { recursive: true, force: true })
  })
  const cfg = makeMockConfig(join(root, 'workspace'))
  const rules = rulesText('chat', cfg)

  // 1. 路径主权校验
  assert.equal(rules.includes('D:\\Aurabot'), false, '私聊规则严禁包含过时 D:\\Aurabot 路径')
  assert.equal(/C:\\Users\\[^\\]+\\Aurabot/i.test(rules), false, '私聊规则严禁包含过时用户家目录 Aurabot 路径')
  assert.ok(rules.includes(root.replaceAll('/', '\\')), '私聊规则必须包含设置的合成权威根目录')
  assert.ok(rules.includes('D:\\VoiceModels'), '保留既有 D:\\VoiceModels 独立盘路径')
  assert.ok(rules.includes('D:\\VoiceData'), '保留既有 D:\\VoiceData 独立盘路径')

  // 2. 轻量短词承接规则校验
  assert.ok(
    rules.includes('隔了一阵收到「好的」「嗯」「行」这类短词时，默认是顺着上一句随口应声'),
    '必须包含新增短词承接规则，防止跨轮脑补跳戏'
  )
})
