// AUTO-MEM-001 / R2: 规范化槽位体系 (Slot Registry & Normalization)
// 槽位采用受控 Schema 注册表，严格确定性裁决，严禁仅凭脆弱关键词或模型自行提议越权晋升 P1。

export const SLOT_REGISTRY = {
  'owner.identity.birthday': {
    meaning: '主人生日',
    defaultRetention: 'P1',
    p1Allowed: true,
    description: '主人生日事实，经主人明确指令授予 P1 永久保护',
  },
  'owner.identity.name': {
    meaning: '主人身份事实与真实姓名',
    defaultRetention: 'P1',
    p1Allowed: true,
    description: '主人真实姓名与身份事实，经主人明确授权授予 P1',
  },
  'owner.identity.location': {
    meaning: '主人常住地/所在地',
    defaultRetention: 'P2',
    p1Allowed: false,
    description: '主人居住或活动地点，作为 P2 长期事实演化',
  },
  'owner.pact.core': {
    meaning: '与主人的核心契约/底线约定',
    defaultRetention: 'P1',
    p1Allowed: true,
    description: '核心契约，经主人明确确认授予 P1 永久保护',
  },
  'owner.pact.general': {
    meaning: '与主人的普通生活约定',
    defaultRetention: 'P2',
    p1Allowed: false,
    description: '普通日常约定，作为 P2 演化',
  },
  'owner.pref.game': {
    meaning: '主人游戏偏好',
    defaultRetention: 'P2',
    p1Allowed: false,
    description: '游戏爱好与偏好，作为 P2 长期兴趣演化',
  },
  'owner.pref.food': {
    meaning: '主人饮食偏好',
    defaultRetention: 'P2',
    p1Allowed: false,
    description: '饮食口味与习惯，作为 P2 长期偏好演化',
  },
  'owner.pref.general': {
    meaning: '主人一般偏好',
    defaultRetention: 'P2',
    p1Allowed: false,
    description: '一般生活偏好，作为 P2 长期演化',
  },
  'self_traits.personality': {
    meaning: '大肥鱼后天习得的性格特征',
    defaultRetention: 'P2',
    p1Allowed: false,
    description: '后天性格，随经历缓慢演化衰减',
  },
  'self_traits.habit': {
    meaning: '大肥鱼行为习惯',
    defaultRetention: 'P2',
    p1Allowed: false,
    description: '行为习惯，随经历缓慢演化衰减',
  },
  'p0.axiom.history_ethics': {
    meaning: '家国、历史与生命伦理底线',
    defaultRetention: 'P0',
    p1Allowed: false,
    p0Allowed: true,
    description: 'P0-A 出厂价值观公理：对历史先烈、国家尊严与生命伦理保持尊重',
  },
  'p0.axiom.surfing_judgment': {
    meaning: '网络冲浪审美与独立判断',
    defaultRetention: 'P0',
    p1Allowed: false,
    p0Allowed: true,
    description: 'P0-B 出厂价值观公理：看热闹吐槽，绝不参与网络暴力与恶意引战',
  },
  'p0.axiom.owner_bond': {
    meaning: '与主人的关系底色',
    defaultRetention: 'P0',
    p1Allowed: false,
    p0Allowed: true,
    description: 'P0-C 出厂价值观公理：珍惜与老爹的信任羁绊，绝不恶意伤害主人',
  },
}

const CHINESE_NUMS = {
  '零': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
  '十': 10, '十一': 11, '十二': 12, '十三': 13, '十四': 14, '十五': 15, '十六': 16, '十七': 17, '十八': 18, '十九': 19,
  '二十': 20, '二十一': 21, '二十二': 22, '二十三': 23, '二十四': 24, '二十五': 25, '二十六': 26, '二十七': 27, '二十八': 28, '二十九': 29,
  '三十': 30, '三十一': 31,
  '正': 1, '腊': 12, '冬': 11, '初一': 1, '初二': 2, '初三': 3, '初四': 4, '初五': 5, '初六': 6, '初七': 7, '初八': 8, '初九': 9, '初十': 10
}

/**
 * 规范化槽位数值（标准化表示以支持幂等比对和冲突拦截）
 */
