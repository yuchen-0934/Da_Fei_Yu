// AURABOT-REPAIR-CONSOLIDATION-001 / P1-B：主人标识、三场景权限与 PUBLIC 召回回归。
// 全部身份、提示词标识和记忆均为合成数据；不读取生产配置、不连接真实 QQ/Core。
import test from 'node:test'
import assert from 'node:assert/strict'

import { rulesText } from '../src/persona/personas.js'
import { checkAllowed, levelFor, presetFor } from '../src/chat/access.js'
import { createIdentityResolver } from '../src/identity-scope.js'
import { createMemoryCoreAdapter } from '../src/features/memory-core-adapter.js'

const OWNER_QQ = '10000001'
const FRIEND_QQ = '20000002'
const GROUP_ID = '30000003'
const OWNER_NAME = '合成老爹'
const PUBLIC_CANARY = 'PUBLIC-RECALL-CANARY-SYNTHETIC'

const cfg = {
  ownerQQ: OWNER_QQ,
  ownerName: OWNER_NAME,
  allow: { private: [FRIEND_QQ], groups: [GROUP_ID] },
  stickers: { enabled: false, faces: false },
}

const ownerChat = { kind: 'private', userId: OWNER_QQ, chatId: `private:${OWNER_QQ}` }
const friendChat = { kind: 'private', userId: FRIEND_QQ, chatId: `private:${FRIEND_QQ}` }
const ownerInGroupChat = { kind: 'group', userId: OWNER_QQ, groupId: GROUP_ID, chatId: `group:${GROUP_ID}` }

// 与 hub.js 的真实路由一致：levelFor 选择 private/social preset，再构建对应规则。
function promptFor(chat) {
  const level = levelFor(cfg, chat)
  return rulesText(level === 'full' ? 'private' : 'social', cfg)
}

test('P1-B-01：已验证主人私聊允许主人标识，并保留私聊能力', () => {
  const access = checkAllowed(cfg, ownerChat)
  assert.deepEqual(access, { allowed: true, reason: '主人' })
  assert.equal(levelFor(cfg, ownerChat), 'full')
  assert.equal(presetFor(levelFor(cfg, ownerChat), cfg), 'aurabot-private')

  const prompt = promptFor(ownerChat)
  assert.ok(prompt.includes(`QQ 号是 ${OWNER_QQ} 的人是你的${OWNER_NAME}`), '主人私聊应携带合成主人标识')
  assert.ok(prompt.includes(`这是和${OWNER_NAME}的私聊`), '主人私聊能力提示不能被关闭')
})

test('P1-B-02：白名单非主人私聊可社交，但禁止携带主人标识', () => {
  const access = checkAllowed(cfg, friendChat)
  assert.deepEqual(access, { allowed: true, reason: '私聊白名单' })
  assert.equal(levelFor(cfg, friendChat), 'social')
  assert.equal(presetFor(levelFor(cfg, friendChat), cfg), 'aurabot-social')

  const prompt = promptFor(friendChat)
  assert.ok(!prompt.includes(OWNER_QQ), '非主人私聊严禁出现主人 QQ 标识')
  assert.ok(!prompt.includes(`这是和${OWNER_NAME}的私聊`), '非主人私聊严禁使用主人私聊身份提示')
  assert.ok(prompt.includes('你在群聊或和非'), '非主人私聊仍保留社交边界与聊天能力')
})

test('P1-B-03：主人在群聊仍按群成员处理，禁止主人标识且保留群聊社交规则', () => {
  const access = checkAllowed(cfg, ownerInGroupChat)
  assert.deepEqual(access, { allowed: true, reason: '群白名单' })
  assert.equal(levelFor(cfg, ownerInGroupChat), 'social')
  assert.equal(presetFor(levelFor(cfg, ownerInGroupChat), cfg), 'aurabot-social')

  const prompt = promptFor(ownerInGroupChat)
  assert.ok(!prompt.includes(OWNER_QQ), '主人在群聊中也严禁出现主人 QQ 标识')
  assert.ok(!prompt.includes(`这是和${OWNER_NAME}的私聊`), '群聊严禁套用主人私聊身份提示')
  assert.ok(prompt.includes('<at:QQ号>'), '群聊 @ 能力必须保留')
  assert.ok(prompt.includes('整段只输出 [沉默]'), '群聊沉默规则必须保留')
})

