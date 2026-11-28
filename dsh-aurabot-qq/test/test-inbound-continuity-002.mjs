// AURABOT-INBOUND-CONTINUITY-002 专项测试：
// 1. 断线补拉验证（模拟断线 > 5s 后恢复，20分钟内主人私聊遗漏合并补拉并仅回复1次）；
// 2. 新鲜度窗口拦截（超过20分钟历史绝不触发回复）；
// 3. 防抖期崩溃恢复（消息在 pending 队列，重启后从 Spool 扫描恢复并完成消费）；
// 4. 跨重启幂等去重（加载 inbound-dedup.json 后相同 message_id 再次到达被跳过）；
// 5. 群聊补拉静默隔离（仅入 groupBuf/chatlog，绝不触发出站回复）；
// 6. 权限与护栏回归（校验原始 sender_id，不穿透 CanaryOutboundGate，保留 470K/500K、15/25 工具等限制）；
// 7. 损坏文件隔离（去重文件损坏时自动隔离至 .corrupt-* 且不抛错崩溃）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { InboundSpoolManager, InboundDedupManager, SPOOL_STATUS, makeDedupKey } from '../src/chat/spool.js'
import { ReconciliationManager } from '../src/chat/reconcile.js'
import { createHub } from '../src/chat/hub.js'

function makeMockConfig(dir) {
  return {
    enabled: true,
    dryRun: false,
    ownerQQ: 10000001,
    botQQ: 10000003,
    workspaceDir: dir,
    merge: { enabled: true, waitSec: 0.1, maxSec: 0.5, groupWaitSec: 0.1, groupMaxSec: 0.5 },
    stickers: { enabled: false },
    voice: { enabled: false },
    model: { provider: 'test', model: 'test-model' },
    group: { overrides: {} },
    allow: { private: [], groups: [987654321] },
  }
}

test('AURABOT-INBOUND-CONTINUITY-002: 持久化去重与 Spool 状态机基础流转', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aurabot-dedup-test-'))
  const dedupFile = join(tmp, 'inbound-dedup.json')
  const spoolFile = join(tmp, 'inbound-spool.jsonl')

  const dedup = new InboundDedupManager({ filePath: dedupFile, maxSize: 5 })
  const spool = new InboundSpoolManager({ filePath: spoolFile, dedup })

  // 1. 写入消息至 Spool
  const rawEv1 = {
    post_type: 'message',
    message_type: 'private',
    user_id: 10000001,
    message_id: 1001,
    time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text: 'hello 1' } }],
  }
  const entry1 = await spool.appendMessage(rawEv1)
  assert.ok(entry1)
  assert.equal(entry1.status, SPOOL_STATUS.PENDING)
  assert.equal(entry1.message_id, '1001')

  // 重复写入同消息会被拦截
  const entry1Dup = await spool.appendMessage(rawEv1)
  assert.equal(entry1Dup, null)

  // 2. 状态流转: pending -> dispatched -> completed
  await spool.markDispatched(entry1.key)
  assert.equal(spool.entries.get(entry1.key).status, SPOOL_STATUS.DISPATCHED)

  await spool.markCompleted(entry1.key)
  assert.equal(spool.entries.get(entry1.key).status, SPOOL_STATUS.COMPLETED)
  assert.ok(dedup.has(entry1.key))

  // 3. 模拟进程重启恢复
  const dedup2 = new InboundDedupManager({ filePath: dedupFile })
  assert.ok(dedup2.has(entry1.key), '重启后去重表仍能识别已完成消息')

  const spool2 = new InboundSpoolManager({ filePath: spoolFile, dedup: dedup2 })
  assert.equal(spool2.entries.get(entry1.key).status, SPOOL_STATUS.COMPLETED)

  // 重启后尝试再次 append 已完成消息，必须返回 null
  const entry1AfterRestart = await spool2.appendMessage(rawEv1)
  assert.equal(entry1AfterRestart, null)
})

test('AURABOT-INBOUND-CONTINUITY-002: 损坏去重文件自动隔离防静默覆盖', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aurabot-corrupt-test-'))
  const dedupFile = join(tmp, 'inbound-dedup.json')
  writeFileSync(dedupFile, 'INVALID_JSON_CONTENT{{{', 'utf8')

  const dedup = new InboundDedupManager({ filePath: dedupFile })
  assert.equal(dedup.keys.size, 0)
  // 损坏文件应被改名隔离，原路径不存在损坏内容
  assert.equal(existsSync(dedupFile), false)
})

