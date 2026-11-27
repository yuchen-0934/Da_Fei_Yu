// AURABOT-REV3.1.2 / TASK-04：身份不明时私有 LKG 泄漏回归
//
// 审计复现：合成主人 userId + chatId、但缺 kind 的对象，能命中 createMemoryCoreAdapter
// 内部私有 identityCache（LKG）里的主人身份块；缺 chatId 只有 peerId 时也会被放行。
//
// 修复后 currentIdentityText 必须先做身份边界裁决（resolveIdentityScope），
// 只有【合法主人私聊】才允许读取私有 LKG 并返回私有兜底；身份不明 / 冲突一律在
// 读取任何缓存之前直接返回 DEFAULT_OFFLINE_IDENTITY_FALLBACK_PUBLIC（Fail-Closed）。
//
// 本测试直接调用真实 adapter 入口（createMemoryCoreAdapter + currentIdentityText/contextFor），
// 不使用内部 cache key 工具函数自证。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createMemoryCoreAdapter,
  DEFAULT_OFFLINE_IDENTITY_FALLBACK_PUBLIC,
  DEFAULT_OFFLINE_IDENTITY_FALLBACK_PRIVATE,
} from '../src/features/memory-core-adapter.js'

const OWNER_QQ = '10000001'
const OTHER_QQ = '999999888'
const GROUP_ID = '80000009'

const PRIVATE_LKG_MARKER = 'REV312-PRIVATE-LKG-MARKER'
const PUBLIC_CACHE_MARKER = 'REV312-PUBLIC-CACHE-MARKER'
const GROUP_CACHE_MARKER = 'REV312-GROUP-CACHE-MARKER'

const ownerChat = { kind: 'private', userId: OWNER_QQ, chatId: `private:${OWNER_QQ}` }
const groupChat = { kind: 'group', groupId: GROUP_ID, chatId: `group:${GROUP_ID}`, userId: OTHER_QQ }

/** 可控的假 Core：contextPack 可按标记返回身份块，其余调用全部静默降级。 */
function makeClient(identityBlock = '') {
  return {
    requiresFreshMemory: false,
    hasPendingForget: () => false,
    contextPack: async () => ({
      ok: true,
      data: {
        identityBlock,
        personalityPrecedence: '',
        personalityBlock: '',
        profiles: [],
        insights: {},
        styles: {},
        memoryRevision: 'rev312-fixture',
      },
    }),
    getContinuityNote: async () => ({ ok: true, data: { noteText: '', memoryRevision: 'rev312-fixture' } }),
    getAgencyStatus: async () => ({ ok: true, data: { status: null } }),
    routeEvent: async () => ({ ok: true }),
    search: async () => ({ ok: true, data: { hits: [], memoryRevision: 'rev312-fixture' } }),
    memoryRevision: async () => ({ ok: true, data: { memoryRevision: 'rev312-fixture' } }),
    fetchWithTimeout: async () => ({ ok: true, data: { traits: [] } }),
  }
}

function makeAdapter(identityBlock, { ownerQQ = OWNER_QQ } = {}) {
  return createMemoryCoreAdapter({
    client: makeClient(identityBlock),
    getConfig: () => ({ ownerQQ, memory: { enabled: true } }),
    log: () => {},
  })
}

/** 断言公开兜底：完整公开兜底、不含私有 LKG 标记、不含主人专属称呼。 */
function assertPublicFallback(text, label) {
  assert.equal(text, DEFAULT_OFFLINE_IDENTITY_FALLBACK_PUBLIC, `${label}：必须返回完整公开冷启动兜底`)
  assert.ok(!text.includes(PRIVATE_LKG_MARKER), `${label}：严禁泄漏私有 LKG 身份块`)
  assert.ok(!text.includes('老爹'), `${label}：公开兜底严禁出现“老爹”称呼`)
}

