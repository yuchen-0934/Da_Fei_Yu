// QQ 里的主人命令：/silent /active 之类，直接在 QQ 上管她。只认主人；在总开关关着时也能用（所以 /on 才有用）。

import { dataDir, readJson, writeJson } from '../core/store.js'
import { isOwner } from './access.js'

/**
 * 解析命令：「/silent 30」→ { name: 'silent', arg: '30' }。不是命令返回 null。支持全角斜杠和中文别名。
 * extra：扩展模块加的命令 [{ name, aliases, desc, run }]，命中时返回 { name, arg, ext }；和内置同名时扩展的优先。
 */
export function parseCommand(text, extra = []) {
  const m = String(text || '').trim().match(/^[/／]\s*([A-Za-z0-9一-龥_-]+)\s*([\s\S]*)$/)
  if (!m) return null
  const word = m[1].toLowerCase()
  for (const c of extra) {
    const names = [c.name, ...(c.aliases || [])].map((x) => String(x).toLowerCase())
    if (names.includes(word)) return { name: c.name, arg: m[2].trim(), ext: c }
    // 中文命令后面直接跟内容：「/天气北京」
    const pre = names.filter((k) => /[一-龥]/.test(k) && word.startsWith(k)).sort((a, b) => b.length - a.length)[0]
    if (pre) return { name: c.name, arg: (m[1].slice(pre.length) + ' ' + m[2]).trim(), ext: c }
  }
  const name = ALIASES[word] || word
  if (COMMANDS[name]) return { name, arg: m[2].trim() }
  // 中文命令后面不加空格直接跟内容：「/记住我不吃香菜」
  const pre = Object.keys(ALIASES).filter((k) => /[一-龥]/.test(k) && word.startsWith(k)).sort((a, b) => b.length - a.length)[0]
  return pre ? { name: ALIASES[pre], arg: (m[1].slice(pre.length) + ' ' + m[2]).trim() } : null
}

const ALIASES = {
  闭嘴: 'silent', 安静: 'silent', 静音: 'silent', shutup: 'silent', mute: 'silent',
  说话: 'active', 醒醒: 'active', 解除静音: 'active', unmute: 'active',
  少说: 'quiet', 话少: 'quiet',
  多说: 'chatty', 话多: 'chatty',
  正常: 'normal',
  模型: 'model', 换模型: 'model',
  唱: 'sing', 点歌: 'sing', 翻唱: 'sing',
  状态: 'status', 心情: 'mood', 日记: 'diary', 记住: 'remember', 记一下: 'remember',
  重开: 'reset', 开机: 'on', 关机: 'off', 帮助: 'help', 命令: 'help', h: 'help',
  提案: 'proposals', 待审: 'proposals', 候选: 'proposals',
  审批: 'approve', 通过: 'approve',
  合并: 'merge',
  保留: 'keep',
  拒绝: 'reject', 否决: 'reject',
  双轨: 'track', 轨道: 'track', 任务: 'track',
  草稿: 'drafts', 草稿箱: 'drafts',
  预算: 'budget', 推理预算: 'budget',
  解锁预算: 'unlock-budget', 恢复预算: 'unlock-budget',
}