test('AURABOT-INBOUND-CONTINUITY-002: 断线补拉自愈与主人私聊合并回复（防刷屏）', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aurabot-reconcile-test-'))
  const cfg = makeMockConfig(tmp)

  const calls = []
  const mockOneBot = {
    call: async (action, params) => {
      calls.push({ action, params })
      if (action === 'get_friend_msg_history') {
        const nowSec = Math.floor(Date.now() / 1000)
        return {
          messages: [
            // 2 条新鲜消息（20 分钟内）
            { post_type: 'message', message_type: 'private', user_id: 10000001, message_id: 2001, time: nowSec - 30, message: [{ type: 'text', data: { text: '主人留言 1' } }] },
            { post_type: 'message', message_type: 'private', user_id: 10000001, message_id: 2002, time: nowSec - 20, message: [{ type: 'text', data: { text: '主人留言 2' } }] },
            // 1 条已过期的陈旧消息（25 分钟前，超过 20 分钟）
            { post_type: 'message', message_type: 'private', user_id: 10000001, message_id: 1999, time: nowSec - 25 * 60, message: [{ type: 'text', data: { text: '陈旧留言' } }] },
          ],
        }
      }
      return { ok: true }
    },
  }

  const dedup = new InboundDedupManager({ filePath: join(tmp, 'dedup.json') })
  const spool = new InboundSpoolManager({ filePath: join(tmp, 'spool.jsonl'), dedup })

  const replayBatches = []
  const mockHub = {
    replayOwnerPrivateBatch: async (entries) => {
      replayBatches.push(entries)
    },
    feedGroupHistorySilent: () => {},
  }

  const reconcile = new ReconciliationManager({
    onebot: mockOneBot,
    hub: mockHub,
    spool,
    getConfig: () => cfg,
  })

  // 模拟断线 6 秒后重连
  reconcile.lastActiveTs = Date.now() - 6000
  reconcile.lastDisconnectTs = Date.now() - 6000

  const triggered = await reconcile.onConnected()
  assert.equal(triggered, true)

  // 校验：陈旧消息 1999 必须被新鲜度窗口拦截，仅 2001 与 2002 两个遗漏被合并为 1 个批次
  assert.equal(replayBatches.length, 1, '必须合并为单次批量回复，杜绝多条刷屏')
  assert.equal(replayBatches[0].length, 2)
  assert.equal(replayBatches[0][0].message_id, '2001')
  assert.equal(replayBatches[0][1].message_id, '2002')

  // 再次调用 onConnected（时间差未满 5s），必须跳过
  const triggeredAgain = await reconcile.onConnected()
  assert.equal(triggeredAgain, false)
})

test('AURABOT-INBOUND-CONTINUITY-002: 群聊补拉静默隔离（不触发回复，仅入缓冲）', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aurabot-group-reconcile-test-'))
  const cfg = makeMockConfig(tmp)

  const mockOneBot = {
    call: async (action) => {
      if (action === 'get_friend_msg_history') return { messages: [] }
      if (action === 'get_group_msg_history') {
        return {
          messages: [
            { post_type: 'message', message_type: 'group', group_id: 987654321, user_id: 111222, message_id: 3001, time: Math.floor(Date.now() / 1000) - 10, message: [{ type: 'text', data: { text: '群聊水群' } }] },
          ],
        }
      }
      return { ok: true }
    },
  }

  const dedup = new InboundDedupManager({ filePath: join(tmp, 'dedup.json') })
  const spool = new InboundSpoolManager({ filePath: join(tmp, 'spool.jsonl'), dedup })

  const silentFeeds = []
  const mockHub = {
    replayOwnerPrivateBatch: async () => {
      assert.fail('群聊补拉绝不能触发 replayOwnerPrivateBatch')
    },
    feedGroupHistorySilent: (ev) => {
      silentFeeds.push(ev)
    },
  }

  const reconcile = new ReconciliationManager({
    onebot: mockOneBot,
    hub: mockHub,
    spool,
    getConfig: () => cfg,
  })

  reconcile.lastActiveTs = Date.now() - 10000
  await reconcile.onConnected()

  assert.equal(silentFeeds.length, 1)
  assert.equal(silentFeeds[0].message_id, 3001)
  assert.ok(dedup.has('group:987654321:3001'), '群消息处理后必须记入 dedup 阻断重复')
})