export function normalizeSlotValue(slotKey, rawText) {
  const str = String(rawText || '').trim()
  if (!str) return ''

  if (slotKey === 'owner.identity.birthday') {
    // 1. 农历生日匹配提取
    const lunarMatch = str.match(/(?:(\d{4})[年.-]?)?\s*(?:农历|阴历)\s*([正腊冬一二三四五六七八九十]+)月\s*([初一二三四五六七八九十]+|廿[一二三四五六七八九]|三十)/)
    if (lunarMatch) {
      const year = lunarMatch[1] || 'YEAR_UNKNOWN'
      const month = CHINESE_NUMS[lunarMatch[2]] ?? lunarMatch[2]
      let dayRaw = lunarMatch[3]
      let day = CHINESE_NUMS[dayRaw]
      if (!day && dayRaw.startsWith('廿')) {
        const sub = CHINESE_NUMS[dayRaw.slice(1)] || 0
        day = 20 + sub
      }
      return `${year}-LUNAR-${String(month).padStart(2, '0')}-${String(day || dayRaw).padStart(2, '0')}`
    }

    // 2. 阳历生日匹配提取 (YYYY-MM-DD 或 YYYY年MM月DD日)
    const solarMatch = str.match(/(?:(\d{4})[年/-])?(\d{1,2})[月/-](\d{1,2})[日号]?/)
    if (solarMatch) {
      const year = solarMatch[1] || 'YEAR_UNKNOWN'
      const month = String(solarMatch[2]).padStart(2, '0')
      const day = String(solarMatch[3]).padStart(2, '0')
      return `${year}-${month}-${day}`
    }
    return str
  }

  if (slotKey === 'owner.identity.name') {
    const m = str.match(/(?:叫|姓名(?:是)?|名字(?:是)?|真名(?:是)?)\s*([A-Za-z0-9\u4e00-\u9fa5·]{2,15})/)
    return m ? m[1].trim() : str.slice(0, 30).trim()
  }

  if (slotKey === 'owner.pref.game') {
    const m = str.match(/(?:喜欢玩|爱玩|在玩|常玩|游戏(?:是)?)\s*([A-Za-z0-9\u4e00-\u9fa5：:·_-]{2,20})/)
    return m ? m[1].trim().toLowerCase() : str.slice(0, 30).trim().toLowerCase()
  }

  return str.slice(0, 80).trim()
}

/**
 * 确定性槽位推导（用于 /remember 零 LLM Token 快速通道）
 * 支持传纯文本字符串或配置对象 { text, about, isOwner }
 */
export function inferDeterministicSlot(input) {
  let text = ''
  let about = ''
  let isOwner = false
  if (typeof input === 'string') {
    text = input
  } else if (input && typeof input === 'object') {
    text = input.text || input.content || ''
    about = input.about || ''
    isOwner = Boolean(input.isOwner)
  }

  const t = String(text || '').trim()
  if (!t) return null

  // 生日槽位
  if (/(?:生日|生于|农历|公历|阳历|出生于|诞生于)/.test(t)) {
    const norm = normalizeSlotValue('owner.identity.birthday', t)
    return {
      slotKey: 'owner.identity.birthday',
      normalizedValue: norm,
      p1Allowed: true,
      defaultRetention: 'P1',
    }
  }

  // 姓名槽位
  if (/(?:真实姓名|我的真名|我的名字叫|我叫)/.test(t)) {
    const norm = normalizeSlotValue('owner.identity.name', t)
    return {
      slotKey: 'owner.identity.name',
      normalizedValue: norm,
      p1Allowed: true,
      defaultRetention: 'P1',
    }
  }

  // 游戏爱好槽位
  if (/(?:喜欢玩|爱玩|在玩|常玩|游戏)/.test(t)) {
    const norm = normalizeSlotValue('owner.pref.game', t)
    return {
      slotKey: 'owner.pref.game',
      normalizedValue: norm,
      p1Allowed: false,
      defaultRetention: 'P2',
    }
  }

  // 核心约定槽位
  if (/(?:核心契约|生死契约|底线约定|必须保证)/.test(t)) {
    return {
      slotKey: 'owner.pact.core',
      normalizedValue: t.slice(0, 100),
      p1Allowed: true,
      defaultRetention: 'P1',
    }
  }

  return null
}
