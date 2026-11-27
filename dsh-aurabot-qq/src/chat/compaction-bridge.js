// DSH 原生压缩桥接：通过 DSH 官方 agentPresets.serviceFor(agent, 'compaction')
// 解析 preset 隔离作用域内的 BasicCompactionEngine 与 ToolResultPruner，
// 并以与 @deepseek-ai/dsh-compaction 相同的 tool-call/result 配对平衡规则裁剪历史。

import { estimateMessageTokens } from '../security/llm-circuit-breakers.js'

export const DEFAULT_RETAIN_TOKENS = 80_000
export const DEFAULT_COMPACTION_TRIGGER_TOKENS = 470_000
export const DEFAULT_HARD_TURN_LIMIT_TOKENS = 500_000

/**
 * 判断切分位置 index（保留 nodes[index..]）之前的所有工具调用是否配对平衡。
 * 与 @deepseek-ai/dsh-compaction/tool-pairing 的 toolPairingBalancedBefore 语义一致。
 */
export function isToolPairingBalancedBefore(session, nodes, keepFromIdx) {
  let inProgress = 0
  for (let i = 0; i < keepFromIdx; i++) {
    const ev = session.eventAt(nodes[i])
    if (!ev) return false
    if (ev.type === 'assistant/message') {
      const content = ev.data?.message?.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'tool-call') inProgress += 1
        }
      }
    } else if (ev.type === 'tool/result') {
      inProgress -= 1
      if (inProgress < 0) return false
    }
  }
  return inProgress === 0
}

/**
 * 与 @deepseek-ai/dsh-compaction-basic 的 selectCompactableRange 对齐：
 * 1. 保留 surface[0]（如果是 system/message）。
 * 2. 从尾部反向累计保留至少 retainTokens（至少保留最后 1 个节点，保护最新历史/入站）。
 * 3. 回退到最近的 tool-call/result 平衡切分点。
 */
export function selectBalancedCompactRange(session, measurement, retainTokens = DEFAULT_RETAIN_TOKENS) {
  const pricedNodes = measurement?.nodes
  const surfaceNodes = session?.surface?.nodes
  if (!Array.isArray(pricedNodes) || pricedNodes.length === 0) return null
  if (!Array.isArray(surfaceNodes) || surfaceNodes.length !== pricedNodes.length) {
    throw new Error('compaction: token-meter surface does not match the current session surface')
  }
  for (let i = 0; i < surfaceNodes.length; i++) {
    if (surfaceNodes[i] !== pricedNodes[i]?.seq) {
      throw new Error('compaction: token-meter surface does not match the current session surface')
    }
  }
  const headEvent = session.eventAt(surfaceNodes[0])
  const firstIdx = headEvent?.type === 'system/message' ? 1 : 0
  let accumulated = 0
  let keepFromIdx = pricedNodes.length
  for (let i = pricedNodes.length - 1; i >= 0; i--) {
    accumulated += Number(pricedNodes[i]?.tokens || 0)
    keepFromIdx = i
    if (accumulated >= retainTokens) break
  }
  if (keepFromIdx <= firstIdx) return null
  while (keepFromIdx > firstIdx) {
    if (isToolPairingBalancedBefore(session, surfaceNodes, keepFromIdx)) break
    keepFromIdx -= 1
  }
  if (keepFromIdx <= firstIdx) return null
  return {
    start: surfaceNodes[firstIdx],
    end: surfaceNodes[keepFromIdx - 1],
  }
}

/**
 * 从 Cordis 根上下文解析 agent 所属隔离作用域的 DSH 服务（优先 agentPresets.serviceFor）。
 */
export function resolveScopedDshService(resolveService, agent, serviceName) {
  try {
    const presets = resolveService('agentPresets')
    const scoped = presets?.serviceFor?.(agent, serviceName)
    if (scoped) return scoped
  } catch (error) {}
  try {
    return resolveService(serviceName) || null
  } catch (error) {
    return null
  }
}

/**
 * 构建供 circuitBreakers.beforeStep 调用的真实 DSH 压缩执行器。
 * - 先尝试 ToolResultPruner 裁剪超大工具返回；
 * - 若仍 >= triggerTokens，则调用 BasicCompactionEngine.compactRegion 摘要并原子替换历史；
 * - 压缩后立即用 DSH tokenMeter 重新计量，再加上待追加的新消息估算返回给 500K 安全门禁。
 */
