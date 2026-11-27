// AURABOT-REV3.1.1-MINIMAL-REPAIR-001 / P0：冷启动离线身份兜底的公私域隔离回归
//
// 背景：Memory Core 离线且本进程尚无任何身份缓存时，currentIdentityText 必须输出冷启动兜底。
// 该兜底含「老爹 / 主人专属羁绊」的私有版本，只允许发给【已验证主人身份的私聊】；
// 非主人私聊 / 群聊 / 身份缺失或异常（无 ownerQQ、userId 缺失、chatId 与 userId 不一致、
// kind 非 private、带 groupId）一律公开兜底（Fail-Closed）。
//
// 本测试使用真实 createMemoryCoreAdapter + 全离线 client，断言具体标志行，而非只比长度。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createIdentityResolver } from '../src/identity-scope.js'
import { createOfflineContinuity } from '../src/features/offline/offline-continuity.mjs'
import { createResilientClient } from '../src/features/offline/resilient-client.mjs'
import { stableEventId } from '../src/features/offline/outbox.mjs'
import {
  createMemoryCoreAdapter,
  DEFAULT_OFFLINE_IDENTITY_FALLBACK_PUBLIC,
  DEFAULT_OFFLINE_IDENTITY_FALLBACK_PRIVATE,
} from '../src/features/memory-core-adapter.js'

const OWNER_QQ = '10000001'

// 私有兜底专有标志行（公开兜底绝不能出现）
const PRIVATE_BOND_LINE = '3. 珍惜与老爹的信任与羁绊，绝不恶意伤害主人或他人'
const PRIVATE_LOYAL_LINE = '- 护短嘴硬：对老爹忠诚护短，嘴上不饶人，被拆穿会心虚找补'
// 公开兜底专有标志行（私有兜底不含此行）
const PUBLIC_BOUNDARY_LINE = '- 边界感：群聊看热闹不越权，懂分寸'

/** 完全离线的假 client：所有网络调用都失败，保证走冷启动兜底而非缓存。 */
function makeOfflineClient() {
  const fail = async () => ({ ok: false, error: 'OFFLINE' })
  return {
    requiresFreshMemory: false,
    hasPendingForget: () => false,
    contextPack: fail,
    getContinuityNote: fail,
    getAgencyStatus: fail,
    fetchWithTimeout: fail,
    routeEvent: fail,
    search: fail,
    health: fail,
  }
}

function makeAdapter({ ownerQQ = OWNER_QQ } = {}) {
  return createMemoryCoreAdapter({
    client: makeOfflineClient(),
    getConfig: () => ({ ownerQQ }),
    log: () => {},
  })
}

/** 构造 adapter 时会异步 prewarm；等一个 tick 让它失败并被捕获，避免干扰时序。 */
const tick = () => new Promise((r) => setTimeout(r, 0))

function assertPrivateBlock(text, label) {
  assert.equal(text, DEFAULT_OFFLINE_IDENTITY_FALLBACK_PRIVATE, `${label}：必须返回完整私有冷启动兜底`)
  assert.ok(text.includes(PRIVATE_BOND_LINE), `${label}：私有兜底必须包含“老爹/主人专属羁绊”标志行`)
  assert.ok(text.includes(PRIVATE_LOYAL_LINE), `${label}：私有兜底必须包含“对老爹忠诚护短”标志行`)
  assert.ok(text.includes('【处事底线】') && text.includes('【表达分寸：闲聊与真实】') && text.includes('【性格根骨】'),
    `${label}：私有兜底必须包含处事底线/表达分寸/性格根骨`)
  assert.ok(!text.includes(PUBLIC_BOUNDARY_LINE), `${label}：私有兜底不应出现公开边界感行`)
}