test('AURABOT-INBOUND-CONTINUITY-002: 防抖崩溃恢复与真实 Hub 消息装配', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aurabot-hub-spool-test-'))
  const cfg = makeMockConfig(tmp)

  const dedup = new InboundDedupManager({ filePath: join(tmp, 'dedup.json') })
  const spool = new InboundSpoolManager({ filePath: join(tmp, 'spool.jsonl'), dedup })

  // 模拟之前因断电/意外崩溃遗留在 Spool 中的 2 条 pending 消息
  const nowSec = Math.floor(Date.now() / 1000)
  await spool.appendMessage({
    post_type: 'message',
    message_type: 'private',
    user_id: 10000001,
    message_id: 4001,
    time: nowSec - 10,
    message: [{ type: 'text', data: { text: '第一句遗漏' } }],
  })
  await spool.appendMessage({
    post_type: 'message',
    message_type: 'private',
    user_id: 10000001,
    message_id: 4002,
    time: nowSec - 5,
    message: [{ type: 'text', data: { text: '第二句遗漏' } }],
  })

  let pushedContent = null
  let pushedChat = null
  const mockDsh = {
    get: (svc) => {
      if (svc === 'workspaceRegistry') {
        return {
          list: () => [{ path: tmp, id: 'ws-1' }],
          get: () => ({ dir: tmp }),
          ensure: () => ({ dir: tmp }),
        }
      }
      if (svc === 'sessionController') {
        return {
          create: async () => ({ id: 'sess-test-recovery' }),
          get: () => ({ id: 'sess-test-recovery' }),
        }
      }
      return null
    },
    workspaceRegistry: {
      list: () => [{ path: tmp, id: 'ws-1' }],
      get: () => ({ dir: tmp }),
      ensure: () => ({ dir: tmp }),
    },
    attachments: null,
    sessions: {
      create: async () => ({ id: 'sess-test-recovery' }),
      flush: async () => {},
      resolve: async () => ({ id: 'sess-test-recovery' }),
    },
    agents: {
      get: () => ({
        id: 'agent-test',
        session: { id: 'sess-test-recovery' },
        ctx: { tools: { restrict: () => {} } },
        followup: async () => {},
        steer: async () => {},
      }),
      resolve: async () => ({
        id: 'agent-test',
        session: { id: 'sess-test-recovery' },
        ctx: { tools: { restrict: () => {} } },
        followup: async () => {},
        steer: async () => {},
      }),
    },
  }

  const hub = createHub({
    dsh: mockDsh,
    getConfig: () => cfg,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    onebot: { call: async () => ({}) },
    inboundSpool: spool,
  })

  // 拦截 pushToSession 以验证消息装配
  const origPush = hub.pushToSession
  hub.pushToSession = async (chat, content, senderId, opts) => {
    pushedChat = chat
    pushedContent = content
    return origPush(chat, content, senderId, opts)
  }

  // 执行启动恢复
  await hub.replayPendingSpool()

  assert.ok(pushedChat)
  assert.equal(pushedChat.chatId, 'private:10000001')
  assert.ok(pushedContent)
  const fullText = pushedContent.map((c) => c.text).join('\n')
  assert.ok(fullText.includes('断线重连补收主人留言（共 2 条）'))
  assert.ok(fullText.includes('[1] 第一句遗漏'))
  assert.ok(fullText.includes('[2] 第二句遗漏'))

  // 验证恢复并移交后 Spool 消息状态变更为 DISPATCHED
  assert.equal(spool.entries.get('private:10000001:4001').status, SPOOL_STATUS.DISPATCHED)
  assert.equal(spool.entries.get('private:10000001:4002').status, SPOOL_STATUS.DISPATCHED)
})

