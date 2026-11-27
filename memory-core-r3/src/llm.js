// LLM 客户端 —— 只被「独立提取工作进程」使用，memory-core 服务本身从不 import 本文件。
// 架构约束（设计 M3）：LLM 是独立工作进程里的提取器，不进记忆核心、不碰 SQLite；
// 它的输出只是候选，能否入库由 policy/gates/store 决定。
// 密钥只从环境变量读（cfg.apiKeyEnv），不落配置文件、不打印。

export function createLLM(cfg) {
  const c = cfg.llm || {}
  const type = c.type || 'stub'
  if (type === 'stub') {
    return {
      kind: 'stub',
      ask: async () => '[]', // 干跑：不产生候选，也不联网
    }
  }
  if (type !== 'http') throw new Error(`未知 llm.type：${type}`)
  const keyEnv = c.apiKeyEnv || 'MC_LLM_API_KEY'
  const apiKey = process.env[keyEnv]
  if (!apiKey) {
    const err = new Error(`缺少环境变量 ${keyEnv}（LLM 密钥不落配置文件）。干跑可用 --llm stub`)
    err.code = 'NO_LLM_KEY'
    throw err
  }
  const url = String(c.baseUrl || 'https://api.deepseek.com/v1').replace(/\/$/, '') + '/chat/completions'
  const timeoutMs = c.timeoutMs || 60_000
  const retries = c.retries ?? 2

  return {
    kind: 'http',
    async ask(system, user) {
      let lastErr
      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
            body: JSON.stringify({
              model: c.model || 'deepseek-chat',
              messages: [
                { role: 'system', content: system },
                { role: 'user', content: user },
              ],
              max_tokens: c.maxTokens || 2000,
              temperature: c.temperature ?? 0.2,
            }),
            signal: AbortSignal.timeout(timeoutMs),
          })
          if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
          const j = await res.json()
          const content = j?.choices?.[0]?.message?.content
          if (typeof content !== 'string' || !content) throw new Error('响应缺少 choices[0].message.content')
          return content
        } catch (e) {
          lastErr = e
          if (attempt < retries) await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)))
        }
      }
      throw lastErr
    },
  }
}