const COMMANDS = {
  help: '看这份命令列表',
  budget: '查看当前 DeepSeek 推理预算与硬熔断状态',
  'unlock-budget': '人工解除推理预算只读静默模式',
  silent: '在这里闭嘴（可带分钟数，如 /silent 30；不带就一直到 /active）',
  active: '解除闭嘴；在群里还会接着参与话题一会儿',
  quiet: '这个群里只在被叫到时说话，不插话',
  chatty: '这个群里话多一点，更爱插话',
  normal: '这个群恢复默认的插话频率',
  model: '看或换她用的模型：/model 看列表，/model 2 或 /model 名字 换，/model 默认 跟随 DSH',
  sing: '让她翻唱一首：/sing 小幸运 田馥甄；后面加 +12 / -3 之类可以变调（原唱是男声一般 +12）',
  status: '看她现在的状态',
  mood: '看她现在的心情',
  diary: '马上写一篇空间日记',
  remember: '让她记住一件事，如 /remember 我不吃香菜',
  forget: '主人私聊确认遗忘一条记忆，如 /forget <ID>',
  'forget-status': '查看尚未完成的遗忘请求，如 /forget-status',
  'forget-cancel': '主人私聊显式取消一条删除请求，如 /forget-cancel <eventId>',
  'forget-retry': '重试尚未完成的删除请求，如 /forget-retry <eventId>；不带 ID 时只恢复遗忘类事件',
  proposals: '查看待审批认知提案列表，如 /proposals',
  proposal: '查看某条提案详情与关联证据，如 /proposal <ID>',
  approve: '审批通过提案沉淀为 L3 长期记忆，如 /approve <ID>',
  merge: '合并新证据到既有长期记忆，如 /merge <ID> <目标ID>',
  keep: '仅保留经历流水不提升为长期认知，如 /keep <ID>',
  reject: '拒绝并作废提案，如 /reject <ID> [原因]',
  track: '双轨自主任务调度与查看：/track 查看状态；/track task <标题> <目标>；/track pause 暂停；/track resume 恢复；/track cancel 取消',
  drafts: '查看大肥鱼待审批的自主探索草稿：/drafts',
  draft: '审批草稿：/draft approve <ID> 或 /draft reject <ID> [理由]',
  reset: '这个聊天重新开始（旧的对话在 DSH 侧栏里还能找回）',
  on: '打开总开关',
  off: '关掉总开关（之后除了命令什么都不回）',
}

export const commandList = (extra = []) => [
  ...Object.entries(COMMANDS).map(([name, desc]) => ({ name, desc, aliases: Object.keys(ALIASES).filter((k) => ALIASES[k] === name && /[一-龥]/.test(k)) })),
  ...extra.map((c) => ({ name: c.name, desc: c.desc || '', aliases: c.aliases || [], module: c.module || '' })),
]

export function helpText(extra = []) {
  return '主人命令（也可以用中文，如 /闭嘴 /说话）：\n' + Object.entries(COMMANDS).map(([k, v]) => `/${k}  ${v}`).join('\n')
    + (extra.length ? '\n扩展模块加的：\n' + extra.map((c) => `/${c.name}  ${c.desc || ''}`).join('\n') : '')
}

/** 每个聊天的闭嘴状态：chatId → 到什么时候（毫秒，Infinity 写成 0 表示一直）。 */
export function createMutes() {
  const file = () => dataDir('mutes.json')
  const load = () => readJson(file(), {})
  return {
    muted(chatId, now = Date.now()) {
      const m = load()
      if (!(chatId in m)) return false
      if (m[chatId] === 0 || m[chatId] > now) return true
      delete m[chatId]
      writeJson(file(), m)
      return false
    },
    set(chatId, minutes) {
      const m = load()
      m[chatId] = minutes > 0 ? Date.now() + minutes * 60_000 : 0
      writeJson(file(), m)
    },
    clear(chatId) {
      const m = load()
      delete m[chatId]
      writeJson(file(), m)
    },
    until: (chatId) => load()[chatId],
  }
}

/**
 * 执行命令，返回要回给主人的话。
 * @param {object} deps { getConfig, setConfig, mutes, hub, mood, memory, qzone, onebot }
 */