function assertPublicBlock(text, label) {
  assert.equal(text, DEFAULT_OFFLINE_IDENTITY_FALLBACK_PUBLIC, `${label}：必须返回完整公开冷启动兜底`)
  assert.ok(text.includes(PUBLIC_BOUNDARY_LINE), `${label}：公开兜底必须包含“边界感：群聊看热闹不越权，懂分寸”标志行`)
  assert.ok(text.includes('【处事底线】') && text.includes('网络冲浪看热闹吐槽') && text.includes('尊重生命伦理与国家历史尊严'),
    `${label}：公开兜底必须保留处事底线与公理1/2`)
  assert.ok(!text.includes('老爹'), `${label}：公开兜底严禁出现“老爹”称呼`)
  assert.ok(!text.includes(PRIVATE_BOND_LINE), `${label}：公开兜底严禁出现主人专属羁绊行`)
  assert.ok(!text.includes(PRIVATE_LOYAL_LINE), `${label}：公开兜底严禁出现“对老爹忠诚护短”行`)
}

test('P0-01：主人私聊（kind=private + chatId=private:userId + ownerQQ 匹配）→ 完整私有兜底', async () => {
  const adapter = makeAdapter()
  await tick()
  const text = adapter.currentIdentityText({ kind: 'private', userId: OWNER_QQ, chatId: `private:${OWNER_QQ}` })
  assertPrivateBlock(text, '主人私聊')
})

test('P0-02：非主人私聊（chatId 与 userId 自洽）→ 公开兜底，绝不泄漏私有羁绊', async () => {
  const adapter = makeAdapter()
  await tick()
  const text = adapter.currentIdentityText({ kind: 'private', userId: '999999', chatId: 'private:999999' })
  assertPublicBlock(text, '非主人私聊')
})

test('P0-03：群聊 → 公开兜底，绝不泄漏私有羁绊', async () => {
  const adapter = makeAdapter()
  await tick()
  const text = adapter.currentIdentityText({ kind: 'group', groupId: '888888', chatId: 'group:888888' })
  assertPublicBlock(text, '群聊')
})

test('P0-04：身份缺失 / 异常场景一律 Fail-Closed 到公开兜底', async () => {
  const adapter = makeAdapter()
  await tick()
  const cases = [
    ['无 ownerQQ（配置缺失）', makeAdapter({ ownerQQ: '' }), { kind: 'private', userId: OWNER_QQ, chatId: `private:${OWNER_QQ}` }],
    ['userId 缺失（私聊但无请求者 id）', adapter, { kind: 'private', chatId: `private:${OWNER_QQ}` }],
    ['chatId 与 userId 不一致', adapter, { kind: 'private', userId: OWNER_QQ, chatId: 'private:999999' }],
    ['kind 非 private（缺省 kind）', adapter, { userId: OWNER_QQ, chatId: `private:${OWNER_QQ}` }],
    ['kind 非 private（channel=group）', adapter, { kind: 'group', channel: 'group', userId: OWNER_QQ, chatId: 'group:888888' }],
    ['kind=private 但带 groupId', adapter, { kind: 'private', userId: OWNER_QQ, groupId: '888888', chatId: `private:${OWNER_QQ}` }],
    ['非主人私聊但冒用主人 chatId', adapter, { kind: 'private', userId: '999999', chatId: `private:${OWNER_QQ}` }],
  ]
  for (const [label, a, chat] of cases) {
    assertPublicBlock(a.currentIdentityText(chat), label)
  }
})

test('P0-05：kind=system 仍保持早退为空（不伪造身份）', async () => {
  const adapter = makeAdapter()
  await tick()
  assert.equal(adapter.currentIdentityText({ kind: 'system', chatId: 'system:main' }), '', 'system 会话必须返回空串')
  assert.equal(adapter.currentIdentityText(null), '', '空 chat 必须返回空串')
})

const ownerChat = { kind: 'private', userId: OWNER_QQ, chatId: `private:${OWNER_QQ}` }
const friendChat = { kind: 'private', userId: '999999', chatId: 'private:999999' }
const groupChat = { kind: 'group', groupId: '888888', chatId: 'group:888888', userId: OWNER_QQ }

