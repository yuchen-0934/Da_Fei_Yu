// 陪伴类小功能：心情、主动搭话。

import { dataDir, readJson, writeJson } from '../core/store.js'
import { askModel } from '../core/llm.js'
import { businessDayKey, businessHour } from '../core/behavior-gate.js'

// ---------------- 心情 ----------------
// 0~100，基线 60。聊天里的话按关键词推一推，随时间按半衰期回到基线。
// 心情明显偏离平常时，每一轮都告诉她现在的状态和具体的说话方式；平平常常时不说（免得把性格念「定」住）。
// 心情还会实际影响行为：发表情包 / 语音的概率、回复快慢、群里插话的积极程度。

const UP = ['喜欢你', '爱你', '想你', '可爱', '好看', '漂亮', '聪明', '真棒', '厉害', '牛', '谢谢', '辛苦', '晚安', '早安', '抱抱', '摸摸', '贴贴', '乖', '宝贝', '爱了', '哈哈哈', '白米饭', '好吃', '请你吃']
const DOWN = ['讨厌', '滚', '烦死', '闭嘴', '笨', '蠢', '傻', '丑', '垃圾', '废物', '恶心', '无聊', '走开', '别理我', '不理你', '别说话', '生气', '难过', '烦人']

export function moodLabel(v) {
  if (v >= 85) return '超开心'
  if (v >= 70) return '心情不错'
  if (v >= 50) return '平平常常'
  if (v >= 35) return '有点低落'
  return '不太开心'
}

/** 每种心情下具体怎么说话（给她的提示），平平常常时为空。 */
export const MOOD_STYLE = {
  超开心: '话多一点、语气活泼，爱用语气词和感叹，更愿意发表情包、发语音，会主动接话、开玩笑',
  心情不错: '语气轻快，爱开点小玩笑，回得积极一些',
  平平常常: '',
  有点低落: '话少一点、句子短，回得有点懒，少发表情；有人关心你会慢慢好起来',
  不太开心: '有点小脾气、带点委屈，回得简短，可能会怼一句（但别伤人）；被哄、被夸会消气',
}

/** 心情对行为的影响倍数：表情包 / 语音概率、回复间隔、群里插话。 */
export function moodEffects(v) {
  if (v >= 85) return { sticker: 1.6, voice: 1.5, delay: 0.85, chatty: 1.5 }
  if (v >= 70) return { sticker: 1.25, voice: 1.2, delay: 0.92, chatty: 1.2 }
  if (v >= 50) return { sticker: 1, voice: 1, delay: 1, chatty: 1 }
  if (v >= 35) return { sticker: 0.5, voice: 0.6, delay: 1.3, chatty: 0.6 }
  return { sticker: 0.3, voice: 0.4, delay: 1.5, chatty: 0.4 }
}

export function scoreText(text) {
  const t = String(text || '')
  let d = 0
  for (const w of UP) if (t.includes(w)) d += 6
  for (const w of DOWN) if (t.includes(w)) d -= 8
  return Math.max(-20, Math.min(20, d))
}

export function decayed(value, at, halfLifeHours, now = Date.now(), base = 60) {
  const h = Math.max(0, (now - at) / 3600_000)
  return base + (value - base) * Math.pow(0.5, h / halfLifeHours)
}

/** 解析模型判心情的结果：{delta, reason, confidence}；解析不了返回 null。 */
export function parseMoodJudge(out) {
  const m = String(out || '').match(/\{[\s\S]*\}/)
  if (!m) return null
  try {
    const j = JSON.parse(m[0])
    const delta = Math.max(-15, Math.min(15, Math.round(Number(j.delta) || 0)))
    const confidence = Math.max(0, Math.min(1, Number(j.confidence) || 0))
    return { delta, reason: String(j.reason || '').slice(0, 40), confidence }
  } catch (error) {
    return null
  }
}

/**
 * Core 内分泌 → 插件原生心情的「只读投影偏置」。
 * 只影响本次回复的语气 / 表情 / 语音概率，绝不写回 mood.json，也绝不再触发 forwardMoodNudge。
 */