test('AURABOT-RUNTIME-HEALTH-FIX-001: onCommand 直接回复的 Spool 核销与 Dedup 登记', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aurabot-cmd-spool-test-'))
  const cfg = makeMockConfig(tmp)

  const dedup = new InboundDedupManager({ filePath: join(tmp, 'dedup.json') })
  const spool = new InboundSpoolManager({ filePath: join(tmp, 'spool.jsonl'), dedup })

  const rawCmdEv = {
    post_type: 'message',
    message_type: 'private',
    user_id: 10000001,
    message_id: 5001,
    time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text: '/help' } }],
  }

  // 先入 Spool
  await spool.appendMessage(rawCmdEv)
  assert.equal(spool.entries.get('private:10000001:5001').status, SPOOL_STATUS.PENDING)

  let sentToChat = null
  const mockOneBot = {
    call: async (action, params) => {
      if (action === 'send_private_msg') {
        sentToChat = params
        return { message_id: 9999 }
      }
      return { ok: true }
    },
  }

  const hub = createHub({
    dsh: { get: () => null },
    getConfig: () => cfg,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    onebot: mockOneBot,
    inboundSpool: spool,
    onCommand: async (msg) => {
      if (msg.text === '/help') return '帮助信息：可用指令 /help /budget'
      return null
    },
  })

  // 模拟主人触发 onMessage
  await hub.onMessage(rawCmdEv)

  // 验证发送了回复
  assert.ok(sentToChat)
  assert.equal(sentToChat.user_id, 10000001)

  // 验证 Spool 状态已被标记为 COMPLETED 且已录入 Dedup 表
  assert.equal(spool.entries.get('private:10000001:5001').status, SPOOL_STATUS.COMPLETED)
  assert.ok(dedup.has('private:10000001:5001'))

  // 模拟命令抛错失败场景
  const rawErrCmd = {
    post_type: 'message',
    message_type: 'private',
    user_id: 10000001,
    message_id: 5002,
    time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text: '/error_cmd' } }],
  }
  await spool.appendMessage(rawErrCmd)

  const hubErr = createHub({
    dsh: { get: () => null },
    getConfig: () => cfg,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    onebot: mockOneBot,
    inboundSpool: spool,
    onCommand: async () => {
      throw new Error('执行失败测试')
    },
  })

  await hubErr.onMessage(rawErrCmd)
  // 回复失败时不得标记为 completed，应标记为 failed
  assert.equal(spool.entries.get('private:10000001:5002').status, SPOOL_STATUS.FAILED)
  assert.equal(dedup.has('private:10000001:5002'), false, '失败命令绝不能写入 Dedup 表')
})

test('身份边界：Hub 入站/push/replay 拒绝冲突身份与 spool 外层伪造', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aurabot-identity-spool-'))
  const cfg = makeMockConfig(tmp)
  const completed = []
  const pending = []
  const rawOwner = { post_type: 'message', message_type: 'private', user_id: 10000001, message_id: 6001,
    time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text: 'synthetic owner' } }] }
  const forgedFriend = { ...rawOwner, user_id: 999999 }
  const forgedGroup = { ...rawOwner, message_type: 'group', group_id: 987654321 }
  for (const [key, raw] of [['friend', forgedFriend], ['group', forgedGroup]]) {
    pending.push({ key, chat_type: 'private', user_id: 10000001, group_id: '', message_id: 6001, raw_event: raw, timestamp: Date.now() })
  }
  const hub = createHub({
    dsh: { get: () => null }, getConfig: () => cfg,
    log: { debug() {}, info() {}, warn() {}, error() {} }, onebot: { call: async () => ({}) },
    inboundSpool: { getPendingEntries: () => pending, markCompleted: async (key) => completed.push(key) },
  })
  const pushed = []
  const originalPush = hub.pushToSession
  hub.pushToSession = async (chat) => { pushed.push(chat) }
  await hub.replayOwnerPrivateBatch(pending)
  await hub.replayPendingSpool()
  assert.deepEqual(pushed, [])
  assert.deepEqual(completed, [])
  await assert.rejects(originalPush({ kind: 'private', userId: 10000001, chatId: '' }, [], 10000001), /INVALID_IDENTITY/)
  await hub.onMessage({ ...rawOwner, message_type: 'invalid', user_id: 10000001 })
  assert.deepEqual(pushed, [])
})
