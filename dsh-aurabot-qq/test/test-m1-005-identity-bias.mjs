// AURABOT-M1-REMEDIATION-005 / P1-C：IDENTITY-ASSEMBLY 装配顺序 + L2 瞬态偏置接线
//
// 目的：证明 C10 的 L2 能力不是“只留一个没人调的纯函数”，而是真的接进了
// memory-core-adapter 的上下文装配链路（防止再次出现“文件在、能力丢”的空过）。
import assert from 'node:assert/strict'
import { createMemoryCoreAdapter } from '../src/features/memory-core-adapter.js'

let passed = 0
let failed = 0
function ok(cond, msg) {
  if (cond) { passed++; console.log('  [PASS] ' + msg) }
  else { failed++; console.error('  [FAIL] ' + msg) }
}

const OWNER = '10000001'
const ownerChat = { kind: 'private', userId: OWNER, chatId: `private:${OWNER}` }

function makeClient(overrides = {}) {
  return {
    requiresFreshMemory: false,
    hasPendingForget: () => false,
    contextPack: async () => ({
      ok: true,
      data: {
        identityBlock: '【身份块】你是大肥鱼',
        personalityPrecedence: '【人格优先级】L0 > L1 > L2',
        personalityBlock: '【习得人格】温柔、嘴硬',
        profiles: [],
        insights: {},
        styles: {},
        dynamicMoodHint: '',
        formattedTraits: '【习得特质】旧格式',
        memoryRevision: 'r1',
        ...overrides.pack,
      },
    }),
    getContinuityNote: async () => ({ ok: true, data: { noteText: overrides.noteText ?? '【连续性便签】上次聊到一半', memoryRevision: 'r1' } }),
    search: async () => ({ ok: true, data: { hits: [], memoryRevision: 'r1' } }),
    memoryRevision: async () => ({ ok: true, data: { memoryRevision: 'r1' } }),
    routeEvent: async () => ({ ok: true }),
    getAgencyStatus: async () => ({ ok: true, data: { status: {} } }),
    ...overrides.client,
  }
}

function makeAdapter(client, behaviorContext = null) {
  return createMemoryCoreAdapter({
    client,
    getConfig: () => ({ ownerQQ: OWNER, memory: { enabled: true } }),
    behaviorContext,
    log: () => {},
  })
}

console.log('\n== 1. 装配顺序：identity(L0/L1) → 连续性便签 → L2 瞬态偏置 ==')
{
  const bc = { peek: () => ({ serious_topic: true, purposeBias: { text: '安静陪着' }, tone_profile: 'normal' }) }
  const adapter = makeAdapter(makeClient({ pack: { dynamicMoodHint: '有点低落' } }), bc)
  const text = await adapter.contextFor(ownerChat, 's1')
  const identityText = adapter.currentIdentityText(ownerChat)
  assert.ok(identityText.includes('【身份块】'), '必须包含 Core 身份块：' + identityText.slice(0, 80))
  assert.ok(identityText.includes('【人格优先级】') && identityText.includes('【习得人格】'), '必须包含人格优先级与人格块')
  assert.ok(text.includes('【连续性便签】'), '必须包含连续性便签')
  ok(text.indexOf('【连续性便签】') < text.indexOf('【L2 瞬态偏置】'), 'L2 必须排在连续性便签之后（最后才丢）')
  ok(text.includes('严肃议题'), '严肃议题必须进入 L2')
  ok(text.includes('有点低落'), 'Core 的 dynamicMoodHint 必须进入 L2')
  ok(text.includes('安静陪着'), 'purposeBias 必须进入 L2')
  ok(!text.includes('【习得特质】旧格式'), '有 identityBlock 时不得再拼旧 formattedTraits（避免重复）')
}

console.log('\n== 2. 无瞬态输入时不得注入 L2（绝不污染 prompt） ==')
{
  const adapter = makeAdapter(makeClient({ pack: { dynamicMoodHint: '' } }), null)
  const text = await adapter.contextFor(ownerChat, 's2')
  ok(!text.includes('【L2 瞬态偏置】'), '没有瞬态信号时不得出现 L2 块')
  ok(!text.includes('此刻的情绪底色'), '没有 moodHint 时不得出现情绪行')
}

console.log('\n== 3. L2 是“本轮生效”，不进入缓存 ==')
{
  let serious = false
  const bc = { peek: () => ({ serious_topic: serious, tone_profile: 'normal' }) }
  const adapter = makeAdapter(makeClient(), bc)
  const first = await adapter.contextFor(ownerChat, 's3')
  ok(!first.includes('【L2 瞬态偏置】'), '第一轮非严肃，不应有 L2')
  serious = true
  const second = await adapter.contextFor(ownerChat, 's3')
  ok(second.includes('【L2 瞬态偏置】'), '同一会话第二轮变严肃，必须立即出现 L2（不被上一轮缓存污染）')
  serious = false
  const third = await adapter.contextFor(ownerChat, 's3')
  ok(!third.includes('【L2 瞬态偏置】'), '严肃解除后必须立即消失（不常驻）')
}

console.log('\n== 4. 隐私屏障期间上下文必须为空（不依赖 LLM 自觉） ==')
{
  const adapter = makeAdapter(makeClient({ client: { hasPendingForget: () => true } }))
  const text = await adapter.contextFor(ownerChat, 's4')
  ok(text === '', '存在 pending-forget 时 contextFor 必须返回空串，实际=' + JSON.stringify(text.slice(0, 40)))
  ok(adapter.contextForSync(ownerChat, 's4') === '', 'contextForSync 也必须返回空串')
  ok((await adapter.recallHint(ownerChat, '任何问题')) === '', 'recallHint 也必须返回空串')
  ok((await adapter.list('任何问题')).length === 0, 'list 也必须返回空数组')
  ok((await adapter.recall('任何问题', { chat: ownerChat })).length === 0, 'recall 也必须返回空数组')
}

console.log('\n== 5. 无身份块时回退旧 formattedTraits（旧 Core 兼容） ==')
{
  const client = makeClient({ pack: { identityBlock: '', personalityPrecedence: '', personalityBlock: '' } })
  const adapter = makeAdapter(client)
  const text = await adapter.contextFor(ownerChat, 's5')
  ok(text.includes('【习得特质】旧格式'), '没有 identityBlock 时必须回退旧 formattedTraits')
}

console.log(`\n[test-m1-005-identity-bias] passed=${passed} failed=${failed}`)
process.exit(failed ? 1 : 0)