test('P1-B-04：冲突或缺失的私聊身份不得升级为主人私聊规则', () => {
  const malformed = [
    { ...ownerChat, chatId: `private:${FRIEND_QQ}` },
    { ...ownerChat, groupId: GROUP_ID },
    { ...ownerChat, channel: 'group' },
    { ...ownerChat, peerId: FRIEND_QQ },
    { kind: 'private', userId: OWNER_QQ },
  ]
  for (const chat of malformed) {
    assert.equal(levelFor(cfg, chat), 'social', `冲突身份必须保持 social：${JSON.stringify(chat)}`)
    assert.ok(!promptFor(chat).includes(OWNER_QQ), `冲突身份不得携带主人标识：${JSON.stringify(chat)}`)
  }
  assert.equal(levelFor({ ...cfg, ownerQQ: '' }, { kind: 'private', userId: '', chatId: 'private:' }), 'social')
})

test('P1-B-05：现有私聊/群聊白名单授权规则保持不变', () => {
  assert.equal(checkAllowed(cfg, { ...friendChat, userId: '40000004', chatId: 'private:40000004' }).allowed, false)
  assert.equal(checkAllowed(cfg, { ...ownerInGroupChat, groupId: '40000004', chatId: 'group:40000004' }).allowed, false)
  assert.equal(checkAllowed(cfg, friendChat).allowed, true)
  assert.equal(checkAllowed(cfg, ownerInGroupChat).allowed, true)

  const noLists = { ...cfg, allow: { private: [], groups: [] } }
  assert.equal(checkAllowed(noLists, ownerChat).allowed, true, '主人不依赖白名单')
  assert.equal(checkAllowed(noLists, friendChat).allowed, false)
  assert.equal(checkAllowed(noLists, ownerInGroupChat).allowed, false)
})

test('P1-B-06：主人在群聊的 PUBLIC 召回链路保留，并传递 group 身份给 Core', async () => {
  const calls = []
  const client = {
    requiresFreshMemory: false,
    hasPendingForget: () => false,
    // 命中字段沿用 Core store.js:140-153 的真实 search 输出契约。
    search: async (request) => {
      calls.push(request)
      return {
        ok: true,
        data: {
          hits: [{
            id: 'mem-public-synthetic',
            text: `${PUBLIC_CANARY}：合成公开常识`,
            score: 1,
            when: '合成时间',
            kind: 'knowledge',
            namespace: 'knowledge',
            visibility: 'PUBLIC',
            line: `[合成时间] ${PUBLIC_CANARY}：合成公开常识`,
            firstPersonUnderstanding: '',
          }],
          memoryRevision: 'rev-public-synthetic-1',
        },
      }
    },
    getAgencyStatus: async () => ({ ok: true, data: { status: {} } }),
    fetchWithTimeout: async () => ({ ok: true, data: { traits: [] } }),
  }
  const adapter = createMemoryCoreAdapter({
    client,
    getConfig: () => cfg,
    resolveIdentityScope: createIdentityResolver(() => cfg),
    log: () => {},
  })

  const hint = await adapter.recallHint(ownerInGroupChat, '合成公开常识')
  assert.ok(hint.includes(PUBLIC_CANARY), '群聊 PUBLIC 命中应继续注入提示')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].requester, {
    kind: 'group',
    userId: OWNER_QQ,
    groupId: GROUP_ID,
    chatId: `group:${GROUP_ID}`,
  })
  assert.equal(calls[0].about, undefined, '群聊召回不得变成主人私聊 about 查询')
})