test('REV3.1.2-T04-1：合法主人私聊缓存私有 LKG 后，身份不明/冲突输入一律公开兜底', async () => {
  const adapter = makeAdapter(PRIVATE_LKG_MARKER)

  // 前置：用真实 contextFor（合法主人私聊）成功拉取并建立私有 LKG 缓存。
  await adapter.contextFor(ownerChat, 'rev312-session')
  const positiveText = adapter.currentIdentityText(ownerChat)
  assert.ok(positiveText.includes(PRIVATE_LKG_MARKER), '前置：合法主人私聊必须能命中私有 LKG 标记（正例）')

  // 审计已复现的 7 类身份不明 / 冲突输入：全部必须在读缓存之前回公开兜底。
  const invalidCases = [
    // ① 缺 kind，只有 userId + chatId（审计复现场景：旧实现默认 private 命中私有 LKG）
    ['缺 kind，只有 userId+chatId', { userId: OWNER_QQ, chatId: `private:${OWNER_QQ}` }],
    // ② 缺 chatId，只有 userId / peerId（旧实现以 peerId 推断并放行）
    ['缺 chatId，只有 userId', { kind: 'private', userId: OWNER_QQ }],
    ['缺 chatId，只有 peerId', { kind: 'private', peerId: OWNER_QQ }],
    ['缺 kind 且只有 peerId', { peerId: OWNER_QQ }],
    // ③ chatId 与 userId 不一致
    ['chatId 与 userId 不一致', { kind: 'private', userId: OWNER_QQ, chatId: `private:${OTHER_QQ}` }],
    ['chatId 指向非主人但 userId 为主人', { kind: 'private', userId: OWNER_QQ, chatId: `private:${OTHER_QQ}` }],
    // ④ userId 为非主人（chatId 自洽也不得读主人私有 LKG）
    ['userId 为非主人', { kind: 'private', userId: OTHER_QQ, chatId: `private:${OTHER_QQ}` }],
    // ⑤ kind=group 但 userId=主人（旧实现可能把主人身份带进群会话）
    ['kind=group 但 userId=主人', { kind: 'group', userId: OWNER_QQ, chatId: `private:${OWNER_QQ}` }],
    // ⑥ 带 groupId 的 private
    ['kind=private 但带 groupId', { kind: 'private', userId: OWNER_QQ, groupId: GROUP_ID, chatId: `private:${OWNER_QQ}` }],
    // ⑦ kind='private' 与 channel='group' 冲突
    ['kind=private 但 channel=group 冲突', { kind: 'private', channel: 'group', userId: OWNER_QQ, chatId: `private:${OWNER_QQ}` }],
    // 额外：非法 kind / 缺 kind 但 channel=private（不得用 channel 顶替 kind）
    ['kind=unknown', { kind: 'unknown', userId: OWNER_QQ, chatId: `private:${OWNER_QQ}` }],
    ['缺 kind 只有 channel=private', { channel: 'private', userId: OWNER_QQ, chatId: `private:${OWNER_QQ}` }],
    // 额外：groupId 与 chatId 不一致
    ['群 chatId 与 groupId 不一致', { kind: 'group', groupId: GROUP_ID, chatId: 'group:888888' }],
  ]
  for (const [label, chat] of invalidCases) {
    assertPublicFallback(adapter.currentIdentityText(chat), label)
  }

  // 合法群聊：没有群自身缓存时兜底必须公开，绝不能返回私有 LKG 标记。
  assertPublicFallback(adapter.currentIdentityText(groupChat), '合法群聊（无群缓存）')
  // 合法群聊但当前发言者是主人：仍是群会话，绝不能返回私有 LKG / 私有兜底。
  assertPublicFallback(
    adapter.currentIdentityText({ kind: 'group', groupId: GROUP_ID, chatId: `group:${GROUP_ID}`, userId: OWNER_QQ }),
    '合法群聊（主人本人在群里发言）',
  )

  // 正例回归：合法主人私聊仍必须返回私有 LKG。
  assert.ok(adapter.currentIdentityText(ownerChat).includes(PRIVATE_LKG_MARKER), '合法主人私聊仍必须命中私有 LKG（正例未回退）')
})

test('REV3.1.2-T04-2：缓存读取发生在身份校验之后（先生成公开身份缓存再判私有）', async () => {
  const adapter = makeAdapter(PUBLIC_CACHE_MARKER)

  // 先用合法主人私聊建立“公开身份块”缓存（模拟 Core 返回了公开投影）。
  await adapter.contextFor(ownerChat, 'rev312-cross')
  assert.ok(
    adapter.currentIdentityText(ownerChat).includes(PUBLIC_CACHE_MARKER),
    '前置：合法主人私聊可读到该 scope 的已缓存身份块',
  )

  // 再提交身份不明（缺 kind）的输入：旧实现会默认 kind=private 并命中同一私有 scope 缓存；
  // 新实现必须先裁决身份为非法，并在读缓存之前直接返回公开冷启动兜底。
  const ambiguous = { userId: OWNER_QQ, chatId: `private:${OWNER_QQ}` }
  const text = adapter.currentIdentityText(ambiguous)
  assert.equal(text, DEFAULT_OFFLINE_IDENTITY_FALLBACK_PUBLIC, '身份不明必须先校验身份、不得读已缓存身份块')
  assert.ok(!text.includes(PUBLIC_CACHE_MARKER), '身份不明输入严禁命中任何已缓存身份块（含公开缓存）')
  assert.ok(!text.includes(PRIVATE_LKG_MARKER), '身份不明输入严禁命中私有 LKG')
})

test('REV3.1.2-T04-3：合法群聊只读群 scope 缓存，兜底仍为公开', async () => {
  const adapter = makeAdapter(GROUP_CACHE_MARKER)

  // 合法群聊通过 contextFor 建立群 scope 缓存。
  await adapter.contextFor(groupChat, 'rev312-group-session')
  const groupText = adapter.currentIdentityText(groupChat)
  assert.ok(groupText.includes(GROUP_CACHE_MARKER), '合法群聊可读取群 scope 自己的身份缓存')

  // 同一群会话的身份输入若仍非法（缺 chatId），不得借用群缓存，也不得退化为私有兜底。
  const invalidGroup = { kind: 'group', groupId: GROUP_ID, userId: OTHER_QQ }
  assertPublicFallback(adapter.currentIdentityText(invalidGroup), '缺 chatId 的群聊')

  // 另一个合法群（无缓存）兜底公开，绝不能返回私有兜底。
  const otherGroup = { kind: 'group', groupId: '777777', chatId: 'group:777777', userId: OTHER_QQ }
  assertPublicFallback(adapter.currentIdentityText(otherGroup), '无缓存的其他群聊')
  assert.notEqual(adapter.currentIdentityText(otherGroup), DEFAULT_OFFLINE_IDENTITY_FALLBACK_PRIVATE, '群聊兜底不得为私有版本')
})
