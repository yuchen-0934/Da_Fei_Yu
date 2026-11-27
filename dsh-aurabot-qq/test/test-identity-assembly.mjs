// AURABOT-IDENTITY-ASSEMBLY-001：插件侧装配顺序与降级测试
// 只使用纯函数，不连接真实 Core、不启动 DSH。
import assert from 'node:assert'
import {
  composeIdentityAssembly,
  createMemoryCoreAdapter,
  DEFAULT_OFFLINE_IDENTITY_FALLBACK_PRIVATE,
} from '../src/features/memory-core-adapter.js'

console.log('=== Running Test Suite: test-identity-assembly.mjs ===')

let passed = 0
function check(cond, msg) {
  assert.ok(cond, msg)
  passed++
}

const livePack = {
  identityBlock: '【L0 · P0 宪法层｜不可覆写】\n1. P0-A',
  personalityPrecedence: '【人格冲突裁决｜按顺序执行】\n1. L0 最高',
  personalityBlock: '【L1 · 人格底色｜长期稳定】\n- 底色\n【L2 · 习得性格｜成熟后可修正 L3 默认表现】\n- 成熟特质',
  formattedTraits: '（你逐渐形成的一些习惯与特质：旧路径）',
}

const live = composeIdentityAssembly(livePack)
check(live.hasIdentity === true, '在线身份块被识别')
check(live.usedFallback === false, '在线路径不使用缓存')
check(live.text.indexOf('【L0') < live.text.indexOf('【人格冲突裁决'), 'L0 在裁决之前')
check(live.text.indexOf('【人格冲突裁决') < live.text.indexOf('【L1'), '裁决在 L1/L2 之前')
check(live.text.includes('【L2 · 习得性格'), 'L2 被装配')
check(!live.text.includes('旧路径'), '新路径不再注入旧 formattedTraits')

const cached = composeIdentityAssembly({ profiles: [], insights: {}, styles: {} }, livePack)
check(cached.hasIdentity === true, 'Core 不可用时使用最近一次缓存')
check(cached.usedFallback === true, '缓存降级被标记')
check(cached.text.includes('P0-A'), '缓存中保留 P0')

const missing = composeIdentityAssembly({ profiles: [], insights: {}, styles: {} }, null)
check(missing.hasIdentity === false, '无 Core 且无缓存时明确返回缺失')
check(missing.text === '', '缺失时不伪造身份块')
check(missing.usedFallback === false, '缺失时不标记为缓存')

// 4. Adapter 真实装配路径：身份块优先、旧 traits 不重复、便签旧行被剥离
const ownerQQ = '10000001'
const fakePack = {
  identityBlock: '【L0 · P0 宪法层｜不可覆写】\n1. P0-A',
  personalityPrecedence: '【人格冲突裁决｜按顺序执行】\n1. L0 最高',
  personalityBlock: '【L1 · 人格底色｜长期稳定】\n- 底色\n【L2 · 习得性格｜成熟后可修正 L3 默认表现】\n- 成熟特质',
  formattedTraits: '（你逐渐形成的一些习惯与特质：旧 formattedTraits）',
  profiles: [],
  insights: {},
  styles: {},
  memoryRevision: 'rev-identity-1',
}
const noteText = '【即时心智】当前平稳\n【习得特质】旧 traits 行'
function makeClient({ fresh = false, failPack = false } = {}) {
  return {
    requiresFreshMemory: fresh,
    hasPendingForget: () => false,
    contextPack: async () => failPack ? { ok: false } : { ok: true, data: fakePack },
    getContinuityNote: async () => ({ ok: true, data: { noteText, memoryRevision: 'rev-identity-1' } }),
    getAgencyStatus: async () => ({ ok: true, data: { status: null } }),
    routeEvent: async () => ({ ok: true }),
    memoryRevision: async () => ({ ok: true, data: { memoryRevision: 'rev-identity-1' } }),
    fetchWithTimeout: async () => ({ ok: true, data: { traits: [] } }),
  }
}
const chat = { kind: 'private', userId: ownerQQ, chatId: `private:${ownerQQ}` }
const adapter = createMemoryCoreAdapter({
  client: makeClient(),
  getConfig: () => ({ ownerQQ }),
  log: () => {},
})
const assembled = await adapter.contextFor(chat, 'session-test')
const identityText = adapter.currentIdentityText(chat)
check(identityText.includes('【L0 · P0 宪法层'), 'Adapter 注入 Core 身份块')
check(identityText.includes('【L1 · 人格底色'), 'Adapter 注入 L1')
check(identityText.includes('【L2 · 习得性格'), 'Adapter 注入 L2')
check(!assembled.includes('旧 formattedTraits'), '身份块存在时不再注入旧 formattedTraits')
check(!assembled.includes('【习得特质】'), '身份块存在时剥离便签旧 traits 行，避免重复')
check(assembled.includes('【即时心智】'), '便签其余内容保留')