export function projectEndocrineOffset(mental) {
  if (!mental || typeof mental !== 'object' || mental.coreOffline) return 0
  const stress = Number(mental.resource_stress ?? 0)
  const irritation = Number(mental.irritation ?? 0)
  const fatigue = Number(mental.fatigue ?? 0)
  let offset = 0
  if (stress >= 0.7) offset -= Math.min(35, 25 + (stress - 0.7) * 100)
  if (irritation > 0.5) offset -= Math.min(15, 6 + (irritation - 0.5) * 25)
  if (fatigue >= 0.85) offset -= 4
  return Math.max(-40, Math.round(offset))
}

/** 虚拟有效心情：只在内存里算，不落盘。 */
export function effectiveMoodValue(baseValue, mental) {
  const base = Number(baseValue)
  const safeBase = Number.isFinite(base) ? base : 60
  return Math.max(5, Math.min(100, Math.round(safeBase + projectEndocrineOffset(mental))))
}

export function createMood({ getConfig, dsh, onNudge = null, behaviorContext = null }) {
  const file = () => dataDir('mood.json')
  const load = () => readJson(file(), () => ({ value: 65, at: Date.now(), reason: '', history: [] }))
  const save = (s) => writeJson(file(), s)
  const current = () => {
    const s = load()
    return Math.round(decayed(s.value, s.at, getConfig().mood.halfLifeHours))
  }
  /** 只读投影：拿 BehaviorContext 最近一次内分泌快照，算出本次回复的虚拟心情。 */
  const effective = () => {
    const base = current()
    let mental = null
    try { mental = behaviorContext?.peek?.()?.mental || null } catch (error) {}
    const value = effectiveMoodValue(base, mental)
    return { value, base, offset: value - base, mental }
  }
  /** 推一下心情（d 可正可负），记下原因。 */
  function nudge(d, reason) {
    if (!getConfig().mood.enabled || !d) return
    const s = load()
    const before = current()
    s.value = Math.max(5, Math.min(100, before + d))
    s.at = Date.now()
    s.reason = reason
    s.history = [{ at: Date.now(), from: before, to: Math.round(s.value), reason }, ...(s.history || [])].slice(0, 20)
    save(s)
    try { onNudge?.(d, reason, { from: before, to: Math.round(s.value) }) } catch {}
  }
  return {
    current,
    effective,
    label: () => moodLabel(effective().value),
    state: () => {
      const eff = effective()
      return { ...load(), value: eff.base, effectiveValue: eff.value, endocrineOffset: eff.offset, mental: eff.mental, label: moodLabel(eff.value) }
    },
    effects: () => (getConfig().mood.enabled ? moodEffects(effective().value) : moodEffects(60)),
    nudge,
    /**
     * 聊天里的一句话。direct = 是对她说的（私聊、@她、叫她）；owner = 主人说的。
     * 不是对她说的群聊只算三成，主人的话算 1.5 倍。
     */
    observe(text, who, { direct = true, owner = false } = {}) {
      if (getConfig().mood.judge && dsh) return // 开了模型判断就不用关键词
      const d0 = scoreText(text)
      if (!d0) return
      const d = Math.round(d0 * (direct ? 1 : 0.3) * (owner ? 1.5 : 1))
      nudge(d, `${who || '有人'}说「${String(text).slice(0, 20)}」`)
    },
    /**
     * 模型判心情（可选）：一轮聊完，看「对方说的 + 她回的」判断心情往哪走。没把握的（confidence < 0.6）不算。
     * origin：user = 有人在跟她说话；speak-up = 她自己主动找人（判她自己的心意，不是被叫来干活）。
     */
    async judge({ userText, reply, who = '对方', origin = 'user' }) {
      const cfg = getConfig().mood
      if (!cfg.enabled || !cfg.judge || !dsh) return null
      const v = current()
      const scene = origin === 'speak-up' ? `这一轮是她自己想${who}了、主动去找${who}说话（不是被叫来干活）` : `这一轮是${who}在跟她说话`
      try {
        const out = await askModel(dsh, {
          cfg: getConfig(),
          system: '你在判断聊天角色「大肥鱼」聊完一轮后的心情变化。她现在心情 ' + v + '/100（60 是平常）。' + scene + '。只看这一轮真正影响她心情的东西：被夸、被关心、被惦记会开心；被凶、被冷落、被嫌弃会难过；开玩笑的「讨厌~」「笨蛋」不算真骂。只输出 JSON：{"delta": -15~15 的整数, "reason": "十几个字的理由", "confidence": 0~1 你有多确定}。没什么影响就 delta 为 0。',
          text: `${origin === 'speak-up' ? '她主动说' : who + '说'}：${String(userText || '').slice(0, 600)}\n她回：${String(reply || '').slice(0, 600)}`,
          maxTokens: 400,
          temperature: 0.2,
        })
        const r = parseMoodJudge(out)
        if (!r) return null
        if (r.confidence >= 0.6 && Math.abs(r.delta) >= 2) nudge(r.delta, r.reason || '刚才那一下')
        return r
      } catch (error) {
        return null
      }
    },
    /** 给每一轮的上下文：心情明显偏离平常时，告诉她现在的状态和该怎么说话（含 Core 只读投影）。 */
    contextLine() {
      if (!getConfig().mood.enabled) return ''
      const s = load()
      const eff = effective()
      const label = moodLabel(eff.value)
      const style = MOOD_STYLE[label]
      if (!style) return ''
      const projection = eff.offset <= -10
        ? '另外你身体/精神上有点累，或者心里有点烦，别硬撑，话可以再少一点。'
        : ''
      return `（你现在${label}${s.reason ? '，因为' + s.reason : ''}。这会自然地影响你说话：${style}。${projection}不用说出来自己心情如何。）`
    },
  }
}