export function createDshCompactionBridge({
  resolveService,
  log = null,
  retainTokens = DEFAULT_RETAIN_TOKENS,
  triggerTokens = DEFAULT_COMPACTION_TRIGGER_TOKENS,
  hardLimitTokens = DEFAULT_HARD_TURN_LIMIT_TOKENS,
} = {}) {
  return async function dshCompactionHandler({ agent, messages = [], systemPromptText = '', signal = null } = {}) {
    const meter = resolveService('tokenMeter')
    if (!meter || typeof meter.measure !== 'function') {
      throw Object.assign(new Error('DSH tokenMeter 服务不可用'), { code: 'METER_UNAVAILABLE' })
    }
    if (!agent?.session) {
      throw Object.assign(new Error('agent.session 缺失，无法执行压缩'), { code: 'COMPACTION_UNAVAILABLE' })
    }
    const compaction = resolveScopedDshService(resolveService, agent, 'compaction')
    if (!compaction || typeof compaction.compactRegion !== 'function') {
      throw Object.assign(new Error('DSH compaction 服务未挂载 (preset/root 均不可用)'), { code: 'COMPACTION_UNAVAILABLE' })
    }
    const pruner = resolveScopedDshService(resolveService, agent, 'toolResultPruner')
    const pendingTokens = estimateMessageTokens(messages) + (systemPromptText ? Math.ceil(String(systemPromptText).length / 2) : 0)

    let measurement = meter.measure(agent.session)
    const beforeSessionTokens = Number(measurement?.totalTokens || 0)

    // 1. 先裁剪超大工具结果（不消耗 LLM 调用）
    if (pruner && typeof pruner.pruneSession === 'function') {
      const pruned = pruner.pruneSession(agent.session)
      if (pruned?.pruned?.length > 0) {
        measurement = meter.measure(agent.session)
        log?.info?.(`[Compaction] ToolResultPruner 裁剪了 ${pruned.pruned.length} 条工具结果，会话 Token: ${beforeSessionTokens} -> ${measurement.totalTokens}`)
        if (measurement.totalTokens + pendingTokens < triggerTokens) {
          return {
            pruned: true,
            sessionTokens: measurement.totalTokens,
            newEstimatedTokens: measurement.totalTokens + pendingTokens,
          }
        }
      }
    }

    // 2. 选择可压缩历史区间并调用 DSH BasicCompactionEngine.compactRegion
    const surfaceTokens = Number(measurement?.surfaceTokens || beforeSessionTokens || 0)
    const effectiveRetain = Math.min(retainTokens, Math.max(0, Math.floor(surfaceTokens * 0.25)))
    let range = selectBalancedCompactRange(agent.session, measurement, effectiveRetain)
    let compacted = false
    if (range !== null) {
      await compaction.compactRegion(range.start, range.end, agent, signal ?? undefined)
      compacted = true
      measurement = meter.measure(agent.session)
      log?.info?.(`[Compaction] DSH 原生摘要压缩完成: seq ${range.start}-${range.end}，会话 Token: ${beforeSessionTokens} -> ${measurement.totalTokens}`)
    }

    // 3. 若带 retainTokens 的区间为空或压缩后仍 >= hardLimitTokens，尝试 retainTokens=0（仅保留最新平衡节点）
    if (measurement.totalTokens + pendingTokens >= hardLimitTokens) {
      const overflowRange = selectBalancedCompactRange(agent.session, measurement, 0)
      if (overflowRange !== null) {
        await compaction.compactRegion(overflowRange.start, overflowRange.end, agent, signal ?? undefined)
        compacted = true
        measurement = meter.measure(agent.session)
        log?.info?.(`[Compaction] DSH 溢出收敛压缩完成: seq ${overflowRange.start}-${overflowRange.end}，会话 Token -> ${measurement.totalTokens}`)
      }
    }

    if (!compacted && measurement.totalTokens + pendingTokens >= hardLimitTokens) {
      throw Object.assign(new Error(`历史无可安全压缩区间且当前上下文 ${measurement.totalTokens + pendingTokens} >= ${hardLimitTokens}`), {
        code: 'UNCOMPACTABLE_CONTEXT',
      })
    }

    const finalSessionTokens = Number(measurement?.totalTokens || 0)
    return {
      compacted,
      sessionTokens: finalSessionTokens,
      newEstimatedTokens: finalSessionTokens + pendingTokens,
    }
  }
}