test('resolver：三种合法模式与冲突身份严格裁决', () => {
  const resolve = createIdentityResolver(() => ({ ownerQQ: OWNER_QQ }))
  assert.equal(resolve(ownerChat).mode, 'owner-private')
  assert.equal(resolve(friendChat).mode, 'other-private')
  assert.equal(resolve(groupChat).mode, 'group')
  assert.equal(resolve({ ...ownerChat, channel: 'private' }).valid, true)
  const invalid = [
    null, { ...ownerChat, chatId: '' }, { ...ownerChat, peerId: '999999' },
    { ...ownerChat, peerId: '999999', userId: undefined }, { ...ownerChat, channel: 'group' },
    { ...ownerChat, groupId: '888888' }, { ...friendChat, userId: '' },
    { ...groupChat, groupId: '' }, { ...groupChat, chatId: 'group:999999' },
    { kind: 'system', chatId: 'system:main' },
  ]
  for (const chat of invalid) assert.equal(resolve(chat).mode, 'invalid')
  assert.equal(createIdentityResolver(() => ({}))(friendChat).mode, 'invalid')
  assert.notEqual(resolve(ownerChat).scope, resolve(groupChat).scope)
  assert.match(resolve(ownerChat).scope, /owner-private/)
})

test('invalid/system 在 Adapter 网络、缓存和 Outbox 前拒绝', async () => {
  const calls = []
  const client = {
    requiresFreshMemory: false, hasPendingForget: () => false,
    contextPack: async () => { calls.push('contextPack'); return { ok: true, data: {} } },
    getContinuityNote: async () => { calls.push('note'); return { ok: false } },
    getAgencyStatus: async () => { calls.push('agency'); return { ok: false } },
    fetchWithTimeout: async () => { calls.push('fetch'); return { ok: false } },
    routeEvent: async () => { calls.push('route'); return { ok: false } },
    search: async () => { calls.push('search'); return { ok: false } },
    propose: async () => { calls.push('propose'); return { ok: false } },
  }
  const adapter = createMemoryCoreAdapter({ client, getConfig: () => ({ ownerQQ: OWNER_QQ }), log: () => {} })
  await tick()
  calls.length = 0
  for (const chat of [{ ...ownerChat, chatId: '' }, { ...ownerChat, peerId: '999999' }, { kind: 'system', chatId: 'system:main' }]) {
    assert.equal(await adapter.contextFor(chat, 's'), '')
    assert.equal(adapter.contextForSync(chat, 's'), '')
    assert.equal(await adapter.recallHint(chat, 'synthetic'), '')
    assert.deepEqual(await adapter.recall('synthetic', { chat }), [])
    assert.equal((await adapter.add({ text: 'synthetic', chat })).ok, false)
    assert.equal((await adapter.addEvent({ text: 'synthetic', chat })).ok, false)
    assert.equal((await adapter.forget('synthetic', chat)).ok, false)
    assert.equal((await adapter.cancelForget('synthetic', chat)).ok, false)
  }
  assert.deepEqual(calls, [])
})

test('非 fresh 主人 canary 不跨 scope，ownerQQ 改变后旧缓存不可读', async () => {
  let ownerQQ = OWNER_QQ
  const canary = 'OWNER_PRIVATE_CANARY_SYNTHETIC'
  const adapter = createMemoryCoreAdapter({
    getConfig: () => ({ ownerQQ }),
    client: {
      requiresFreshMemory: false, hasPendingForget: () => false,
      contextPack: async (requester) => ({ ok: true, data: { identityBlock: requester.userId === OWNER_QQ ? canary : 'PUBLIC_SYNTHETIC', profiles: [], insights: {}, styles: {} } }),
      getContinuityNote: async () => ({ ok: true, data: { noteText: '' } }),
      getAgencyStatus: async () => ({ ok: false }), routeEvent: async () => ({ ok: true }),
      fetchWithTimeout: async () => ({ ok: false }),
    }, log: () => {},
  })
  await adapter.contextFor(ownerChat, 's')
  assert.equal(adapter.currentIdentityText(ownerChat), canary)
  assert.ok(!adapter.currentIdentityText(friendChat).includes(canary))
  assert.ok(!adapter.currentIdentityText(groupChat).includes(canary))
  ownerQQ = '777777'
  assert.ok(!adapter.currentIdentityText(ownerChat).includes(canary))
  assert.ok(!adapter.currentIdentityText({ kind: 'private', userId: ownerQQ, chatId: `private:${ownerQQ}` }).includes(canary))
})