// ---------------- 主动搭话 ----------------

export function createSpeakUp({ getConfig, hub, log, isMuted, behaviorGate = null, behaviorContext = null, nudgeIntent = null, getMemory = () => null }) {
  const file = () => dataDir('speakup.json')
  const load = () => readJson(file(), () => ({ day: '', count: 0, reserved: 0, nextAt: 0, last: 0 }))
  const save = (s) => writeJson(file(), s)
  let busy = false

  function schedule(s, cfg) {
    const min = cfg.minIntervalMinutes
    const max = cfg.maxIntervalMinutes
    s.nextAt = Date.now() + (min + Math.random() * (max - min)) * 60_000
  }

  // 私聊里的「最近一次来往」：只看和主人的私聊，群里再热闹也不影响她想你
  const lastPrivateAt = () => Math.max(hub.lastOwnerChatAt || 0, hub.lastBotToOwner?.at || 0)

  // 每次换个由头，免得句句都是「在干嘛」
  const ANGLES = [
    '分享一件你今天（编也行，符合你的人设）遇到的小事或想到的东西',
    '接着你们上次聊的话题，问问后来怎么样了',
    '如果下面给出了具体长期记忆锚点，就自然提起那件事；没有锚点不要假装记得',
    '问问对方现在在干嘛、吃了没、累不累',
    '撒个娇或者吐槽一句，说你有点无聊',
    '随手发个表情包或者一句没头没尾的感慨',
    '看看现在几点，按时间说点应景的（早上、饭点、深夜）',
  ]
  const UNANCHORED_RECALL_RE = /(?:我记得你|你还记得|你(?:上次|以前|之前|曾经)|你说过|你提过|你告诉过我|我们(?:上次|之前|以前)|还记得(?:那次|之前|上次|以前)|上次|以前|之前|曾经|还记得)/i
  const ANCHOR_STOP_FRAGMENTS = ['主人', '对方', '朋友', '用户', '某人', '记忆', '事情', '喜欢', '讨厌', '之前', '上次', '曾经', '告诉', '说过', '提过', '觉得', '我们', '你们', '今天', '昨天', '明天', '最近', '现在', '目前', '一个', '一件', '这个', '那个', '已经', '可以', '没有', '因为', '所以', '如果', '然后']
  function mentionsAnchor(anchor, text) {
    const source = String(anchor || '').normalize('NFKC').toLowerCase()
    const target = String(text || '').normalize('NFKC').toLowerCase()
    const words = source.match(/[a-z0-9]{3,}|[\u3400-\u9fff]{2,}/g) || []
    for (const word of words) {
      if (target.includes(word)) return true
      if (!/^[\u3400-\u9fff]+$/.test(word)) continue
      for (let size = Math.min(4, word.length); size >= 2; size--) {
        for (let i = 0; i + size <= word.length; i++) {
          const part = word.slice(i, i + size)
          if (!ANCHOR_STOP_FRAGMENTS.some((stop) => part.includes(stop)) && target.includes(part)) return true
        }
      }
    }
    return false
  }

  async function fire(reason = '定时', { nudge = false, reservationId = null, promptOverride = '' } = {}) {
    if (busy) return { ok: false, reason: '主动搭话仍在进行中' }
    const cfg = getConfig()
    const owner = cfg.ownerName || '主人'
    const idle = Math.round((Date.now() - lastPrivateAt()) / 60000)

    if (hub.canaryProactiveBlocked?.('owner-private') || typeof hub.deliverProactive !== 'function') {
      if (reservationId) behaviorGate?.commitAct({ reservationId, source: 'speakup', success: false, error: '主动表达未开放' })
      log.info?.('[CanaryOutboundGate] BLOCKED 主动搭话: CANARY_PROACTIVE_OUTBOUND_FORBIDDEN')
      return { ok: false, reason: 'CANARY_PROACTIVE_OUTBOUND_FORBIDDEN' }
    }

    busy = true
    let gateResId = reservationId
    try {
      let mentalSnapshot = null
      if (behaviorContext) {
        try { mentalSnapshot = await behaviorContext.snapshot() } catch {}
      }

      if (mentalSnapshot && !nudge && reason !== '手动') {
        const rec = mentalSnapshot.recommendation
        if (rec && rec.action === 'NO_ACTION') {
          if (gateResId) behaviorGate?.commitAct({ reservationId: gateResId, source: 'speakup', success: false, error: rec.reason })
          log.info?.(`[SpeakUp] 心智推荐静默: ${rec.reason}`)
          return { ok: false, reason: rec.reason }
        }
      }

      let customAngle = ANGLES[Math.floor(Math.random() * ANGLES.length)]
      if (mentalSnapshot?.recommendation) {
        const rec = mentalSnapshot.recommendation
        if (rec.action === 'DRAFT_SHARE' && rec.topic) {
          customAngle = `提一提你最近写的生活轨笔记【${rec.topic}】，问问主人的看法`
        } else if (rec.action === 'PACT_CHECK' && rec.topic) {
          customAngle = `想起之前关于【${rec.topic}】的约定，关心一下`
        } else if (rec.topic) {
          customAngle = `聊聊你最近感兴趣的【${rec.topic}】`
        }
      }
      let memoryAnchor = ''
      if (!nudge && !promptOverride) {
        const rec = mentalSnapshot?.recommendation
        const query = String(hub.lastOwnerPrivateText || '').trim() || String(rec?.topic || '').trim()
        let memory = null
        try { memory = getMemory() } catch (error) { log.debug?.('主动搭话记忆模块不可用:', error.message) }
        if (query && typeof memory?.recall === 'function') {
          try {
            const hits = await memory.recall(query.slice(0, 160), {
              chat: { chatId: `private:${cfg.ownerQQ}`, kind: 'private', userId: String(cfg.ownerQQ) },
              about: String(cfg.ownerQQ),
              limit: 1,
              where: '主动搭话寻找具体话题',
            })
            const hit = Array.isArray(hits) ? hits.find((item) => item) : null
            const candidate = String((hit?.it || hit)?.text || (hit?.it || hit)?.content || '').trim()
            if (candidate && !['主人', '对方', '朋友', '用户', '某人', '记忆', '事情'].includes(candidate)) {
              memoryAnchor = candidate.slice(0, 300)
              customAngle = '自然提起下面这条长期记忆锚点里的具体事情，问问近况或表达关心'
            }
          } catch (error) {
            log.debug?.('主动搭话记忆锚点检索失败:', error.message)
          }
        }
      }
      const toneHint = mentalSnapshot?.recommendation?.tone ? `（语气参考：${mentalSnapshot.recommendation.tone}）` : ''
      const evidenceLines = []
      if (!nudge && !promptOverride) {
        if (hub.lastOwnerPrivateText) evidenceLines.push(`最近真实私聊内容：${String(hub.lastOwnerPrivateText).slice(-300)}`)
        const rec = mentalSnapshot?.recommendation
        if (rec?.topic && ['DRAFT_SHARE', 'PACT_CHECK'].includes(rec.action)) evidenceLines.push(`当前具体事项：${String(rec.topic).slice(0, 200)}`)
        if (memoryAnchor) evidenceLines.push(`长期记忆锚点原文：${memoryAnchor}`)
      }
      const evidenceBlock = evidenceLines.length ? `\n可依据的真实上下文：\n${evidenceLines.join('\n')}\n` : ''
      const prompt = promptOverride || (nudge
        ? `【系统提醒，不是${owner}说的话】你刚才跟${owner}说「${String(hub.lastBotToOwner?.text || '').slice(-60)}」，${owner}已经 ${idle} 分钟没回了。可以轻轻追一句（比如「人呢」「睡着啦？」，或者换个话题），别催、别抱怨；觉得${owner}在忙就只回 [沉默]。`
        : `【系统提醒，不是${owner}说的话】你已经 ${idle > 600 ? '很久' : idle + ' 分钟'}没和${owner}私聊了，想主动找${owner}说点什么。这次的由头可以是：${customAngle}。${evidenceBlock}只能依据上面明确给出的真实内容接话题；如果提起记忆里的事，必须自然说到那条锚点里的具体主题，不许编造经历、约定或偏好，也不要说空泛的“我记得你”。没有可靠依据就不要走回忆式搭话，换别的由头或只回 [沉默]。用你自己的口气，一两句就好，别用模板、别解释为什么来找${toneHint}；实在不想说就只回 [沉默]。`)
      log.info(`主动搭话（${reason}）`)

      if (behaviorGate && !gateResId) {
        const check = behaviorGate.canAct({
          source: 'speakup',
          type: 'speakup',
          force: false,
          endocrine: mentalSnapshot?.mental,
          chatId: `private:${cfg.ownerQQ}`,
        })
        if (!check.allowed) {
          log.info?.(`[BehaviorGate] 主动搭话被拦截：${check.reason}`)
          return { ok: false, reason: check.reason }
        }
        gateResId = check.reservationId
      }

      const raw = await hub.runSystemTurn('speakup', '主动搭话', prompt, { noTools: true })
      const text = String(raw || '').replace(/\|\|\|/g, ' ').trim()
      if (!text || /^[【\[]?沉默[】\]]?$/.test(text)) {
        if (gateResId) behaviorGate?.commitAct({ reservationId: gateResId, source: 'speakup', success: false, error: '模型选择沉默' })
        return { ok: false, reason: '模型选择沉默' }
      }
      if (!nudge && !promptOverride) {
        const rec = mentalSnapshot?.recommendation
        const recallAnchor = memoryAnchor || (['DRAFT_SHARE', 'PACT_CHECK'].includes(rec?.action) ? String(rec?.topic || '') : '')
        const missingAnchor = recallAnchor ? !mentionsAnchor(recallAnchor, text) : UNANCHORED_RECALL_RE.test(text)
        if (missingAnchor) {
          if (gateResId) behaviorGate?.commitAct({ reservationId: gateResId, source: 'speakup', success: false, error: '缺少具体记忆锚点或未提到锚点主题' })
          return { ok: false, reason: '缺少具体记忆锚点或未提到锚点主题，选择沉默' }
        }
      }
      return await hub.deliverProactive(`private:${cfg.ownerQQ}`, text, {
        source: 'speakup',
        reservationId: gateResId,
        endocrine: mentalSnapshot?.mental,
      })
    } catch (error) {
      log.error?.(`主动搭话投递失败：${error.message}`)
      if (gateResId) behaviorGate?.commitAct({ reservationId: gateResId, source: 'speakup', success: false, error: error.message })
      return { ok: false, reason: error.message }
    } finally {
      busy = false
    }
  }

  /** 消费单一意图池里最高优先级的意图；返回是否消费到。 */
  async function consumeIntent() {
    if (!behaviorContext) return false
    let intent = null
    try { intent = behaviorContext.takeIntent?.({ now: Date.now() }) || null } catch (error) {}
    if (!intent) return false
    await fire('追问', {
      nudge: true,
      promptOverride: intent.content,
    }).catch(() => {})
    return true
  }

  async function tick() {
    const cfg = getConfig()
    if (!cfg.enabled) return
    if (isMuted?.(`private:${cfg.ownerQQ}`)) return // 主人在私聊里让她闭嘴了
    const tz = cfg.behaviorGate?.timeZone || 'Asia/Shanghai'
    const h = businessHour(Date.now(), tz)
    const speakCfg = cfg.speakUp || {}
    const awake = h >= (speakCfg.awakeFrom ?? 8) && h < (speakCfg.awakeTo ?? 23)

    // 追问由单一意图池统一产生、消费和投递；消费独立于定时主动搭话开关。
    if (awake && await consumeIntent()) return

    // 本地追问生成器只入池，由主心跳统一消费；重复调用不会重复入池。
    if (awake && nudgeIntent) {
      try { nudgeIntent.maybeEnqueue() } catch (error) {}
      if (await consumeIntent()) return
    }

    const c = cfg.speakUp
    if (!c || !c.enabled) return
    const s = load()
    const today = businessDayKey(Date.now(), tz)
    if (s.day !== today) Object.assign(s, { day: today, count: 0, reserved: 0 })
    if (!s.nextAt) schedule(s, c)
    const idleOk = Date.now() - lastPrivateAt() > c.idleMinutes * 60_000

    // 原子预留与安全配额投递 (WP0)
    const activeReserved = s.reserved || 0
    if (awake && idleOk && (s.count + activeReserved) < c.maxPerDay && Date.now() >= s.nextAt) {
      // 统一行为闸门前置裁决 (WP1)
      let gateRes = null
      if (behaviorGate) {
        let endocrine = null
        if (behaviorContext) {
          try {
            const snap = await behaviorContext.snapshot()
            endocrine = snap?.mental
          } catch {}
        }
        gateRes = behaviorGate.canAct({ source: 'speakup', endocrine })
        if (!gateRes.allowed) {
          log.info?.(`主动搭话被行为闸门暂缓: ${gateRes.reason}`)
          s.nextAt = Date.now() + 5 * 60_000 // 5 分钟后重试
          save(s)
          return
        }
      }

      // 1. 原子预留配额
      s.reserved = activeReserved + 1
      save(s)

      let delivered = false
      let failureReason = ''
      try {
        const res = await fire('定时', { reservationId: gateRes?.reservationId })
        delivered = res?.ok !== false
        failureReason = String(res?.reason || '')
      } catch (err) {
        delivered = false
      }

      // 2. 状态核对与配额结算
      const fresh = load()
      fresh.reserved = Math.max(0, (fresh.reserved || 1) - 1)
      if (delivered) {
        // 明确成功：正式扣减当日配额
        fresh.count++
        fresh.last = Date.now()
        schedule(fresh, c)
      } else {
        // 明确失败：释放预留额度，不增加当日消耗；沉默按正常随机间隔退避，避免无意义重试
        if (failureReason.includes('沉默')) schedule(fresh, c)
        else fresh.nextAt = Date.now() + 5 * 60_000
      }
      save(fresh)
      return
    }
    save(s)
  }

  return { tick, fire, state: load }
}
