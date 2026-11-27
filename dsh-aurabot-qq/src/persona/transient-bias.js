// 瞬态偏置（L2）—— C10 人格覆写能力在 IDENTITY-ASSEMBLY-001 架构下的唯一规范实现
//
// 背景（AURABOT-M1-REMEDIATION-005 / P1-C）：
//   C10 原 `persona/compiler.js` 同时承担 L0 / L1 / L2 三段人格覆写。
//   R4 复验发现该文件在 R4FIX 冻结后被删除，且 adapter 被替换为
//   AURABOT-IDENTITY-ASSEMBLY-001，导致 **L2 瞬态偏置（心情/目的偏向/严肃语气）
//   在没有任何替代实现的情况下静默消失**（对应的 3 条测试也被一并删除）。
//
// 版本归属（唯一规范）：
//   - L0 不可变底色 + L1 习得性格/人格优先级：由 Core 下发的 identityBlock /
//     personalityPrecedence / personalityBlock 承担（IDENTITY-ASSEMBLY-001），
//     插件不再自行拼接，也不复制 P0；
//   - L2 瞬态偏置（本文件）：只做“本轮生效、不常驻”的语气微调，纯函数、可单测、
//     有预算上限；由 memory-core-adapter 在 identity 块之后注入；
//   - 旧 `persona/compiler.js` 已无调用方，属被替代的重复实现，不再恢复。
//
// 设计约束：
//   - 不读磁盘、不发请求、不落库（纯函数）；
//   - 无任何瞬态输入时返回 ''（绝不无谓污染 prompt）；
//   - 截断顺序：严肃议题 > 心情 > 目的偏向；整段 ≤ total 预算。

export const TRANSIENT_BIAS_LIMITS = {
  mood: 60,
  purpose: 40,
  total: 420,
}

const SERIOUS_LINE = '【L2 瞬态偏置】这一轮是严肃议题：收起玩笑与卖萌，语气收敛、直接、有分量；宁可少说，不要轻佻。'

const TONE_LINES = {
  soft: '（这一轮语气放软一点，耐心一些。）',
  serious: '（这一轮语气端正一些，不讲段子。）',
}

function clampText(text, limit) {
  const str = String(text || '').trim().replace(/\s+/g, ' ')
  if (!str) return ''
  if (str.length <= limit) return str
  return str.slice(0, Math.max(0, limit - 1)).trimEnd() + '…'
}

/**
 * @param {object} input
 * @param {string} [input.moodHint]       Core dynamicMoodHint（本轮内分泌语气提示）
 * @param {any}    [input.purposeBias]    purpose 模块的当轮目的偏向（字符串或 {text|label|summary}）
 * @param {string} [input.toneProfile]    'normal' | 'soft' | 'serious'
 * @param {boolean}[input.serious]        是否严肃议题（含灾难/悼念/伦理等）
 * @returns {string} 单行/多行的 L2 块；无内容时返回 ''
 */
export function composeTransientBias({ moodHint = '', purposeBias = null, toneProfile = 'normal', serious = false } = {}) {
  const parts = []
  if (serious) {
    parts.push(SERIOUS_LINE)
  }
  const mood = clampText(moodHint, TRANSIENT_BIAS_LIMITS.mood)
  if (mood) parts.push(`（此刻的情绪底色：${mood}）`)

  let purpose = ''
  if (typeof purposeBias === 'string') purpose = purposeBias
  else if (purposeBias && typeof purposeBias === 'object') {
    purpose = purposeBias.text || purposeBias.label || purposeBias.summary || ''
  }
  purpose = clampText(purpose, TRANSIENT_BIAS_LIMITS.purpose)
  if (purpose) parts.push(`（这一轮的目的偏向：${purpose}）`)

  const tone = TONE_LINES[String(toneProfile || '').toLowerCase()]
  if (tone && !serious) parts.push(tone)

  if (!parts.length) return ''
  let out = parts.join(' ')
  if (out.length > TRANSIENT_BIAS_LIMITS.total) out = clampText(out, TRANSIENT_BIAS_LIMITS.total)
  return out
}