test('离线/重启缓存按版本化 scope 隔离且非法身份零网络零落盘', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'identity-offline-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const resolve = createIdentityResolver(() => ({ ownerQQ: OWNER_QQ }))
  const calls = []
  const client = { requiresFreshMemory: false, fetchWithTimeout: async (_p, _m, _b, q) => {
    calls.push(q)
    return { ok: true, data: { noteText: q.userId === OWNER_QQ ? 'OWNER_CANARY_SYNTHETIC' : 'PUBLIC_SYNTHETIC' } }
  } }
  const opts = { client, resolveIdentityScope: resolve, outboxFile: join(dir, 'outbox'), cacheFile: join(dir, 'cache'), autoFlush: false }
  let oc = createOfflineContinuity(opts)
  assert.equal((await oc.getContinuityNote(ownerChat)).noteText, 'OWNER_CANARY_SYNTHETIC')
  assert.equal((await oc.getContinuityNote(friendChat)).noteText, 'PUBLIC_SYNTHETIC')
  const before = calls.length
  for (const chat of [{ ...ownerChat, chatId: '' }, { ...friendChat, peerId: OWNER_QQ }]) {
    assert.equal((await oc.getContinuityNote(chat)).noteText, null)
    assert.equal(oc.recordEvent('propose', { text: 'bad' }, { chat }).ok, false)
  }
  assert.equal(calls.length, before)
  assert.equal(existsSync(opts.outboxFile), false)
  client.fetchWithTimeout = async () => ({ ok: false, error: 'OFFLINE' })
  oc = createOfflineContinuity(opts)
  assert.equal((await oc.getContinuityNote(ownerChat)).noteText, 'OWNER_CANARY_SYNTHETIC')
  assert.equal((await oc.getContinuityNote(friendChat)).noteText, 'PUBLIC_SYNTHETIC')
  assert.equal((await oc.getContinuityNote(groupChat)).noteText, null)
  const cache = JSON.parse(readFileSync(opts.cacheFile, 'utf8'))
  assert.equal(cache.format, 3)
  assert.ok(cache.notes.every(([scope]) => scope.includes('"mode"')))
})

test('Resilient add/propose/forget 非法不落盘，Outbox 键含 chatId 与模式', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'identity-resilient-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const resolve = createIdentityResolver(() => ({ ownerQQ: OWNER_QQ }))
  let calls = 0
  const client = createResilientClient({
    inner: { requiresFreshMemory: false, fetchWithTimeout: async () => { calls++; return { ok: false } }, forget: async () => { calls++; return { ok: false } } },
    resolveIdentityScope: resolve, autoFlush: false,
    outboxFile: join(dir, 'outbox'), cacheFile: join(dir, 'cache'), forgetBarrierFile: join(dir, 'barrier'),
  })
  const bad = { ...ownerChat, chatId: 'private:999999' }
  assert.equal((await client.propose({ text: 'bad', chat: bad })).ok, false)
  assert.equal((await client.appendEvent({ text: 'bad', chat: bad })).ok, false)
  assert.equal((await client.forget({ id: 'bad', chat: bad })).ok, false)
  assert.equal((await client.triggerEndocrine({ reason: 'bad' })).ok, false)
  assert.equal(calls, 0)
  assert.equal(existsSync(join(dir, 'outbox')), false)
  assert.equal(existsSync(join(dir, 'barrier')), false)
  const base = { type: 'episode', ts: 1, text: 'same' }
  const a = stableEventId({ ...base, chat: ownerChat, scope: resolve(ownerChat).scope })
  const b = stableEventId({ ...base, chat: { ...ownerChat, mode: 'other-private' }, scope: 'other' })
  const c = stableEventId({ ...base, chat: friendChat, scope: resolve(friendChat).scope })
  assert.notEqual(a, b)
  assert.notEqual(a, c)
})