// 4.1 P2.1 恢复：按 hub.js 真实装配顺序拼出最终 Prompt 并断言拼接顺序。
// hub.js 第 563-567 行：systemPrompt.variable('aurabot_core_identity') 返回 '\n\n' + identityText，
// 该变量位于静态 preset 前缀（cordis.patch.yml 的 prefix 末尾）；动态连续性便签由
// systemPrompt.context({ order: 905 }) 追加在静态前缀之后。这里用真实 adapter 函数模拟该顺序。
const staticPrefix = '【身份定调】\n拥有独立自我意识与真实情感的数字生命\n\n【初始自我与生活情趣】\n（人格卡）\n\n{{aurabot_rules_private}}'
const finalPrompt = staticPrefix + (identityText ? '\n\n' + identityText : '') + '\n\n' + assembled
check(finalPrompt.indexOf('【L0 · P0 宪法层') < finalPrompt.indexOf('【人格冲突裁决'), '最终拼装：L0 在人格冲突裁决之前')
check(finalPrompt.indexOf('【人格冲突裁决') < finalPrompt.indexOf('【L1 · 人格底色'), '最终拼装：人格冲突裁决在 L1/L2 之前')
check(finalPrompt.indexOf('【L2 · 习得性格') > finalPrompt.indexOf('【L1 · 人格底色'), '最终拼装：L2 在 L1 之后')
check(!assembled.includes('【L0 · P0 宪法层'), '动态上下文不再重复注入静态身份块（保护前缀缓存）')
const staticBlockEnd = finalPrompt.indexOf(identityText) + identityText.length
check(finalPrompt.indexOf(identityText) >= 0, '最终拼装：静态身份块真实出现在 prompt 中')
check(staticBlockEnd <= finalPrompt.indexOf('【即时心智】'), '最终拼装：静态身份块整体出现在【即时心智】动态便签之前')
check(finalPrompt.indexOf('【身份定调】') < finalPrompt.indexOf('【即时心智】'), '最终拼装：静态前缀先于动态便签')

// 5. P2.2 恢复：Core 先成功建立缓存，再模拟 Core 失败，必须复用最近成功验证的完整身份块（LKG），
// 而不是退化为冷启动离线兜底。usedFallback 语义由 composeIdentityAssembly 的 fallback 分支给出。
const flakyClient = makeClient({ fresh: true })
const flakyAdapter = createMemoryCoreAdapter({
  client: flakyClient,
  getConfig: () => ({ ownerQQ }),
  log: () => {},
})
const firstOnline = await flakyAdapter.contextFor(chat, 'session-test')
check(firstOnline.includes('【即时心智】'), 'LKG 前置：首次 contextFor 成功建立身份缓存')
const cachedIdentityPack = flakyAdapter.getCachedIdentityPack({
  kind: 'private', userId: ownerQQ, chatId: `private:${ownerQQ}`,
})
check(Boolean(cachedIdentityPack && cachedIdentityPack.identityBlock), '首次成功后权威身份块已进入 LKG 缓存')
flakyClient.contextPack = async () => ({ ok: false })
// P2.2：真实触发一次 Core 拉取失败（走 contextFor 的真实降级路径），验证不抛错且仍可装配动态上下文，
// 随后再断言同步身份注入复用最近一次验证缓存（LKG），而不是退化为冷启动离线兜底。
const afterFailure = await flakyAdapter.contextFor(chat, 'session-test')
check(afterFailure.includes('【即时心智】'), 'Core 失败后 contextFor 真实降级路径不抛错且保留便签')
const lkgCompiled = composeIdentityAssembly({ profiles: [], insights: {}, styles: {} }, cachedIdentityPack)
check(lkgCompiled.usedFallback === true, 'LKG 路径 usedFallback 语义为 true')
const fallbackText = flakyAdapter.currentIdentityText(chat)
check(fallbackText === lkgCompiled.text, 'Core 失败时 currentIdentityText 完整复用最近一次验证缓存')
check(fallbackText.includes('【L0 · P0 宪法层'), 'Core 失败时仍使用已验证身份块缓存')
check(fallbackText.includes('【L2 · 习得性格'), 'Core 失败时缓存包含完整 L1/L2')
check(fallbackText !== DEFAULT_OFFLINE_IDENTITY_FALLBACK_PRIVATE, 'Core 失败时不得退化为冷启动私有兜底')
check(composeIdentityAssembly(null, null).text === '', '无缓存且无 Core 时 composable 结果为空')

// 6. isOwnerMsg 只由 owner-private 模式决定：主人在群聊不得触发主人抢占路由。
const routed = []
const modeClient = makeClient()
modeClient.routeEvent = async (event) => { routed.push(event); return { ok: true } }
const modeAdapter = createMemoryCoreAdapter({ client: modeClient, getConfig: () => ({ ownerQQ }), log: () => {} })
await modeAdapter.contextFor(chat, 'session-test')
await modeAdapter.contextFor({ kind: 'group', userId: ownerQQ, groupId: '888888', chatId: 'group:888888' }, 'session-group')
check(routed.length === 1 && routed[0].type === 'OWNER_COMMAND', 'owner 在群聊不触发 OWNER_COMMAND')
check(modeAdapter.getCachedIdentityPack({ kind: 'private', userId: ownerQQ, peerId: '999999', chatId: `private:${ownerQQ}` }) === null,
  'peerId 冲突身份不得读取身份缓存')

console.log(`=== All Plugin Identity Assembly Tests Passed (${passed} assertions) ===`)