export async function runCommand(cmd, msg, deps) {
  const { getConfig, setConfig, updateCoreConfig, mutes, hub, mood, memory, qzone } = deps
  const cfg = getConfig()
  const inGroup = msg.kind === 'group'
  const here = inGroup ? '这个群' : '这里'
  const ownerRequired = new Set(['quiet', 'chatty', 'normal', 'model', 'on', 'off'])
  if (ownerRequired.has(cmd.name) && cfg.ownerQQ && String(msg.userId || '') !== String(cfg.ownerQQ)) {
    return '只有主人才能修改配置哦'
  }
  const setGroup = async (patch) => {
    if (typeof updateCoreConfig === 'function') {
      return updateCoreConfig((latestCfg) => {
        const overrides = { ...(latestCfg.group?.overrides || {}) }
        if (patch === null) delete overrides[msg.groupId]
        else overrides[msg.groupId] = { ...(overrides[msg.groupId] || {}), ...patch }
        return { group: { overrides } }
      })
    }
    const overrides = { ...(cfg.group.overrides || {}) }
    if (patch === null) delete overrides[msg.groupId]
    else overrides[msg.groupId] = { ...(overrides[msg.groupId] || {}), ...patch }
    setConfig({ ...cfg, group: { ...cfg.group, overrides } })
    return { ok: true }
  }
  switch (cmd.name) {
    case 'help':
      return helpText(deps.extraCommands || [])
    case 'silent': {
      const min = Math.max(0, Math.min(7 * 24 * 60, Number.parseInt(cmd.arg, 10) || 0))
      mutes.set(msg.chatId, min)
      mood?.nudge?.(-6, '主人让她闭嘴') // 有点委屈
      if (inGroup) hub.leaveTopic?.(msg.groupId)
      return min ? `好，我在${here}安静 ${min} 分钟` : `好，我在${here}先不说话了，想我了发 /active`
    }
    case 'active':
      mutes.clear(msg.chatId)
      mood?.nudge?.(4, '主人让她回来说话')
      if (inGroup) hub.joinTopic?.(msg.groupId)
      return inGroup ? '我回来啦' : '在呢'
    case 'quiet': {
      if (!inGroup) return '这个命令要在群里用'
      const res = await setGroup({ interjectChance: 0 })
      if (!res?.ok) return `设置失败：${res?.message || 'Core 不可用'}`
      return '好，这个群里没人叫我我就不插话'
    }
    case 'chatty': {
      if (!inGroup) return '这个命令要在群里用'
      const res = await setGroup({ interjectChance: 0.4, minRelevance: 0.1 })
      if (!res?.ok) return `设置失败：${res?.message || 'Core 不可用'}`
      return '好耶，那我在这个群多说两句'
    }
    case 'normal': {
      if (!inGroup) return '这个命令要在群里用'
      const res = await setGroup(null)
      if (!res?.ok) return `设置失败：${res?.message || 'Core 不可用'}`
      return '好，按平常的样子来'
    }
    case 'status': {
      const st = hub.stats()
      const mu = mutes.until(msg.chatId)
      const lines = [
        `总开关：${cfg.enabled ? '开' : '关'}${cfg.dryRun ? '（试运行，不真发）' : ''}`,
        ...(mood ? [`心情：${mood.label()}`] : []),
        `今天：收到 ${st.received} 条，发出 ${st.sent} 条`,
        `${here}：${mu === undefined ? '正常说话' : mu === 0 ? '闭嘴中' : '闭嘴到 ' + new Date(mu).toLocaleTimeString().slice(0, 5)}`,
      ]
      if (inGroup) {
        const o = (cfg.group.overrides || {})[msg.groupId] || {}
        lines.push(`插话：${o.interjectChance === 0 ? '不插话' : o.interjectChance >= 0.4 ? '话多' : '默认'}`)
      }
      return lines.join('\n')
    }
    case 'budget': {
      const cb = hub?.circuitBreakers
      if (!cb?.budgetLedger) return '推理预算模块未就绪'
      const b = cb.budgetLedger.getUsage()
      return [
        '【DeepSeek 推理预算状态】',
        `• 运行模式: ${b.isReadOnlyMode ? '🚨 只读静默模式 (硬熔断)' : '🟢 正常运行'}`,
        ...(b.circuitBrokenReason ? [`• 熔断原因: ${b.circuitBrokenReason}`] : []),
        `• 10分钟消耗: ${b.rolling10m.toLocaleString()} / 100,000 tokens`,
        `• 24小时消耗: ${b.rolling24h.toLocaleString()} / 800,000 tokens`,
        `• 在途预留: ${b.activeReservations.toLocaleString()} tokens`,
      ].join('\n')
    }
    case 'unlock-budget': {
      const cb = hub?.circuitBreakers
      if (!cb?.budgetLedger) return '推理预算模块未就绪'
      cb.budgetLedger.manualUnlock('owner')
      return '【DeepSeek 推理预算】已人工解除只读静默模式，恢复正常推理。'
    }
    case 'model': {
      const list = deps.listModels ? await deps.listModels() : []
      const cur = cfg.model.provider && cfg.model.model ? cfg.model : null
      const label = (m) => (m.name && m.name !== m.model ? `${m.name}（${m.model}）` : m.model)
      if (!cmd.arg) {
        const def = deps.defaultModel?.()
        const head = cur ? `现在用的：${cur.model}` : `现在跟随 DSH 默认${def ? '：' + def.model : ''}`
        if (!list.length) return head + '\n（拿不到模型列表）'
        return head + '\n' + list.slice(0, 20).map((m, i) => `${i + 1}. ${label(m)}${cur && m.provider === cur.provider && m.model === cur.model ? '  ← 当前' : ''}`).join('\n') + '\n发 /model 序号 换，/model 默认 跟随 DSH'
      }
      if (/^(默认|default|auto|跟随)$/i.test(cmd.arg)) {
        if (typeof updateCoreConfig === 'function') {
          const res = await updateCoreConfig({ model: { provider: '', model: '' } })
          if (!res?.ok) return `切换失败：${res?.message || 'Core 不可用'}`
        } else {
          setConfig({ ...cfg, model: { ...cfg.model, provider: '', model: '' } })
        }
        return '好，换回跟随 DSH 的默认模型，下一句起生效'
      }
      const n = Number.parseInt(cmd.arg, 10)
      const q = cmd.arg.toLowerCase()
      const hit = String(n) === cmd.arg ? list[n - 1]
        : list.find((m) => m.model.toLowerCase() === q || String(m.name).toLowerCase() === q) || list.find((m) => m.model.toLowerCase().includes(q) || String(m.name).toLowerCase().includes(q))
      if (!hit) return `没找到「${cmd.arg}」这个模型，发 /model 看列表`
      if (typeof updateCoreConfig === 'function') {
        const res = await updateCoreConfig({ model: { provider: hit.provider, model: hit.model } })
        if (!res?.ok) return `切换失败：${res?.message || 'Core 不可用'}`
      } else {
        setConfig({ ...cfg, model: { ...cfg.model, provider: hit.provider, model: hit.model } })
      }
      return `好，换成 ${label(hit)} 了，下一句起生效`
    }
    case 'sing': {
      if (!deps.song) return '翻唱功能不可用'
      // 末尾的 +12 / -3 是变调
      const m = cmd.arg.match(/^(.*?)\s+([+-]\d{1,2})$/)
      const name = (m ? m[1] : cmd.arg).trim()
      if (!name) return '唱哪首？比如 /sing 小幸运 田馥甄'
      return deps.song.request({ song: name, pitch: m ? Number(m[2]) : undefined, chatId: msg.chatId }).message
    }
    case 'mood':
      return mood ? `现在${mood.label()}` : '心情模块关着'
    case 'diary': {
      if (!qzone) return '空间日记没开'
      const r = await qzone.writeDiary()
      return r.ok ? (r.dryRun ? '写好了，不过现在是试运行，没真发' : '写好发出去啦，去空间看看') : '没写成：' + (r.message || '不知道为啥')
    }
    case 'remember': {
      if (!memory) return '记忆模块关着'
      if (!cmd.arg) return '要我记住什么呀？比如 /remember 我不吃香菜'
      const isOwnerSender = isOwner(cfg, msg.userId)
      const r = await memory.add({
        text: cmd.arg,
        aboutName: isOwnerSender ? (cfg.ownerName || '主人') : (msg.nickname || msg.userId || ''),
        about: isOwnerSender ? cfg.ownerQQ : msg.userId,
        importance: 0.8,
        source: 'panel',
        chatId: msg.chatId,
        isOwnerExplicit: isOwnerSender && !inGroup,
        chat: {
          kind: inGroup ? 'group' : 'private',
          userId: msg.userId,
          groupId: msg.groupId || null,
          chatId: msg.chatId,
        },
      })

      if (!r || !r.ok || r.state === 'FAILED') {
        if (r?.error === 'CONFLICT_REJECTED') {
          return '这与我已知的信息冲突，已为你生成核实问询（暂未写入）'
        }
        if (r?.error === 'PERMISSION_DENIED' || r?.error === 'FORBIDDEN') {
          return `没有权限记录该记忆：${r.message || '受安全规则限制'}`
        }
        return '没记上：' + (r?.message || r?.error || '记忆服务响应异常')
      }

      if (r.queued || r.state === 'PERSISTED_LOCAL' || r.syncState === 'SYNC_PENDING') {
        return '已保存到本地待同步队列，仍在等待 Core 确认。'
      }

      // 根据真实写入状态区分语义回执 (M3)
      if (r.status === 'auto_confirmed') {
        if (r.merged) {
          return '已记下：该事实已存在，已为你合并补充证据 📎'
        }
        return '记住了！已直接写入长期记忆 ⭐'
      }
      if (r.status === 'pending') {
        if (r.hasConflict || r.inquiryId) {
          return `这件事与已有记忆存在差异，已创建待核实提案（ID: ${String(r.id || '').slice(0, 8)}），稍后请查阅问询 ⚠️`
        }
        return `已收到并生成待审提案（ID: ${String(r.id || '').slice(0, 8)}），输入 /proposals 即可查看与裁决 📝`
      }
      if (r.status === 'kept_episode_only') {
        return '已作为近期日常经历记下（未提升为长期核心记忆）'
      }
      if (r.status === 'merged_evidence') {
        return '已记下：新证据已合并至既有记忆中'
      }

      if (r.status === 'downgraded_l1_vent') return '已作为近期经历保留，未写入长期记忆。'
      if (r.status === 'deduped') return 'Core 已识别重复提交，本次未新增记忆。'
      if (r.message === '✓' && r.id) return '已保存在本地记忆库。'
      return 'Core 尚未返回可确认的记忆状态。'
    }
    case 'forget': {
      if (inGroup || msg.kind !== 'private' || !isOwner(cfg, msg.userId)) return '遗忘只接受主人私聊。'
      const id = String(cmd.arg || '').trim()
      if (!id || /\s/.test(id)) return '请输入单个记忆 ID，例如 /forget <ID>。'
      if (!memory?.forget) return '当前记忆服务未提供主人遗忘入口。'
      const result = await memory.forget(id, msg)
      if (result?.error === 'FORGET_LOCAL_PERSIST_FAILED') {
        return '遗忘请求未能完整保存。当前进程仍会屏蔽相关记忆，重启后的本地屏障未获确认。'
      }
      if (result?.queued) {
        const degraded = result.barrier?.degraded
        return degraded
          ? '遗忘请求已登记（本地屏障已生效）。Core 当前不可达，删除尚未真正完成，我会继续重试并通知你结果。'
          : '遗忘请求已登记，隐私屏障已生效；Core 确认墓碑后我会告诉你。'
      }
      if (result?.ok && result.receipt?.tombstoneId) return 'Core 已确认遗忘。'
      return 'Core 尚未确认遗忘。'
    }
    case 'forget-status': {
      if (inGroup || msg.kind !== 'private' || !isOwner(cfg, msg.userId)) return '删除状态只接受主人私聊。'
      if (!memory?.pendingForgets) return '当前记忆服务未提供删除状态查询。'
      const st = await memory.pendingForgets()
      const local = st?.localEventIds || []
      const core = st?.core?.pending || []
      if (!local.length && !core.length) return '当前没有未完成的遗忘请求。'
      const lines = ['🔒 【未完成的遗忘请求】隐私屏障生效中：']
      for (const e of core.slice(0, 10)) {
        lines.push(`· ${e.eventId} → ${e.targetId}（Core ${e.state}${e.degraded ? ' / 需人工重试' : ''}${e.attempts ? ' / 尝试 ' + e.attempts : ''}）`)
      }
      for (const id of local.slice(0, 10)) {
        if (!core.some((e) => e.eventId === id)) lines.push(`· ${id}（本地待同步）`)
      }
      lines.push('\n取消删除需主人显式授权：/forget-cancel <eventId>')
      lines.push('重试投递：/forget-retry [eventId]')
      return lines.join('\n')
    }
    case 'forget-cancel': {
      if (inGroup || msg.kind !== 'private' || !isOwner(cfg, msg.userId)) return '取消删除只接受主人私聊。'
      const eventId = String(cmd.arg || '').trim()
      if (!eventId) return '请提供要取消的删除事件 ID：/forget-cancel <eventId>'
      if (!memory?.cancelForget) return '当前记忆服务未提供取消删除入口。'
      const r = await memory.cancelForget(eventId, msg, '主人私聊显式取消')
      return r?.ok ? `已取消删除请求 ${eventId}，隐私屏障随之解除。` : `取消失败：${r?.error || '未知原因'}`
    }
    case 'forget-retry': {
      if (inGroup || msg.kind !== 'private' || !isOwner(cfg, msg.userId)) return '重试删除只接受主人私聊。'
      if (!memory?.retryForget) return '当前记忆服务未提供删除重试入口。'
      const eventId = String(cmd.arg || '').trim()
      if (eventId && /\s/.test(eventId)) return '一次只能重试一个删除事件：/forget-retry <eventId>'
      const r = await memory.retryForget(eventId)
      if (!r) return '重试失败：删除服务没有返回结果，隐私屏障保持，删除尚未完成。'
      if (r.error === 'NOT_FOUND') return `NOT_FOUND：没有找到 eventId 为 ${eventId || '（空）'} 的删除请求或墓碑回执，本次未改变任何状态。`
      if (r.error === 'CANCELLED') return `该删除请求 ${eventId} 已被主人取消，不再重试；隐私屏障已随之解除。`
      if (r.error === 'CORE_UNAVAILABLE') return 'Core 暂时不可达，无法核对这条 eventId 是否存在；本地没有对应删除事件，隐私屏障保持，删除尚未完成。'
      if (r.error === 'OUTBOX_UNLOCK_FAILED') {
        const reset = r.coreReset != null ? `Core 重置计数已清零（${r.coreReset} 条）` : 'Core 未确认重置'
        return `重试失败：Core 已响应（${reset}），但本地 Outbox 解锁写入失败，隐私屏障保持，删除尚未完成；磁盘恢复后可用同一 eventId 安全重试。`
      }
      if (r.error === 'LOCAL_EVENT_MISSING') return '重试失败：Core 仍记录该删除未完成，但本地已没有原始 Outbox 事件，无法安全重投；隐私屏障保持，请人工核对。'
      if (r.ok === false) return `重试失败：${r.error || '未知原因'}，隐私屏障保持，删除尚未完成。`
      if (r.alreadyConfirmed) return `该删除此前已经完成（墓碑回执 ${r.tombstoneId || '已确认'}），无需再重试。`
      if (r.confirmed && r.newlyConfirmed) return `已核对 Core 真实状态与匹配墓碑，该删除完成（tombstone ${r.tombstoneId || '已确认'}）。`

      // M1-006 / F-1：重置只恢复重试资格，**不等于**投递，更不等于删除完成。
      // 反馈必须区分：重置计数 → 重新排队 → 本次投递 → 匹配墓碑回执。
      const parts = []
      if (r.coreOk === false) parts.push('Core 暂时不可达，已恢复本地重试资格，等它恢复后自动补投')
      else if (r.coreReset != null) parts.push(`Core 重试计数已清零（${r.coreReset} 条）`)
      if (r.outboxReset > 0) parts.push(`本地已解除隔离并重新排队 ${r.outboxReset} 条${eventId ? '' : '遗忘事件'}`)
      else if (eventId) parts.push('该 eventId 当前不在本地隔离队列中')
      else parts.push('本地没有处于隔离状态的删除（遗忘事件）')

      // 立即补投一次（复用既有 tick → flushOutbox），让“重置”变成真实投递尝试
      let flush = null
      if (r.coreOk !== false && typeof memory.tick === 'function') {
        flush = await Promise.resolve().then(() => memory.tick()).catch(() => null)
      }
      // 只接受**与目标 eventId 匹配**的墓碑回执；全队列 ack 汇总不能作为单条删除完成的证据。
      const receipts = Array.isArray(flush?.receipts) ? flush.receipts : []
      if (flush && (flush.acked || 0) > 0) parts.push(`本次投递 ack ${flush.acked || 0} 条（全队列）`)
      let pending = null
      if (typeof memory.pendingForgets === 'function') {
        const st = await Promise.resolve().then(() => memory.pendingForgets()).catch(() => null)
        if (st && Array.isArray(st.localEventIds)) pending = st.localEventIds
      }
      if (eventId) {
        const receipt = receipts.find((x) => x && x.eventId === eventId)
        if (receipt) parts.push(`已收到匹配墓碑确认，该删除完成（tombstone ${receipt.tombstoneId}）`)
        else if (pending && pending.includes(eventId)) parts.push('尚未收到该 eventId 的匹配墓碑回执，隐私屏障保持，删除尚未完成')
        else if (r.outboxReset > 0) parts.push('本地队列已无该事件，但未收到匹配墓碑回执，不能确认删除完成；隐私屏障状态请用 /forget-status 核对')
        else parts.push('未发生新的投递，也未收到匹配墓碑回执，删除尚未确认')
      } else {
        if (receipts.length) parts.push(`本次收到 ${receipts.length} 条匹配墓碑回执`)
        if (pending && pending.length) parts.push(`仍有 ${pending.length} 条未完成，隐私屏障保持`)
        else if (receipts.length) parts.push('本次确认的遗忘事件已全部完成')
        else if (r.outboxReset > 0) parts.push('已重新排队但尚未收到匹配墓碑回执，不能确认删除完成')
        else parts.push('尚未收到墓碑确认（未匹配到回执），删除尚未确认')
      }
      return parts.join('；') + '。'
    }
    case 'proposals': {
      if (inGroup) return '审批命令只能在私聊里发给我哦'
      if (!isOwner(cfg, msg.userId)) return '只有主人才能审批记忆提案哦'
      if (!memory?.listProposals) return '记忆服务未启用提案功能'
      const reqStatus = (cmd.arg && cmd.arg.trim()) ? cmd.arg.trim() : 'pending'
      const res = await memory.listProposals({ status: reqStatus, userId: msg.userId })
      const list = res?.proposals || []
      if (!list.length) {
        return reqStatus === 'expired'
          ? '目前没有已过期的认知提案~'
          : '目前没有待审批的认知提案~ （输入 /proposals expired 可查看已过期提案）'
      }
      const title = reqStatus === 'expired'
        ? `📋 已过期认知提案（共 ${list.length} 条，仍支持主人补裁）：`
        : `📋 待审批认知提案（共 ${list.length} 条）：`
      const lines = [title]
      for (let i = 0; i < Math.min(list.length, 10); i++) {
        const p = list[i]
        const ageDays = p.created_at ? Math.floor((Date.now() - p.created_at) / 86400000) : 0
        const expireTag = (p.status === 'pending' && ageDays >= 12) ? ' [⚠️即将过期]' : (p.status === 'expired' ? ' [已过期·可补裁]' : '')
        lines.push(`${i + 1}. [${p.id}] (${p.layer}/${p.kind}) ${p.text}${expireTag}`)
      }
      lines.push('\n💡 输入 /proposal ID 查看详情与证据；输入 /approve ID 通过；/reject ID 拒绝')
      return lines.join('\n')
    }
    case 'proposal': {
      if (inGroup) return '审批命令只能在私聊里发给我哦'
      if (!isOwner(cfg, msg.userId)) return '只有主人才能查看记忆提案哦'
      if (!cmd.arg) return '请指定提案 ID，例如：/proposal prop_ref_xxx'
      if (!memory?.getProposalDetail) return '记忆服务未启用提案功能'
      const res = await memory.getProposalDetail({ id: cmd.arg, userId: msg.userId })
      if (!res?.ok || !res?.proposal) return `未找到提案 ${cmd.arg} 或已被处理`
      const p = res.proposal
      const pl = p.payload || {}
      const evLines = (p.linkedEpisodes || []).map(e => `  - [ep#${e.id || e.seq}] ${e.text}`).join('\n') || '  （无直接文本证据）'
      return [
        `🔍 提案详情 [${p.id}]`,
        `【陈述】${pl.text || '（空）'}`,
        `【属性】层级: ${p.layer} | 类型: ${p.kind} | 维度: ${pl.dimension || 'world'} | 重要性: ${pl.importance ?? 0.5}`,
        `【人物】${pl.aboutName || '大肥鱼'} (${pl.about || '全局'}) | 标签: ${(pl.tags || []).join('、') || '无'}`,
        `【可见性】${p.visibility || 'PUBLIC'} | 状态: ${p.status}`,
        `【关联经历证据】\n${evLines}`,
        `\n👉 裁决命令：\n/approve ${p.id} （沉淀为 L3 长期记忆）\n/merge ${p.id} <目标记忆ID> （合并至既有记忆）\n/keep ${p.id} （仅留经历不升级）\n/reject ${p.id} [原因] （拒绝提案）`
      ].join('\n')
    }
    case 'approve': {
      if (inGroup) return '审批命令只能在私聊里发给我哦'
      if (!isOwner(cfg, msg.userId)) return '只有主人才能审批记忆提案哦'
      if (!cmd.arg) return '请指定提案 ID，例如：/approve prop_ref_xxx'
      if (!memory?.confirmProposal) return '记忆服务未启用审批功能'
      const pid = cmd.arg.split(/\s+/)[0]
      const res = await memory.confirmProposal({ id: pid, decision: 'APPROVE_NEW' })
      if (!res?.ok) return `审批失败：${res?.error || res?.message || '未知错误'}`
      mood?.nudge?.(6, '主人批准了她的新认知')
      return `好耶！已将提案 [${pid}] 正式确认并沉淀为 L3 长期记忆（记忆 ID: ${res.memoryId}）✨`
    }
    case 'merge': {
      if (inGroup) return '审批命令只能在私聊里发给我哦'
      if (!isOwner(cfg, msg.userId)) return '只有主人才能审批记忆提案哦'
      const parts = cmd.arg.split(/\s+/)
      if (parts.length < 2) return '用法：/merge <提案ID> <目标记忆ID>'
      const [pid, targetId] = parts
      if (!memory?.confirmProposal) return '记忆服务未启用审批功能'
      const res = await memory.confirmProposal({ id: pid, decision: 'MERGE_EVIDENCE', targetMemoryId: targetId })
      if (!res?.ok) return `合并失败：${res?.error || res?.message || '未知错误'}`
      mood?.nudge?.(4, '主人将新证据合并到既有记忆')
      return `已将提案 [${pid}] 的证据并入既有长期记忆 [${targetId}] 📝`
    }
    case 'keep': {
      if (inGroup) return '审批命令只能在私聊里发给我哦'
      if (!isOwner(cfg, msg.userId)) return '只有主人才能审批记忆提案哦'
      if (!cmd.arg) return '请指定提案 ID，例如：/keep prop_ref_xxx'
      const pid = cmd.arg.split(/\s+/)[0]
      if (!memory?.confirmProposal) return '记忆服务未启用审批功能'
      const res = await memory.confirmProposal({ id: pid, decision: 'KEEP_EPISODE_ONLY' })
      if (!res?.ok) return `处理失败：${res?.error || res?.message || '未知错误'}`
      return `好，已将提案 [${pid}] 转为仅保留经历流水（不作为长期核心认知）📚`
    }
    case 'reject': {
      if (inGroup) return '审批命令只能在私聊里发给我哦'
      if (!isOwner(cfg, msg.userId)) return '只有主人才能审批记忆提案哦'
      const parts = cmd.arg.split(/\s+/)
      const pid = parts[0]
      const reason = parts.slice(1).join(' ') || '主人在私聊中拒绝'
      if (!pid) return '请指定提案 ID，例如：/reject prop_ref_xxx 理由'
      if (!memory?.confirmProposal) return '记忆服务未启用审批功能'
      const res = await memory.confirmProposal({ id: pid, decision: 'REJECT', reason })
      if (!res?.ok) return `拒绝失败：${res?.error || res?.message || '未知错误'}`
      mood?.nudge?.(-2, '主人拒绝了她的反思提案')
      return `已将提案 [${pid}] 否决，原因记录为：「${reason}」🚫`
    }
    case 'track': {
      if (inGroup) return '任务管理命令只能在私聊里发给我哦'
      if (!isOwner(cfg, msg.userId)) return '只有主人才能管理双轨任务哦'
      return (await memory?.handleTrackCommand?.(cmd.arg, { userId: msg.userId, inGroup })) || '双轨引擎未就绪'
    }
    case 'drafts': {
      if (inGroup) return '草稿命令只能在私聊里发给我哦'
      if (!isOwner(cfg, msg.userId)) return '只有主人才能查看草稿哦'
      return (await memory?.handleDraftsCommand?.(cmd.arg, { userId: msg.userId, inGroup })) || '草稿服务未就绪'
    }
    case 'draft': {
      if (inGroup) return '审批草稿命令只能在私聊里发给我哦'
      if (!isOwner(cfg, msg.userId)) return '只有主人才能审批草稿哦'
      return (await memory?.handleDraftCommand?.(cmd.arg, { userId: msg.userId, inGroup })) || '草稿审批服务未就绪'
    }
    case 'reset':
      hub.resetChat(msg.chatId)
      return '好，我们重新开始'
    case 'on':
      setConfig({ ...cfg, enabled: true })
      return cfg.dryRun ? '总开关打开了（现在是试运行，我说的话只进日志）' : '我上线啦'
    case 'off':
      setConfig({ ...cfg, enabled: false })
      return '好，我先下线了。发 /on 叫我回来'
    default:
      return null
  }
}
