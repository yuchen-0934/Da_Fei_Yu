// 追问意图产生器（P4 收敛）
//
// 历史上 speakup 与 purpose 各有一份「她问了、主人 15~40 分钟没回、轻轻追一句」的实现，
// 且 purpose 那份还会绕过 BehaviorGate。这里把它收敛成唯一实现：
//   - 只做「检测 + 产生意图」，绝不发送、绝不调用 LLM；
//   - 意图写进 BehaviorContext 的单一意图池，由 companion 主心跳统一消费并过闸门；
//   - 幂等键优先用消息 mid，没有 mid 时退回 at，避免同一句话被追两次。

import { dataDir, readJson, writeJson } from '../core/store.js'

const MINUTE = 60_000
const QUESTION_RE = /[？?]|吗|呢|嘛|没$/

export function createNudgeIntent({ getConfig, hub, behaviorContext = null, log = console } = {}) {
  const file = () => dataDir('nudge.json')
  const load = () => readJson(file(), () => ({ key: '', at: 0 }))
  const save = (s) => writeJson(file(), s)

  /**
   * 检测是否该产生一条追问意图。返回 true 表示本次已入池（或已用掉本句的唯一机会）。
   * 不发送、不生成文案，只把 prompt 作为 content 放进意图池。
   */
  function maybeEnqueue(now = Date.now()) {
    const cfg = getConfig ? getConfig() : {}
    const su = cfg.speakUp || {}
    if (!su.nudge) return false

    const lb = hub?.lastBotToOwner || { at: 0, text: '' }
    if (!lb.at || lb.at <= (hub?.lastOwnerChatAt || 0)) return false

    const key = String(lb.mid || lb.at)
    const state = load()
    if (state.key === key) return false

    const quietMs = now - (lb.at || 0)
    if (!(quietMs > 15 * MINUTE && quietMs < 40 * MINUTE)) return false
    if (!QUESTION_RE.test(String(lb.text || '').trim())) return false

    // 每句话只给一次机会（与旧实现一致：先占位，再掷 50%）
    save({ key, at: now })
    if (Math.random() >= 0.5) return false

    const idle = Math.round(quietMs / MINUTE)
    const owner = cfg.ownerName || '主人'
    const content = `【系统提醒，不是${owner}说的话】你刚才跟${owner}说「${String(lb.text || '').slice(-60)}」，${owner}已经 ${idle} 分钟没回了。可以轻轻追一句（比如「人呢」「睡着啦？」，或者换个话题），别催、别抱怨；觉得${owner}在忙就只回 [沉默]。`

    const intent = behaviorContext?.pushIntent?.({
      type: 'purpose_nudge',
      priority: 1,
      content,
      meta: {
        key,
        lastText: String(lb.text || '').slice(-120),
        idleMinutes: idle,
      },
      expiresAt: now + 20 * MINUTE,
    })
    if (intent) log.info?.('[NudgeIntent] 已产生追问意图，等待主心跳统一仲裁')
    return Boolean(intent)
  }

  return { maybeEnqueue, state: load }
}
